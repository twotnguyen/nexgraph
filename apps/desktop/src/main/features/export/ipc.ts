import { app, dialog, screen, shell, type BrowserWindow, type Rectangle } from 'electron'
import { lstatSync } from 'node:fs'
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { ExportFormat, ExportOptions, ExportScope, PushRequest } from '@nexgraph/contracts/graph-types'
import type { ReportBundleExportFormat, ReportBundleExportResult } from '@nexgraph/contracts/m4-views'
import { AgentError } from '../agent/session'
import { writeJson } from '../../platform/settings'
import { FsError, isWithin } from '../../platform/project-fs'
import type { IpcContext } from '../../platform/ipc-context'
import { prefsFile, readJson } from '../../platform/prefs'
import { UserError } from '../../platform/user-error'
import { graphPagesLibsDir } from '../graph-pages/libs-dir'
import { bundleOfflineLibs } from './offline-libs'
import { exportReportPdf } from './pdf-report'

/** Gom mọi tệp `.html` trong kết quả xuất (kể cả thư mục site tĩnh), bỏ symlink, có trần để thư mục lạ không quét vô hạn. */
async function collectHtmlFiles(paths: string[]): Promise<string[]> {
  const out: string[] = []
  const walk = async (path: string, depth: number): Promise<void> => {
    if (depth > 6 || out.length >= 500) return
    const info = await lstat(path).catch(() => null)
    if (!info) return
    if (info.isSymbolicLink()) return
    if (info.isFile()) {
      if (path.toLowerCase().endsWith('.html')) out.push(path)
      return
    }
    if (!info.isDirectory()) return
    for (const entry of await readdir(path).catch(() => [] as string[])) await walk(join(path, entry), depth + 1)
  }
  for (const p of paths) await walk(p, 0)
  return out
}

/** Thư mục xuất đã chọn theo projectId: chỉ main được ghi, renderer không gửi lại path tuỳ ý. */
const exportDirKey = (pid: string): string => `exportDir:${pid}`
const savedExportDir = (pid: string): string | null => {
  const prefs = readJson(prefsFile())
  return prefs[exportDirKey(pid)] ?? null
}

function validExportDir(candidate: string | null | undefined): string | null {
  if (typeof candidate !== 'string' || !candidate.trim()) return null
  try {
    const st = lstatSync(candidate)
    return !st.isSymbolicLink() && st.isDirectory() ? candidate : null
  } catch {
    return null
  }
}

function safeDownloadsDir(): string {
  try {
    return app.getPath('downloads')
  } catch {
    return process.cwd()
  }
}

function sanitizeBundleFilename(raw: string | undefined, ext: '.html' | '.docx' | '.pdf'): string {
  const tail = (typeof raw === 'string' ? raw : '').split(/[/\\]/).pop() ?? ''
  const cleaned = tail
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, '-')
    .trim()
  const stem = cleaned.replace(/\.(?:html|docx|pdf)$/i, '').replace(/^\.+|\.+$/g, '').trim()
  return `${stem || 'nexgraph-report-bundle'}${ext}`
}

/** Cạnh dài nhất của ảnh xuất ra, tính bằng điểm ảnh: sơ đồ rất dài không được sinh ảnh vượt giới hạn của trình duyệt. */
const MAX_PNG_SIDE = 12_000

/**
 * PNG của một vùng cửa sổ ở mật độ 2× cỡ thật của sơ đồ (`shrink` là số lần vùng đó đã bị thu nhỏ). Màn hình đã đủ mật độ
 * thì `capturePage` là đủ; còn lại chụp qua DevTools Protocol với `clip.scale`. Không gắn được debugger (DevTools đang
 * mở...) thì dùng ảnh thường thay vì báo lỗi.
 */
async function captureHiResPng(win: BrowserWindow, rect: Rectangle, shrink: number): Promise<Buffer> {
  const density = screen.getDisplayMatching(win.getBounds()).scaleFactor
  const target = Math.min(2 * shrink, MAX_PNG_SIDE / Math.max(rect.width, rect.height))
  const dbg = win.webContents.debugger
  if (density < target && !dbg.isAttached()) {
    try {
      dbg.attach('1.3')
      try {
        const zoom = win.webContents.getZoomFactor()
        const shot = (await dbg.sendCommand('Page.captureScreenshot', {
          format: 'png',
          clip: { x: rect.x * zoom, y: rect.y * zoom, width: rect.width * zoom, height: rect.height * zoom, scale: target / density }
        })) as { data: string }
        return Buffer.from(shot.data, 'base64')
      } finally {
        dbg.detach()
      }
    } catch (error) {
      console.warn('[export] không chụp được PNG 2×, dùng ảnh thường', error)
    }
  }
  return (await win.webContents.capturePage(rect)).toPNG()
}

