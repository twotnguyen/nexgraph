import type { DebugScope, DebugVariable } from '@nexgraph/contracts/api'
import type { DebugFrameGeneration, DebugSnapshotPayload, DebugVariableSlice } from '@nexgraph/contracts/m5-extensions'
import { isProtectedRel } from '../../platform/project-fs'

export const MAX_SNAPSHOT_VARIABLES = 64
export const MAX_SNAPSHOT_DEPTH = 2
export const MAX_SNAPSHOT_VALUE_BYTES = 512

const SENSITIVE_VAR_MARKERS = [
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
  'bearer',
  'dsn',
  'session_id',
  'sessionid'
]

const SECRET_VALUE_PATTERNS = [
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/
]

export interface DebugSnapshotSource {
  isStopped(): boolean
  currentGeneration(): DebugFrameGeneration | null
  scopes(frameId: number): Promise<DebugScope[]>
  variables(variablesReference: number): Promise<DebugVariable[]>
}

export interface CaptureDebugSnapshotOptions {
  projectId: string
  sessionId?: string
  threadId?: number
  frameId?: number
  sharedNames?: readonly string[]
  maxVariables?: number
  maxValueBytes?: number
}

export function isSensitiveVariableName(name: string): boolean {
  const lowered = name.trim().toLowerCase()
  if (!lowered) return false
  return SENSITIVE_VAR_MARKERS.some((marker) => lowered.includes(marker))
}

