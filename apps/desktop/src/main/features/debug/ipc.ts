import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { DebugBreakpoints } from '@nexgraph/contracts/api'
import type {
  RuntimeAdapterCapability,
  RuntimeDiffStatus,
  RuntimeSignalType,
  RuntimeStaticDiffResult,
  RuntimeTraceDeleteResult,
  RuntimeTraceFormat,
  RuntimeTraceImportPreview,
  RuntimeTraceImportRequest,
  RuntimeTraceImportResult,
  RuntimeTraceObservation,
  RuntimeTraceRun,
  TracebackInvestigationResult
} from '@nexgraph/contracts/m3-analysis'
import type { WebContents } from 'electron'
import { app, dialog } from 'electron'
import { EngineApiError } from '../../platform/engine/api'
import type { EngineHandle } from '../../platform/engine/launcher'
import { type IpcContext, ownerIdOf, sendOwned } from '../../platform/ipc-context'
import { FsError, isProtectedRel, resolveAbsoluteInside, resolveInside } from '../../platform/project-fs'
import { adapterInstalled, type DebugKind, installAdapter } from './adapters'
import { attachSpec, type DebugSpec, ensureConfigFile, listConfigs, resolveConfig } from './launch-config'
import { DebugManager } from './manager'

/** Mỗi cửa sổ giữ một DebugManager độc lập theo `webContents.id`, không đè phiên gỡ lỗi của cửa sổ khác. */
const debugManagers = new Map<number, DebugManager>()
const stoppingDebuggers = new Set<Promise<void>>()
const DEBUG_STOP_TIMEOUT_MS = 3_500

export const MAX_RUNTIME_TRACE_BYTES = 32 * 1024 * 1024
export const MAX_RUNTIME_TRACE_DEPTH = 64
export const MAX_TRACEBACK_BYTES = 512 * 1024

const VALID_TRACE_FORMATS = new Set<RuntimeTraceFormat>([
  'nexgraph_json',
  'coverage_py',
  'istanbul',
  'v8',
  'cpu_profile',
  'pprof',
  'har',
  'otlp'
])

const VALID_DIFF_STATUSES = new Set<RuntimeDiffStatus>([
  'matched',
  'runtime_only',
  'static_unobserved',
  'stale_revision',
  'coverage_only'
])

const SECRET_KEY_MARKERS = [
  'token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'apikey',
  'api_key',
  'api-key',
  'authorization',
  'cookie',
  'credential',
  'private_key',
  'privatekey',
  'access_key',
  'accesskey',
  'bearer'
]

const trackStop = (manager: DebugManager): Promise<void> => {
  const pending = manager.stop().catch(() => {}).finally(() => {
    stoppingDebuggers.delete(pending)
  })
  stoppingDebuggers.add(pending)
  return pending
}

/** Dừng phiên gỡ lỗi của MỘT cửa sổ khi reload/crash/đóng cửa sổ. */
export const stopDebuggerOwnedBy = (owner: WebContents): void => {
  const key = ownerIdOf(owner)
  const manager = debugManagers.get(key)
  debugManagers.delete(key)
  if (manager) void trackStop(manager)
}

/** Dừng mọi phiên gỡ lỗi khi thoát app (kể cả phiên đang dừng dở từ lúc đóng cửa sổ), giới hạn thời gian chờ. */
export const stopDebugger = async (timeoutMs = DEBUG_STOP_TIMEOUT_MS): Promise<void> => {
  const active = [...debugManagers.values()]
  debugManagers.clear()
  for (const manager of active) void trackStop(manager)
  if (stoppingDebuggers.size === 0) return
  let timer: NodeJS.Timeout | null = null
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
    timer.unref?.()
  })
  try {
    await Promise.race([
      Promise.allSettled([...stoppingDebuggers]),
      timedOut
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function assertDebugProjectId(pid: unknown): string {
  if (
    typeof pid !== 'string' ||
    !pid.trim() ||
    pid.length > 128 ||
    pid.includes('/') ||
    pid.includes('\\') ||
    pid.includes('..') ||
    pid.includes('\0')
  ) {
    throw new FsError('bad_param', 'Mã dự án không hợp lệ')
  }
  return pid
}

export function assertRunId(runId: unknown): string {
  if (
    typeof runId !== 'string' ||
    !runId.trim() ||
    runId.trim().length > 128 ||
    runId.includes('\0') ||
    runId.includes('/') ||
    runId.includes('\\') ||
    runId.includes('..')
  ) {
    throw new FsError('bad_param', 'Mã run_id không hợp lệ (1–128 ký tự)')
  }
  return runId.trim()
}

function isSecretKey(key: string): boolean {
  const lowered = key.trim().toLowerCase()
  return SECRET_KEY_MARKERS.some((marker) => lowered.includes(marker))
}

function readTraceFileBytesSafely(root: string, relPath: string): Buffer {
  const abs = resolveInside(root, relPath)
  const st = lstatSync(abs, { bigint: true })
  if (st.isSymbolicLink()) {
    throw new FsError('protected_path', 'Từ chối tệp runtime trace là symlink')
  }
  if (!st.isFile()) {
    throw new FsError('file_not_found', 'Tệp runtime trace không tồn tại')
  }
  if (st.size > BigInt(MAX_RUNTIME_TRACE_BYTES)) {
    throw new FsError('too_large', 'Tệp runtime trace vượt quá giới hạn 32 MiB')
  }
  const fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const fdStat = fstatSync(fd, { bigint: true })
    if (fdStat.dev !== st.dev || fdStat.ino !== st.ino || fdStat.size !== st.size) {
      throw new FsError('conflict', 'Tệp runtime trace đã thay đổi trong lúc đọc')
    }
    const size = Number(st.size)
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const n = readSync(fd, buffer, offset, size - offset, null)
      if (n === 0) break
      offset += n
    }
    return buffer.subarray(0, offset)
  } finally {
    closeSync(fd)
  }
}

function decodeTraceUtf8(slice: Buffer): string {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(slice)
  } catch {
    throw new FsError('not_text', 'Tệp runtime trace không phải UTF-8 hợp lệ')
  }
  if (text.includes('\0')) {
    throw new FsError('not_text', 'Tệp runtime trace chứa ký tự null không hợp lệ')
  }
  return text
}

