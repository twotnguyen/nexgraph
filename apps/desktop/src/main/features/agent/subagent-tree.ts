import { randomUUID } from 'node:crypto'
import type { AgentMode, TasksStatusMentionPayload, WorkspaceTrustStatus } from '@nexgraph/contracts/agent-types'
import type { SubagentTaskNode, SubagentTaskStatus, SubagentTaskTree } from '@nexgraph/contracts/m5-extensions'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import { WindowOwners } from './window-owners'

/**
 * Giới hạn runtime cố định cho cây subagent (Mốc 5 · G050 / K08 · SPEC_M5.md §5.1).
 * `SUBAGENT_FEATURE_ENABLED = true` sau khi đã hoàn thiện và kiểm chứng cô lập 3 tầng đóng `P0-16`
 * (`nexgraph_reader` chỉ đọc, `experimental.subagent_depth=1`, plugin `nexgraph-subagent-guard.js`, và tầng Main)
 * trên binary `opencode 2.6.7` ở cả Windows x64 và macOS arm64.
 */
export const MAX_DEPTH = 2
export const MAX_CONCURRENT_CHILDREN = 3
export const DEFAULT_MAX_TURNS = 8
export const HARD_MAX_TURNS = 20
export const DEFAULT_TIMEOUT_MS = 120_000
export const HARD_MAX_TIMEOUT_MS = 300_000
export const SUBAGENT_FEATURE_ENABLED = true as const
export const subagentFeatureEnabled = SUBAGENT_FEATURE_ENABLED

const READ_ONLY_PERMISSIONS = new Set([
  'read',
  'grep',
  'find',
  'ls',
  'graph',
  'nexgraph_read_file',
  'nexgraph_grep',
  'nexgraph_glob',
  'nexgraph_search',
  'nexgraph_get_node',
  'nexgraph_get_neighbors',
  'nexgraph_get_impact',
  'nexgraph_trace_flow',
  'nexgraph_list_routes',
  'nexgraph_list_screens',
  'nexgraph_get_architecture',
  'nexgraph_recall'
])

const WRITE_OR_DANGEROUS_PERMISSIONS = new Set([
  'edit',
  'write',
  'run_process',
  'shell',
  'webfetch',
  'websearch',
  'nexgraph_remember'
])

const ALWAYS_BLOCKED_PERMISSIONS = new Set([
  'subagent',
  'execute',
  'skill',
  'browser',
  'glob',
  'classify',
  'generate_image',
  'generate_video',
  'opencode_session_interrupt',
  'opencode_session_create',
  'opencode_session_prompt'
])

export type SubagentTreeErrorCode =
  | 'subagent_disabled'
  | 'permission_denied'
  | 'write_approval_required'
  | 'workspace_untrusted'
  | 'depth_limit_exceeded'
  | 'concurrency_limit_exceeded'
  | 'turn_limit_exceeded'
  | 'forbidden_owner'
  | 'task_not_found'
  | 'invalid_state'
  | 'invalid_scope'

export class SubagentTreeError extends Error {
  readonly code: SubagentTreeErrorCode

  constructor(code: SubagentTreeErrorCode, message: string) {
    super(message)
    this.name = 'SubagentTreeError'
    this.code = code
  }
}

export interface SubagentChildProfile {
  profileId?: string
  permissions: readonly string[]
  maxTurns?: number
  timeoutMs?: number
  scopePaths?: readonly string[]
}

export interface IntersectPermissionsOptions {
  parentAllowedTools?: readonly string[]
  workspaceTrust?: Pick<WorkspaceTrustStatus, 'trusted' | 'level'> | boolean
  hasApprovalGate?: boolean
  parentScopePaths?: readonly string[]
}

export interface PermissionIntersectionResult {
  parentMode: AgentMode
  effectivePermissions: string[]
  requestedPermissions: string[]
  deniedPermissions: Array<{ permission: string; reason: string }>
  containsWriteOrProcess: boolean
  allowedToSpawn: boolean
  denialReason?: string
  requiresApprovalGate: boolean
  requiresWorkspaceTrust: boolean
  workspaceTrusted: boolean
  readOnlyOnly: boolean
}

function normalizeRelScope(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  if (!cleaned || cleaned.includes('\0')) return null
  if (cleaned === '.' || cleaned === '/') return cleaned === '.' ? '.' : null
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return null
  const parts = cleaned.split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) return null
  return cleaned
}

function isScopeWithin(parentScope: string, childScope: string): boolean {
  if (parentScope === '.') return true
  if (childScope === '.') return false
  return childScope === parentScope || childScope.startsWith(`${parentScope}/`)
}

function isReadOnlyPermission(permission: string): boolean {
  if (READ_ONLY_PERMISSIONS.has(permission)) return true
  return permission.startsWith('nexgraph_') && permission !== 'nexgraph_remember'
}

