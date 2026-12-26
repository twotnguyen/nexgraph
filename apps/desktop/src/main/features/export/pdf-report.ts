import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DiagramReviewResult } from '@nexgraph/contracts/m3-analysis'
import {
  app,
  BrowserWindow,
  type BrowserWindowConstructorOptions,
  dialog,
  type SaveDialogOptions,
  type SaveDialogReturnValue
} from 'electron'
import { FsError, isWithin } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'

export const PDF_REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:"
const MAX_REPORT_HTML_BYTES = 20 * 1024 * 1024
/** Ngưỡng chuyển từ `data:text/html` sang tệp tạm cục bộ để tránh giới hạn ~2 MiB URL của Chromium. */
const DATA_URL_SAFE_HTML_BYTES = 512 * 1024
const PDF_PARTITION = 'nexgraph-pdf-export'

const STANDARD_XMLNS_URIS: readonly string[] = [
  'http://www.w3.org/2000/svg',
  'http://www.w3.org/1999/xhtml',
  'http://www.w3.org/1999/xlink',
  'http://www.w3.org/2000/xmlns/'
]

export interface PdfWebContentsLike {
  printToPDF: (options: Electron.PrintToPDFOptions) => Promise<Buffer>
  setWindowOpenHandler: (
    handler: (details: Electron.HandlerDetails) => { action: 'deny' } | { action: 'allow' }
  ) => void
  on: {
    (event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): unknown
    (event: 'will-redirect', listener: (event: { preventDefault(): void }, url: string) => void): unknown
  }
  session?: {
    webRequest?: {
      onBeforeRequest?: (
        listener: (details: { url: string }, callback: (response: { cancel?: boolean }) => void) => void
      ) => void
    }
    setPermissionRequestHandler?: (
      handler: ((webContents: unknown, permission: string, callback: (granted: boolean) => void) => void) | null
    ) => void
    setPermissionCheckHandler?: (handler: ((webContents: unknown, permission: string) => boolean) | null) => void
  }
}

export interface PdfBrowserWindowLike {
  loadURL: (url: string) => Promise<void>
  isDestroyed: () => boolean
  destroy: () => void
  webContents: PdfWebContentsLike
}

export interface ExportReportPdfOptions {
  html: string
  defaultFilename?: string
  parentWindow?: BrowserWindow | null
  savedExportDir?: string | null
  /** Chỉ hợp lệ khi nằm trong `savedExportDir` (hoặc `exportRoot` / `NEXGRAPH_EXPORT_ROOT`); ngoài sẽ bị từ chối. */
  destinationPath?: string
  /** Thư mục gốc xuất được phép (ưu tiên trên `savedExportDir` khi kiểm containment). */
  exportRoot?: string | null
  /** Huỷ giữa chừng trước khi rename atomic — dọn tệp tạm và giữ nguyên tệp đích cũ. */
  signal?: AbortSignal
  /** Cổng chất lượng I04: nếu `fail_closed_blocked` hoặc `private_marker_count > 0` thì chặn xuất. */
  qualityGate?: DiagramReviewResult | null
  /** Chuỗi marker riêng tư tuyệt đối không được xuất hiện trong nội dung PDF. */
  privateMarkers?: readonly string[]
  createWindow?: (options: BrowserWindowConstructorOptions) => PdfBrowserWindowLike
  showSaveDialog?: (options: SaveDialogOptions) => Promise<SaveDialogReturnValue>
}

