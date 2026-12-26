import { randomBytes } from 'node:crypto'
import { app, dialog, screen, shell, type BrowserWindow, type Rectangle } from 'electron'
import { lstatSync } from 'node:fs'
import { lstat, mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { ExportFormat, ExportOptions, ExportScope, PushRequest } from '@nexgraph/contracts/graph-types'
import type { OfflineExportFormat } from '@nexgraph/contracts/m3-analysis'
import type { ReportBundleExportFormat, ReportBundleExportResult } from '@nexgraph/contracts/m4-views'
import { AgentError } from '../agent/session'
import { writeJson } from '../../platform/settings'
import { FsError, isWithin } from '../../platform/project-fs'
import type { IpcContext } from '../../platform/ipc-context'
import { prefsFile, readJson } from '../../platform/prefs'
import { UserError } from '../../platform/user-error'
import { graphPagesLibsDir } from '../graph-pages/libs-dir'
import { bundleSelfContainedOfflineExport } from './offline-libs'
import { exportReportPdf } from './pdf-report'
import {
  ALL_EXPORT_FORMATS,
  buildOfflineExportManifest,
  OFFLINE_EXPORT_FORMATS,
  type QualityGateInput,
  registerExportQualityGateIpc,
  resolveOfflineExportTargetDir
} from './quality-gate-ipc'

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
        // CDP Page.captureScreenshot clip.scale là hệ số nhân tuyệt đối theo điểm ảnh CSS (không chia cho display scaleFactor).
        const shot = (await dbg.sendCommand('Page.captureScreenshot', {
          format: 'png',
          clip: { x: rect.x * zoom, y: rect.y * zoom, width: rect.width * zoom, height: rect.height * zoom, scale: target }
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

function sanitizeExportScope(raw: unknown): ExportScope {
  if (raw === undefined || raw === null) return { kind: 'all' }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Phạm vi xuất không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  if (rec.kind === 'all') return { kind: 'all' }
  if ((rec.kind === 'community' || rec.kind === 'node') && typeof rec.value === 'string' && rec.value.trim()) {
    return { kind: rec.kind, value: rec.value.trim() }
  }
  throw new UserError('bad_param', 'Phạm vi xuất phải là all, community hoặc node')
}

function sanitizeOfflineFormats(raw: unknown): OfflineExportFormat[] {
  if (raw === undefined || raw === null) return [...OFFLINE_EXPORT_FORMATS]
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > OFFLINE_EXPORT_FORMATS.length) {
    throw new UserError('bad_param', 'Danh sách định dạng xuất ngoại tuyến không hợp lệ')
  }
  const allowed = new Set<string>(OFFLINE_EXPORT_FORMATS)
  const seen = new Set<OfflineExportFormat>()
  const out: OfflineExportFormat[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !allowed.has(item)) {
      throw new UserError('bad_param', `Định dạng xuất ngoại tuyến không hợp lệ: ${String(item)}`)
    }
    const fmt = item as OfflineExportFormat
    if (!seen.has(fmt)) {
      seen.add(fmt)
      out.push(fmt)
    }
  }
  return out
}

function sanitizeQualityRequestOpts(raw: unknown): {
  scope: ExportScope
  lang: 'vi' | 'en'
  density?: 'compact' | 'balanced' | 'detailed' | 'normal' | 'spacious'
  direction?: 'TB' | 'LR' | 'TD'
  fontSize?: number
  labelLimit?: number
  targetWidth?: number
  targetHeight?: number
  measureGeometry?: boolean
  includeNotes?: boolean
  expectedRevision?: string | null
  svgText?: string | null
  requireEvidence?: boolean
  formats?: OfflineExportFormat[]
} {
  if (raw === undefined || raw === null) return { scope: { kind: 'all' }, lang: 'vi' }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Tuỳ chọn kiểm chất lượng xuất không hợp lệ')
  }
  const rec = raw as Record<string, unknown>
  const scope = sanitizeExportScope(rec.scope)
  const lang: 'vi' | 'en' = rec.lang === 'en' ? 'en' : 'vi'
  let density: 'compact' | 'balanced' | 'detailed' | 'normal' | 'spacious' | undefined
  if (rec.density !== undefined && rec.density !== null) {
    if (
      rec.density !== 'compact' &&
      rec.density !== 'balanced' &&
      rec.density !== 'detailed' &&
      rec.density !== 'normal' &&
      rec.density !== 'spacious'
    ) {
      throw new UserError('bad_param', 'Mật độ sơ đồ không hợp lệ')
    }
    density = rec.density
  }
  let direction: 'TB' | 'LR' | 'TD' | undefined
  if (rec.direction !== undefined && rec.direction !== null) {
    if (rec.direction !== 'TB' && rec.direction !== 'LR' && rec.direction !== 'TD') {
      throw new UserError('bad_param', 'Hướng sơ đồ không hợp lệ')
    }
    direction = rec.direction
  }
  const fontSize =
    typeof rec.fontSize === 'number' && Number.isSafeInteger(rec.fontSize) && rec.fontSize >= 10 && rec.fontSize <= 20
      ? rec.fontSize
      : undefined
  const labelLimit =
    typeof rec.labelLimit === 'number' && Number.isSafeInteger(rec.labelLimit) && rec.labelLimit >= 4 && rec.labelLimit <= 120
      ? rec.labelLimit
      : undefined
  const targetWidth =
    typeof rec.targetWidth === 'number' && Number.isSafeInteger(rec.targetWidth) && rec.targetWidth >= 200 && rec.targetWidth <= 10_000
      ? rec.targetWidth
      : undefined
  const targetHeight =
    typeof rec.targetHeight === 'number' && Number.isSafeInteger(rec.targetHeight) && rec.targetHeight >= 160 && rec.targetHeight <= 10_000
      ? rec.targetHeight
      : undefined
  const formats = rec.formats !== undefined && rec.formats !== null ? sanitizeOfflineFormats(rec.formats) : undefined
  return {
    scope,
    lang,
    ...(density ? { density } : {}),
    ...(direction ? { direction } : {}),
    ...(fontSize !== undefined ? { fontSize } : {}),
    ...(labelLimit !== undefined ? { labelLimit } : {}),
    ...(targetWidth !== undefined ? { targetWidth } : {}),
    ...(targetHeight !== undefined ? { targetHeight } : {}),
    ...(typeof rec.measureGeometry === 'boolean' ? { measureGeometry: rec.measureGeometry } : {}),
    ...(typeof rec.includeNotes === 'boolean' ? { includeNotes: rec.includeNotes } : {}),
    ...(rec.expectedRevision === null || typeof rec.expectedRevision === 'string'
      ? { expectedRevision: rec.expectedRevision }
      : {}),
    ...(rec.svgText === null || typeof rec.svgText === 'string' ? { svgText: rec.svgText } : {}),
    ...(typeof rec.requireEvidence === 'boolean' ? { requireEvidence: rec.requireEvidence } : {}),
    ...(formats ? { formats } : {})
  }
}

/** Xuất đồ thị (17 định dạng), đẩy lên đích ngoài, chụp PNG, kiểm chất lượng I04 và xuất ngoại tuyến I05. */
export function registerExportIpc(ctx: IpcContext): void {
  const { on, onTrusted, api, rootOf, getWindow, onProjectRemove } = ctx
  const activeExports = new Map<string, Set<AbortController>>()
  const trackExport = (pid: string): { controller: AbortController; release: () => void } => {
    const controller = new AbortController()
    let set = activeExports.get(pid)
    if (!set) {
      set = new Set()
      activeExports.set(pid, set)
    }
    set.add(controller)
    return {
      controller,
      release: () => {
        const cur = activeExports.get(pid)
        if (!cur) return
        cur.delete(controller)
        if (cur.size === 0) activeExports.delete(pid)
      }
    }
  }
  const abortActiveExports = (pid: string): boolean => {
    const set = activeExports.get(pid)
    if (!set || set.size === 0) return false
    for (const controller of set) {
      controller.abort()
    }
    return true
  }
  onProjectRemove((pid) => {
    abortActiveExports(pid)
  })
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
    if (!ALL_EXPORT_FORMATS.includes(format)) {
      throw new UserError('bad_param', `Định dạng xuất không hợp lệ: ${String(format)}`)
    }
    const dir = savedExportDir(pid)
    if (!dir) throw new AgentError('bad_param', 'Chưa chọn thư mục lưu kết quả xuất')
    // Chỉ nhận các giá trị hợp lệ; tham số lạ của renderer không được chuyển xuống engine.
    const safeLang = lang === 'vi' || lang === 'en' ? lang : undefined
    const safeOpts: ExportOptions | undefined =
      opts && typeof opts === 'object'
        ? {
            ...(opts.idMode === 'nexgraph' || opts.idMode === 'graphify' ? { idMode: opts.idMode } : {}),
            ...(typeof opts.qualityGate === 'boolean' ? { qualityGate: opts.qualityGate } : {}),
            ...(typeof opts.enforcePolicy === 'boolean' ? { enforcePolicy: opts.enforcePolicy } : {})
          }
        : undefined
    const cleanOpts = safeOpts && Object.keys(safeOpts).length > 0 ? safeOpts : undefined
    const { controller, release } = trackExport(pid)
    try {
      const result = await api().exportGraph(
        pid,
        format,
        scope,
        dir,
        safeLang,
        cleanOpts,
        controller.signal
      )
      if (controller.signal.aborted) {
        return { files: [], truncated: false }
      }
      // HTML mở được khi không có mạng (0 CDN / 0 @import): nhúng nội bộ thư viện vào tệp HTML/SVG.
      if (format === 'html' || format === 'handout' || format === 'callflow_html' || format === 'tree_html' || format === 'static_site' || format === 'svg' || format === 'svg_deterministic') {
        try {
          if (controller.signal.aborted) {
            return { files: [], truncated: false }
          }
          // Chỉ sửa tệp nằm trong thư mục xuất đã chọn, không tin danh sách engine trả về.
          const htmlFiles = await collectHtmlFiles(result.files.filter((file) => isWithin(dir, file)))
          const svgFiles = result.files.filter((file) => isWithin(dir, file) && file.toLowerCase().endsWith('.svg'))
          const targets = [...new Set([...htmlFiles, ...svgFiles])]
          if (controller.signal.aborted) {
            return { files: [], truncated: false }
          }
          if (targets.length > 0) {
            await bundleSelfContainedOfflineExport(targets, graphPagesLibsDir(), { signal: controller.signal })
          }
        } catch (error) {
          console.warn('[export] không chép được thư viện offline', error)
        }
      }
      return result
    } catch (error) {
      if (controller.signal.aborted) {
        return { files: [], truncated: false }
      }
      throw error
    } finally {
      release()
    }
  })
  registerExportQualityGateIpc(ctx, async (pid, rawInput: QualityGateInput) => {
    if (
      Array.isArray(rawInput.nodes) ||
      Array.isArray(rawInput.edges) ||
      Array.isArray(rawInput.boxes) ||
      typeof rawInput.rawContent === 'string'
    ) {
      const manifest = buildOfflineExportManifest(rawInput)
      return { review: manifest.quality_gate, manifest }
    }
    const clean = sanitizeQualityRequestOpts(rawInput)
    const engine = api()
    const preview = await engine.previewOfflineExport(pid, {
      scope: clean.scope,
      lang: clean.lang,
      ...(clean.formats ? { formats: clean.formats } : {}),
      ...(clean.density ? { density: clean.density } : {}),
      ...(clean.direction ? { direction: clean.direction } : {}),
      ...(clean.fontSize !== undefined ? { fontSize: clean.fontSize } : {}),
      ...(clean.labelLimit !== undefined ? { labelLimit: clean.labelLimit } : {}),
      ...(clean.targetWidth !== undefined ? { targetWidth: clean.targetWidth } : {}),
      ...(clean.targetHeight !== undefined ? { targetHeight: clean.targetHeight } : {}),
      ...(clean.includeNotes !== undefined ? { includeNotes: clean.includeNotes } : {}),
      ...(clean.requireEvidence !== undefined ? { requireEvidence: clean.requireEvidence } : {})
    })
    if (
      clean.measureGeometry === false ||
      clean.expectedRevision !== undefined ||
      clean.svgText !== undefined
    ) {
      const review = await engine.reviewDiagramExport(pid, {
        scope: clean.scope,
        lang: clean.lang,
        ...(clean.density ? { density: clean.density } : {}),
        ...(clean.direction ? { direction: clean.direction } : {}),
        ...(clean.fontSize !== undefined ? { fontSize: clean.fontSize } : {}),
        ...(clean.labelLimit !== undefined ? { labelLimit: clean.labelLimit } : {}),
        ...(clean.targetWidth !== undefined ? { targetWidth: clean.targetWidth } : {}),
        ...(clean.targetHeight !== undefined ? { targetHeight: clean.targetHeight } : {}),
        ...(clean.measureGeometry !== undefined ? { measureGeometry: clean.measureGeometry } : {}),
        ...(clean.includeNotes !== undefined ? { includeNotes: clean.includeNotes } : {}),
        ...(clean.expectedRevision !== undefined ? { expectedRevision: clean.expectedRevision } : {}),
        ...(clean.svgText !== undefined ? { svgText: clean.svgText } : {}),
        ...(clean.requireEvidence !== undefined ? { requireEvidence: clean.requireEvidence } : {})
      })
      return { review, manifest: { ...preview.manifest, quality_gate: review } }
    }
    return { review: preview.manifest.quality_gate, manifest: preview.manifest }
  })
  on('export:offline', async (pid: string, rawReq?: unknown) => {
    await rootOf(pid)
    const rec = rawReq && typeof rawReq === 'object' && !Array.isArray(rawReq) ? (rawReq as Record<string, unknown>) : {}
    const clean = sanitizeQualityRequestOpts(rec)
    const formats = sanitizeOfflineFormats(rec.formats)
    const containedDir = resolveOfflineExportTargetDir({
      requestedOutDir: rec.outDir,
      savedDir: savedExportDir(pid)
    })
    const { controller, release } = trackExport(pid)
    try {
      const result = await api().runOfflineExport(
        pid,
        {
          formats,
          outDir: containedDir,
          scope: clean.scope,
          lang: clean.lang,
          ...(clean.includeNotes !== undefined ? { includeNotes: clean.includeNotes } : {}),
          ...(typeof rec.overwrite === 'boolean' ? { overwrite: rec.overwrite } : {}),
          ...(typeof rec.allowQualityOverride === 'boolean' ? { allowQualityOverride: rec.allowQualityOverride } : {}),
          ...(clean.expectedRevision !== undefined ? { expectedRevision: clean.expectedRevision } : {}),
          ...(clean.density ? { density: clean.density } : {}),
          ...(clean.direction ? { direction: clean.direction } : {}),
          ...(clean.fontSize !== undefined ? { fontSize: clean.fontSize } : {}),
          ...(clean.labelLimit !== undefined ? { labelLimit: clean.labelLimit } : {}),
          ...(clean.targetWidth !== undefined ? { targetWidth: clean.targetWidth } : {}),
          ...(clean.targetHeight !== undefined ? { targetHeight: clean.targetHeight } : {}),
          ...(clean.requireEvidence !== undefined ? { requireEvidence: clean.requireEvidence } : {}),
          ...(typeof rec.cancelled === 'boolean' ? { cancelled: rec.cancelled } : {})
        },
        controller.signal
      )
      if (controller.signal.aborted) {
        return {
          ...result,
          results: result.results.map((entry) => ({ ...entry, output_paths: [], bytes: 0 })),
          cancelled: true,
          destination_preserved: true
        }
      }
      const offlineAssetOutputs = result.results
        .filter((entry) => entry.format === 'html' || entry.format === 'handout' || entry.format === 'svg')
        .flatMap((entry) => entry.output_paths)
        .filter((filePath) => isWithin(containedDir, filePath))
      if (offlineAssetOutputs.length > 0 && !controller.signal.aborted) {
        try {
          const htmlFiles = await collectHtmlFiles(offlineAssetOutputs)
          const svgFiles = offlineAssetOutputs.filter((filePath) => filePath.toLowerCase().endsWith('.svg'))
          const targets = [...new Set([...htmlFiles, ...svgFiles])]
          if (!controller.signal.aborted && targets.length > 0) {
            await bundleSelfContainedOfflineExport(targets, graphPagesLibsDir(), { signal: controller.signal })
          }
        } catch (error) {
          console.warn('[export] không nhúng được thư viện tự chứa cho gói ngoại tuyến', error)
        }
      }
      return result
    } catch (error) {
      if (controller.signal.aborted) {
        return {
          manifest: {
            revision: clean.expectedRevision ?? null,
            scope: clean.scope.kind,
            ...(clean.scope.kind !== 'all' ? { scope_value: clean.scope.value } : {}),
            included_node_ids: [],
            included_edge_count: 0,
            excluded_node_count: 0,
            included_annotation_ids: [],
            private_marker_count: 0,
            external_network_requests: 0 as const,
            quality_gate: {
              revision: clean.expectedRevision ?? null,
              measured_geometry: false,
              fail_closed_blocked: false,
              issues: [],
              stats: {
                source_match_pct: 100,
                simplified_edges: 0,
                hidden_nodes: 0,
                overlapping_labels: 0,
                clipped_labels: 0,
                private_marker_count: 0
              },
              fix_suggestions: []
            }
          },
          results: formats.map((format) => ({ format, output_paths: [], bytes: 0, error: 'Đã huỷ xuất' })),
          cancelled: true,
          destination_preserved: true
        }
      }
      throw error
    } finally {
      release()
    }
  })
  on('export:cancel', async (pid: string) => {
    await rootOf(pid)
    return abortActiveExports(pid)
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
      defaultPath: join(validExportDir(savedExportDir(pid)) ?? safeDownloadsDir(), name),
      filters: [{ name: 'PNG', extensions: ['png'] }]
    })
    if (r.canceled || !r.filePath) return null
    const existing = await lstat(r.filePath).catch(() => null)
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new FsError('outside_project', `Đường dẫn tệp PNG không an toàn: ${r.filePath}`)
    }
    const dir = dirname(r.filePath)
    await mkdir(dir, { recursive: true })
    const tmpFile = join(dir, `.${basename(r.filePath)}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      await writeFile(tmpFile, png)
      await rename(tmpFile, r.filePath)
    } finally {
      await unlink(tmpFile).catch(() => {})
    }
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