/**
 * Tầng 1 · Giao quyền cha-con: `effective = parent ∩ child`.
 * - Nếu cha là `'ask'` hoặc `'plan'`: CẤM TUYỆT ĐỐI sinh con có `edit`/`write`/`run_process`/`shell`/`webfetch`/`websearch`/`nexgraph_remember`.
 * - Ở chế độ `'edit'`, mọi thao tác ghi/lệnh/mạng vẫn bắt buộc đi qua `ApprovalGate` cửa sổ sở hữu & `WorkspaceTrust`.
 */
export function intersectPermissions(
  parentMode: AgentMode,
  childProfile: SubagentChildProfile,
  options: IntersectPermissionsOptions = {}
): PermissionIntersectionResult {
  const workspaceTrusted =
    typeof options.workspaceTrust === 'boolean'
      ? options.workspaceTrust
      : Boolean(options.workspaceTrust?.trusted)
  const hasApprovalGate = options.hasApprovalGate ?? true
  const parentAllowedSet = options.parentAllowedTools
    ? new Set(options.parentAllowedTools.map((p) => p.trim()).filter(Boolean))
    : null

  const requestedPermissions: string[] = []
  const seenRequested = new Set<string>()
  for (const raw of childProfile.permissions ?? []) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed || seenRequested.has(trimmed)) continue
    seenRequested.add(trimmed)
    requestedPermissions.push(trimmed)
  }

  const effectivePermissions: string[] = []
  const deniedPermissions: Array<{ permission: string; reason: string }> = []
  let requestedWriteOrDangerous = false
  let containsWriteOrProcess = false

  for (const perm of requestedPermissions) {
    if (ALWAYS_BLOCKED_PERMISSIONS.has(perm)) {
      deniedPermissions.push({
        permission: perm,
        reason: 'Công cụ bị khóa cứng để giữ cô lập runtime subagent.'
      })
      continue
    }

    if (WRITE_OR_DANGEROUS_PERMISSIONS.has(perm)) {
      requestedWriteOrDangerous = true
      if (parentMode === 'ask' || parentMode === 'plan') {
        deniedPermissions.push({
          permission: perm,
          reason: `Chế độ cha "${parentMode}" chỉ đọc: cấm sinh subagent có quyền ${perm}.`
        })
        continue
      }
      if (parentAllowedSet && !parentAllowedSet.has(perm)) {
        deniedPermissions.push({
          permission: perm,
          reason: `Phiên cha không bật quyền ${perm}.`
        })
        continue
      }
      if (!workspaceTrusted) {
        deniedPermissions.push({
          permission: perm,
          reason: `Workspace chưa tin cậy (restricted): từ chối cấp quyền ${perm}.`
        })
        continue
      }
      if (!hasApprovalGate) {
        deniedPermissions.push({
          permission: perm,
          reason: `Thiếu ApprovalGate của cửa sổ sở hữu cho quyền ${perm}.`
        })
        continue
      }
      containsWriteOrProcess = true
      effectivePermissions.push(perm)
      continue
    }

    if (isReadOnlyPermission(perm)) {
      if (parentAllowedSet && !parentAllowedSet.has(perm)) {
        deniedPermissions.push({
          permission: perm,
          reason: `Phiên cha không bật công cụ đọc ${perm}.`
        })
        continue
      }
      effectivePermissions.push(perm)
      continue
    }

    deniedPermissions.push({
      permission: perm,
      reason: `Quyền "${perm}" không nằm trong danh sách cho phép (fail-closed).`
    })
  }

  let scopeDenial: string | undefined
  if (childProfile.scopePaths && childProfile.scopePaths.length > 0) {
    const parentScopes = (options.parentScopePaths ?? ['.'])
      .map(normalizeRelScope)
      .filter((item): item is string => item !== null)
    for (const rawChildScope of childProfile.scopePaths) {
      const normalizedChild = normalizeRelScope(rawChildScope)
      if (!normalizedChild || !parentScopes.some((p) => isScopeWithin(p, normalizedChild))) {
        scopeDenial = `Phạm vi "${escapeDisplayIdentifier(rawChildScope)}" vượt ngoài phạm vi được phép của phiên cha.`
        break
      }
    }
  }

  let allowedToSpawn = true
  let denialReason: string | undefined

  if (scopeDenial) {
    allowedToSpawn = false
    denialReason = scopeDenial
  } else if ((parentMode === 'ask' || parentMode === 'plan') && requestedWriteOrDangerous) {
    allowedToSpawn = false
    denialReason = `Phiên cha ở chế độ "${parentMode}" bị cấm sinh subagent yêu cầu quyền ghi, chạy lệnh hoặc truy cập web.`
  } else if (parentMode === 'edit' && requestedWriteOrDangerous && !workspaceTrusted) {
    allowedToSpawn = false
    denialReason = 'Workspace chưa được tin cậy: không thể sinh subagent có quyền ghi hoặc chạy lệnh.'
  } else if (parentMode === 'edit' && requestedWriteOrDangerous && !hasApprovalGate) {
    allowedToSpawn = false
    denialReason = 'Thiếu ApprovalGate của cửa sổ sở hữu: từ chối sinh subagent có quyền ghi.'
  } else if (effectivePermissions.length === 0) {
    allowedToSpawn = false
    denialReason = 'Giao quyền cha-con rỗng: không có công cụ hợp lệ để thực thi.'
  }

  return {
    parentMode,
    effectivePermissions,
    requestedPermissions,
    deniedPermissions,
    containsWriteOrProcess,
    allowedToSpawn,
    ...(denialReason ? { denialReason } : {}),
    requiresApprovalGate: containsWriteOrProcess,
    requiresWorkspaceTrust: containsWriteOrProcess,
    workspaceTrusted,
    readOnlyOnly: !containsWriteOrProcess
  }
}