export interface ExportReportPdfResult {
  filePath: string
  bytes: number
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Chuẩn hoá tên tệp PDF gợi ý, loại bỏ phân tách thư mục và ký tự điều khiển. */
export function sanitizePdfFilename(rawFilename?: string): string {
  const raw = typeof rawFilename === 'string' ? rawFilename : ''
  const tail = raw.split(/[/\\]/).pop() ?? ''
  const cleaned = tail
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
  const stem = cleaned.replace(/\.pdf$/i, '').replace(/^\.+|\.+$/g, '').trim()
  return `${stem || 'nexgraph-report'}.pdf`
}

/**
 * Làm sạch HTML báo cáo trước khi nạp vào BrowserWindow xuất PDF offline:
 * chặn `<script>`, `<iframe>`, `<template shadowrootmode>`, `@import`, `on*=`, `javascript:`,
 * URL `http(s)://` ngoài và ép CSP chặt.
 */
export function sanitizeReportHtml(rawHtml: string): string {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
    throw new UserError('bad_param', 'Nội dung HTML báo cáo không hợp lệ.')
  }
  if (Buffer.byteLength(rawHtml, 'utf8') > MAX_REPORT_HTML_BYTES) {
    throw new UserError('bad_param', 'Nội dung HTML báo cáo vượt quá giới hạn cho phép.')
  }

  // Bảo toàn các URI namespace chuẩn trong thuộc tính `xmlns` (SVG/XHTML/XLink) trước khi xoá mọi URL http(s):// ngoài.
  const tokenPrefix = `__NX_XMLNS_${randomBytes(4).toString('hex')}_`
  const restoredNamespaces: Array<{ token: string; value: string }> = []
  let cleaned = rawHtml
  STANDARD_XMLNS_URIS.forEach((uri, idx) => {
    const token = `${tokenPrefix}${idx}__`
    const attrRe = new RegExp(`(\\bxmlns(?::[a-z0-9_-]+)?\\s*=\\s*["'])${uri.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(["'])`, 'gi')
    if (attrRe.test(cleaned)) {
      cleaned = cleaned.replace(attrRe, `$1${token}$2`)
      restoredNamespaces.push({ token, value: uri })
    }
  })

