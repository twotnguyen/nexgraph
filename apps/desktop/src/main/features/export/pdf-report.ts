import {
  app,
  BrowserWindow,
  dialog,
  type BrowserWindowConstructorOptions,
  type SaveDialogOptions,
  type SaveDialogReturnValue
} from 'electron'
import { randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { FsError, isWithin } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'

export const PDF_REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:"
const MAX_REPORT_HTML_BYTES = 20 * 1024 * 1024
const PDF_PARTITION = 'nexgraph-pdf-export'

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
  /** Chỉ hợp lệ khi nằm trong `savedExportDir` (kiểm bằng `isWithin`); đường dẫn ngoài sẽ bị từ chối. */
  destinationPath?: string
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
 * chặn `<script>`, `<iframe>`, `on*=`, `javascript:`, URL `http(s)://` ngoài và ép CSP chặt.
 */
export function sanitizeReportHtml(rawHtml: string): string {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) {
    throw new UserError('bad_param', 'Nội dung HTML báo cáo không hợp lệ.')
  }
  if (Buffer.byteLength(rawHtml, 'utf8') > MAX_REPORT_HTML_BYTES) {
    throw new UserError('bad_param', 'Nội dung HTML báo cáo vượt quá giới hạn cho phép.')
  }

  let cleaned = rawHtml
  let prev = ''
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned
      .replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, '')
      .replace(/<iframe\b[\s\S]*?(?:<\/iframe\s*>|$)/gi, '')
      .replace(/<object\b[\s\S]*?(?:<\/object\s*>|$)/gi, '')
      .replace(/<embed\b[^>]*>?/gi, '')
      .replace(/<\/?(?:script|iframe|object|embed|frame|frameset|base)\b[^>]*>?/gi, '')
      .replace(/<meta\b[^>]*http-equiv\s*=\s*(?:"(?:refresh|content-security-policy)"|'(?:refresh|content-security-policy)'|(?:refresh|content-security-policy))[^>]*>/gi, '')
      .replace(/\bon[a-z0-9_-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, '')
      .replace(/\bon[a-z0-9_-]*\s*=/gi, '')
      .replace(/(?:javascript|vbscript)\s*:/gi, '')
      .replace(/data\s*:\s*text\/html/gi, '')
      .replace(/https?:\/\/[^\s"'<>`)]*/gi, '')
      .replace(/https?:\/\//gi, '')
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

async function assertSafeOutputFile(targetPath: string): Promise<void> {
  const existing = await lstatOrNull(targetPath)
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new FsError('outside_project', `Đường dẫn tệp PDF không an toàn: ${targetPath}`)
  }
}

async function resolvePdfDestination(options: ExportReportPdfOptions): Promise<string | null> {
  const safeFilename = sanitizePdfFilename(options.defaultFilename)
  const exportDir = typeof options.savedExportDir === 'string' && options.savedExportDir.trim()
    ? options.savedExportDir.trim()
    : null

  if (options.destinationPath !== undefined) {
    if (typeof options.destinationPath !== 'string' || !options.destinationPath.trim()) {
      throw new FsError('outside_project', 'Đường dẫn lưu PDF không hợp lệ.')
    }
    if (!exportDir || !isWithin(exportDir, options.destinationPath)) {
      throw new FsError('outside_project', `Đường dẫn lưu PDF nằm ngoài thư mục xuất cho phép: ${options.destinationPath}`)
    }
    if (!options.destinationPath.toLowerCase().endsWith('.pdf')) {
      throw new UserError('bad_param', 'Tệp xuất báo cáo phải có phần mở rộng .pdf.')
    }
    await assertSafeOutputFile(options.destinationPath)
    return options.destinationPath
  }

  let defaultBase = exportDir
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
  await assertSafeOutputFile(result.filePath)
  return result.filePath
}

async function writeFileAtomic(targetPath: string, content: Buffer): Promise<void> {
  const dir = dirname(targetPath)
  await mkdir(dir, { recursive: true })
  await assertSafeOutputFile(targetPath)
  const tmpFile = join(dir, `.${basename(targetPath)}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tmpFile, content)
    await assertSafeOutputFile(targetPath)
    await rename(tmpFile, targetPath)
  } catch (error) {
    await unlink(tmpFile).catch(() => {})
    throw error
  }
}

/**
 * Kết xuất HTML báo cáo offline sang PDF bằng `BrowserWindow` ẩn, sandbox chặt, tắt JS/mạng ngoài,
 * chỉ ghi vào đường dẫn đã qua `dialog.showSaveDialog` hoặc nằm trong `savedExportDir` (`isWithin`).
 */
export async function exportReportPdf(options: ExportReportPdfOptions): Promise<ExportReportPdfResult | null> {
  const safeHtml = sanitizeReportHtml(options.html)
  const destPath = await resolvePdfDestination(options)
  if (!destPath) return null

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

  try {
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
      callback({ cancel: !details.url.startsWith('data:') })
    })

    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(safeHtml)}`)
    const pdfBuffer = await win.webContents.printToPDF({ printBackground: true })
    await writeFileAtomic(destPath, pdfBuffer)
    return { filePath: destPath, bytes: pdfBuffer.length }
  } finally {
    if (!win.isDestroyed()) {
      win.destroy()
    }
  }
}