export interface SubagentInterruptEvent {
  taskId: string
  sessionId: string
  ownerWebContentsId: number
  reason: string
}

export interface SubagentCompletionNotification {
  webContentsId: number
  taskId: string
  sessionId: string
  title: string
  status: 'completed' | 'failed'
}

export interface SubagentApprovalCheckInput {
  taskId: string
  sessionId: string
  ownerWebContentsId: number
  tool: string
  target?: string
}

export interface SubagentTreeManagerOptions {
  /** Khóa cứng mặc định `false` (P0-16) cho tới khi kiểm chứng xong binary `opencode` thật trên 2 OS. */
  subagentFeatureEnabled?: boolean
  maxDepth?: number
  maxConcurrentChildren?: number
  defaultMaxTurns?: number
  defaultTimeoutMs?: number
  isWindowFocused?: (webContentsId: number) => boolean
  onInterrupt?: (event: SubagentInterruptEvent) => void | Promise<void>
  onNotify?: (notification: SubagentCompletionNotification) => void
  checkApproval?: (input: SubagentApprovalCheckInput) => Promise<boolean> | boolean
  isWorkspaceTrusted?: (sessionId: string) => boolean
  isSourceAllowed?: (sourcePath: string, sessionId: string) => boolean
  now?: () => number
}

export interface CreateRootTaskInput {
  taskId?: string
  sessionId: string
  ownerWebContentsId: number
  title: string
  mode: AgentMode
  permissions?: readonly string[]
  maxTurns?: number
  timeoutMs?: number
  sourcesRead?: readonly string[]
  costUsd?: number | null
}

export interface SpawnChildTaskInput {
  taskId?: string
  parentTaskId: string
  ownerWebContentsId: number
  title: string
  parentMode: AgentMode
  childProfile: SubagentChildProfile
  parentAllowedTools?: readonly string[]
  parentScopePaths?: readonly string[]
  workspaceTrusted?: boolean
  hasApprovalGate?: boolean
}

export interface SubagentRuntimeEvent {
  taskId: string
  sessionId: string
  ownerWebContentsId: number
  seq: number
  kind: 'progress' | 'source_read' | 'cost' | 'completed' | 'failed' | 'retry'
  sourcePath?: string
  costUsd?: number | null
  error?: string
}

export interface UnfollowTaskResult {
  taskId: string
  following: false
  running: boolean
  cancelRequests: 0
}

export interface StopTreeResult {
  rootTaskId: string
  cancelledIds: string[]
  interruptCount: number
}

interface InternalTaskNode {
  taskId: string
  parentTaskId: string | null
  ownerWebContentsId: number
  sessionId: string
  depth: number
  title: string
  status: SubagentTaskStatus
  following: boolean
  permissionIntersection: string[]
  containsWriteOrProcess: boolean
  sourcesRead: string[]
  costUsd: number | null
  error: string | null
  maxTurns: number
  turnsUsed: number
  timeoutMs: number
  lastSeq: number
  notifiedCompletion: boolean
  childrenIds: string[]
  abortController: AbortController
  timeoutHandle?: ReturnType<typeof setTimeout>
  createdAt: number
}

function isActiveStatus(status: SubagentTaskStatus): boolean {
  return status === 'queued' || status === 'running'
}

function isTerminalStatus(status: SubagentTaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function clampTurns(requested: number | undefined, fallback: number): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return fallback
  return Math.min(HARD_MAX_TURNS, Math.max(1, Math.floor(requested)))
}

function clampTimeout(requested: number | undefined, fallback: number): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return fallback
  return Math.min(HARD_MAX_TIMEOUT_MS, Math.max(100, Math.floor(requested)))
}

/**
 * Quản lý cây subagent cô lập 3 tầng (M5 · G050 / K08):
 * 1. Giao quyền cha-con (`intersectPermissions` + `ApprovalGate` + `WorkspaceTrust`).
 * 2. Giới hạn runtime (`MAX_DEPTH = 2`, `MAX_CONCURRENT_CHILDREN = 3`, `maxTurns`, timeout, `stopTree`).
 * 3. Kiểm lại ở Main & `WindowOwners` (tách `unfollow` vs `cancel`, retry fresh state, chống notify trùng).
 */
export class SubagentTreeManager {
  readonly subagentFeatureEnabled: boolean
  readonly maxDepth: number
  readonly maxConcurrentChildren: number
  readonly defaultMaxTurns: number
  readonly defaultTimeoutMs: number