function detectBinaryTraceFormat(
  relPath: string,
  bytes: Buffer,
  explicit?: RuntimeTraceFormat
): RuntimeTraceFormat | null {
  const lower = relPath.toLowerCase()
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
  const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
  if (explicit === 'pprof') {
    if (isGzip || lower.endsWith('.pb') || lower.endsWith('.pb.gz') || lower.endsWith('.gz')) return 'pprof'
    const trimmed = bytes.subarray(0, Math.min(bytes.length, 64)).toString('utf8').trimStart()
    if (!trimmed.startsWith('{')) return 'pprof'
  }
  if (lower.endsWith('.pb') || lower.endsWith('.pb.gz') || lower.endsWith('.gz') || isGzip) {
    return explicit ?? 'pprof'
  }
  if (isZip || lower.endsWith('.zip')) {
    return explicit ?? null
  }
  return null
}

/**
 * Kiểm tra độ sâu JSON, cấm `NaN`/`Infinity` và che đệ quy các trường nhạy cảm.
 * Dùng ngăn xếp lặp để tránh tràn call stack khi payload lồng sâu.
 */
export function sanitizeTraceJsonPayload(rawText: string): {
  sanitized: Record<string, unknown>
  redactedSecretCount: number
} {
  if (/\b(?:NaN|Infinity|-Infinity)\b/.test(rawText)) {
    // Kiểm tra lại sau JSON.parse; JSON.parse chuẩn đã từ chối NaN/Infinity nhưng kiểm phòng thủ thêm.
    try {
      JSON.parse(rawText)
    } catch {
      throw new FsError('bad_param', 'Dữ liệu runtime trace không phải JSON hợp lệ hoặc chứa NaN/Infinity')
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new FsError('bad_param', 'Tệp runtime trace không phải JSON hợp lệ')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FsError('bad_param', 'Dữ liệu runtime trace phải là JSON object')
  }

  let redactedSecretCount = 0
  const cloneAndSanitize = (rootVal: Record<string, unknown>): Record<string, unknown> => {
    const outRoot: Record<string, unknown> = {}
    const stack: Array<{ src: unknown; dst: Record<string, unknown> | unknown[]; depth: number }> = [
      { src: rootVal, dst: outRoot, depth: 1 }
    ]
    while (stack.length > 0) {
      const current = stack.pop()
      if (!current) continue
      if (current.depth > MAX_RUNTIME_TRACE_DEPTH) {
        throw new FsError('bad_param', `Dữ liệu runtime trace lồng quá ${MAX_RUNTIME_TRACE_DEPTH} cấp`)
      }
      if (Array.isArray(current.src)) {
        const dstArr = current.dst as unknown[]
        for (let i = 0; i < current.src.length; i++) {
          const item = current.src[i]
          if (typeof item === 'number' && !Number.isFinite(item)) {
            throw new FsError('bad_param', 'Dữ liệu runtime trace chứa số không hợp lệ (NaN/Infinity)')
          }
          if (item && typeof item === 'object') {
            if (current.depth + 1 > MAX_RUNTIME_TRACE_DEPTH) {
              throw new FsError('bad_param', `Dữ liệu runtime trace lồng quá ${MAX_RUNTIME_TRACE_DEPTH} cấp`)
            }
            const nextDst = Array.isArray(item) ? [] : {}
            dstArr[i] = nextDst
            stack.push({ src: item, dst: nextDst, depth: current.depth + 1 })
          } else {
            dstArr[i] = item
          }
        }
      } else if (current.src && typeof current.src === 'object') {
        const srcObj = current.src as Record<string, unknown>
        const dstObj = current.dst as Record<string, unknown>
        for (const [k, v] of Object.entries(srcObj)) {
          if (isSecretKey(k)) {
            redactedSecretCount += 1
            continue
          }
          if (typeof v === 'number' && !Number.isFinite(v)) {
            throw new FsError('bad_param', 'Dữ liệu runtime trace chứa số không hợp lệ (NaN/Infinity)')
          }
          if (v && typeof v === 'object') {
            if (current.depth + 1 > MAX_RUNTIME_TRACE_DEPTH) {
              throw new FsError('bad_param', `Dữ liệu runtime trace lồng quá ${MAX_RUNTIME_TRACE_DEPTH} cấp`)
            }
            const nextDst = Array.isArray(v) ? [] : {}
            dstObj[k] = nextDst
            stack.push({ src: v, dst: nextDst, depth: current.depth + 1 })
          } else {
            dstObj[k] = v
          }
        }
      }
    }
    return outRoot
  }

  return {
    sanitized: cloneAndSanitize(parsed as Record<string, unknown>),
    redactedSecretCount
  }
}

export function detectTraceFormat(payload: Record<string, unknown>, explicit?: RuntimeTraceFormat): RuntimeTraceFormat {
  if (explicit && VALID_TRACE_FORMATS.has(explicit)) return explicit
  if (Array.isArray(payload.calls) || Array.isArray(payload.tests)) return 'nexgraph_json'
  if (payload.files && typeof payload.files === 'object' && !Array.isArray(payload.files)) return 'coverage_py'
  if (Array.isArray(payload.nodes) && Array.isArray(payload.samples)) return 'cpu_profile'
  if (Array.isArray(payload.result)) return 'v8'
  const logObj = payload.log && typeof payload.log === 'object' ? (payload.log as Record<string, unknown>) : null
  if (logObj && Array.isArray(logObj.entries)) return 'har'
  if (Array.isArray(payload.resourceSpans)) return 'otlp'
  for (const val of Object.values(payload)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>
      if ('statementMap' in rec || 'fnMap' in rec || 's' in rec) return 'istanbul'
    }
  }
  return 'nexgraph_json'
}