  let prev = ''
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned
      .replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, '')
      .replace(/<iframe\b[\s\S]*?(?:<\/iframe\s*>|$)/gi, '')
      .replace(/<object\b[\s\S]*?(?:<\/object\s*>|$)/gi, '')
      .replace(/<embed\b[^>]*>?/gi, '')
      .replace(/<template\b[^>]*\bshadowroot(?:mode)?\b[\s\S]*?(?:<\/template\s*>|$)/gi, '')
      .replace(/<\/?(?:script|iframe|object|embed|frame|frameset|base)\b[^>]*>?/gi, '')
      .replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"(?:refresh|content-security-policy)"|'(?:refresh|content-security-policy)'|(?:refresh|content-security-policy))[^>]*>/gi, '')
      .replace(/\bon[a-z0-9_-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, '')
      .replace(/\bon[a-z0-9_-]*\s*=/gi, '')
      .replace(/(?:javascript|vbscript)\s*:/gi, '')
      .replace(/data\s*:\s*text\/html/gi, '')
      .replace(/@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*'|[^\s;]+)(?:[^;\n]*);?/gi, '')
      .replace(/@import\b/gi, '')
      .replace(/https?:\/\/[^\s"'<>`)]*/gi, '')
      .replace(/https?:\/\//gi, '')
  }

  for (const entry of restoredNamespaces) {
    cleaned = cleaned.split(entry.token).join(entry.value)
  }

  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${PDF_REPORT_CSP}">`
  if (/<head\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<head\b([^>]*)>/i, `<head$1>\n${cspTag}`)
  }
  if (/<html\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<html\b([^>]*)>/i, `<html$1>\n<head><meta charset="utf-8">${cspTag}</head>`)
  }
  return `<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8">${cspTag}</head><body>${cleaned}</body></html>`
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Dựng HTML vector sạch cho xuất `PDF vector` (G032 I05):
 * giữ nguyên SVG/vector tiếng Việt UTF-8 không cắt dấu, 0 CDN, 0 `@import`.
 */
export function buildVectorReportHtml(opts: {
  title: string
  bodyHtml: string
  lang?: 'vi' | 'en'
  revision?: string | null
}): string {
  const lang = opts.lang === 'en' ? 'en' : 'vi'
  const safeTitle = escapeHtmlText(opts.title.trim() || 'NexGraph Report')
  const revBadge = opts.revision
    ? `<span class="meta-rev">Revision: ${escapeHtmlText(opts.revision)}</span>`
    : ''
  const raw =
    `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8">` +
    `<title>${safeTitle}</title>` +
    '<style>' +
    '@page{size:A4 landscape;margin:12mm}' +
    'body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans","Liberation Sans",sans-serif;margin:0;padding:16px;color:#0f172a;background:#fff;line-height:1.45}' +
    'header.pdf-head{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid #cbd5e1;padding-bottom:8px;margin-bottom:14px}' +
    'h1{font-size:18px;margin:0;line-height:1.35}' +
    '.meta-rev{font-size:12px;color:#475569;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}' +
    '.pdf-body svg{max-width:100%;height:auto;overflow:visible}' +
    '</style></head><body>' +
    `<header class="pdf-head"><h1>${safeTitle}</h1>${revBadge}</header>` +
    `<main class="pdf-body">${opts.bodyHtml}</main>` +
    '</body></html>'
  return sanitizeReportHtml(raw)
}

async function assertSafeOutputFile(targetPath: string): Promise<void> {
  const existing = await lstatOrNull(targetPath)
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new FsError('outside_project', `Đường dẫn tệp PDF không an toàn: ${targetPath}`)
  }
}

async function resolvePdfDestination(options: ExportReportPdfOptions): Promise<string | null> {
  const safeFilename = sanitizePdfFilename(options.defaultFilename)
  const envRoot = typeof process.env.NEXGRAPH_EXPORT_ROOT === 'string' && process.env.NEXGRAPH_EXPORT_ROOT.trim()
    ? process.env.NEXGRAPH_EXPORT_ROOT.trim()
    : null
  const explicitRoot = typeof options.exportRoot === 'string' && options.exportRoot.trim()
    ? options.exportRoot.trim()
    : null
  const exportDir = typeof options.savedExportDir === 'string' && options.savedExportDir.trim()
    ? options.savedExportDir.trim()
    : null
  const containmentRoot = explicitRoot ?? envRoot ?? exportDir

  if (options.destinationPath !== undefined) {
    if (typeof options.destinationPath !== 'string' || !options.destinationPath.trim()) {
      throw new FsError('outside_project', 'Đường dẫn lưu PDF không hợp lệ.')
    }
    if (!containmentRoot || !isWithin(containmentRoot, options.destinationPath)) {
      throw new FsError('outside_project', `Đường dẫn lưu PDF nằm ngoài thư mục xuất cho phép: ${options.destinationPath}`)
    }
    if (exportDir && !isWithin(exportDir, options.destinationPath) && !explicitRoot && !envRoot) {
      throw new FsError('outside_project', `Đường dẫn lưu PDF nằm ngoài thư mục xuất cho phép: ${options.destinationPath}`)
    }
    if (!options.destinationPath.toLowerCase().endsWith('.pdf')) {
      throw new UserError('bad_param', 'Tệp xuất báo cáo phải có phần mở rộng .pdf.')
    }
    await assertSafeOutputFile(options.destinationPath)
    return options.destinationPath
  }

  let defaultBase = containmentRoot
  if (!defaultBase) {
    try {
      defaultBase = app.getPath('downloads')
    } catch {
      defaultBase = process.cwd()
    }
  }

  const dialogOptions: SaveDialogOptions = {
    title: 'Xuất báo cáo PDF',
    defaultPath: join(defaultBase, safeFilename),
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  }

  const result = options.showSaveDialog
    ? await options.showSaveDialog(dialogOptions)
    : options.parentWindow
      ? await dialog.showSaveDialog(options.parentWindow, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)

  if (result.canceled || !result.filePath) return null
  if (containmentRoot && (explicitRoot || envRoot) && !isWithin(containmentRoot, result.filePath)) {
    throw new FsError('outside_project', `Đường dẫn lưu PDF nằm ngoài NEXGRAPH_EXPORT_ROOT: ${result.filePath}`)
  }
  await assertSafeOutputFile(result.filePath)
  return result.filePath
}

async function writeFileAtomic(targetPath: string, content: Buffer, signal?: AbortSignal): Promise<boolean> {
  const dir = dirname(targetPath)
  await mkdir(dir, { recursive: true })
  await assertSafeOutputFile(targetPath)
  if (signal?.aborted) return false
  const tmpFile = join(dir, `.${basename(targetPath)}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tmpFile, content)
    if (signal?.aborted) return false
    await assertSafeOutputFile(targetPath)
    await rename(tmpFile, targetPath)
    return true
  } finally {
    await unlink(tmpFile).catch(() => {})
  }
}

/**
 * Kết xuất HTML báo cáo offline sang PDF bằng `BrowserWindow` ẩn, sandbox chặt, tắt JS/mạng ngoài,
 * tuân thủ cổng fail-closed I04, ghi tạm rồi rename atomic (huỷ giữa chừng giữ nguyên tệp đích cũ).
 */
export async function exportReportPdf(options: ExportReportPdfOptions): Promise<ExportReportPdfResult | null> {
  if (options.qualityGate && (options.qualityGate.fail_closed_blocked || options.qualityGate.stats.private_marker_count > 0)) {
    throw new UserError('bad_param', 'Cổng chất lượng I04 chặn xuất PDF: còn lỗi nghiêm trọng hoặc dữ liệu riêng tư.')
  }
  if (options.privateMarkers?.some((marker) => typeof marker === 'string' && marker.length > 0 && options.html.includes(marker))) {
    throw new UserError('bad_param', 'Phát hiện dữ liệu riêng tư trong nội dung PDF — đã chặn xuất.')
  }
  if (options.signal?.aborted) return null

  const safeHtml = sanitizeReportHtml(options.html)
  const destPath = await resolvePdfDestination(options)
  if (!destPath || options.signal?.aborted) return null

  const createWin =
    options.createWindow ??
    ((winOpts: BrowserWindowConstructorOptions): PdfBrowserWindowLike => new BrowserWindow(winOpts))

  const win = createWin({
    show: false,
    width: 1200,
    height: 900,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      javascript: false,
      partition: PDF_PARTITION
    }
  })

  let tmpHtmlPath: string | null = null
  try {
    let targetUrl: string
    if (Buffer.byteLength(safeHtml, 'utf8') > DATA_URL_SAFE_HTML_BYTES) {
      tmpHtmlPath = join(tmpdir(), `nexgraph-pdf-${randomBytes(8).toString('hex')}.html`)
      await writeFile(tmpHtmlPath, safeHtml, { encoding: 'utf8', mode: 0o600 })
      targetUrl = pathToFileURL(tmpHtmlPath).href
    } else {
      targetUrl = `data:text/html;charset=utf-8,${encodeURIComponent(safeHtml)}`
    }

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => {
      event.preventDefault()
    })
    win.webContents.on('will-redirect', (event) => {
      event.preventDefault()
    })
    win.webContents.session?.setPermissionRequestHandler?.((_wc, _permission, callback) => {
      callback(false)
    })
    win.webContents.session?.setPermissionCheckHandler?.(() => false)
    win.webContents.session?.webRequest?.onBeforeRequest?.((details, callback) => {
      const allowed = details.url.startsWith('data:') || (tmpHtmlPath !== null && details.url === targetUrl)
      callback({ cancel: !allowed })
    })

    if (options.signal?.aborted) return null
    await win.loadURL(targetUrl)
    if (options.signal?.aborted) return null
    const pdfBuffer = await win.webContents.printToPDF({ printBackground: true })
    if (options.signal?.aborted) return null
    const published = await writeFileAtomic(destPath, pdfBuffer, options.signal)
    if (!published) return null
    return { filePath: destPath, bytes: pdfBuffer.length }
  } finally {
    if (tmpHtmlPath) {
      await unlink(tmpHtmlPath).catch(() => {})
    }
    if (!win.isDestroyed()) {
      win.destroy()
    }
  }
}