  private readonly sessionOwners = new WindowOwners<number>()
  private readonly nodes = new Map<string, InternalTaskNode>()
  private readonly sessionRoots = new Map<string, string[]>()
  private readonly opts: SubagentTreeManagerOptions
  private readonly now: () => number

  constructor(options: SubagentTreeManagerOptions = {}) {
    this.opts = options
    this.subagentFeatureEnabled = options.subagentFeatureEnabled === true
    this.maxDepth = typeof options.maxDepth === 'number' && options.maxDepth >= 0
      ? Math.min(MAX_DEPTH, Math.floor(options.maxDepth))
      : MAX_DEPTH
    this.maxConcurrentChildren = typeof options.maxConcurrentChildren === 'number' && options.maxConcurrentChildren >= 1
      ? Math.min(MAX_CONCURRENT_CHILDREN, Math.floor(options.maxConcurrentChildren))
      : MAX_CONCURRENT_CHILDREN
    this.defaultMaxTurns = clampTurns(options.defaultMaxTurns, DEFAULT_MAX_TURNS)
    this.defaultTimeoutMs = clampTimeout(options.defaultTimeoutMs, DEFAULT_TIMEOUT_MS)
    this.now = options.now ?? (() => Date.now())
  }

  /** Tạo tác vụ gốc (depth = 0) gắn chặt chủ sở hữu cửa sổ. */
  createRootTask(input: CreateRootTaskInput): SubagentTaskNode {
    if (!Number.isInteger(input.ownerWebContentsId) || input.ownerWebContentsId <= 0) {
      throw new SubagentTreeError('forbidden_owner', 'ownerWebContentsId không hợp lệ.')
    }
    const existingOwner = this.sessionOwners.ownerOf(input.sessionId)
    if (existingOwner !== undefined && existingOwner !== input.ownerWebContentsId) {
      throw new SubagentTreeError('forbidden_owner', 'Phiên đang thuộc một cửa sổ khác.')
    }
    this.sessionOwners.claim(input.sessionId, input.ownerWebContentsId)

    const taskId = input.taskId?.trim() || `task-${randomUUID()}`
    if (this.nodes.has(taskId)) {
      throw new SubagentTreeError('invalid_state', `Tác vụ ${taskId} đã tồn tại.`)
    }

    const basePermissions = input.permissions
      ? input.permissions.filter((p) => isReadOnlyPermission(p) && !ALWAYS_BLOCKED_PERMISSIONS.has(p))
      : ['read', 'grep', 'find', 'ls', 'graph']

    const node: InternalTaskNode = {
      taskId,
      parentTaskId: null,
      ownerWebContentsId: input.ownerWebContentsId,
      sessionId: input.sessionId,
      depth: 0,
      title: input.title,
      status: 'running',
      following: true,
      permissionIntersection: basePermissions,
      containsWriteOrProcess: false,
      sourcesRead: this.filterSources(input.sourcesRead ?? [], input.sessionId),
      costUsd: input.costUsd ?? null,
      error: null,
      maxTurns: clampTurns(input.maxTurns, this.defaultMaxTurns),
      turnsUsed: 0,
      timeoutMs: clampTimeout(input.timeoutMs, this.defaultTimeoutMs),
      lastSeq: 0,
      notifiedCompletion: false,
      childrenIds: [],
      abortController: new AbortController(),
      createdAt: this.now()
    }

    this.nodes.set(taskId, node)
    const roots = this.sessionRoots.get(input.sessionId) ?? []
    roots.push(taskId)
    this.sessionRoots.set(input.sessionId, roots)
    this.armTimeout(node)
    return this.toPublicNode(node, false)
  }