export function signalTypeForFormat(format: RuntimeTraceFormat): RuntimeSignalType {
  switch (format) {
    case 'coverage_py':
    case 'istanbul':
      return 'line_coverage'
    case 'cpu_profile':
    case 'pprof':
      return 'cpu_sample'
    case 'har':
      return 'http_request'
    case 'otlp':
      return 'span'
    default:
      return 'call_count'
  }
}

export interface TracePreviewSummary extends RuntimeTraceImportPreview {
  redacted_secret_count: number
  commit_mismatch: boolean
  current_head_sha: string | null
}

export function buildLocalTracePreview(
  payload: Record<string, unknown>,
  sourceFingerprint: string,
  opts: { format?: RuntimeTraceFormat; redactedSecretCount?: number; currentHeadSha?: string | null; runId?: string } = {}
): TracePreviewSummary {
  const format = detectTraceFormat(payload, opts.format)
  const signalType = signalTypeForFormat(format)
  const rawSha = typeof payload.commit_sha === 'string' && payload.commit_sha.trim() ? payload.commit_sha.trim() : null
  const currentHeadSha = opts.currentHeadSha?.trim() || null
  const commitMismatch = Boolean(rawSha && currentHeadSha && rawSha !== currentHeadSha)
  const skippedItems: Array<{ reason: string; detail?: string | null }> = []
  const redactedSecretCount = opts.redactedSecretCount ?? 0
  if (redactedSecretCount > 0) {
    skippedItems.push({
      reason: 'secret_redacted',
      detail: `Đã che ${redactedSecretCount} trường nhạy cảm`
    })
  }

  const samples: RuntimeTraceObservation[] = []
  let observationCount = 0
  const runId = opts.runId?.trim() || 'preview'

  if (format === 'nexgraph_json') {
    const calls = Array.isArray(payload.calls) ? payload.calls : []
    for (const item of calls) {
      if (!item || typeof item !== 'object') continue
      const c = item as Record<string, unknown>
      const count = typeof c.count === 'number' && Number.isFinite(c.count) && c.count > 0 ? c.count : 1
      observationCount += count
      if (samples.length < 10) {
        samples.push({
          run_id: runId,
          source_node_id: typeof c.caller === 'string' ? c.caller : null,
          target_node_id: typeof c.callee === 'string' ? c.callee : null,
          file: typeof c.file === 'string' ? c.file : null,
          line: typeof c.line === 'number' && Number.isInteger(c.line) ? c.line : null,
          col: typeof c.col === 'number' && Number.isInteger(c.col) ? c.col : null,
          signal_type: 'call_count',
          unit: 'calls',
          count
        })
      }
    }
    const tests = Array.isArray(payload.tests) ? payload.tests : []
    for (const item of tests) {
      if (!item || typeof item !== 'object') continue
      const t = item as Record<string, unknown>
      const covLines = t.covered_lines && typeof t.covered_lines === 'object' ? (t.covered_lines as Record<string, unknown>) : {}
      for (const [file, lines] of Object.entries(covLines)) {
        if (isProtectedRel(file)) {
          skippedItems.push({ reason: 'protected_path', detail: file })
          continue
        }
        if (Array.isArray(lines)) {
          observationCount += lines.length
        }
      }
    }
  } else if (format === 'coverage_py') {
    const files = payload.files && typeof payload.files === 'object' ? (payload.files as Record<string, unknown>) : {}
    for (const [file, fdata] of Object.entries(files)) {
      if (isProtectedRel(file)) {
        skippedItems.push({ reason: 'protected_path', detail: file })
        continue
      }
      if (!fdata || typeof fdata !== 'object') continue
      const rec = fdata as Record<string, unknown>
      const executed = Array.isArray(rec.executed_lines) ? rec.executed_lines : []
      observationCount += executed.length
      if (samples.length < 10 && executed.length > 0) {
        samples.push({
          run_id: runId,
          source_node_id: null,
          target_node_id: null,
          file,
          line: typeof executed[0] === 'number' ? executed[0] : null,
          col: null,
          signal_type: 'line_coverage',
          unit: 'lines',
          count: executed.length
        })
      }
    }
  } else if (format === 'istanbul') {
    for (const [file, fdata] of Object.entries(payload)) {
      if (isProtectedRel(file)) {
        skippedItems.push({ reason: 'protected_path', detail: file })
        continue
      }
      if (!fdata || typeof fdata !== 'object') continue
      const rec = fdata as Record<string, unknown>
      const statements = rec.s && typeof rec.s === 'object' ? Object.values(rec.s as Record<string, unknown>) : []
      const hitCount = statements.filter((v) => typeof v === 'number' && v > 0).length
      observationCount += hitCount
      if (samples.length < 10 && hitCount > 0) {
        samples.push({
          run_id: runId,
          source_node_id: null,
          target_node_id: null,
          file,
          line: null,
          col: null,
          signal_type: 'line_coverage',
          unit: 'statements',
          count: hitCount
        })
      }
    }
  } else if (format === 'cpu_profile') {
    const samplesArr = Array.isArray(payload.samples) ? payload.samples : []
    observationCount = samplesArr.length
  } else if (format === 'har') {
    const logObj = payload.log && typeof payload.log === 'object' ? (payload.log as Record<string, unknown>) : null
    const entries = logObj && Array.isArray(logObj.entries) ? logObj.entries : []
    observationCount = entries.length
  } else if (format === 'otlp') {
    const spans = Array.isArray(payload.resourceSpans) ? payload.resourceSpans : []
    observationCount = spans.length
  } else if (format === 'v8') {
    const results = Array.isArray(payload.result) ? payload.result : []
    observationCount = results.length
  }

  return {
    format,
    signal_type: signalType,
    source_fingerprint: sourceFingerprint,
    commit_sha: rawSha,
    observation_count: observationCount,
    matched_nodes: samples.filter((s) => s.source_node_id || s.target_node_id).length,
    skipped_items: skippedItems,
    sample_observations: samples,
    redacted_secret_count: redactedSecretCount,
    commit_mismatch: commitMismatch,
    current_head_sha: currentHeadSha
  }
}