/** Xuất đồ thị (9 định dạng), đẩy lên đích ngoài, chụp PNG và mở thư mục kết quả. */
export function registerExportIpc(ctx: IpcContext): void {
  const { on, onTrusted, api, rootOf, getWindow } = ctx
  onTrusted(
    'report:export-bundle',
    async (
      pid: string,
      format: ReportBundleExportFormat,
      opts?: { title?: string; lang?: 'vi' | 'en' }
    ): Promise<ReportBundleExportResult> => {
      await rootOf(pid)
      if (format !== 'html' && format !== 'docx' && format !== 'pdf') {
        throw new UserError('bad_param', 'Định dạng xuất gói báo cáo phải là html, docx hoặc pdf.')
      }
      const safeLang: 'vi' | 'en' = opts?.lang === 'en' ? 'en' : 'vi'
      const safeTitle =
        typeof opts?.title === 'string' && opts.title.trim() ? opts.title.trim().slice(0, 200) : undefined
      const bundle = await api().getReportBundle(pid, format === 'pdf' ? 'html' : format, {
        title: safeTitle,
        lang: safeLang
      })
      const win = getWindow()
      const exportRoot = validExportDir(process.env.NEXGRAPH_EXPORT_ROOT)
      const savedDir = validExportDir(savedExportDir(pid))
      const baseDir = exportRoot ?? savedDir

      if (format === 'pdf') {
        const html = bundle.content ?? ''
        const pdfName = sanitizeBundleFilename(bundle.filename, '.pdf')
        const result = await exportReportPdf({
          html,
          defaultFilename: pdfName,
          parentWindow: win,
          savedExportDir: baseDir,
          ...(exportRoot ? { destinationPath: join(exportRoot, pdfName) } : {})
        })
        if (!result) {
          return { format: 'pdf', cancelled: true, pinned_count: bundle.pins_count }
        }
        return {
          format: 'pdf',
          path: result.filePath,
          filename: basename(result.filePath),
          bytes: result.bytes,
          pinned_count: bundle.pins_count
        }
      }

      const ext = format === 'docx' ? '.docx' : '.html'
      const safeName = sanitizeBundleFilename(bundle.filename, ext)
      let destPath: string | null = null
      if (exportRoot) {
        const candidate = join(exportRoot, safeName)
        if (!isWithin(exportRoot, candidate)) {
          throw new FsError('outside_project', `Đường dẫn xuất nằm ngoài thư mục cho phép: ${candidate}`)
        }
        destPath = candidate
      } else {
        const defaultBase = baseDir ?? safeDownloadsDir()
        const dialogOpts = {
          title: format === 'docx' ? 'Xuất báo cáo tổng hợp Word' : 'Xuất báo cáo tổng hợp HTML',
          defaultPath: join(defaultBase, safeName),
          filters: [
            format === 'docx'
              ? { name: 'Word Document', extensions: ['docx'] }
              : { name: 'HTML', extensions: ['html'] }
          ]
        }
        const picked = win ? await dialog.showSaveDialog(win, dialogOpts) : await dialog.showSaveDialog(dialogOpts)
        if (picked.canceled || !picked.filePath) {
          return { format, cancelled: true, pinned_count: bundle.pins_count }
        }
        destPath = picked.filePath
      }

      const existing = await lstat(destPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null
        throw err
      })
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
        throw new FsError('outside_project', `Đường dẫn tệp xuất không an toàn: ${destPath}`)
      }

      const dataBuf =
        format === 'docx'
          ? Buffer.from(bundle.content_base64 ?? '', 'base64')
          : Buffer.from(bundle.content ?? '', 'utf8')
      await mkdir(dirname(destPath), { recursive: true })
      await writeFile(destPath, dataBuf)
      return {
        format,
        path: destPath,
        filename: basename(destPath),
        bytes: dataBuf.length,
        pinned_count: bundle.pins_count,
        ...(format === 'html' && bundle.content ? { content: bundle.content } : {})
      }
    }
  )
  on('export:pick-dir', async (pid: string) => {
    await rootOf(pid) // chỉ dự án đã đăng ký mới có thể chọn thư mục xuất
    const win = getWindow()
    const opts = {
      properties: ['openDirectory' as const, 'createDirectory' as const],
      title: 'Chọn thư mục lưu kết quả xuất',
      defaultPath: savedExportDir(pid) ?? app.getPath('downloads')
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled || r.filePaths.length === 0) return null
    const file = prefsFile()
    writeJson(file, { ...readJson(file), [exportDirKey(pid)]: r.filePaths[0] })
    return r.filePaths[0]
  })
  on('export:run', async (pid: string, format: ExportFormat, scope: ExportScope, lang?: 'vi' | 'en', opts?: ExportOptions) => {
    await rootOf(pid)
    const dir = savedExportDir(pid)
    if (!dir) throw new AgentError('bad_param', 'Chưa chọn thư mục lưu kết quả xuất')
    // Chỉ nhận các giá trị hợp lệ; tham số lạ của renderer không được chuyển xuống engine.
    const safeLang = lang === 'vi' || lang === 'en' ? lang : undefined
    const safeOpts: ExportOptions | undefined =
      opts && typeof opts === 'object' && (opts.idMode === 'nexgraph' || opts.idMode === 'graphify')
        ? { idMode: opts.idMode }
        : undefined
    const result = await (safeOpts
      ? api().exportGraph(pid, format, scope, dir, safeLang, safeOpts)
      : safeLang
        ? api().exportGraph(pid, format, scope, dir, safeLang)
        : api().exportGraph(pid, format, scope, dir))
    // HTML mở được khi không có mạng (MIN-P1a, CH-19): thư viện chép kèm thay cho CDN (gồm cả `tree_html`).
    // Phần phụ: lỗi ở đây không làm hỏng lần xuất, tệp giữ URL CDN như trước.
    if (format === 'html' || format === 'callflow_html' || format === 'tree_html' || format === 'static_site') {
      try {
        // Chỉ sửa tệp nằm trong thư mục xuất đã chọn, không tin danh sách engine trả về.
        const htmlFiles = await collectHtmlFiles(result.files.filter((file) => isWithin(dir, file)))
        await bundleOfflineLibs(htmlFiles, graphPagesLibsDir())
      } catch (error) {
        console.warn('[export] không chép được thư viện offline', error)
      }
    }
    return result
  })
  on('export:push', (pid: string, req: PushRequest) => api().pushGraph(pid, req))
  on('export:png', async (pid: string, rect?: { x: number; y: number; width: number; height: number }, options?: { mode?: unknown; hiRes?: unknown; scale?: unknown }) => {
    const win = getWindow()
    if (!win) return null
    // Tên tệp gợi ý dựng ở main; `mode` của renderer chỉ được là chữ thường và dấu gạch.
    const mode = typeof options?.mode === 'string' && /^[a-z][a-z-]{0,39}$/.test(options.mode) ? options.mode : null
    const name = mode ? `${basename(await rootOf(pid))}-${mode}.png` : 'nexgraph.png'
    const region = rect && rect.width > 0 && rect.height > 0 ? rect : null
    const shrink = typeof options?.scale === 'number' && Number.isFinite(options.scale) ? Math.min(20, Math.max(1, options.scale)) : 1
    const png =
      region && options?.hiRes === true
        ? await captureHiResPng(win, region, shrink)
        : (await (region ? win.webContents.capturePage(region) : win.webContents.capturePage())).toPNG()
    const r = await dialog.showSaveDialog(win, {
      title: 'Lưu ảnh đồ thị',
      defaultPath: join(savedExportDir(pid) ?? app.getPath('downloads'), name),
      filters: [{ name: 'PNG', extensions: ['png'] }]
    })
    if (r.canceled || !r.filePath) return null
    await writeFile(r.filePath, png)
    return r.filePath
  })
  on('export:reveal', async (pid: string, path: string) => {
    const root = await rootOf(pid)
    const dir = savedExportDir(pid)
    const exportsBase = join(ctx.dataDir, 'exports')
    const dbFallbackDir = join(exportsBase, pid)
    const exportRoot = process.env.NEXGRAPH_EXPORT_ROOT
    const allowed =
      isWithin(root, path) ||
      Boolean(dir && isWithin(dir, path)) ||
      (isWithin(exportsBase, dbFallbackDir) && isWithin(dbFallbackDir, path)) ||
      Boolean(exportRoot && isWithin(exportRoot, path))
    if (!allowed)
      throw new FsError('outside_project', `Đường dẫn nằm ngoài dự án và thư mục xuất: ${path}`)
    await shell.showItemInFolder(path)
  })
}