  /**
   * Sinh tác vụ con dưới `parentTaskId` sau khi qua đủ 3 tầng kiểm soát.
   * Khi `subagentFeatureEnabled === false` (P0-16), luôn từ chối sinh nhánh con.
   */
  spawnChild(input: SpawnChildTaskInput): SubagentTaskNode {
    if (!this.subagentFeatureEnabled) {
      throw new SubagentTreeError(
        'subagent_disabled',
        'Subagent đang bị khóa (P0-16 / Hoãn có điều kiện) cho tới khi kiểm chứng xong runtime OpenCode trên 2 OS.'
      )
    }

    const parent = this.requireOwnedNode(input.parentTaskId, input.ownerWebContentsId)
    if (!isActiveStatus(parent.status)) {
      throw new SubagentTreeError('invalid_state', 'Không thể sinh nhánh con từ tác vụ cha đã kết thúc.')
    }

    const nextDepth = parent.depth + 1
    if (nextDepth > this.maxDepth) {
      throw new SubagentTreeError(
        'depth_limit_exceeded',
        `Vượt quá độ sâu cây subagent tối đa (MAX_DEPTH = ${this.maxDepth}).`
      )
    }

    const activeChildren = parent.childrenIds
      .map((id) => this.nodes.get(id))
      .filter((child): child is InternalTaskNode => Boolean(child && isActiveStatus(child.status)))
    if (activeChildren.length >= this.maxConcurrentChildren) {
      throw new SubagentTreeError(
        'concurrency_limit_exceeded',
        `Đã đạt giới hạn nhánh con chạy đồng thời (MAX_CONCURRENT_CHILDREN = ${this.maxConcurrentChildren}).`
      )
    }

    const workspaceTrusted = input.workspaceTrusted ?? this.opts.isWorkspaceTrusted?.(parent.sessionId) ?? false
    const hasApprovalGate = input.hasApprovalGate ?? Boolean(this.opts.checkApproval)
    const intersection = intersectPermissions(input.parentMode, input.childProfile, {
      parentAllowedTools: input.parentAllowedTools ?? parent.permissionIntersection,
      parentScopePaths: input.parentScopePaths,
      workspaceTrust: workspaceTrusted,
      hasApprovalGate
    })

    if (!intersection.allowedToSpawn) {
      throw new SubagentTreeError(
        'permission_denied',
        intersection.denialReason ?? 'Giao quyền cha-con từ chối sinh subagent.'
      )
    }

    const taskId = input.taskId?.trim() || `sub-${randomUUID()}`
    if (this.nodes.has(taskId)) {
      throw new SubagentTreeError('invalid_state', `Tác vụ ${taskId} đã tồn tại.`)
    }

    const node: InternalTaskNode = {
      taskId,
      parentTaskId: parent.taskId,
      ownerWebContentsId: parent.ownerWebContentsId,
      sessionId: parent.sessionId,
      depth: nextDepth,
      title: input.title,
      status: 'running',
      following: true,
      permissionIntersection: intersection.effectivePermissions,
      containsWriteOrProcess: intersection.containsWriteOrProcess,
      sourcesRead: [],
      costUsd: null,
      error: null,
      maxTurns: clampTurns(input.childProfile.maxTurns, Math.min(parent.maxTurns, this.defaultMaxTurns)),
      turnsUsed: 0,
      timeoutMs: clampTimeout(input.childProfile.timeoutMs, Math.min(parent.timeoutMs, this.defaultTimeoutMs)),
      lastSeq: 0,
      notifiedCompletion: false,
      childrenIds: [],
      abortController: new AbortController(),
      createdAt: this.now()
    }

    parent.childrenIds.push(taskId)
    this.nodes.set(taskId, node)
    this.armTimeout(node)
    return this.toPublicNode(node, false)
  }

  /** Tầng 3 · Main kiểm lại quyền trước khi subagent gọi tool (chặn ghi ngầm không qua ApprovalGate & WorkspaceTrust). */
  async authorizeToolCall(input: {
    taskId: string
    ownerWebContentsId: number
    tool: string
    target?: string
  }): Promise<{ allowed: true }> {
    const node = this.requireOwnedNode(input.taskId, input.ownerWebContentsId)
    if (!isActiveStatus(node.status)) {
      throw new SubagentTreeError('invalid_state', 'Tác vụ đã dừng hoặc kết thúc.')
    }
    const tool = input.tool.trim()
    if (ALWAYS_BLOCKED_PERMISSIONS.has(tool) || !node.permissionIntersection.includes(tool)) {
      throw new SubagentTreeError('permission_denied', `Công cụ "${tool}" không nằm trong giao quyền của subagent.`)
    }

    if (WRITE_OR_DANGEROUS_PERMISSIONS.has(tool)) {
      if (this.opts.isWorkspaceTrusted && !this.opts.isWorkspaceTrusted(node.sessionId)) {
        throw new SubagentTreeError('workspace_untrusted', 'Workspace chưa tin cậy: chặn thao tác ghi/lệnh.')
      }
      if (!this.opts.checkApproval) {
        throw new SubagentTreeError('write_approval_required', 'Thiếu ApprovalGate của cửa sổ sở hữu.')
      }
      const approved = await this.opts.checkApproval({
        taskId: node.taskId,
        sessionId: node.sessionId,
        ownerWebContentsId: node.ownerWebContentsId,
        tool,
        target: input.target
      })
      if (!approved) {
        throw new SubagentTreeError('write_approval_required', `Người dùng từ chối duyệt công cụ ${tool}.`)
      }
    }
    return { allowed: true }
  }

  /** Tín hiệu hủy nội bộ (gắn với PTY / child process / request của nhánh). */
  getAbortSignal(taskId: string, actorWebContentsId: number): AbortSignal {
    return this.requireOwnedNode(taskId, actorWebContentsId).abortController.signal
  }

  /** Ghi nhận một lượt suy luận/gọi công cụ; vượt `maxTurns` sẽ dừng nhánh ngay. */
  recordTurn(taskId: string, actorWebContentsId: number): number {
    const node = this.requireOwnedNode(taskId, actorWebContentsId)
    if (!isActiveStatus(node.status)) {
      throw new SubagentTreeError('invalid_state', 'Tác vụ không còn chạy.')
    }
    node.turnsUsed += 1
    if (node.turnsUsed > node.maxTurns) {
      this.failSubtree(node, `Vượt trần lượt tối đa (${node.maxTurns} lượt).`)
      throw new SubagentTreeError('turn_limit_exceeded', `Tác vụ ${taskId} vượt trần ${node.maxTurns} lượt.`)
    }
    return node.turnsUsed
  }

