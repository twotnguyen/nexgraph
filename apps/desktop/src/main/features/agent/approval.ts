import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import type { AgentMode, ApprovalDecision, ApprovalRequest, FileApprovalRequest, HunkRollbackPreview } from '@nexgraph/contracts/agent-types'
import type { FileContent, FileRevision } from '@nexgraph/contracts/api'
import { escapeDisplayIdentifier, scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'
import { FsError, isProtectedRel, readProjectFile, readProjectFileBytes, resolveInside, writeProjectFile } from '../../platform/project-fs'

export const APPROVAL_TIMEOUT_MS = 5 * 60_000

/** Bản xem trước và phiên bản tệp tại cùng lần đọc. `file` vắng khi tạo tệp mới. */
export type WritePreview = {
  path: string
  before: string
  after: string
  file?: Pick<FileContent, 'eol' | 'bom' | 'version'>
}

export type ApprovedWrite = WritePreview & { assertCurrent(): void }

export type ApprovalDecisionResult = ApprovalDecision & { feedback?: string }

export type ApprovalBinding = {
  sessionId: string
  taskId?: string
  requestId: string
  tool: ApprovalRequest['tool']
  path?: string
  beforeDigest?: string
  afterDigest?: string
  sha256Before?: string
  sha256After?: string
  fileVersion?: string | null
  expectedVersion?: string | null
  commandDigest?: string
  createdAt: number
  status: 'pending' | 'approved' | 'committing' | 'rejected' | 'expired' | 'cancelled' | 'consumed'
}

export type DiffHunkSummary = {
  header: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  additions: number
  deletions: number
  lines: string[]
}

export type CommandImpactSummary = {
  executable: string
  escapedCommand: string
  cwd: string
  timeoutMs: number
  hasHiddenChars: boolean
  hasExcessBlankLines: boolean
  chainedOperators: string[]
  summary: string
}

export type ApprovalPreviewDetails = {
  requestId: string
  sessionId: string
  tool: ApprovalRequest['tool']
  displayPath?: string
  escapedPath?: string
  hasHiddenChars: boolean
  hasExcessBlankLines: boolean
  beforeDigest?: string
  afterDigest?: string
  fileVersion?: string | null
  hunks: DiffHunkSummary[]
  commandImpact?: CommandImpactSummary
}

export type RejectedApprovalRecord = {
  request: ApprovalRequest
  binding: ApprovalBinding
  reason: string
  feedback?: string
  rejectedAt: number
}

export type ApprovalPreWriteCheck =
  | { ok: true; binding: ApprovalBinding; currentRevision: string | null }
  | { ok: false; reason: string; requiresRefresh?: boolean; approvedRevision?: string | null; currentRevision?: string | null }

export interface ApprovalGate {
  check(toolName: string, input: unknown): Promise<ApprovalDecisionResult & { approved?: ApprovedWrite }>
  /** Yêu cầu duyệt đã dựng sẵn (runtime khác Pi, vd Nex): cùng hàng đợi, timeout và denyAll. */
  request(req: ApprovalRequest): Promise<ApprovalDecisionResult>
  resolve(id: string, allow: boolean, feedback?: string): void
  denyAll(reason: string): void
  closeWindow?(): void
  pending(): number
  checkCommand?(command: CommandPreview): Promise<ApprovalDecisionResult>
  reopen?(
    rejectedRequestId: string,
    onDecision?: (decision: ApprovalDecisionResult, approved?: ApprovedWrite) => void | Promise<void>
  ): ApprovalRequest | null
  waitReopened?(requestId: string): Promise<ApprovalDecisionResult & { approved?: ApprovedWrite }> | null
  getBinding?(requestId: string): ApprovalBinding | undefined
  getRejectedProposals?(): RejectedApprovalRecord[]
  verifyAndConsumeWrite?(approved: ApprovedWrite, opts?: { sessionId?: string; taskId?: string }): ApprovalPreWriteCheck
  beginApprovedWrite?(approved: ApprovedWrite, opts?: { sessionId?: string; taskId?: string }): ApprovalPreWriteCheck & { finish?: () => void }
}

export type CommandPreview = { executable: string; args: string[]; cwd: string; timeoutMs: number }

export type ApprovalDeps = {
  root: string
  sessionId?: string
  getSessionId?(): string
  getTaskId?(): string | undefined
  getMode(): AgentMode
  getPolicy?(): 'review' | 'auto'
  canRunCommands?(): boolean
  ask(req: ApprovalRequest): void
  preview(tool: 'edit' | 'write', input: unknown): Promise<WritePreview>
  /** Gọi khi một yêu cầu đã hỏi được giải quyết (duyệt, từ chối, hết giờ, denyAll). */
  closed?(id: string): void
}

export const USER_DECLINED_REASON = 'Người dùng từ chối thao tác này'

const deny = (reason: string, feedback?: string): ApprovalDecisionResult =>
  feedback ? { allow: false, reason, feedback } : { allow: false, reason }
const OUTSIDE = deny('Đường dẫn nằm ngoài dự án')
const PROTECTED = deny('Tệp hoặc thư mục được bảo vệ')

/**
 * Tệp mà một lần ghi có thể biến thành chạy mã ngoài phạm vi checkpoint: task/launch của VS Code/Zed,
 * hook của Husky, workflow CI, cấu hình MCP/build/test, script npm (postinstall) và cấu hình npm.
 * Policy `auto` không được tự duyệt các đường này (REV-15, SEC-05 / H-05).
 */
const ALWAYS_ASK = [
  /^\.vscode[/\\]tasks\.json$/i,
  /^\.vscode[/\\]launch\.json$/i,
  /^\.zed[/\\]debug\.json$/i,
  /^\.husky[/\\]/i,
  /^\.github[/\\]workflows[/\\]/i,
  /^(?:.*[/\\])?\.mcp\.json$/i,
  /^(?:.*[/\\])?makefile$/i,
  /^(?:.*[/\\])?conftest\.py$/i,
  /^(?:.*[/\\])?pyproject\.toml$/i,
  /^(?:.*[/\\])?vite\.config\.[^/\\]+$/i,
  /^(?:.*[/\\])?tsconfig[^/\\]*\.json$/i,
  /^(?:.*[/\\])?package\.json$/i,
  /^(?:.*[/\\])?\.npmrc$/i
]

const approvedBindings = new WeakMap<ApprovedWrite, ApprovalBinding>()

export function sha256Digest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function hasHiddenOrBidiChars(value: string): boolean {
  return Boolean(value) && escapeDisplayIdentifier(value) !== value
}

export function hasExcessBlankLinePadding(value: string): boolean {
  return /\n{4,}/.test(value.replace(/\r\n?/g, '\n'))
}

/** Rút gọn feedback từ chối: loại ký tự Bidi/vô hình, dòng trống thừa và chuỗi khóa bí mật trước khi chuyển cho Nex. */
export function sanitizeApprovalFeedback(raw: string): string {
  const scrubbed = scrubPromptWhitespace(raw)
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***')
    .replace(/\b(sk-|gsk_|AIza|xoxb-|ghp_|oc_sk_)[A-Za-z0-9_-]{4,}/gi, '$1***')
    .replace(/\bBearer\s+\S+/gi, 'Bearer ***')
  return scrubbed.slice(0, 2000)
}

/** Tách từng hunk thay đổi từ nội dung `before` và `after` để hiển thị rõ trên ApprovalCard & @approval.preview. */
export function extractDiffHunks(before: string, after: string): DiffHunkSummary[] {
  const aLines = before.replace(/\r\n/g, '\n').split('\n')
  const bLines = after.replace(/\r\n/g, '\n').split('\n')
  if (before === '' && after === '') return []
  if (before === after) return []

  let prefix = 0
  while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) prefix++
  let aEnd = aLines.length - 1
  let bEnd = bLines.length - 1
  while (aEnd >= prefix && bEnd >= prefix && aLines[aEnd] === bLines[bEnd]) {
    aEnd--
    bEnd--
  }

  const ctxStart = Math.max(0, prefix - 2)
  const aCtxEnd = Math.min(aLines.length - 1, aEnd + 2)
  const bCtxEnd = Math.min(bLines.length - 1, bEnd + 2)

  const lines: string[] = []
  let additions = 0
  let deletions = 0
  for (let i = ctxStart; i < prefix; i++) lines.push(` ${aLines[i]}`)
  for (let i = prefix; i <= aEnd; i++) {
    lines.push(`-${aLines[i]}`)
    deletions++
  }
  for (let i = prefix; i <= bEnd; i++) {
    lines.push(`+${bLines[i]}`)
    additions++
  }
  for (let i = aEnd + 1; i <= aCtxEnd; i++) lines.push(` ${aLines[i]}`)

  const oldStart = ctxStart + 1
  const oldCount = Math.max(0, aCtxEnd - ctxStart + 1)
  const newStart = ctxStart + 1
  const newCount = Math.max(0, bCtxEnd - ctxStart + 1)
  return [{
    header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    oldStart,
    oldCount,
    newStart,
    newCount,
    additions,
    deletions,
    lines
  }]
}