function containsProtectedPathToken(value: string): boolean {
  const tokens = value.split(/[\s'"`=,;()[\]{}]+/).filter(Boolean)
  for (const token of tokens) {
    if ((token.includes('/') || token.includes('\\') || token.startsWith('.env') || token.endsWith('.pem') || token.endsWith('.key')) && isProtectedRel(token)) {
      return true
    }
  }
  return false
}

export function isSensitiveVariableValue(value: string): boolean {
  if (!value) return false
  if (SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) return true
  if (containsProtectedPathToken(value)) return true
  return false
}

export function sanitizeDebugSourcePath(sourcePath: string | null | undefined): string | null {
  if (typeof sourcePath !== 'string') return null
  const normalized = sourcePath.trim().replace(/\\/g, '/')
  if (!normalized || normalized.includes('\0')) return null
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null
  if (normalized.split('/').some((part) => part === '..')) return null
  if (isProtectedRel(normalized)) return null
  return normalized
}

export function classifyScopeKind(scopeName: string): 'local' | 'closure' | 'global' | string {
  const lowered = scopeName.trim().toLowerCase()
  if (lowered.includes('local') || lowered.includes('argument') || lowered.includes('register')) return 'local'
  if (lowered.includes('closure') || lowered.includes('upvalue') || lowered.includes('free')) return 'closure'
  if (lowered.includes('global') || lowered.includes('builtin') || lowered.includes('module')) return 'global'
  return lowered || 'local'
}

export function scopePriority(scopeKind: string): number {
  if (scopeKind === 'local') return 0
  if (scopeKind === 'closure') return 1
  if (scopeKind === 'global') return 2
  return 3
}

export function truncateUtf8Bytes(text: string, maxBytes: number): { preview: string; truncated: boolean; byteLength: number } {
  const byteLength = Buffer.byteLength(text, 'utf8')
  if (byteLength <= maxBytes) return { preview: text, truncated: false, byteLength }
  const buf = Buffer.from(text, 'utf8')
  let end = Math.max(0, maxBytes)
  // Không cắt giữa chuỗi đa byte UTF-8.
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1
  }
  return {
    preview: `${buf.subarray(0, end).toString('utf8')}…`,
    truncated: true,
    byteLength
  }
}

export function sanitizeDebugVariableSlice(
  variable: DebugVariable,
  scopeKind: string,
  maxValueBytes = MAX_SNAPSHOT_VALUE_BYTES
): DebugVariableSlice {
  const rawValue = typeof variable.value === 'string' ? variable.value : String(variable.value ?? '')
  const byteLength = Buffer.byteLength(rawValue, 'utf8')
  const sensitive = isSensitiveVariableName(variable.name) || isSensitiveVariableValue(rawValue)
  if (sensitive) {
    return {
      name: variable.name,
      type: variable.type || null,
      value_preview: '[REDACTED]',
      scope_kind: scopeKind,
      redacted: true,
      truncated: false,
      byte_length: byteLength
    }
  }
  const { preview, truncated } = truncateUtf8Bytes(rawValue, Math.max(16, maxValueBytes))
  return {
    name: variable.name,
    type: variable.type || null,
    value_preview: preview,
    scope_kind: scopeKind,
    redacted: false,
    truncated,
    byte_length: byteLength
  }
}

export function isSameFrameGeneration(
  expected: DebugFrameGeneration,
  current: DebugFrameGeneration | null
): boolean {
  if (!current) return false
  return (
    expected.project_id === current.project_id &&
    expected.session_id === current.session_id &&
    expected.generation === current.generation &&
    expected.thread_id === current.thread_id &&
    expected.frame_id === current.frame_id
  )
}

function invalidatedSnapshot(generation: DebugFrameGeneration): DebugSnapshotPayload {
  return {
    mention: '@debug.snapshot',
    readOnly: true,
    evaluate_invoked: 0,
    generation: {
      ...generation,
      source_path: sanitizeDebugSourcePath(generation.source_path)
    },
    variables: [],
    shared_names: [],
    invalidated: true
  }
}

/**
 * Thu thập lát cắt biến `@debug.snapshot` không gây tác dụng phụ (0 lần gọi `evaluate`).
 * Khóa chặt theo `(project_id, session_id, generation, thread_id, frame_id)`; nếu trạng thái thay đổi giữa chừng thì huỷ sạch.
 */
export async function captureDebugSnapshot(
  source: DebugSnapshotSource,
  opts: CaptureDebugSnapshotOptions
): Promise<DebugSnapshotPayload> {
  const fallbackGen: DebugFrameGeneration = {
    project_id: opts.projectId,
    session_id: opts.sessionId ?? '',
    generation: 0,
    thread_id: opts.threadId ?? 0,
    frame_id: opts.frameId ?? 0,
    frame_name: '',
    source_path: null,
    line: null
  }
  if (!source.isStopped()) return invalidatedSnapshot(fallbackGen)
  const initialGen = source.currentGeneration()
  if (!initialGen) return invalidatedSnapshot(fallbackGen)
  if (initialGen.project_id !== opts.projectId) return invalidatedSnapshot(initialGen)
  if (opts.sessionId !== undefined && initialGen.session_id !== opts.sessionId) return invalidatedSnapshot(initialGen)
  if (opts.threadId !== undefined && initialGen.thread_id !== opts.threadId) return invalidatedSnapshot(initialGen)
  if (opts.frameId !== undefined && initialGen.frame_id !== opts.frameId) return invalidatedSnapshot(initialGen)

  const boundGen: DebugFrameGeneration = {
    ...initialGen,
    source_path: sanitizeDebugSourcePath(initialGen.source_path)
  }

  const maxVariables = Math.max(1, Math.min(opts.maxVariables ?? MAX_SNAPSHOT_VARIABLES, MAX_SNAPSHOT_VARIABLES))
  const maxValueBytes = Math.max(16, Math.min(opts.maxValueBytes ?? MAX_SNAPSHOT_VALUE_BYTES, 4096))
  const requestedSet = opts.sharedNames ? new Set(opts.sharedNames) : null
  if (requestedSet && requestedSet.size === 0) {
    return {
      mention: '@debug.snapshot',
      readOnly: true,
      evaluate_invoked: 0,
      generation: boundGen,
      variables: [],
      shared_names: [],
      invalidated: false
    }
  }

  let scopes: DebugScope[]
  try {
    scopes = await source.scopes(boundGen.frame_id)
  } catch (error) {
    if (!source.isStopped() || !isSameFrameGeneration(boundGen, source.currentGeneration())) {
      return invalidatedSnapshot(boundGen)
    }
    throw error
  }
  if (!source.isStopped() || !isSameFrameGeneration(boundGen, source.currentGeneration())) {
    return invalidatedSnapshot(boundGen)
  }

  const safeScopes = scopes
    .filter((scope) => !scope.expensive && scope.variablesReference > 0)
    .map((scope) => ({
      scope,
      kind: classifyScopeKind(scope.name)
    }))
    .sort((a, b) => scopePriority(a.kind) - scopePriority(b.kind))

  const chosenByName = new Map<string, DebugVariableSlice>()
  for (const { scope, kind } of safeScopes) {
    if (!source.isStopped() || !isSameFrameGeneration(boundGen, source.currentGeneration())) {
      return invalidatedSnapshot(boundGen)
    }
    let vars: DebugVariable[]
    try {
      vars = await source.variables(scope.variablesReference)
    } catch (error) {
      if (!source.isStopped() || !isSameFrameGeneration(boundGen, source.currentGeneration())) {
        return invalidatedSnapshot(boundGen)
      }
      throw error
    }
    if (!source.isStopped() || !isSameFrameGeneration(boundGen, source.currentGeneration())) {
      return invalidatedSnapshot(boundGen)
    }
    for (const v of vars) {
      if (requestedSet && !requestedSet.has(v.name)) continue
      // Ưu tiên scope local đứng trước: nếu tên đã có từ scope ưu tiên cao hơn thì giữ nguyên.
      if (chosenByName.has(v.name)) continue
      chosenByName.set(v.name, sanitizeDebugVariableSlice(v, kind, maxValueBytes))
      if (chosenByName.size >= maxVariables) break
    }
    if (chosenByName.size >= maxVariables) break
  }

  if (!source.isStopped() || !isSameFrameGeneration(boundGen, source.currentGeneration())) {
    return invalidatedSnapshot(boundGen)
  }

  const variables = [...chosenByName.values()]
  return {
    mention: '@debug.snapshot',
    readOnly: true,
    evaluate_invoked: 0,
    generation: boundGen,
    variables,
    shared_names: variables.map((v) => v.name),
    invalidated: false
  }
}

export function formatDebugSnapshotForNex(payload: DebugSnapshotPayload): string {
  if (payload.invalidated) return ''
  const gen = payload.generation
  const location = gen.source_path ? `${gen.source_path}${gen.line ? `:${gen.line}` : ''}` : 'nguồn ngoài dự án'
  const lines = [
    `@debug.snapshot · ${gen.frame_name || `frame#${gen.frame_id}`} (${location}) · gen #${gen.generation} · thread #${gen.thread_id}`,
    ...payload.variables.map((v) => {
      const flags = [v.scope_kind, v.type || undefined, v.redacted ? 'redacted' : undefined, v.truncated ? 'truncated' : undefined]
        .filter(Boolean)
        .join(', ')
      return `- ${v.name}${flags ? ` [${flags}]` : ''}: ${v.value_preview}`
    })
  ]
  return lines.join('\n')
}