  /**
   * Nhận sự kiện runtime theo đúng chủ sở hữu, phiên và thứ tự `seq` đơn điệu.
   * Hỗ trợ retry làm tươi trạng thái (`zed@b47d928833`) và chống phát trùng thông báo hoàn tất.
   */
  applyRuntimeEvent(event: SubagentRuntimeEvent): SubagentTaskNode {
    const node = this.requireOwnedNode(event.taskId, event.ownerWebContentsId)
    if (node.sessionId !== event.sessionId) {
      throw new SubagentTreeError('forbidden_owner', 'Sự kiện không khớp phiên sở hữu của tác vụ.')
    }
    if (!Number.isFinite(event.seq) || event.seq <= node.lastSeq) {
      return this.toPublicNode(node, true)
    }
    node.lastSeq = event.seq

    if (event.kind === 'retry') {
      if (node.status === 'failed' || node.status === 'cancelled') {
        node.status = 'running'
        node.error = null
        node.notifiedCompletion = false
        node.turnsUsed = 0
        node.abortController = new AbortController()
        this.armTimeout(node)
      }
      return this.toPublicNode(node, true)
    }

    if (event.kind === 'source_read' && event.sourcePath) {
      const allowed = this.opts.isSourceAllowed ? this.opts.isSourceAllowed(event.sourcePath, node.sessionId) : true
      if (allowed && !node.sourcesRead.includes(event.sourcePath)) {
        node.sourcesRead.push(event.sourcePath)
      }
      return this.toPublicNode(node, true)
    }

    if (event.kind === 'cost' && typeof event.costUsd === 'number' && Number.isFinite(event.costUsd)) {
      node.costUsd = event.costUsd
      return this.toPublicNode(node, true)
    }

    if (event.kind === 'completed') {
      return this.completeTask(node.taskId, event.ownerWebContentsId, {
        ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
        ...(event.sourcePath ? { sourcesRead: [event.sourcePath] } : {})
      })
    }

    if (event.kind === 'failed') {
      return this.failTask(node.taskId, event.ownerWebContentsId, event.error || 'Tác vụ con thất bại.')
    }

    return this.toPublicNode(node, true)
  }

  /**
   * Ngừng theo dõi trên UI: KHÔNG hủy tác vụ đang chạy, KHÔNG gửi lệnh interrupt/abort (`cancelRequests: 0`).
   */
  unfollowTask(taskId: string, actorWebContentsId: number): UnfollowTaskResult {
    const node = this.requireOwnedNode(taskId, actorWebContentsId)
    node.following = false
    return {
      taskId: node.taskId,
      following: false,
      running: isActiveStatus(node.status),
      cancelRequests: 0
    }
  }

  /**
   * Hủy tức thì nút `nodeId` và toàn bộ cây con trực thuộc (`stopTree`), phát tín hiệu interrupt tới mọi nhánh & PTY.
   * Không ghi đè nút đã `completed` trước khi lệnh hủy tới nơi.
   */
  stopTree(nodeId: string, actorWebContentsId?: number, reason = 'cancelled_by_user'): StopTreeResult {
    const root = actorWebContentsId !== undefined
      ? this.requireOwnedNode(nodeId, actorWebContentsId)
      : this.requireNode(nodeId)

    const cancelledIds: string[] = []
    let interruptCount = 0

    const visit = (current: InternalTaskNode): void => {
      for (const childId of current.childrenIds) {
        const child = this.nodes.get(childId)
        if (child) visit(child)
      }
      this.clearTimeoutFor(current)
      if (!current.abortController.signal.aborted) {
        current.abortController.abort(reason)
      }
      if (isActiveStatus(current.status)) {
        current.status = 'cancelled'
        current.error = null
        cancelledIds.push(current.taskId)
        interruptCount += 1
        void Promise.resolve(this.opts.onInterrupt?.({
          taskId: current.taskId,
          sessionId: current.sessionId,
          ownerWebContentsId: current.ownerWebContentsId,
          reason
        })).catch(() => {})
      }
    }

    visit(root)
    return { rootTaskId: root.taskId, cancelledIds, interruptCount }
  }

  /** Hủy cây tác vụ theo yêu cầu tường minh từ cửa sổ sở hữu (tách hẳn với `unfollowTask`). */
  cancelTree(taskId: string, actorWebContentsId: number, reason = 'cancelled_by_user'): StopTreeResult {
    return this.stopTree(taskId, actorWebContentsId, reason)
  }