/** Phân tích tác động lệnh trước khi hiện ApprovalCard (`K05`). */
export function inspectCommandImpact(command: CommandPreview): CommandImpactSummary {
  const joined = [command.executable, ...command.args].join(' ')
  const operators: string[] = []
  for (const [label, pattern] of [
    ['chuỗi lệnh (&& / ;)', /&&|;/],
    ['lệnh thay thế ($() / `)', /\$\(|`/],
    ['pipe (|)', /\|/],
    ['chuyển hướng tệp (>/>>)', />>?/]
  ] as const) {
    if (pattern.test(joined)) operators.push(label)
  }
  const hasHiddenChars = hasHiddenOrBidiChars(command.executable)
    || hasHiddenOrBidiChars(command.cwd)
    || command.args.some((arg) => hasHiddenOrBidiChars(arg))
  const hasExcessBlankLines = command.args.some((arg) => hasExcessBlankLinePadding(arg))
  const escapedCommand = escapeDisplayIdentifier(
    [command.executable, ...command.args.map((arg) => JSON.stringify(arg))].join(' ')
  )
  const notes: string[] = []
  if (operators.length > 0) notes.push(`Phát hiện toán tử vỏ: ${operators.join(', ')}`)
  if (hasHiddenChars) notes.push('Cảnh báo: có ký tự Bidi/vô hình trong lệnh')
  if (hasExcessBlankLines) notes.push('Cảnh báo: có khối dòng trống thừa có thể che nội dung')
  if (notes.length === 0) notes.push(`Chạy cục bộ tại ${escapeDisplayIdentifier(command.cwd)}`)
  return {
    executable: escapeDisplayIdentifier(command.executable),
    escapedCommand,
    cwd: escapeDisplayIdentifier(command.cwd),
    timeoutMs: command.timeoutMs,
    hasHiddenChars,
    hasExcessBlankLines,
    chainedOperators: operators,
    summary: notes.join(' · ')
  }
}

/** Dựng metadata xem trước chuẩn hóa cho một ApprovalRequest (`K05`, `@approval.preview`). */
export function buildApprovalPreviewDetails(req: ApprovalRequest, sessionId = 'default', fileVersion?: string | null): ApprovalPreviewDetails {
  switch (req.tool) {
    case 'edit':
    case 'write': {
      const escapedPath = escapeDisplayIdentifier(req.path)
      const hasHiddenChars = escapedPath !== req.path || hasHiddenOrBidiChars(req.before) || hasHiddenOrBidiChars(req.after)
      const hasExcessBlankLines = hasExcessBlankLinePadding(req.after) || hasExcessBlankLinePadding(req.before)
      return {
        requestId: req.id,
        sessionId,
        tool: req.tool,
        displayPath: req.path,
        escapedPath,
        hasHiddenChars,
        hasExcessBlankLines,
        beforeDigest: sha256Digest(req.before),
        afterDigest: sha256Digest(req.after),
        fileVersion: fileVersion ?? null,
        hunks: extractDiffHunks(req.before, req.after)
      }
    }
    case 'command': {
      const impact = inspectCommandImpact(req)
      return {
        requestId: req.id,
        sessionId,
        tool: req.tool,
        hasHiddenChars: impact.hasHiddenChars,
        hasExcessBlankLines: impact.hasExcessBlankLines,
        hunks: [],
        commandImpact: impact
      }
    }
    case 'webfetch':
    case 'websearch': {
      const escapedTarget = escapeDisplayIdentifier(req.target)
      return {
        requestId: req.id,
        sessionId,
        tool: req.tool,
        displayPath: req.target,
        escapedPath: escapedTarget,
        hasHiddenChars: escapedTarget !== req.target,
        hasExcessBlankLines: hasExcessBlankLinePadding(req.target),
        hunks: []
      }
    }
  }
}

/** Định dạng đề nghị + phản hồi từ chối đã lọc cho `@approval.preview` để Nex sửa kế hoạch, không tự duyệt. */
export function formatApprovalPreviewForNex(
  req: ApprovalRequest,
  opts: {
    sessionId?: string
    taskId?: string
    hunkIds?: string[]
    status: 'pending' | 'rejected' | 'stale'
    feedback?: string
    reason?: string
    fileVersion?: string | null
  }
): string {
  const details = buildApprovalPreviewDetails(req, opts.sessionId ?? 'default', opts.fileVersion)
  const lines = [
    `## @approval.preview (${opts.status})`,
    `- requestId: ${details.requestId} · sessionId: ${details.sessionId}${opts.taskId ? ` · taskId: ${opts.taskId}` : ''} · tool: ${details.tool}`
  ]
  if (details.escapedPath) {
    lines.push(`- target: ${details.escapedPath}`)
  }
  if (details.beforeDigest && details.afterDigest) {
    lines.push(`- revision: before=${details.beforeDigest.slice(0, 12)} after=${details.afterDigest.slice(0, 12)}${details.fileVersion ? ` fileVersion=${details.fileVersion.slice(0, 12)}` : ''}`)
  }
  if (details.hunks.length > 0) {
    lines.push(`- hunks: ${details.hunks.map((h) => `${h.header} (+${h.additions}/-${h.deletions})`).join(', ')}`)
  }
  if (opts.hunkIds && opts.hunkIds.length > 0) {
    lines.push(`- selectedHunkIds: ${opts.hunkIds.map((h) => escapeDisplayIdentifier(h)).join(', ')}`)
  }
  if (details.commandImpact) {
    lines.push(`- commandImpact: ${details.commandImpact.summary}`)
  }
  if (details.hasHiddenChars) {
    lines.push('- warning: Phát hiện ký tự Bidi/vô hình trong đề nghị.')
  }
  if (opts.reason) {
    lines.push(`- decisionReason: ${sanitizeApprovalFeedback(opts.reason)}`)
  }
  if (opts.feedback) {
    lines.push(`- userFeedback: ${sanitizeApprovalFeedback(opts.feedback)}`)
  }
  lines.push('- rule: Nex chỉ dùng thông tin này để sửa kế hoạch; không tự duyệt thao tác.')
  return lines.join('\n')
}

/** Định dạng xem trước hoàn tác từng hunk (`K06`) cho `@approval.preview` (chỉ đọc, Nex không tự xác nhận). */
export function formatHunkRollbackPreviewForNex(
  preview: HunkRollbackPreview,
  opts: { feedback?: string; hunkIds?: string[] } = {}
): string {
  const selected = new Set(opts.hunkIds ?? preview.selectedHunkIds ?? preview.hunks.map((h) => h.hunk_id))
  const lines = [
    `## @approval.preview (hunk_rollback · ${preview.can_apply ? 'ready' : 'blocked'})`,
    `- sessionId: ${preview.sessionId}${preview.taskId ? ` · taskId: ${preview.taskId}` : ''} · hunks: ${preview.hunks.length} · selected: ${selected.size} · conflicts: ${preview.conflicts.length}`
  ]
  for (const h of preview.hunks) {
    if (selected.size > 0 && !selected.has(h.hunk_id)) continue
    const mark = h.can_restore ? 'ok' : `conflict:${h.conflict_reason ?? 'unknown'}`
    lines.push(`- hunk ${escapeDisplayIdentifier(h.hunk_id)} (${escapeDisplayIdentifier(h.path)} @@ -${h.old_start},${h.old_lines} +${h.new_start},${h.new_lines} @@ · ${h.eol}${h.has_bom ? '+BOM' : ''}) [${mark}]${h.group_id ? ` group=${escapeDisplayIdentifier(h.group_id)}` : ''}`)
  }
  for (const grp of preview.requiredGroups) {
    lines.push(`- requiredGroup ${escapeDisplayIdentifier(grp.group_id)}: [${grp.hunk_ids.map(escapeDisplayIdentifier).join(', ')}] — ${sanitizeApprovalFeedback(grp.reason)}`)
  }
  for (const c of preview.conflicts) {
    lines.push(`- conflict ${escapeDisplayIdentifier(c.path)} (${c.reason}): ${sanitizeApprovalFeedback(c.detail)} [user_file_preserved=${String(c.user_file_preserved)}]`)
  }
  if (opts.feedback) {
    lines.push(`- userFeedback: ${sanitizeApprovalFeedback(opts.feedback)}`)
  }
  lines.push('- rule: Nex chỉ giải thích và đề nghị kế hoạch hoàn tác; tuyệt đối không tự xác nhận rollback.')
  return lines.join('\n')
}

/** true khi đường dẫn tương đối cần người dùng duyệt tay kể cả ở policy `auto`. */
export function needsExplicitApproval(relPath: string): boolean {
  const posix = relPath.split('\\').join('/').replace(/^\.\//, '')
  return ALWAYS_ASK.some((pattern) => pattern.test(posix))
}

/** Chuẩn hóa đầu vào của Pi trước khi chuyển cho resolveInside kiểm tra đích thật. */
export function toProjectRelative(root: string, path: string): string {
  if (!isAbsolute(path)) return path
  // Dùng cùng realpath với resolveInside, kể cả khi Windows trả về gốc dạng 8.3.
  for (const base of [root, realpathSync.native(root)]) {
    const rel = relative(base, path)
    if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel
  }
  throw new FsError('outside_project', `Đường dẫn nằm ngoài dự án: ${path}`)
}

/** Kiểm tra đích trước preview: tương đối, isProtectedRel, resolveInside. */
function checkTargetAccess(root: string, p: string): ApprovalDecisionResult | null {
  let rel: string
  try {
    rel = toProjectRelative(root, p)
  } catch {
    return OUTSIDE
  }
  if (isProtectedRel(rel)) return PROTECTED
  try {
    resolveInside(root, rel)
    return null
  } catch (error) {
    if (error instanceof FsError && error.code === 'protected_path') return PROTECTED
    return OUTSIDE
  }
}

function readNormalizedDiskDigest(root: string, relPath: string): { exists: boolean; textDigest: string | null } {
  const abs = resolveInside(root, relPath)
  try {
    const st = lstatSync(abs)
    if (st.isSymbolicLink() || !st.isFile()) throw new FsError('outside_project', `Không phải tệp thường: ${relPath}`)
    const bytes = readProjectFileBytes(root, relPath)
    let text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    const normalized = text.replace(/\r\n?/g, '\n')
    return { exists: true, textDigest: sha256Digest(normalized) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || (error instanceof FsError && error.code === 'file_not_found')) {
      return { exists: false, textDigest: null }
    }
    throw error
  }
}

function modeReadOnlyReason(mode: AgentMode): string {
  return mode === 'plan' ? 'Chế độ Kế hoạch chỉ cho phép đọc' : 'Chế độ Hỏi chỉ cho phép đọc'
}

export function createApprovalGate(deps: ApprovalDeps): ApprovalGate {
  const waiting = new Map<string, { binding: ApprovalBinding; request: ApprovalRequest; settle(d: ApprovalDecisionResult): void }>()
  const bindings = new Map<string, ApprovalBinding>()
  const rejectedProposals = new Map<string, RejectedApprovalRecord>()
  const previewByRequestId = new Map<string, WritePreview>()
  const reopenedFrom = new Set<string>()
  const reopenedPromises = new Map<string, Promise<ApprovalDecisionResult & { approved?: ApprovedWrite }>>()
  let epoch = 0
  let revokedReason = 'Đã dừng'

  const currentSessionId = (): string => deps.getSessionId?.() ?? deps.sessionId ?? 'default'
  const currentTaskId = (): string | undefined => deps.getTaskId?.()

  const settle = (id: string, d: ApprovalDecisionResult) => waiting.get(id)?.settle(d)

  const createBindingForRequest = (req: ApprovalRequest): ApprovalBinding => {
    const sessionId = currentSessionId()
    const taskId = currentTaskId()
    switch (req.tool) {
      case 'edit':
      case 'write': {
        const beforeDigest = sha256Digest(req.before.replace(/\r\n?/g, '\n'))
        const afterDigest = sha256Digest(req.after)
        return {
          sessionId,
          ...(taskId ? { taskId } : {}),
          requestId: req.id,
          tool: req.tool,
          path: req.path,
          beforeDigest,
          afterDigest,
          sha256Before: beforeDigest,
          sha256After: afterDigest,
          createdAt: Date.now(),
          status: 'pending'
        }
      }
      case 'command':
        return {
          sessionId,
          ...(taskId ? { taskId } : {}),
          requestId: req.id,
          tool: 'command',
          commandDigest: sha256Digest(JSON.stringify({ executable: req.executable, args: req.args, cwd: req.cwd })),
          createdAt: Date.now(),
          status: 'pending'
        }
      case 'webfetch':
      case 'websearch':
        return {
          sessionId,
          ...(taskId ? { taskId } : {}),
          requestId: req.id,
          tool: req.tool,
          path: req.target,
          createdAt: Date.now(),
          status: 'pending'
        }
    }
  }

  const registerWait = (
    req: ApprovalRequest,
    binding: ApprovalBinding,
    opts: { askUser: boolean }
  ): Promise<ApprovalDecisionResult> =>
    new Promise((done) => {
      bindings.set(req.id, binding)
      const timer = setTimeout(() => {
        if (binding.status === 'pending') binding.status = 'expired'
        rejectedProposals.set(req.id, {
          request: req,
          binding: { ...binding },
          reason: 'Hết thời gian chờ duyệt',
          rejectedAt: Date.now()
        })
        settle(req.id, deny('Hết thời gian chờ duyệt'))
      }, APPROVAL_TIMEOUT_MS)
      waiting.set(req.id, {
        binding,
        request: req,
        settle: (d) => {
          clearTimeout(timer)
          waiting.delete(req.id)
          if (d.allow) {
            binding.status = 'approved'
          } else {
            if (binding.status === 'pending') {
              binding.status = d.reason === 'Hết thời gian chờ duyệt' ? 'expired'
                : d.reason === USER_DECLINED_REASON ? 'rejected'
                  : 'cancelled'
            }
            rejectedProposals.set(req.id, {
              request: req,
              binding: { ...binding },
              reason: d.reason,
              ...(d.feedback ? { feedback: d.feedback } : {}),
              rejectedAt: Date.now()
            })
          }
          done(d)
          deps.closed?.(req.id)
        }
      })
      if (opts.askUser) {
        try {
          deps.ask(req)
        } catch {
          binding.status = 'cancelled'
          settle(req.id, deny('Không gửi được yêu cầu duyệt'))
        }
      }
    })

  const wait = (req: ApprovalRequest, explicitBinding?: ApprovalBinding): Promise<ApprovalDecisionResult> => {
    const binding = explicitBinding ?? createBindingForRequest(req)
    if ((req.tool === 'edit' || req.tool === 'write') && !previewByRequestId.has(req.id)) {
      const normalizedBefore = req.before.replace(/\r\n?/g, '\n')
      void (async () => {
        try {
          const rel = toProjectRelative(deps.root, req.path)
          const snap = await readProjectFile(deps.root, rel)
          if (sha256Digest(snap.text.replace(/\r\n?/g, '\n')) === sha256Digest(normalizedBefore)) {
            const fileMeta = { eol: snap.eol, bom: snap.bom, version: snap.version }
            previewByRequestId.set(req.id, { path: req.path, before: req.before, after: req.after, file: fileMeta })
            if (binding.fileVersion === undefined) binding.fileVersion = snap.version
            if (binding.expectedVersion === undefined) binding.expectedVersion = snap.version
          }
        } catch {
          // Tệp mới chưa có trên đĩa hoặc mock không dùng tệp thật.
        }
      })()
    }
    return registerWait(req, binding, { askUser: true })
  }

  const verifyPreWriteBinding = (
    binding: ApprovalBinding,
    preview: WritePreview,
    opts?: { sessionId?: string; taskId?: string; nextStatus?: 'committing' | 'consumed'; allowCommitting?: boolean }
  ): ApprovalPreWriteCheck => {
    const mode = deps.getMode()
    if (mode !== 'edit') {
      return { ok: false, reason: modeReadOnlyReason(mode) }
    }
    if (opts?.sessionId && binding.sessionId !== opts.sessionId) {
      return { ok: false, reason: 'Quyết định duyệt không thuộc phiên hiện tại (không thể tái sử dụng).' }
    }
    if (opts?.taskId && binding.taskId && binding.taskId !== opts.taskId) {
      return { ok: false, reason: 'Quyết định duyệt không thuộc tác vụ hiện tại (không thể tái sử dụng).' }
    }
    if (binding.status === 'consumed') {
      return { ok: false, reason: 'Quyết định duyệt đã được sử dụng và không thể dùng lại.', requiresRefresh: true }
    }
    if (binding.status === 'committing' && !opts?.allowCommitting) {
      return { ok: false, reason: 'Thao tác ghi đang được thực thi, không thể dùng lại.', requiresRefresh: true }
    }
    if (binding.status !== 'approved' && !(opts?.allowCommitting && binding.status === 'committing')) {
      return { ok: false, reason: 'Thao tác chưa được duyệt hoặc đã bị huỷ.', requiresRefresh: true }
    }
    if (binding.path !== preview.path ||
        binding.beforeDigest !== sha256Digest(preview.before.replace(/\r\n?/g, '\n')) ||
        binding.afterDigest !== sha256Digest(preview.after)) {
      return { ok: false, reason: 'Nội dung hoặc đường dẫn thay đổi không khớp bản đã duyệt.', requiresRefresh: true }
    }
    try {
      const rel = toProjectRelative(deps.root, preview.path)
      if (isProtectedRel(rel)) {
        return { ok: false, reason: 'Tệp hoặc thư mục được bảo vệ', requiresRefresh: true }
      }
      resolveInside(deps.root, rel)
      if (preview.file?.version !== undefined) {
        const disk = readNormalizedDiskDigest(deps.root, rel)
        if (!disk.exists || disk.textDigest !== binding.beforeDigest) {
          return {
            ok: false,
            reason: `Tệp ${rel} đã thay đổi trên đĩa sau khi dựng bản xem trước. Hãy dựng lại diff.`,
            requiresRefresh: true,
            approvedRevision: preview.file.version,
            currentRevision: disk.textDigest
          }
        }
      }
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : 'Đường dẫn không còn hợp lệ để ghi',
        requiresRefresh: true
      }
    }
    if (opts?.nextStatus) binding.status = opts.nextStatus
    return { ok: true, binding, currentRevision: preview.file?.version ?? null }
  }

  async function check(toolName: string, input: unknown): Promise<ApprovalDecisionResult & { approved?: ApprovedWrite }> {
    if (toolName !== 'edit' && toolName !== 'write') return deny('Chỉ có thể duyệt thao tác sửa tệp')
    const mode = deps.getMode()
    if (mode !== 'edit') return deny(modeReadOnlyReason(mode))
    const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    if (typeof obj.path !== 'string') return deny('Thiếu đường dẫn tệp')
    const accessErr = checkTargetAccess(deps.root, obj.path)
    if (accessErr) return accessErr
    const myEpoch = epoch
    let preview: WritePreview
    try {
      preview = await deps.preview(toolName, input)
    } catch {
      return deny('Không tạo được bản xem trước thay đổi')
    }
    if (myEpoch !== epoch) return deny(revokedReason)
    const previewErr = checkTargetAccess(deps.root, preview.path)
    if (previewErr) return previewErr

    const requestId = randomUUID()
    const req: FileApprovalRequest = {
      id: requestId,
      tool: toolName,
      path: preview.path,
      before: preview.before,
      after: preview.after
    }
    const taskId = currentTaskId()
    const beforeDigest = sha256Digest(preview.before.replace(/\r\n?/g, '\n'))
    const afterDigest = sha256Digest(preview.after)
    const fileVersion = preview.file?.version ?? null
    const binding: ApprovalBinding = {
      sessionId: currentSessionId(),
      ...(taskId ? { taskId } : {}),
      requestId,
      tool: toolName,
      path: preview.path,
      beforeDigest,
      afterDigest,
      sha256Before: beforeDigest,
      sha256After: afterDigest,
      fileVersion,
      expectedVersion: fileVersion,
      createdAt: Date.now(),
      status: 'pending'
    }
    previewByRequestId.set(requestId, preview)

    const decision = deps.getPolicy?.() === 'auto' && !needsExplicitApproval(preview.path)
      ? (() => {
          binding.status = 'approved'
          bindings.set(requestId, binding)
          return { allow: true as const }
        })()
      : await wait(req, binding)

    if (!decision.allow) return decision
    if (myEpoch !== epoch) {
      binding.status = 'cancelled'
      return deny(revokedReason)
    }
    const postCheck = verifyPreWriteBinding(binding, preview)
    if (!postCheck.ok) {
      binding.status = 'cancelled'
      return deny(postCheck.reason)
    }

    const assertCurrent = () => {
      if (myEpoch !== epoch) throw new Error(revokedReason)
      const checkRes = verifyPreWriteBinding(binding, preview, { allowCommitting: true })
      if (!checkRes.ok) throw new Error(checkRes.reason)
    }
    const approved: ApprovedWrite = { ...preview, assertCurrent }
    approvedBindings.set(approved, binding)
    return { ...decision, approved }
  }

  return {
    check,
    request: (req) => wait(req),
    async checkCommand(command) {
      if (deps.getMode() !== 'edit' || !deps.canRunCommands?.()) return deny('Chưa cho phép chạy mã của dự án trong tác vụ này')
      const myEpoch = epoch
      // Lệnh luôn phải duyệt, kể cả khi policy là 'auto' (ADR 0016): mã chạy được ngoài phạm vi checkpoint và có mạng.
      const decision = await wait({ id: randomUUID(), tool: 'command', ...command })
      if (myEpoch !== epoch) return deny(revokedReason)
      if (deps.getMode() !== 'edit' || !deps.canRunCommands?.()) return deny('Quyền chạy lệnh đã thay đổi')
      return decision
    },
    resolve: (id, allow, feedback) => {
      if (allow) {
        settle(id, { allow: true })
        return
      }
      const cleanFeedback = typeof feedback === 'string' ? sanitizeApprovalFeedback(feedback) : ''
      settle(id, deny(USER_DECLINED_REASON, cleanFeedback || undefined))
    },
    denyAll(reason) {
      revokedReason = reason
      epoch++
      for (const id of [...waiting.keys()]) settle(id, deny(reason))
    },
    closeWindow() {
      revokedReason = 'Đã đóng cửa sổ'
      epoch++
      for (const id of [...waiting.keys()]) settle(id, deny('Đã đóng cửa sổ'))
    },
    pending: () => waiting.size,
    reopen(
      rejectedRequestId: string,
      onDecision?: (decision: ApprovalDecisionResult, approved?: ApprovedWrite) => void | Promise<void>
    ): ApprovalRequest | null {
      const record = rejectedProposals.get(rejectedRequestId)
      if (!record) return null
      if (record.binding.sessionId !== currentSessionId()) return null
      if (reopenedFrom.has(rejectedRequestId)) return null
      const isWeb = record.request.tool === 'webfetch' || record.request.tool === 'websearch'
      if (!isWeb && deps.getMode() !== 'edit') return null

      const myEpoch = epoch
      const nextId = randomUUID()
      const reopened: ApprovalRequest = { ...record.request, id: nextId }
      const nextBinding: ApprovalBinding = {
        ...record.binding,
        requestId: nextId,
        createdAt: Date.now(),
        status: 'pending'
      }
      reopenedFrom.add(rejectedRequestId)

      const cachedPreview = previewByRequestId.get(rejectedRequestId)
      if (cachedPreview) previewByRequestId.set(nextId, cachedPreview)

      const decisionPromise: Promise<ApprovalDecisionResult & { approved?: ApprovedWrite }> = registerWait(
        reopened,
        nextBinding,
        { askUser: false }
      ).then(async (decision) => {
        if (!decision.allow) {
          await onDecision?.(decision)
          return decision
        }
        if (myEpoch !== epoch) {
          nextBinding.status = 'cancelled'
          const cancelled = deny(revokedReason)
          await onDecision?.(cancelled)
          return cancelled
        }
        if (reopened.tool === 'edit' || reopened.tool === 'write') {
          let preview: WritePreview = previewByRequestId.get(nextId) ?? {
            path: reopened.path,
            before: reopened.before,
            after: reopened.after,
            ...(nextBinding.fileVersion ? { file: { eol: reopened.before.includes('\r\n') ? '\r\n' as const : '\n' as const, bom: reopened.before.startsWith('\uFEFF'), version: nextBinding.fileVersion } } : {})
          }
          // Nếu bản gốc tới từ gate.request() chưa kịp đọc fileVersion lúc chờ, đồng bộ lại version khi nội dung đĩa vẫn khớp beforeDigest.
          if (!preview.file && nextBinding.beforeDigest) {
            try {
              const rel = toProjectRelative(deps.root, preview.path)
              const snap = await readProjectFile(deps.root, rel)
              if (sha256Digest(snap.text.replace(/\r\n?/g, '\n')) !== nextBinding.beforeDigest) {
                nextBinding.status = 'cancelled'
                const stale = deny(`Tệp ${rel} đã thay đổi trên đĩa sau khi dựng bản xem trước. Hãy dựng lại diff.`)
                await onDecision?.(stale)
                return stale
              }
              preview = { ...preview, file: { eol: snap.eol, bom: snap.bom, version: snap.version } }
              nextBinding.fileVersion = snap.version
              previewByRequestId.set(nextId, preview)
            } catch (error) {
              if (!(error instanceof FsError && error.code === 'file_not_found')) {
                nextBinding.status = 'cancelled'
                const invalid = deny(error instanceof Error ? error.message : 'Đường dẫn không còn hợp lệ để ghi')
                await onDecision?.(invalid)
                return invalid
              }
            }
          }
          const postCheck = verifyPreWriteBinding(nextBinding, preview)
          if (!postCheck.ok) {
            nextBinding.status = 'cancelled'
            const rejected = deny(postCheck.reason)
            await onDecision?.(rejected)
            return rejected
          }
          const assertCurrent = () => {
            if (myEpoch !== epoch) throw new Error(revokedReason)
            const checkRes = verifyPreWriteBinding(nextBinding, preview, { allowCommitting: true })
            if (!checkRes.ok) throw new Error(checkRes.reason)
          }
          const approved: ApprovedWrite = { ...preview, assertCurrent }
          approvedBindings.set(approved, nextBinding)
          await onDecision?.(decision, approved)
          return { ...decision, approved }
        }
        await onDecision?.(decision)
        return decision
      })
      decisionPromise.catch(() => {})
      reopenedPromises.set(nextId, decisionPromise)
      return reopened
    },
    waitReopened: (requestId: string) => reopenedPromises.get(requestId) ?? null,
    getBinding: (requestId: string) => bindings.get(requestId),
    getRejectedProposals: () => [...rejectedProposals.values()],
    verifyAndConsumeWrite(approved: ApprovedWrite, opts?: { sessionId?: string; taskId?: string }): ApprovalPreWriteCheck {
      const binding = approvedBindings.get(approved)
      if (!binding) {
        return { ok: false, reason: 'Không tìm thấy dấu duyệt hợp lệ cho thao tác ghi này.', requiresRefresh: true }
      }
      return verifyPreWriteBinding(binding, approved, { sessionId: opts?.sessionId, taskId: opts?.taskId, nextStatus: 'consumed' })
    },
    beginApprovedWrite(approved: ApprovedWrite, opts?: { sessionId?: string; taskId?: string }): ApprovalPreWriteCheck & { finish?: () => void } {
      const binding = approvedBindings.get(approved)
      if (!binding) {
        return { ok: false, reason: 'Không tìm thấy dấu duyệt hợp lệ cho thao tác ghi này.', requiresRefresh: true }
      }
      const res = verifyPreWriteBinding(binding, approved, { sessionId: opts?.sessionId, taskId: opts?.taskId, nextStatus: 'committing' })
      if (!res.ok) return res
      return {
        ...res,
        finish: () => {
          binding.status = 'consumed'
        }
      }
    }
  }
}

export type CommitApprovedWriteResult =
  | { ok: true; revision: FileRevision; writes: 1 }
  | { ok: false; reason: string; requiresRefresh?: boolean; approvedRevision?: string | null; currentRevision?: string | null; writes: 0 }

/**
 * Thực thi bước kiểm tra cuối + ghi nguyên tử qua `writeProjectFile`:
 * - Xác minh `mode === 'edit'`, `(sessionId, requestId, tool, path, beforeDigest, afterDigest)`, chưa bị tiêu thụ.
 * - Kiểm tra lại `resolveInside` và `r1 == current` trên đĩa trước khi ghi.
 * - Bất kỳ sai lệch nào (đổi sang `r2`, symlink ra ngoài, hoặc tái sử dụng quyết định cũ) đều trả `writes: 0`.
 */
export async function commitApprovedWrite(
  root: string,
  gate: Pick<ApprovalGate, 'verifyAndConsumeWrite' | 'beginApprovedWrite'>,
  approved: ApprovedWrite,
  opts: { sessionId?: string; taskId?: string; beforeRename?: () => void | Promise<void> } = {}
): Promise<CommitApprovedWriteResult> {
  const check = gate.beginApprovedWrite
    ? gate.beginApprovedWrite(approved, { sessionId: opts.sessionId, taskId: opts.taskId })
    : gate.verifyAndConsumeWrite?.(approved, { sessionId: opts.sessionId, taskId: opts.taskId })
  if (!check) {
    return { ok: false, reason: 'Cổng duyệt không hỗ trợ xác minh tiêu thụ một lần.', requiresRefresh: true, writes: 0 }
  }
  if (!check.ok) {
    return {
      ok: false,
      reason: check.reason,
      requiresRefresh: check.requiresRefresh,
      approvedRevision: check.approvedRevision,
      currentRevision: check.currentRevision,
      writes: 0
    }
  }
  try {
    approved.assertCurrent()
    const revision = await writeProjectFile(
      root,
      approved.path,
      approved.after,
      {
        eol: approved.file?.eol ?? '\n',
        bom: approved.file?.bom ?? false,
        expectedVersion: approved.file?.version ?? null
      },
      {
        beforeRename: opts.beforeRename,
        assertNotCancelled: () => approved.assertCurrent()
      }
    )
    return { ok: true, revision, writes: 1 }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      requiresRefresh: true,
      approvedRevision: approved.file?.version ?? null,
      writes: 0
    }
  } finally {
    if ('finish' in check && typeof check.finish === 'function') check.finish()
  }
}