async function requestEngineJson<T>(
  handle: EngineHandle,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  timeoutMs = 20_000
): Promise<T> {
  const res = await fetch(`${handle.baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${handle.token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  }).catch((error: unknown) => {
    const isTimeoutOrAbort =
      (error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)) &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')
    if (isTimeoutOrAbort) {
      throw new EngineApiError(504, 'engine_timeout', 'Engine không phản hồi kịp. Hãy thử lại.')
    }
    if (error instanceof TypeError) {
      throw new EngineApiError(503, 'engine_unavailable', 'Không kết nối được engine.')
    }
    throw error
  })
  if (!res.ok) {
    let code = 'http_error'
    let message = `Engine trả về ${res.status} cho ${path}`
    try {
      const parsed = (await res.json()) as { error?: { code?: string; message?: string } }
      code = parsed.error?.code ?? code
      message = parsed.error?.message ?? message
    } catch {
      /* Thân phản hồi không phải JSON */
    }
    throw new EngineApiError(res.status, code, message)
  }
  return (await res.json()) as T
}

export function normalizeRuntimeDiffResult(raw: RuntimeStaticDiffResult): RuntimeStaticDiffResult {
  const counts: Record<RuntimeDiffStatus, number> = {
    matched: raw.counts?.matched ?? 0,
    runtime_only: raw.counts?.runtime_only ?? 0,
    static_unobserved: raw.counts?.static_unobserved ?? 0,
    stale_revision: raw.counts?.stale_revision ?? 0,
    coverage_only: raw.counts?.coverage_only ?? 0
  }
  const adapters: RuntimeAdapterCapability[] = (raw.adapters ?? []).map((a) => ({
    ...a,
    error_kind: a.error_kind === 'unrecognized' || a.error_kind === 'truncated' ? a.error_kind : null
  }))
  return {
    run_ids: Array.isArray(raw.run_ids) ? raw.run_ids : [],
    graph_revision: raw.graph_revision ?? null,
    items: Array.isArray(raw.items) ? raw.items : [],
    counts,
    adapters
  }
}

export interface RuntimeTraceAndTracebackService {
  pickTraceFile(pid: string): Promise<{ path: string; sizeBytes: number } | null>
  previewRuntimeTrace(
    pid: string,
    opts: { filePath: string; format?: RuntimeTraceFormat; headCommitSha?: string | null; runId?: string }
  ): Promise<TracePreviewSummary>
  importRuntimeTrace(pid: string, req: RuntimeTraceImportRequest): Promise<RuntimeTraceImportResult>
  listRuntimeTraceRuns(pid: string): Promise<RuntimeTraceRun[]>
  deleteRuntimeTraceRun(pid: string, runId: string): Promise<RuntimeTraceDeleteResult>
  getRuntimeStaticDiff(
    pid: string,
    opts?: { runIds?: string[]; status?: RuntimeDiffStatus; flowId?: number }
  ): Promise<RuntimeStaticDiffResult>
  investigateTraceback(
    pid: string,
    opts: { rawTraceback: string; selectedCandidates?: Record<number, string> }
  ): Promise<TracebackInvestigationResult>
}

export function createRuntimeTraceAndTracebackService(
  deps: Pick<IpcContext, 'handle' | 'rootOf' | 'getWindow'>
): RuntimeTraceAndTracebackService {
  return {
    async pickTraceFile(pid) {
      const projectId = assertDebugProjectId(pid)
      const root = await deps.rootOf(projectId)
      const win = deps.getWindow()
      const dialogOpts = {
        properties: ['openFile' as const],
        title: 'Chọn tệp vết chạy runtime',
        defaultPath: root,
        filters: [
          { name: 'Vết chạy & Coverage', extensions: ['json', 'cpuprofile', 'har', 'pb', 'gz'] },
          { name: 'Tất cả tệp', extensions: ['*'] }
        ]
      }
      const picked = win
        ? await dialog.showOpenDialog(win, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts)
      if (picked.canceled || !picked.filePaths[0]) return null
      const abs = resolveAbsoluteInside(root, picked.filePaths[0])
      const st = lstatSync(abs, { bigint: true })
      if (st.isSymbolicLink()) {
        throw new FsError('protected_path', 'Từ chối tệp runtime trace là symlink')
      }
      if (!st.isFile()) {
        throw new FsError('file_not_found', 'Đường dẫn được chọn không phải tệp hợp lệ')
      }
      if (st.size > BigInt(MAX_RUNTIME_TRACE_BYTES)) {
        throw new FsError('too_large', 'Tệp runtime trace vượt quá giới hạn 32 MiB')
      }
      const rel = relative(realpathSync.native(root), abs).split(sep).join('/')
      return { path: rel, sizeBytes: Number(st.size) }
    },

    async previewRuntimeTrace(pid, opts) {
      const projectId = assertDebugProjectId(pid)
      if (!opts || typeof opts !== 'object' || typeof opts.filePath !== 'string' || !opts.filePath.trim()) {
        throw new FsError('bad_param', 'Thiếu đường dẫn tệp vết chạy')
      }
      if (opts.format !== undefined && !VALID_TRACE_FORMATS.has(opts.format)) {
        throw new FsError('bad_param', 'Định dạng vết chạy không hợp lệ')
      }
      const root = await deps.rootOf(projectId)
      const relPath = opts.filePath.trim()
      const bytes = readTraceFileBytesSafely(root, relPath)
      const fingerprint = createHash('sha256').update(bytes).digest('hex')
      const binaryFormat = detectBinaryTraceFormat(relPath, bytes, opts.format)
      const localPreview: TracePreviewSummary = binaryFormat
        ? {
            format: binaryFormat,
            signal_type: signalTypeForFormat(binaryFormat),
            source_fingerprint: fingerprint,
            commit_sha: null,
            observation_count: 0,
            matched_nodes: 0,
            skipped_items: [],
            sample_observations: [],
            redacted_secret_count: 0,
            commit_mismatch: false,
            current_head_sha: opts.headCommitSha?.trim() || null
          }
        : (() => {
            const text = decodeTraceUtf8(bytes)
            const { sanitized, redactedSecretCount } = sanitizeTraceJsonPayload(text)
            return buildLocalTracePreview(sanitized, fingerprint, {
              format: opts.format,
              redactedSecretCount,
              currentHeadSha: opts.headCommitSha ?? null,
              runId: opts.runId
            })
          })()

      try {
        const remote = await requestEngineJson<Partial<TracePreviewSummary>>(
          deps.handle(),
          'POST',
          `/v1/projects/${encodeURIComponent(projectId)}/flows/runtime-trace/preview`,
          {
            file_path: relPath,
            ...(opts.format ? { format: opts.format } : {}),
            ...(opts.runId ? { run_id: opts.runId } : {})
          },
          10_000
        )
        return {
          ...localPreview,
          ...(typeof remote.observation_count === 'number' && binaryFormat ? { observation_count: remote.observation_count } : {}),
          ...(typeof remote.matched_nodes === 'number' ? { matched_nodes: remote.matched_nodes } : {}),
          ...(Array.isArray(remote.sample_observations) && remote.sample_observations.length > 0
            ? { sample_observations: remote.sample_observations }
            : {}),
          ...(Array.isArray(remote.skipped_items) && remote.skipped_items.length > 0
            ? {
                skipped_items: [
                  ...localPreview.skipped_items,
                  ...remote.skipped_items.filter((item) => item.reason !== 'secret_redacted')
                ]
              }
            : {})
        }
      } catch (err) {
        if (err instanceof EngineApiError && (err.status === 404 || err.status === 405 || err.code === 'engine_unavailable')) {
          return localPreview
        }
        throw err
      }
    },

    async importRuntimeTrace(pid, req) {
      const projectId = assertDebugProjectId(pid)
      if (!req || typeof req !== 'object' || Array.isArray(req)) {
        throw new FsError('bad_param', 'Thiếu yêu cầu nạp vết chạy')
      }
      if (req.opt_in !== true) {
        throw new EngineApiError(400, 'opt_in_required', 'Cần xác nhận opt-in tường minh trước khi nạp vết chạy.')
      }
      const runId = assertRunId(req.run_id)
      if (typeof req.file_path !== 'string' || !req.file_path.trim()) {
        throw new FsError('bad_param', 'Thiếu đường dẫn tệp vết chạy')
      }
      if (req.format !== undefined && !VALID_TRACE_FORMATS.has(req.format)) {
        throw new FsError('bad_param', 'Định dạng vết chạy không hợp lệ')
      }
      const root = await deps.rootOf(projectId)
      const relPath = req.file_path.trim()
      const bytes = readTraceFileBytesSafely(root, relPath)
      const binaryFormat = detectBinaryTraceFormat(relPath, bytes, req.format)
      if (!binaryFormat) {
        const text = decodeTraceUtf8(bytes)
        sanitizeTraceJsonPayload(text)
      }

      return requestEngineJson<RuntimeTraceImportResult>(
        deps.handle(),
        'POST',
        `/v1/projects/${encodeURIComponent(projectId)}/flows/runtime-trace/import`,
        {
          run_id: runId,
          file_path: relPath,
          opt_in: true,
          ...(req.format ? { format: req.format } : {}),
          ...(req.replace_run !== undefined ? { replace_run: Boolean(req.replace_run) } : {})
        },
        30_000
      )
    },

    async listRuntimeTraceRuns(pid) {
      const projectId = assertDebugProjectId(pid)
      const res = await requestEngineJson<{ runs?: RuntimeTraceRun[] } | RuntimeTraceRun[]>(
        deps.handle(),
        'GET',
        `/v1/projects/${encodeURIComponent(projectId)}/flows/runtime-trace/runs`
      )
      return Array.isArray(res) ? res : (res.runs ?? [])
    },

    async deleteRuntimeTraceRun(pid, runId) {
      const projectId = assertDebugProjectId(pid)
      const safeRunId = assertRunId(runId)
      return requestEngineJson<RuntimeTraceDeleteResult>(
        deps.handle(),
        'DELETE',
        `/v1/projects/${encodeURIComponent(projectId)}/flows/runtime-trace/runs/${encodeURIComponent(safeRunId)}`
      )
    },

    async getRuntimeStaticDiff(pid, opts = {}) {
      const projectId = assertDebugProjectId(pid)
      const params = new URLSearchParams()
      if (opts.runIds?.length) {
        for (const id of opts.runIds) params.append('run_id', assertRunId(id))
      }
      if (opts.status) {
        if (!VALID_DIFF_STATUSES.has(opts.status)) {
          throw new FsError('bad_param', 'Trạng thái diff vết chạy không hợp lệ')
        }
        params.set('status', opts.status)
      }
      if (opts.flowId !== undefined) {
        if (!Number.isSafeInteger(opts.flowId) || opts.flowId < 1) {
          throw new FsError('bad_param', 'Mã luồng không hợp lệ')
        }
        params.set('flow_id', String(opts.flowId))
      }
      const qs = params.toString()
      const raw = await requestEngineJson<RuntimeStaticDiffResult>(
        deps.handle(),
        'GET',
        `/v1/projects/${encodeURIComponent(projectId)}/flows/runtime-diff${qs ? `?${qs}` : ''}`,
        undefined,
        25_000
      )
      return normalizeRuntimeDiffResult(raw)
    },

    async investigateTraceback(pid, opts) {
      const projectId = assertDebugProjectId(pid)
      if (!opts || typeof opts !== 'object' || typeof opts.rawTraceback !== 'string' || !opts.rawTraceback.trim()) {
        throw new FsError('bad_param', 'Thiếu nội dung traceback cần điều tra')
      }
      if (opts.rawTraceback.includes('\0') || Buffer.byteLength(opts.rawTraceback, 'utf8') > MAX_TRACEBACK_BYTES) {
        throw new FsError('bad_param', 'Nội dung traceback không hợp lệ hoặc vượt quá 512 KiB')
      }
      const root = await deps.rootOf(projectId)
      const safeSelections: Record<number, string> = {}
      if (opts.selectedCandidates && typeof opts.selectedCandidates === 'object') {
        for (const [idxStr, filePath] of Object.entries(opts.selectedCandidates)) {
          const idx = Number(idxStr)
          if (!Number.isSafeInteger(idx) || idx < 0 || typeof filePath !== 'string' || !filePath.trim()) {
            throw new FsError('bad_param', 'Lựa chọn frame traceback không hợp lệ')
          }
          resolveInside(root, filePath.trim())
          safeSelections[idx] = filePath.trim()
        }
      }

      const raw = await requestEngineJson<TracebackInvestigationResult>(
        deps.handle(),
        'POST',
        `/v1/projects/${encodeURIComponent(projectId)}/diagnostics/traceback`,
        {
          raw_traceback: opts.rawTraceback,
          ...(Object.keys(safeSelections).length > 0 ? { selected_candidates: safeSelections } : {})
        },
        20_000
      )
      return {
        ...raw,
        frames: (raw.frames ?? []).map((frame) => {
          if (!frame.in_project) {
            return {
              ...frame,
              rel_path: null,
              candidates: [],
              selected_candidate: null
            }
          }
          return frame
        })
      }
    }
  }
}

/**
 * Helper đăng ký các kênh IPC G029 (`F04`, `F05`, `F06`); nối vào `registerDebugIpc` và `preload/index.ts` ở `M3.2-int`.
 */
export function registerDebugG029Ipc(ctx: Pick<IpcContext, 'on' | 'handle' | 'rootOf' | 'getWindow'>): void {
  const service = createRuntimeTraceAndTracebackService(ctx)
  ctx.on('debug:runtime-trace-pick', (pid: unknown) => service.pickTraceFile(assertDebugProjectId(pid)))
  ctx.on('debug:runtime-trace-preview', (pid: unknown, opts: unknown) => {
    const o = (opts && typeof opts === 'object' ? opts : {}) as { filePath: string; format?: RuntimeTraceFormat; headCommitSha?: string | null; runId?: string }
    return service.previewRuntimeTrace(assertDebugProjectId(pid), o)
  })
  ctx.on('debug:runtime-trace-import', (pid: unknown, req: unknown) =>
    service.importRuntimeTrace(assertDebugProjectId(pid), req as RuntimeTraceImportRequest)
  )
  ctx.on('debug:runtime-trace-runs', (pid: unknown) => service.listRuntimeTraceRuns(assertDebugProjectId(pid)))
  ctx.on('debug:runtime-trace-delete', (pid: unknown, runId: unknown) =>
    service.deleteRuntimeTraceRun(assertDebugProjectId(pid), assertRunId(runId))
  )
  ctx.on('debug:runtime-diff', (pid: unknown, opts?: unknown) =>
    service.getRuntimeStaticDiff(
      assertDebugProjectId(pid),
      (opts && typeof opts === 'object' ? opts : undefined) as { runIds?: string[]; status?: RuntimeDiffStatus; flowId?: number } | undefined
    )
  )
  ctx.on('debug:traceback-investigate', (pid: unknown, opts: unknown) =>
    service.investigateTraceback(
      assertDebugProjectId(pid),
      (opts && typeof opts === 'object' ? opts : {}) as { rawTraceback: string; selectedCandidates?: Record<number, string> }
    )
  )
}

/** Gỡ lỗi: adapter cài vào thư mục dữ liệu app; mọi đường dẫn tệp là tương đối dự án và phải nằm trong dự án. */
export function registerDebugIpc(ctx: IpcContext): void {
  const { on, onFrom, rootOf } = ctx
  registerDebugG029Ipc(ctx)
  void stopDebugger()
  const adaptersBase = join(app.getPath('userData'), 'debug-adapters')
  const managerFor = (owner: WebContents): DebugManager => {
    const key = ownerIdOf(owner)
    const existing = debugManagers.get(key)
    if (existing) return existing
    const created = new DebugManager(adaptersBase, (event) => sendOwned(owner, 'debug:event', event))
    debugManagers.set(key, created)
    return created
  }
  const debugKind = (kind: unknown): DebugKind => {
    if (kind !== 'node' && kind !== 'python') throw new FsError('bad_param', 'Loại gỡ lỗi không hợp lệ')
    return kind
  }
  const breakpointList = (value: unknown): DebugBreakpoints[string] => {
    if (!Array.isArray(value) || value.length > 10_000) throw new FsError('bad_param', 'Danh sách điểm dừng không hợp lệ')
    return value.map((point: unknown) => {
      if (!point || typeof point !== 'object') throw new FsError('bad_param', 'Điểm dừng không hợp lệ')
      const p = point as Record<string, unknown>
      if (!Number.isInteger(p.line) || (p.line as number) < 1 || typeof p.enabled !== 'boolean' ||
        ['condition', 'hitCondition', 'logMessage'].some((key) => p[key] !== undefined && (typeof p[key] !== 'string' || (p[key] as string).length > 10_000))) {
        throw new FsError('bad_param', 'Điểm dừng không hợp lệ')
      }
      return { line: p.line as number, enabled: p.enabled, ...(p.condition ? { condition: p.condition as string } : {}),
        ...(p.hitCondition ? { hitCondition: p.hitCondition as string } : {}), ...(p.logMessage ? { logMessage: p.logMessage as string } : {}) }
    })
  }
  const cleanBreakpoints = (root: string, breakpoints: DebugBreakpoints | undefined): DebugBreakpoints => {
    const clean: DebugBreakpoints = {}
    for (const [path, points] of Object.entries(breakpoints ?? {})) { resolveInside(root, path); clean[path] = breakpointList(points) }
    return clean
  }
  const needAdapter = (kind: DebugKind): void => {
    if (!adapterInstalled(adaptersBase, kind)) throw new FsError('bad_param', 'Chưa cài debug adapter')
  }
  /** Python attach nối thẳng vào adapter do tiến trình đích tự chạy (`debugpy.listen`) nên không cần debugpy tải về. */
  const runSpec = (owner: WebContents, pid: string, root: string, spec: DebugSpec, breakpoints: DebugBreakpoints): Promise<void> => {
    if (spec.kind === 'node' || spec.request === 'launch') needAdapter(spec.kind)
    return managerFor(owner).run(root, spec, breakpoints, { projectId: pid })
  }
  on('debug:adapter-status', async () => ({ node: adapterInstalled(adaptersBase, 'node'), python: adapterInstalled(adaptersBase, 'python') }))
  on('debug:install-adapter', async (kind: string) => installAdapter(adaptersBase, debugKind(kind)))
  onFrom('debug:start', async (owner, pid: string, kind: string, file: string, breakpoints: DebugBreakpoints) => {
    const root = await rootOf(pid)
    const clean = cleanBreakpoints(root, breakpoints)
    needAdapter(debugKind(kind))
    return managerFor(owner).start(debugKind(kind), root, file, clean, { projectId: pid })
  })
  on('debug:configs', async (pid: string) => listConfigs(await rootOf(pid)))
  on('debug:config-file', async (pid: string) => ensureConfigFile(await rootOf(pid)))
  onFrom('debug:start-config', async (owner, pid: string, config: { source?: unknown; name?: unknown } | null, file: string | null, breakpoints: DebugBreakpoints) => {
    if (!config || typeof config.source !== 'string' || typeof config.name !== 'string' || (file !== null && typeof file !== 'string')) throw new FsError('bad_param', 'Cấu hình gỡ lỗi không hợp lệ')
    const root = await rootOf(pid)
    const clean = cleanBreakpoints(root, breakpoints)
    return runSpec(owner, pid, root, await resolveConfig(root, config.source, config.name, file ?? undefined), clean)
  })
  onFrom('debug:attach', async (owner, pid: string, kind: string, host: unknown, port: unknown, breakpoints: DebugBreakpoints) => {
    const root = await rootOf(pid)
    const clean = cleanBreakpoints(root, breakpoints)
    return runSpec(owner, pid, root, attachSpec(debugKind(kind), host, port), clean)
  })
  onFrom('debug:set-breakpoints', async (owner, file: string, points: unknown) => managerFor(owner).setBreakpoints(file, breakpointList(points)))
  onFrom('debug:step', async (owner, action: string, threadId: number) => {
    if (action !== 'continue' && action !== 'next' && action !== 'stepIn' && action !== 'stepOut') throw new FsError('bad_param', 'Thao tác không hợp lệ')
    return managerFor(owner).step(action, Number(threadId))
  })
  onFrom('debug:pause', async (owner) => managerFor(owner).pause())
  onFrom('debug:restart', async (owner) => managerFor(owner).restart())
  onFrom('debug:evaluate', async (owner, expression: unknown, frameId: unknown, context: unknown) => {
    if (typeof expression !== 'string' || !expression.trim() || expression.length > 10_000 || !Number.isInteger(frameId) ||
      (context !== 'watch' && context !== 'repl')) throw new FsError('bad_param', 'Biểu thức gỡ lỗi không hợp lệ')
    return managerFor(owner).evaluate(expression, frameId as number, context)
  })
  onFrom('debug:stack-trace', async (owner, threadId: number) => managerFor(owner).stackTrace(Number(threadId)))
  onFrom('debug:scopes', async (owner, frameId: number) => managerFor(owner).scopes(Number(frameId)))
  onFrom('debug:variables', async (owner, ref: number) => managerFor(owner).variables(Number(ref)))
  onFrom('debug:modules', async (owner) => managerFor(owner).modules())
  onFrom('debug:loaded-sources', async (owner) => managerFor(owner).loadedSources())
  onFrom('debug:capture-snapshot', async (owner, pid: unknown, rawOpts?: unknown) => {
    const projectId = assertDebugProjectId(pid)
    await rootOf(projectId)
    if (rawOpts !== undefined && rawOpts !== null && (typeof rawOpts !== 'object' || Array.isArray(rawOpts))) {
      throw new FsError('bad_param', 'Tuỳ chọn snapshot gỡ lỗi không hợp lệ')
    }
    const rec = (rawOpts ?? {}) as Record<string, unknown>
    const sessionId = typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim().slice(0, 128) : undefined
    let threadId: number | undefined
    if (rec.threadId !== undefined && rec.threadId !== null) {
      if (typeof rec.threadId !== 'number' || !Number.isSafeInteger(rec.threadId) || rec.threadId < 0) {
        throw new FsError('bad_param', 'threadId không hợp lệ')
      }
      threadId = rec.threadId
    }
    let frameId: number | undefined
    if (rec.frameId !== undefined && rec.frameId !== null) {
      if (typeof rec.frameId !== 'number' || !Number.isSafeInteger(rec.frameId) || rec.frameId < 0) {
        throw new FsError('bad_param', 'frameId không hợp lệ')
      }
      frameId = rec.frameId
    }
    let sharedNames: string[] | undefined
    if (rec.sharedNames !== undefined && rec.sharedNames !== null) {
      if (!Array.isArray(rec.sharedNames) || rec.sharedNames.length > 256 || !rec.sharedNames.every((x) => typeof x === 'string')) {
        throw new FsError('bad_param', 'Danh sách sharedNames không hợp lệ')
      }
      sharedNames = rec.sharedNames as string[]
    }
    const maxVariables = typeof rec.maxVariables === 'number' && Number.isSafeInteger(rec.maxVariables) && rec.maxVariables > 0
      ? Math.min(rec.maxVariables, 128)
      : undefined
    const maxValueBytes = typeof rec.maxValueBytes === 'number' && Number.isSafeInteger(rec.maxValueBytes) && rec.maxValueBytes >= 16
      ? Math.min(rec.maxValueBytes, 4096)
      : undefined
    return managerFor(owner).captureSnapshot({
      projectId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(frameId !== undefined ? { frameId } : {}),
      ...(sharedNames !== undefined ? { sharedNames } : {}),
      ...(maxVariables !== undefined ? { maxVariables } : {}),
      ...(maxValueBytes !== undefined ? { maxValueBytes } : {})
    })
  })
  onFrom('debug:stop', async (owner) => { await debugManagers.get(ownerIdOf(owner))?.stop() })
}