  completeTask(
    taskId: string,
    actorWebContentsId: number,
    opts: { costUsd?: number | null; sourcesRead?: readonly string[] } = {}
  ): SubagentTaskNode {
    const node = this.requireOwnedNode(taskId, actorWebContentsId)
    if (opts.sourcesRead) {
      for (const src of opts.sourcesRead) {
        const allowed = this.opts.isSourceAllowed ? this.opts.isSourceAllowed(src, node.sessionId) : true
        if (allowed && !node.sourcesRead.includes(src)) node.sourcesRead.push(src)
      }
    }
    if (opts.costUsd !== undefined) node.costUsd = opts.costUsd

    // Hủy sát lúc hoàn tất: nếu đã hủy trước thì giữ cancelled; nếu đã completed thì idempotent không báo trùng.
    if (node.status === 'cancelled') return this.toPublicNode(node, true)
    const alreadyCompleted = node.status === 'completed'
    this.clearTimeoutFor(node)
    node.status = 'completed'
    node.error = null

    if (!alreadyCompleted) {
      this.notifyOnce(node, 'completed')
    }
    return this.toPublicNode(node, true)
  }

  failTask(taskId: string, actorWebContentsId: number, errorMessage: string): SubagentTaskNode {
    const node = this.requireOwnedNode(taskId, actorWebContentsId)
    if (node.status === 'cancelled' || node.status === 'completed') {
      return this.toPublicNode(node, true)
    }
    this.clearTimeoutFor(node)
    node.status = 'failed'
    node.error = errorMessage
    this.notifyOnce(node, 'failed')
    return this.toPublicNode(node, true)
  }

  retryTask(taskId: string, actorWebContentsId: number): SubagentTaskNode {
    const node = this.requireOwnedNode(taskId, actorWebContentsId)
    if (node.status !== 'failed' && node.status !== 'cancelled') {
      throw new SubagentTreeError('invalid_state', 'Chỉ có thể thử lại tác vụ đã lỗi hoặc đã hủy.')
    }
    node.status = 'running'
    node.error = null
    node.notifiedCompletion = false
    node.turnsUsed = 0
    node.abortController = new AbortController()
    this.armTimeout(node)
    return this.toPublicNode(node, true)
  }

  /** Trả cây `@tasks.status` chỉ đọc; luôn lọc lại `sources_read` theo `SourcePolicy` hiện hành. */
  getTree(sessionId: string, actorWebContentsId?: number, opts: { recheckSources?: boolean } = {}): SubagentTaskTree {
    const owner = this.sessionOwners.ownerOf(sessionId)
    if (actorWebContentsId !== undefined && owner !== undefined && owner !== actorWebContentsId) {
      throw new SubagentTreeError('forbidden_owner', 'Cửa sổ hiện tại không sở hữu cây tác vụ của phiên này.')
    }
    const rootIds = this.sessionRoots.get(sessionId) ?? []
    const recheck = opts.recheckSources !== false
    const roots = rootIds
      .map((id) => this.nodes.get(id))
      .filter((node): node is InternalTaskNode => Boolean(node))
      .map((node) => this.toPublicNode(node, recheck))

    return {
      session_id: sessionId,
      max_depth: this.maxDepth,
      max_children: this.maxConcurrentChildren,
      subagent_enabled: this.subagentFeatureEnabled,
      roots
    }
  }

  buildTasksStatusMention(sessionId: string, actorWebContentsId?: number): TasksStatusMentionPayload {
    return {
      mention: '@tasks.status',
      readOnly: true,
      tree: this.getTree(sessionId, actorWebContentsId, { recheckSources: true })
    }
  }

  /** Dọn toàn bộ cây tác vụ thuộc một cửa sổ khi đóng/reload; giữ nguyên tuyệt đối cửa sổ khác. */
  releaseWindow(webContentsId: number): string[] {
    const releasedSessions = this.sessionOwners.release(webContentsId)
    for (const sessionId of releasedSessions) {
      const rootIds = this.sessionRoots.get(sessionId) ?? []
      for (const rootId of rootIds) {
        if (this.nodes.has(rootId)) {
          this.stopTree(rootId, undefined, 'window_closed')
          this.deleteSubtree(rootId)
        }
      }
      this.sessionRoots.delete(sessionId)
    }
    return releasedSessions
  }

  ownerOfSession(sessionId: string): number | undefined {
    return this.sessionOwners.ownerOf(sessionId)
  }

  dispose(): void {
    for (const node of this.nodes.values()) {
      this.clearTimeoutFor(node)
      if (!node.abortController.signal.aborted) {
        node.abortController.abort('disposed')
      }
    }
    this.nodes.clear()
    this.sessionRoots.clear()
    this.sessionOwners.clear()
  }

  private requireNode(taskId: string): InternalTaskNode {
    const node = this.nodes.get(taskId)
    if (!node) throw new SubagentTreeError('task_not_found', `Không tìm thấy tác vụ ${taskId}.`)
    return node
  }

  private requireOwnedNode(taskId: string, actorWebContentsId: number): InternalTaskNode {
    const node = this.requireNode(taskId)
    const sessionOwner = this.sessionOwners.ownerOf(node.sessionId)
    if (node.ownerWebContentsId !== actorWebContentsId || (sessionOwner !== undefined && sessionOwner !== actorWebContentsId)) {
      throw new SubagentTreeError('forbidden_owner', 'Cửa sổ không phải chủ sở hữu của tác vụ này.')
    }
    return node
  }

  private failSubtree(root: InternalTaskNode, reason: string): void {
    this.stopTree(root.taskId, undefined, reason)
    root.status = 'failed'
    root.error = reason
    this.notifyOnce(root, 'failed')
  }

  private armTimeout(node: InternalTaskNode): void {
    this.clearTimeoutFor(node)
    const timer = setTimeout(() => {
      if (!isActiveStatus(node.status)) return
      this.stopTree(node.taskId, undefined, 'timeout')
      node.status = 'failed'
      node.error = `Tác vụ vượt quá thời gian giới hạn (${node.timeoutMs} ms).`
      this.notifyOnce(node, 'failed')
    }, node.timeoutMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
    node.timeoutHandle = timer
  }

  private clearTimeoutFor(node: InternalTaskNode): void {
    if (node.timeoutHandle !== undefined) {
      clearTimeout(node.timeoutHandle)
      node.timeoutHandle = undefined
    }
  }

  private notifyOnce(node: InternalTaskNode, status: 'completed' | 'failed'): void {
    if (!node.following || node.notifiedCompletion) return
    const focused = this.opts.isWindowFocused?.(node.ownerWebContentsId) ?? false
    if (focused) return
    node.notifiedCompletion = true
    this.opts.onNotify?.({
      webContentsId: node.ownerWebContentsId,
      taskId: node.taskId,
      sessionId: node.sessionId,
      title: escapeDisplayIdentifier(node.title),
      status
    })
  }

  private filterSources(sources: readonly string[], sessionId: string): string[] {
    const out: string[] = []
    for (const src of sources) {
      if (!src || out.includes(src)) continue
      if (this.opts.isSourceAllowed && !this.opts.isSourceAllowed(src, sessionId)) continue
      out.push(src)
    }
    return out
  }

  private deleteSubtree(nodeId: string): void {
    const node = this.nodes.get(nodeId)
    if (!node) return
    for (const childId of node.childrenIds) {
      this.deleteSubtree(childId)
    }
    this.clearTimeoutFor(node)
    this.nodes.delete(nodeId)
  }

  private toPublicNode(node: InternalTaskNode, recheckSources: boolean): SubagentTaskNode {
    const sourcesRead = recheckSources
      ? this.filterSources(node.sourcesRead, node.sessionId)
      : [...node.sourcesRead]
    const children = node.childrenIds
      .map((id) => this.nodes.get(id))
      .filter((child): child is InternalTaskNode => Boolean(child))
      .map((child) => this.toPublicNode(child, recheckSources))

    return {
      task_id: node.taskId,
      parent_task_id: node.parentTaskId,
      owner_web_contents_id: node.ownerWebContentsId,
      session_id: node.sessionId,
      depth: node.depth,
      title: escapeDisplayIdentifier(node.title),
      status: isTerminalStatus(node.status) || isActiveStatus(node.status) || node.status === 'unfollowed'
        ? node.status
        : 'running',
      read_only: true,
      following: node.following,
      permission_intersection: [...node.permissionIntersection],
      sources_read: sourcesRead.map((src) => escapeDisplayIdentifier(src)),
      cost_usd: node.costUsd,
      error: node.error ? escapeDisplayIdentifier(node.error) : null,
      children
    }
  }
}

/** Định dạng chuỗi tóm tắt chỉ đọc cho `@tasks.status` (không chứa bí mật, đã thoát ký tự Bidi/ẩn). */
export function formatTasksStatusText(tree: SubagentTaskTree): string {
  const lines: string[] = [
    `## @tasks.status (chỉ đọc · session ${escapeDisplayIdentifier(tree.session_id)})`,
    `- Trạng thái subagent: ${tree.subagent_enabled ? 'Bật (đã qua kiểm chứng 3 tầng)' : 'Hoãn có điều kiện (tắt mặc định · P0-16)'}`,
    `- Giới hạn cây: tối đa ${tree.max_depth} tầng · ${tree.max_children} nhánh con đồng thời`
  ]
  const walk = (node: SubagentTaskNode, indent: string) => {
    const followLabel = node.following ? 'đang theo dõi' : 'bỏ theo dõi'
    const costLabel = typeof node.cost_usd === 'number' ? `$${node.cost_usd.toFixed(4)}` : '—'
    lines.push(
      `${indent}- [${node.status} · ${followLabel}] ${escapeDisplayIdentifier(node.title)} (depth=${node.depth}, cost=${costLabel}, nguồn=${node.sources_read.length})`
    )
    if (node.sources_read.length > 0) {
      lines.push(`${indent}  Nguồn đã đọc: ${node.sources_read.map((s) => escapeDisplayIdentifier(s)).join(', ')}`)
    }
    if (node.error) {
      lines.push(`${indent}  Lỗi: ${escapeDisplayIdentifier(node.error)}`)
    }
    for (const child of node.children) walk(child, `${indent}  `)
  }
  if (tree.roots.length === 0) {
    lines.push('- Chưa có tác vụ nền nào trong phiên.')
  } else {
    for (const root of tree.roots) walk(root, '')
  }
  return lines.join('\n')
}
