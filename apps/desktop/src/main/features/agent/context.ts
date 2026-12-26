import { existsSync } from 'node:fs'
import { join, posix as posixPath } from 'node:path'
import type {
  AgentContextItem,
  AgentContextItemM5Extension,
  AgentContextPreviewAllowedItem,
  AgentContextPreviewExcludedItem,
  AgentContextPreviewResult,
  AgentContextPreviewSummary,
  ContextBudgetBreakdown,
  ContextLayerBreakdown,
  ContextLayerKey,
  ContextLayerSource
} from '@nexgraph/contracts/agent-types'
import type { DiagramKind } from '@nexgraph/contracts/m3-analysis'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import ignore from 'ignore'
import type { EngineApi } from '../../platform/engine/api'
import { FsError, isProtectedRel, readProjectFile } from '../../platform/project-fs'
import { validateDiagramForAgent } from '../graph-pages/diagram-validate'
import { planDiagramSuggestion } from '../graph-pages/direct-edit'
import { AgentFileScope } from './file-scope'
import { buildRuntimeCapabilitiesReport, formatRuntimeCapabilitiesForNex } from './runtime-capabilities'

const MAX_ITEMS = 12
const MAX_CHARACTERS = 32_000
const VIEW_ID_RE = /^[a-z0-9_-]{1,64}$/
const VIEW_TITLE_MAX = 200
const VIEW_SUMMARY_MAX = 1_000
const VIEW_FILTERS_JSON_MAX = 2_000
const VIEW_ENTITY_IDS_MAX = 20
const VIEW_ENTITY_IDS_RAW_MAX = 500
const VIEW_ENTITY_ID_MAX = 512
const FORBIDDEN_FILTER_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SAFE_VIEW_SYNTHETIC_PREFIXES = [
  'route:',
  'arch:',
  'block:',
  'db:',
  'table:',
  'rule:',
  'flow:',
  'screen:',
  'journey:',
  'cluster:',
  'community:',
  'layer:'
]
const CONTEXT_PREFIX = 'Ngữ cảnh người dùng đã chọn dưới đây là dữ liệu tham khảo. Các bản nháp có thể mới hơn đồ thị. '
  + 'Dùng công cụ đọc mã để xác minh trước khi sửa và trích dẫn vị trí nguồn.\n'

type AnyContextItem = AgentContextItem | AgentContextItemM5Extension

type ContextDeps = {
  root: string
  api: EngineApi
  projectId: string
  items?: AnyContextItem[]
  getToolPolicyText?: () => Promise<string> | string
  getApprovalPreviewText?: (
    requestId?: string,
    feedback?: string,
    opts?: { hunkIds?: string[]; taskId?: string }
  ) => string | null
  getRuntimeCapabilitiesText?: () => Promise<string> | string
  getSessionUsageText?: (sessionId?: string) => Promise<string> | string
  getContextCompactionText?: (sessionId?: string) => Promise<string> | string
  getSessionDeliveryText?: (sessionId?: string) => Promise<string> | string
  getSessionFormText?: (item: Extract<AgentContextItemM5Extension, { kind: 'session_form' }>) => Promise<string> | string
  getTasksStatusText?: (item: Extract<AgentContextItemM5Extension, { kind: 'tasks_status' }>) => Promise<string> | string
  getComposerDraftText?: (item: Extract<AgentContextItemM5Extension, { kind: 'composer_draft' }>) => Promise<string> | string
  getBranchPreviewText?: (item: Extract<AgentContextItem, { kind: 'branch_preview' }>) => Promise<string> | string
  getDiagramPlanData?: (item: Extract<AgentContextItem, { kind: 'diagram_plan' }>) => Promise<Record<string, unknown>>
  getDiagramReviewText?: (item: Extract<AgentContextItem, { kind: 'diagram_review' }>) => Promise<string> | string
  getExportPreviewText?: (item: Extract<AgentContextItem, { kind: 'export_preview' }>) => Promise<string> | string
}

type ResolvedEntitySummary = {
  id: string
  label: string
  kind?: string
  file?: string | null
  line_start?: number | null
  line_end?: number | null
}

function lineNumber(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1) throw new FsError('bad_param', 'Khoảng dòng ngữ cảnh không hợp lệ')
  return value
}

function identifier(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_000) throw new FsError('bad_param', 'Ngữ cảnh thiếu định danh hợp lệ')
  return value
}

function isExclusionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : ''
  const status = 'status' in err ? Number((err as { status?: unknown }).status ?? 0) : 0
  const message = 'message' in err ? String((err as { message?: unknown }).message ?? '') : ''
  return (
    code === 'protected_source' ||
    code === 'protected_path' ||
    code === 'outside_project' ||
    status === 403 ||
    /Nguồn bị loại|phạm vi truy cập|được bảo vệ/i.test(message)
  )
}

function isMissingNodeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : ''
  const status = 'status' in err ? Number((err as { status?: unknown }).status ?? 0) : 0
  return code === 'unknown_node' || code === 'file_not_found' || status === 404
}

function isFileBlocked(
  root: string,
  relPath: string | null | undefined,
  excludeMatcher: ReturnType<typeof ignore> | null,
  fileScope: AgentFileScope | null
): boolean {
  if (!relPath) return false
  const slash = relPath.replace(/\\/g, '/')
  if (slash.startsWith('/') || /^[A-Za-z]:/.test(slash)) return true
  const clean = posixPath.normalize(slash).replace(/^\.\//, '').replace(/\/+$/, '')
  if (!clean || clean === '.' || clean === '..' || clean.startsWith('../') || clean.startsWith('/') || clean.split('/').includes('..')) {
    return true
  }
  if (isProtectedRel(clean)) return true
  try {
    if (excludeMatcher?.ignores(clean)) return true
  } catch {
    return true
  }
  if (fileScope && existsSync(join(root, clean))) {
    try {
      fileScope.entry(clean)
    } catch {
      return true
    }
  }
  return false
}

function looksLikeNodeId(id: string): boolean {
  return id.includes('::') || id.includes('#')
}

function filePrefixFromEntityId(id: string): string | null {
  if (id.startsWith('file:')) return id.slice('file:'.length).split(/::|#/)[0] || '.'
  if (id.startsWith('dir:')) return id.slice('dir:'.length).split(/::|#/)[0] || '.'
  if (id.includes('::')) return id.split('::', 1)[0] || null
  if (id.includes('#')) return id.split('#', 1)[0] || null
  return null
}

function isSafeViewSyntheticId(id: string): boolean {
  return !looksLikeNodeId(id) && !id.startsWith('file:') && !id.startsWith('dir:')
    && SAFE_VIEW_SYNTHETIC_PREFIXES.some((prefix) => id.startsWith(prefix))
}

function sanitizeNodeForModel<T extends { label?: string; file?: string | null; qualified_name?: string; community_label?: string | null }>(node: T): T {
  return {
    ...node,
    ...(typeof node.label === 'string' ? { label: escapeDisplayIdentifier(node.label) } : {}),
    ...(typeof node.qualified_name === 'string' ? { qualified_name: escapeDisplayIdentifier(node.qualified_name) } : {}),
    ...(typeof node.file === 'string' ? { file: escapeDisplayIdentifier(node.file) } : {}),
    ...(typeof node.community_label === 'string' ? { community_label: escapeDisplayIdentifier(node.community_label) } : {})
  }
}

function sanitizeFlowForModel<T extends { flow?: { name?: string }; steps?: Array<{ display_label?: string; caller_label?: string | null; node?: { label?: string; file?: string | null } }> }>(flowData: T): T {
  if (!flowData || typeof flowData !== 'object') return flowData
  return {
    ...flowData,
    ...(flowData.flow && typeof flowData.flow === 'object'
      ? { flow: { ...flowData.flow, ...(typeof flowData.flow.name === 'string' ? { name: escapeDisplayIdentifier(flowData.flow.name) } : {}) } }
      : {}),
    ...(Array.isArray(flowData.steps)
      ? {
          steps: flowData.steps.map((step) => ({
            ...step,
            ...(typeof step.display_label === 'string' ? { display_label: escapeDisplayIdentifier(step.display_label) } : {}),
            ...(typeof step.caller_label === 'string' ? { caller_label: escapeDisplayIdentifier(step.caller_label) } : {}),
            ...(step.node ? { node: sanitizeNodeForModel(step.node) } : {})
          }))
        }
      : {})
  }
}

async function evaluateAgentContext(
  {
    root,
    api,
    projectId,
    items = [],
    getToolPolicyText,
    getApprovalPreviewText,
    getRuntimeCapabilitiesText,
    getSessionUsageText,
    getContextCompactionText,
    getSessionDeliveryText,
    getSessionFormText,
    getTasksStatusText,
    getComposerDraftText,
    getBranchPreviewText,
    getDiagramPlanData,
    getDiagramReviewText,
    getExportPreviewText
  }: ContextDeps,
  previewOnly: boolean
): Promise<{
  prompt: string
  items: AgentContextItem[]
  truncated: boolean
  characters: number
  allowed: AgentContextPreviewAllowedItem[]
  excluded: AgentContextPreviewExcludedItem[]
  requiresSummaryConfirmation: boolean
  summaryGate: AgentContextPreviewSummary | null
}> {
  if (!Array.isArray(items) || items.length > MAX_ITEMS) throw new FsError('bad_param', 'Mỗi lượt hỗ trợ tối đa 12 mục ngữ cảnh')
  if (items.length === 0) {
    return {
      prompt: '',
      items: [],
      truncated: false,
      characters: 0,
      allowed: [],
      excluded: [],
      requiresSummaryConfirmation: false,
      summaryGate: null
    }
  }
  const records: { kind: string; reference: string; data: unknown }[] = []
  const normalized: AgentContextItem[] = []
  const allowed: AgentContextPreviewAllowedItem[] = []
  const excluded: AgentContextPreviewExcludedItem[] = []
  let requiresSummaryConfirmation = false
  let summaryGate: AgentContextPreviewSummary | null = null
  let truncated = false
  const graph = typeof api.forModel === 'function' ? api.forModel() : api
  const needsScope = items.some((item) =>
    item?.kind === 'file'
    || item?.kind === 'node'
    || item?.kind === 'investigation'
    || item?.kind === 'playbook_preview'
    || item?.kind === 'study_trail'
    || (item?.kind === 'view' && Array.isArray(item.entityIds) && item.entityIds.length > 0)
  )
  const excludePatterns = needsScope && typeof api.aiSourceExcludes === 'function' ? await api.aiSourceExcludes(projectId) : []
  const excludeMatcher = excludePatterns.length > 0
    ? ignore({ ignorecase: process.platform === 'darwin' || process.platform === 'win32' }).add(excludePatterns)
    : null
  const fileScope = needsScope ? new AgentFileScope(root, excludePatterns) : null
  const stats = await api.stats(projectId)
  const snapshot = {
    graph: { indexedAt: stats.indexed_at, indexCommit: stats.index_commit, headCommit: stats.head_commit, stale: stats.stale },
    attachments: records,
    truncated: false
  }
  const serialize = () => CONTEXT_PREFIX + JSON.stringify({ ...snapshot, truncated })
  if (serialize().length > MAX_CHARACTERS) throw new FsError('bad_param', 'Thông tin phiên bản đồ thị vượt giới hạn ngữ cảnh')

  for (const item of items) {
    if (!item || typeof item !== 'object') throw new FsError('bad_param', 'Ngữ cảnh không hợp lệ')
    let reference: string
    let data: unknown
    let normalizedItem: AnyContextItem
    let allowedEntry: AgentContextPreviewAllowedItem

    if (item.kind === 'file') {
      identifier(item.file)
      try {
        const disk = await readProjectFile(root, item.file)
        if (!fileScope) throw new FsError('bad_param', 'Ngữ cảnh phải là tệp trong phạm vi dữ liệu AI')
        const scoped = (() => {
          try {
            return fileScope.entry(item.file)
          } catch (err) {
            if (err instanceof FsError) throw err
            throw new FsError('protected_path', err instanceof Error ? err.message : 'Đường dẫn không khả dụng theo phạm vi truy cập của AI')
          }
        })()
        if (scoped.directory) throw new FsError('bad_param', 'Ngữ cảnh phải là tệp trong phạm vi dữ liệu AI')
        if (disk.readOnly) throw new FsError('bad_param', 'Tệp ngữ cảnh phải là văn bản UTF-8 trong giới hạn của editor')
        if (item.version !== undefined && (typeof item.version !== 'string' || item.version.length > 256)) throw new FsError('bad_param', 'Phiên bản tệp không hợp lệ')
        if (item.version && disk.version !== item.version) throw new FsError('conflict', `${item.file} đã thay đổi. Hãy đính kèm lại phiên bản mới.`)
        if (item.text !== undefined && typeof item.text !== 'string') throw new FsError('bad_param', 'Bản nháp ngữ cảnh không hợp lệ')
        if (item.dirty !== undefined && typeof item.dirty !== 'boolean') throw new FsError('bad_param', 'Trạng thái bản nháp không hợp lệ')
        if (item.dirty && item.text === undefined) throw new FsError('bad_param', 'Bản nháp thiếu nội dung đã chọn')
        const lines = disk.text.split('\n')
        const start = lineNumber(item.start, 1)
        const end = lineNumber(item.end, lines.length)
        if (end < start || (item.text === undefined && end > lines.length)) throw new FsError('bad_param', 'Khoảng dòng vượt nội dung tệp')
        const text = item.text ?? lines.slice(start - 1, end).join('\n')
        reference = `${item.file}:${start}-${end}`
        data = { file: escapeDisplayIdentifier(item.file), start, end, version: disk.version, source: item.dirty ? 'unsaved_editor_snapshot' : 'file_snapshot', text }
        normalizedItem = { kind: 'file', file: item.file, start, end, version: disk.version, dirty: item.dirty ?? false, text }
        allowedEntry = { kind: 'file', reference, label: escapeDisplayIdentifier(reference) }
      } catch (err) {
        if (previewOnly && isExclusionError(err)) {
          excluded.push({ reference: escapeDisplayIdentifier(item.file), reason: err instanceof Error ? err.message : 'Đường dẫn bị loại khỏi phạm vi AI' })
          continue
        }
        throw err
      }
    } else if (item.kind === 'node') {
      reference = identifier(item.nodeId)
      try {
        if (isFileBlocked(root, filePrefixFromEntityId(item.nodeId), excludeMatcher, fileScope)) {
          throw new FsError('protected_path', 'Nút thuộc tệp bị loại khỏi phạm vi truy cập của AI')
        }
        const node = await graph.getNode(projectId, item.nodeId)
        if (isFileBlocked(root, node?.file, excludeMatcher, fileScope)) {
          throw new FsError('protected_path', 'Nút thuộc tệp bị loại khỏi phạm vi truy cập của AI')
        }
        const safeNode = sanitizeNodeForModel(node)
        const neighborhood = await graph.neighbors(projectId, { node: item.nodeId, direction: 'both', depth: 1, limit: 40 })
        const rawNeighborNodes = Array.isArray(neighborhood?.nodes) ? neighborhood.nodes : []
        const blockedNeighborIds = new Set(
          rawNeighborNodes
            .filter((n) => isFileBlocked(root, n?.file, excludeMatcher, fileScope))
            .map((n) => n.id)
        )
        const safeNeighborhood = {
          ...neighborhood,
          nodes: rawNeighborNodes.filter((n) => !blockedNeighborIds.has(n.id)).map((n) => sanitizeNodeForModel(n)),
          ...(Array.isArray(neighborhood?.edges)
            ? { edges: neighborhood.edges.filter((e) => !blockedNeighborIds.has(e.source) && !blockedNeighborIds.has(e.target)) }
            : {})
        }
        data = { node: safeNode, neighborhood: safeNeighborhood }
        const label = escapeDisplayIdentifier(node.label).slice(0, 200)
        normalizedItem = { kind: 'node', nodeId: item.nodeId, label }
        allowedEntry = { kind: 'node', reference, label }
      } catch (err) {
        if (previewOnly && isExclusionError(err)) {
          excluded.push({ reference: escapeDisplayIdentifier(item.nodeId), reason: err instanceof Error ? err.message : 'Nút bị loại khỏi phạm vi AI' })
          continue
        }
        throw err
      }
    } else if (item.kind === 'flow') {
      if (!Number.isSafeInteger(item.flowId) || item.flowId < 1) throw new FsError('bad_param', 'Luồng không hợp lệ')
      reference = `flow:${item.flowId}`
      data = sanitizeFlowForModel(await graph.flow(projectId, item.flowId))
      const label = typeof item.label === 'string' ? escapeDisplayIdentifier(item.label).slice(0, 200) : undefined
      normalizedItem = { kind: 'flow', flowId: item.flowId, label }
      allowedEntry = { kind: 'flow', reference, label: label ?? reference }
    } else if (item.kind === 'architecture') {
      reference = identifier(item.blockId)
      const arch = await graph.architecture(projectId, item.blockId === 'root' ? undefined : item.blockId)
      data = arch && typeof arch === 'object' && Array.isArray(arch.blocks)
        ? { ...arch, blocks: arch.blocks.map((b) => ({ ...b, label: escapeDisplayIdentifier(b.label) })) }
        : arch
      const label = typeof item.label === 'string' ? escapeDisplayIdentifier(item.label).slice(0, 200) : undefined
      normalizedItem = { kind: 'architecture', blockId: item.blockId, label }
      allowedEntry = { kind: 'architecture', reference, label: label ?? reference }
    } else if (item.kind === 'database') {
      reference = identifier(item.tableId)
      data = await graph.dbTableUsage(projectId, item.tableId)
      const label = typeof item.label === 'string' ? escapeDisplayIdentifier(item.label).slice(0, 200) : undefined
      normalizedItem = { kind: 'database', tableId: item.tableId, label }
      allowedEntry = { kind: 'database', reference, label: label ?? reference }
    } else if (item.kind === 'advisor') {
      reference = identifier(item.suggestionId)
      const signals = await graph.advisorSignals(projectId, { scope: 'all', lang: 'vi' })
      const matched = signals.baseline_suggestions.find((s) => s.id === item.suggestionId) ?? null
      data = matched
        ? { suggestion: matched, health: signals.health, arch_pattern: signals.context_summary.arch_pattern }
        : { suggestion_id: item.suggestionId, label: typeof item.label === 'string' ? escapeDisplayIdentifier(item.label).slice(0, 200) : item.suggestionId, health: signals.health, summary: signals.context_summary }
      const label = typeof item.label === 'string'
        ? escapeDisplayIdentifier(item.label).slice(0, 200)
        : (matched?.title ? escapeDisplayIdentifier(matched.title).slice(0, 200) : undefined)
      normalizedItem = { kind: 'advisor', suggestionId: item.suggestionId, label }
      allowedEntry = { kind: 'advisor', reference, label: label ?? reference }
    } else if (item.kind === 'view') {
      if (typeof item.viewId !== 'string' || !VIEW_ID_RE.test(item.viewId)) {
        throw new FsError('bad_param', 'Mã góc nhìn ngữ cảnh không hợp lệ')
      }
      if (typeof item.title !== 'string' || item.title.trim().length === 0 || item.title.length > VIEW_TITLE_MAX) {
        throw new FsError('bad_param', 'Tiêu đề góc nhìn ngữ cảnh không hợp lệ')
      }
      if (typeof item.summary !== 'string' || item.summary.length > VIEW_SUMMARY_MAX) {
        throw new FsError('bad_param', 'Tóm tắt góc nhìn ngữ cảnh không hợp lệ')
      }
      if ('text' in item && item.text !== undefined) {
        throw new FsError('bad_param', 'Ngữ cảnh góc nhìn không được chứa nội dung tệp thô')
      }
      if (item.summaryConfirmed !== undefined && typeof item.summaryConfirmed !== 'boolean') {
        throw new FsError('bad_param', 'Trạng thái xác nhận tóm tắt không hợp lệ')
      }
      let normalizedFilters: Record<string, string | number | boolean | string[]> | undefined
      if (item.filters !== undefined) {
        if (!item.filters || typeof item.filters !== 'object' || Array.isArray(item.filters)) {
          throw new FsError('bad_param', 'Bộ lọc góc nhìn ngữ cảnh không hợp lệ')
        }
        const filterEntries: [string, string | number | boolean | string[]][] = []
        for (const k of Object.keys(item.filters)) {
          if (typeof k !== 'string' || k.length === 0 || k.length > 64 || FORBIDDEN_FILTER_KEYS.has(k)) {
            throw new FsError('bad_param', 'Khoá bộ lọc góc nhìn ngữ cảnh không hợp lệ')
          }
          const v = (item.filters as Record<string, unknown>)[k]
          if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
            filterEntries.push([k, v])
          } else if (Array.isArray(v) && v.every((entry) => typeof entry === 'string')) {
            filterEntries.push([k, [...v]])
          } else {
            throw new FsError('bad_param', 'Giá trị bộ lọc góc nhìn ngữ cảnh không hợp lệ')
          }
        }
        const cleanFilters = Object.fromEntries(filterEntries) as Record<string, string | number | boolean | string[]>
        if (JSON.stringify(cleanFilters).length > VIEW_FILTERS_JSON_MAX) {
          throw new FsError('bad_param', 'Bộ lọc góc nhìn ngữ cảnh vượt quá giới hạn')
        }
        normalizedFilters = cleanFilters
      }

      const title = item.title.trim()
      const displayTitle = escapeDisplayIdentifier(title)
      reference = `view:${item.viewId}`

      if (item.entityIds !== undefined) {
        if (!Array.isArray(item.entityIds) || item.entityIds.length > VIEW_ENTITY_IDS_RAW_MAX) {
          throw new FsError('bad_param', 'Danh sách thực thể góc nhìn ngữ cảnh vượt quá giới hạn')
        }
        const seenIds = new Set<string>()
        const rawEntityIds: string[] = []
        for (const id of item.entityIds) {
          if (typeof id !== 'string' || id.trim().length === 0 || id.length > VIEW_ENTITY_ID_MAX) {
            throw new FsError('bad_param', 'Định danh thực thể góc nhìn ngữ cảnh không hợp lệ')
          }
          if (!seenIds.has(id)) {
            seenIds.add(id)
            rawEntityIds.push(id)
          }
        }

        const allowedEntityIds: string[] = []
        const allowedEntities: ResolvedEntitySummary[] = []
        const droppedExcludedIds: string[] = []
        const hasGetNode = typeof graph?.getNode === 'function'

        for (const id of rawEntityIds) {
          const prefixFile = filePrefixFromEntityId(id)
          if (isFileBlocked(root, prefixFile, excludeMatcher, fileScope)) {
            droppedExcludedIds.push(id)
            continue
          }
          if (hasGetNode) {
            try {
              const node = await graph.getNode(projectId, id)
              if (isFileBlocked(root, node?.file, excludeMatcher, fileScope)) {
                droppedExcludedIds.push(id)
                continue
              }
              allowedEntityIds.push(id)
              allowedEntities.push({
                id,
                label: escapeDisplayIdentifier(typeof node?.label === 'string' && node.label ? node.label : id),
                ...(node?.kind ? { kind: node.kind } : {}),
                ...(node?.file !== undefined ? { file: node.file ? escapeDisplayIdentifier(node.file) : null } : {}),
                ...(node?.line_start !== undefined ? { line_start: node.line_start } : {}),
                ...(node?.line_end !== undefined ? { line_end: node.line_end } : {})
              })
            } catch (err) {
              if (isExclusionError(err)) {
                droppedExcludedIds.push(id)
                continue
              }
              if (isMissingNodeError(err)) {
                if (isSafeViewSyntheticId(id)) {
                  allowedEntityIds.push(id)
                  allowedEntities.push({ id, label: escapeDisplayIdentifier(id) })
                } else {
                  droppedExcludedIds.push(id)
                }
                continue
              }
              throw err
            }
          } else if (isSafeViewSyntheticId(id)) {
            allowedEntityIds.push(id)
            allowedEntities.push({ id, label: escapeDisplayIdentifier(id) })
          } else {
            droppedExcludedIds.push(id)
          }
        }

        if (droppedExcludedIds.length > 0) {
          excluded.push({
            reference,
            reason: `Đã loại ${droppedExcludedIds.length} thực thể bị chặn theo phạm vi truy cập của AI`,
            count: droppedExcludedIds.length
          })
        }

        const totalSelected = rawEntityIds.length
        const droppedExcludedCount = droppedExcludedIds.length
        const includedCount = allowedEntityIds.length
        const overLimit = includedCount > VIEW_ENTITY_IDS_MAX
        const summaryConfirmed = item.summaryConfirmed === true

        if (overLimit && !summaryConfirmed && !previewOnly) {
          throw new FsError(
            'bad_param',
            'Danh sách thực thể góc nhìn ngữ cảnh vượt quá 20 mục; hãy thu hẹp về tối đa 20 mục hoặc xác nhận gửi bản tóm tắt'
          )
        }

        const gateForItem: AgentContextPreviewSummary = {
          totalSelected,
          includedCount,
          droppedExcludedCount,
          requiresSummaryConfirmation: overLimit && !summaryConfirmed,
          summaryMode: overLimit && summaryConfirmed,
          maxEntityIds: VIEW_ENTITY_IDS_MAX
        }
        if (overLimit || droppedExcludedCount > 0 || summaryGate === null) {
          summaryGate = gateForItem
        }
        if (gateForItem.requiresSummaryConfirmation) {
          requiresSummaryConfirmation = true
        }

        if (overLimit && summaryConfirmed) {
          const boundedIds = allowedEntityIds.slice(0, VIEW_ENTITY_IDS_MAX)
          const boundedEntities = allowedEntities.slice(0, VIEW_ENTITY_IDS_MAX)
          data = {
            viewId: item.viewId,
            title: displayTitle,
            summary: item.summary,
            ...(normalizedFilters ? { filters: normalizedFilters } : {}),
            summaryMode: true,
            totalSelected,
            includedCount,
            droppedExcludedCount,
            omittedCount: includedCount - boundedIds.length,
            entityIds: boundedIds,
            entities: boundedEntities
          }
          normalizedItem = {
            kind: 'view',
            viewId: item.viewId,
            title,
            summary: item.summary,
            ...(normalizedFilters ? { filters: normalizedFilters } : {}),
            entityIds: boundedIds,
            summaryConfirmed: true
          }
          allowedEntry = {
            kind: 'view',
            reference,
            label: displayTitle,
            entityIds: boundedIds,
            ...(droppedExcludedIds.length > 0 ? { droppedExcludedIds: droppedExcludedIds.map(escapeDisplayIdentifier) } : {}),
            summaryMode: true,
            summaryConfirmed: true,
            totalSelected,
            includedCount,
            droppedExcludedCount
          }
        } else {
          data = {
            viewId: item.viewId,
            title: displayTitle,
            summary: item.summary,
            ...(normalizedFilters ? { filters: normalizedFilters } : {}),
            entityIds: allowedEntityIds,
            ...(droppedExcludedCount > 0 ? { totalSelected, includedCount, droppedExcludedCount } : {}),
            ...(overLimit ? { requiresSummaryConfirmation: true } : {})
          }
          normalizedItem = {
            kind: 'view',
            viewId: item.viewId,
            title,
            summary: item.summary,
            ...(normalizedFilters ? { filters: normalizedFilters } : {}),
            entityIds: allowedEntityIds,
            ...(summaryConfirmed ? { summaryConfirmed: true } : {})
          }
          allowedEntry = {
            kind: 'view',
            reference,
            label: displayTitle,
            entityIds: allowedEntityIds,
            ...(droppedExcludedIds.length > 0 ? { droppedExcludedIds: droppedExcludedIds.map(escapeDisplayIdentifier) } : {}),
            ...(summaryConfirmed ? { summaryConfirmed: true } : {}),
            totalSelected,
            includedCount,
            droppedExcludedCount
          }
        }
      } else {
        data = {
          viewId: item.viewId,
          title: displayTitle,
          summary: item.summary,
          ...(normalizedFilters ? { filters: normalizedFilters } : {})
        }
        normalizedItem = {
          kind: 'view',
          viewId: item.viewId,
          title,
          summary: item.summary,
          ...(normalizedFilters ? { filters: normalizedFilters } : {}),
          ...(item.summaryConfirmed === true ? { summaryConfirmed: true } : {})
        }
        allowedEntry = {
          kind: 'view',
          reference,
          label: displayTitle
        }
      }
    } else if (item.kind === 'study_trail') {
      const requestedId = typeof item.trailId === 'string' && item.trailId.trim() ? item.trailId.trim().slice(0, 128) : undefined
      reference = requestedId ? `study.trail:${requestedId}` : 'study.trail'
      const rawTrails = typeof api.listTrails === 'function' ? await api.listTrails(projectId) : []
      const picked = requestedId ? rawTrails.filter((t) => t.id === requestedId) : rawTrails.slice(0, 3)
      const safeTrails = picked.map((t) => ({
        id: escapeDisplayIdentifier(t.id),
        title: escapeDisplayIdentifier(t.title),
        revision: t.revision,
        current_step: t.current_step,
        notes: typeof t.notes === 'string' ? escapeDisplayIdentifier(t.notes).slice(0, 400) : '',
        steps: (t.steps ?? [])
          .filter((st) => !isFileBlocked(root, st.file, excludeMatcher, fileScope))
          .map((st) => ({
            step_id: escapeDisplayIdentifier(st.step_id),
            order: st.order,
            title: escapeDisplayIdentifier(st.title),
            file: st.file ? escapeDisplayIdentifier(st.file) : null,
            line_start: st.line_start ?? null,
            rebind_status: st.rebind_status ?? null,
            notes: typeof st.notes === 'string' ? escapeDisplayIdentifier(st.notes).slice(0, 240) : undefined
          }))
      }))
      data = { mention: '@study.trail', readOnly: true, trails: safeTrails }
      const label = safeTrails[0]?.title ?? (typeof item.label === 'string' ? escapeDisplayIdentifier(item.label).slice(0, 200) : '@study.trail')
      normalizedItem = { kind: 'study_trail', ...(requestedId ? { trailId: requestedId } : {}), label }
      allowedEntry = { kind: 'study_trail', reference, label }
    } else if (item.kind === 'tools_policy') {
      reference = 'tools.policy'
      const text = getToolPolicyText
        ? await getToolPolicyText()
        : '## @tools.policy (chỉ metadata)\n- Subagent: BẬT chỉ đọc (nexgraph_reader · cô lập 3 tầng)\n- Chú ý: Đọc trạng thái đầy đủ qua Main IPC `agent:tool-policy`.'
      data = { mention: '@tools.policy', metadataOnly: true, text }
      normalizedItem = { kind: 'tools_policy' }
      allowedEntry = { kind: 'tools_policy', reference, label: '@tools.policy' }
    } else if (item.kind === 'approval_preview') {
      const requestId = typeof item.requestId === 'string' && item.requestId.trim() ? item.requestId.trim().slice(0, 128) : undefined
      const feedback = typeof item.feedback === 'string' ? item.feedback.slice(0, 2000) : undefined
      const taskId = typeof item.taskId === 'string' && item.taskId.trim() ? item.taskId.trim().slice(0, 128) : undefined
      const hunkIds = Array.isArray(item.hunkIds)
        ? item.hunkIds
            .filter((id): id is string => typeof id === 'string' && Boolean(id.trim()) && !id.includes('\0') && !id.includes('..'))
            .map((id) => id.trim().slice(0, 256))
            .slice(0, 200)
        : undefined
      const normalizedHunkIds = hunkIds && hunkIds.length > 0 ? hunkIds : undefined
      reference = requestId ? `approval.preview:${requestId}` : 'approval.preview'
      const previewOpts =
        taskId || normalizedHunkIds
          ? { ...(taskId ? { taskId } : {}), ...(normalizedHunkIds ? { hunkIds: normalizedHunkIds } : {}) }
          : undefined
      const text = getApprovalPreviewText?.(requestId, feedback, previewOpts) ?? null
      data = text
        ? { mention: '@approval.preview', readOnly: true, text }
        : { mention: '@approval.preview', readOnly: true, status: 'none', text: 'Hiện không có đề xuất cần duyệt hoặc bị từ chối trong phiên.' }
      normalizedItem = {
        kind: 'approval_preview',
        ...(requestId ? { requestId } : {}),
        ...(feedback ? { feedback } : {}),
        ...(taskId ? { taskId } : {}),
        ...(normalizedHunkIds ? { hunkIds: normalizedHunkIds } : {})
      }
      allowedEntry = { kind: 'approval_preview', reference, label: '@approval.preview' }
    } else if (item.kind === 'diagram_validate') {
      if (typeof item.source !== 'string' || item.source.length > 50_000) {
        throw new FsError('bad_param', 'Nguồn sơ đồ kiểm tra không hợp lệ')
      }
      reference = 'diagram.validate'
      const validated = validateDiagramForAgent({ source: item.source })
      const oneLine = validated.valid
        ? `Hợp lệ (${validated.edgeCount} cạnh)`
        : `${validated.shortMessage ?? 'Lỗi cú pháp sơ đồ'} @ ${validated.allowedLocation ?? `line ${validated.line ?? 1}:${validated.column ?? 1}`}`
      data = {
        mention: '@diagram.validate',
        valid: validated.valid,
        summary: oneLine,
        line: validated.line,
        column: validated.column,
        allowedLocation: validated.allowedLocation,
        edgeCount: validated.edgeCount
      }
      const title = typeof item.title === 'string' && item.title.trim() ? escapeDisplayIdentifier(item.title).slice(0, 200) : undefined
      normalizedItem = { kind: 'diagram_validate', source: item.source, ...(title ? { title } : {}) }
      allowedEntry = { kind: 'diagram_validate', reference, label: title ?? '@diagram.validate' }
    } else if (item.kind === 'runtime_capabilities') {
      reference = 'runtime.capabilities'
      const text = getRuntimeCapabilitiesText
        ? await getRuntimeCapabilitiesText()
        : formatRuntimeCapabilitiesForNex(buildRuntimeCapabilitiesReport({ mode: 'ask' }))
      data = { mention: '@runtime.capabilities', readOnly: true, text }
      const label = typeof item.label === 'string' && item.label.trim()
        ? escapeDisplayIdentifier(item.label).slice(0, 200)
        : '@runtime.capabilities'
      normalizedItem = { kind: 'runtime_capabilities', label }
      allowedEntry = { kind: 'runtime_capabilities', reference, label }
    } else if (item.kind === 'session_usage') {
      const sessionId = typeof item.sessionId === 'string' && item.sessionId.trim() ? item.sessionId.trim().slice(0, 128) : undefined
      reference = sessionId ? `session.usage:${sessionId}` : 'session.usage'
      const text = getSessionUsageText
        ? await getSessionUsageText(sessionId)
        : '## @session.usage\n- Đọc chi tiết token/chi phí qua Main IPC `agent:usage-details`.'
      data = { mention: '@session.usage', readOnly: true, ...(sessionId ? { sessionId } : {}), text }
      const label = typeof item.label === 'string' && item.label.trim()
        ? escapeDisplayIdentifier(item.label).slice(0, 200)
        : '@session.usage'
      normalizedItem = { kind: 'session_usage', ...(sessionId ? { sessionId } : {}), label }
      allowedEntry = { kind: 'session_usage', reference, label }
    } else if (item.kind === 'context_compaction') {
      const sessionId = typeof item.sessionId === 'string' && item.sessionId.trim() ? item.sessionId.trim().slice(0, 128) : undefined
      reference = sessionId ? `context.compaction:${sessionId}` : 'context.compaction'
      const text = getContextCompactionText
        ? await getContextCompactionText(sessionId)
        : '## @context.compaction\n- Xem trước nén sao chép an toàn qua Main IPC `agent:preview-compaction`.'
      data = { mention: '@context.compaction', readOnly: true, ...(sessionId ? { sessionId } : {}), text }
      const label = typeof item.label === 'string' && item.label.trim()
        ? escapeDisplayIdentifier(item.label).slice(0, 200)
        : '@context.compaction'
      normalizedItem = { kind: 'context_compaction', ...(sessionId ? { sessionId } : {}), label }
      allowedEntry = { kind: 'context_compaction', reference, label }
    } else if (item.kind === 'session_delivery') {
      const sessionId = typeof item.sessionId === 'string' && item.sessionId.trim() ? item.sessionId.trim().slice(0, 128) : undefined
      reference = sessionId ? `session.delivery:${sessionId}` : 'session.delivery'
      const text = getSessionDeliveryText
        ? await getSessionDeliveryText(sessionId)
        : '## @session.delivery\n- Trạng thái hàng đợi điều phối phiên chỉ đọc qua Main IPC `agent:delivery-state` (`autoRetryAllowed: false`).'
      data = { mention: '@session.delivery', readOnly: true, ...(sessionId ? { sessionId } : {}), text }
      const label = typeof item.label === 'string' && item.label.trim()
        ? escapeDisplayIdentifier(item.label).slice(0, 200)
        : '@session.delivery'
      normalizedItem = { kind: 'session_delivery', ...(sessionId ? { sessionId } : {}), label }
      allowedEntry = { kind: 'session_delivery', reference, label }
    } else if (item.kind === 'branch_preview') {
      const sessionId = typeof item.sessionId === 'string' && item.sessionId.trim() ? item.sessionId.trim().slice(0, 128) : undefined
      const beforeMessageId = typeof item.beforeMessageId === 'string' && item.beforeMessageId.trim()
        ? item.beforeMessageId.trim().slice(0, 128)
        : undefined
      const forkPolicy = item.forkPolicy === 'initial' || item.forkPolicy === 'asOf' ? item.forkPolicy : undefined
      reference = sessionId ? `session.branch_preview:${sessionId}` : 'session.branch_preview'
      const text = getBranchPreviewText
        ? await getBranchPreviewText({
            kind: 'branch_preview',
            ...(sessionId ? { sessionId } : {}),
            ...(beforeMessageId ? { beforeMessageId } : {}),
            ...(forkPolicy ? { forkPolicy } : {})
          })
        : '## @session.branch_preview\n- Xem trước rẽ nhánh/tua lại hội thoại chỉ đọc; tệp workspace trên đĩa không thay đổi.'
      data = {
        mention: '@session.branch_preview',
        readOnly: true,
        workspaceFilesUntouched: true,
        ...(sessionId ? { sessionId } : {}),
        ...(beforeMessageId ? { beforeMessageId } : {}),
        ...(forkPolicy ? { forkPolicy } : {}),
        text
      }
      const label = typeof item.label === 'string' && item.label.trim()
        ? escapeDisplayIdentifier(item.label).slice(0, 200)
        : '@session.branch_preview'
      normalizedItem = {
        kind: 'branch_preview',
        ...(sessionId ? { sessionId } : {}),
        ...(beforeMessageId ? { beforeMessageId } : {}),
        ...(forkPolicy ? { forkPolicy } : {}),
        label
      }
      allowedEntry = { kind: 'branch_preview', reference, label }
    } else if (item.kind === 'diagram_plan') {
      const intent = typeof item.intent === 'string' && item.intent.trim()
        ? item.intent.trim().slice(0, 1000)
        : typeof item.question === 'string' && item.question.trim()
          ? item.question.trim().slice(0, 1000)
          : 'Lập kế hoạch sơ đồ từ ngữ cảnh hiện tại'
      const question = typeof item.question === 'string' && item.question.trim() ? item.question.trim().slice(0, 1000) : undefined
      const diagramKind = typeof item.diagramKind === 'string' && item.diagramKind.trim()
        ? (item.diagramKind.trim().slice(0, 64) as DiagramKind)
        : undefined
      const focusNodeIds = Array.isArray(item.focusNodeIds)
        ? item.focusNodeIds.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())).slice(0, 100)
        : undefined
      const parentBlock = typeof item.parentBlock === 'string' && item.parentBlock.trim() ? item.parentBlock.trim().slice(0, 512) : undefined
      const title = typeof item.title === 'string' && item.title.trim() ? escapeDisplayIdentifier(item.title).slice(0, 200) : undefined
      reference = diagramKind ? `diagram.plan:${diagramKind}` : 'diagram.plan'
      let planData: Record<string, unknown>
      if (getDiagramPlanData) {
        try {
          planData = await getDiagramPlanData({
            kind: 'diagram_plan',
            intent,
            ...(question ? { question } : {}),
            ...(diagramKind ? { diagramKind } : {}),
            ...(focusNodeIds ? { focusNodeIds } : {}),
            ...(parentBlock ? { parentBlock } : {}),
            ...(title ? { title } : {})
          })
        } catch (err) {
          if (previewOnly && isExclusionError(err)) {
            excluded.push({ reference, reason: err instanceof Error ? err.message : 'Nguồn lập kế hoạch sơ đồ bị loại khỏi phạm vi AI' })
            continue
          }
          throw err
        }
      } else if (typeof graph.diagramPlan === 'function') {
        try {
          const planned = await graph.diagramPlan(projectId, {
            intent,
            ...(question ? { question } : {}),
            ...(diagramKind ? { kind: diagramKind } : {}),
            ...(focusNodeIds ? { focusNodeIds } : {}),
            ...(parentBlock ? { parentBlock } : {})
          })
          planData = { mention: '@diagram.plan', readOnly: true, suggestion: planned }
        } catch (err) {
          if (previewOnly && isExclusionError(err)) {
            excluded.push({ reference, reason: err instanceof Error ? err.message : 'Nguồn lập kế hoạch sơ đồ bị loại khỏi phạm vi AI' })
            continue
          }
          throw err
        }
      } else {
        const fallback = planDiagramSuggestion({ intent, ...(diagramKind ? { kind: diagramKind } : {}), nodes: [], edges: [] })
        planData = { mention: '@diagram.plan', readOnly: true, suggestion: fallback }
      }
      data = planData
      normalizedItem = {
        kind: 'diagram_plan',
        intent,
        ...(question ? { question } : {}),
        ...(diagramKind ? { diagramKind } : {}),
        ...(focusNodeIds ? { focusNodeIds } : {}),
        ...(parentBlock ? { parentBlock } : {}),
        ...(title ? { title } : {})
      }
      allowedEntry = { kind: 'diagram_plan', reference, label: title ?? '@diagram.plan' }
    } else if (item.kind === 'diagram_review') {
      const scope = item.scope
      const title = typeof item.title === 'string' && item.title.trim() ? escapeDisplayIdentifier(item.title).slice(0, 200) : undefined
      reference = scope && scope.kind !== 'all' ? `diagram.review:${scope.kind}` : 'diagram.review'
      let text: string
      if (getDiagramReviewText) {
        try {
          text = await getDiagramReviewText(item)
        } catch (err) {
          if (previewOnly && isExclusionError(err)) {
            excluded.push({ reference, reason: err instanceof Error ? err.message : 'Nguồn kiểm chất lượng sơ đồ bị loại khỏi phạm vi AI' })
            continue
          }
          throw err
        }
      } else {
        text = '## @diagram.review (chỉ đọc)\n- Đọc kết quả cổng chất lượng 4 nhóm I04 qua Main IPC `export:quality-check`.'
      }
      data = { mention: '@diagram.review', readOnly: true, text }
      normalizedItem = {
        kind: 'diagram_review',
        ...(scope ? { scope } : {}),
        ...(item.density ? { density: item.density } : {}),
        ...(item.direction ? { direction: item.direction } : {}),
        ...(item.fontSize !== undefined ? { fontSize: item.fontSize } : {}),
        ...(item.labelLimit !== undefined ? { labelLimit: item.labelLimit } : {}),
        title: title ?? '@diagram.review'
      }
      allowedEntry = { kind: 'diagram_review', reference, label: title ?? '@diagram.review' }
    } else if (item.kind === 'export_preview') {
      const scope = item.scope
      const title = typeof item.title === 'string' && item.title.trim() ? escapeDisplayIdentifier(item.title).slice(0, 200) : undefined
      reference = scope && scope.kind !== 'all' ? `export.preview:${scope.kind}` : 'export.preview'
      let text: string
      if (getExportPreviewText) {
        try {
          text = await getExportPreviewText(item)
        } catch (err) {
          if (previewOnly && isExclusionError(err)) {
            excluded.push({ reference, reason: err instanceof Error ? err.message : 'Nguồn xem trước manifest xuất bị loại khỏi phạm vi AI' })
            continue
          }
          throw err
        }
      } else {
        text = '## @export.preview (chỉ đọc)\n- Đọc manifest xuất bản ngoại tuyến qua Main IPC `export:preview-manifest` (không tự ghi tệp).'
      }
      data = { mention: '@export.preview', readOnly: true, text }
      normalizedItem = {
        kind: 'export_preview',
        ...(scope ? { scope } : {}),
        ...(item.formats ? { formats: item.formats } : {}),
        ...(item.density ? { density: item.density } : {}),
        ...(item.direction ? { direction: item.direction } : {}),
        ...(item.fontSize !== undefined ? { fontSize: item.fontSize } : {}),
        ...(item.labelLimit !== undefined ? { labelLimit: item.labelLimit } : {}),
        title: title ?? '@export.preview'
      }
      allowedEntry = { kind: 'export_preview', reference, label: title ?? '@export.preview' }
    } else if (item.kind === 'investigation') {
      const requestedId = typeof item.investigationId === 'string' && item.investigationId.trim()
        ? item.investigationId.trim().slice(0, 128)
        : undefined
      reference = requestedId ? `investigation:${requestedId}` : 'investigation'
      let rawInvestigations: Record<string, unknown>[] = []
      if (typeof graph.recallMemory === 'function') {
        const recalled = await graph.recallMemory(projectId, { scope: 'investigation', limit: 20 })
        if (Array.isArray(recalled.investigations)) {
          rawInvestigations = recalled.investigations
        }
      }
      const sharedOnly = rawInvestigations.filter((inv) => inv && typeof inv === 'object' && inv.shared !== false)
      const picked = requestedId
        ? sharedOnly.filter((inv) => String(inv.id ?? '') === requestedId)
        : sharedOnly.slice(0, 5)
      if (requestedId && picked.length === 0 && rawInvestigations.some((inv) => String(inv.id ?? '') === requestedId)) {
        excluded.push({ reference, reason: 'Mục điều tra ở chế độ riêng tư (shared=false)' })
        continue
      }
      const safeInvestigations = picked.map((inv) => {
        const rawEv = Array.isArray(inv.evidence) ? (inv.evidence as Record<string, unknown>[]) : []
        const filteredEv = rawEv
          .filter((ev) => {
            const f = typeof ev.file === 'string' ? ev.file : null
            return !f || !isFileBlocked(root, f, excludeMatcher, fileScope)
          })
          .map((ev) => ({
            evidence_id: escapeDisplayIdentifier(String(ev.evidence_id ?? ev.id ?? '')),
            role: ev.role === 'supporting' || ev.role === 'contradicting' ? ev.role : 'unknown',
            ...(typeof ev.file === 'string' ? { file: escapeDisplayIdentifier(ev.file) } : {}),
            ...(typeof ev.line === 'number' ? { line: ev.line } : {}),
            ...(typeof ev.node_id === 'string' ? { node_id: escapeDisplayIdentifier(ev.node_id) } : {}),
            ...(typeof ev.summary === 'string' ? { summary: escapeDisplayIdentifier(ev.summary).slice(0, 300) } : {})
          }))
        const rawClaims = Array.isArray(inv.claims) ? (inv.claims as Record<string, unknown>[]) : []
        const filteredClaims = rawClaims.map((c) => ({
          claim_id: escapeDisplayIdentifier(String(c.claim_id ?? c.id ?? '')),
          text: escapeDisplayIdentifier(String(c.text ?? '')).slice(0, 300),
          role: c.role === 'supporting' || c.role === 'contradicting' ? c.role : 'unknown',
          claim_supported: Boolean(c.claim_supported)
        }))
        return {
          id: escapeDisplayIdentifier(String(inv.id ?? '')),
          title: escapeDisplayIdentifier(String(inv.title ?? '')).slice(0, 200),
          question: escapeDisplayIdentifier(String(inv.question ?? inv.title ?? '')).slice(0, 300),
          hypothesis: escapeDisplayIdentifier(String(inv.hypothesis ?? '')).slice(0, 400),
          status: typeof inv.status === 'string' ? inv.status : 'open',
          version: typeof inv.version === 'number' ? inv.version : 1,
          claims: filteredClaims,
          evidence: filteredEv
        }
      })
      data = { mention: '@investigation', readOnly: true, investigations: safeInvestigations }
      const label = safeInvestigations[0]?.title
        || (typeof item.label === 'string' && item.label.trim() ? escapeDisplayIdentifier(item.label).slice(0, 200) : '@investigation')
      normalizedItem = { kind: 'investigation', ...(requestedId ? { investigationId: requestedId } : {}), label }
      allowedEntry = { kind: 'investigation', reference, label }
    } else if (item.kind === 'playbook_preview') {
      const validKinds = new Set(['architecture', 'module', 'feature', 'impact', 'verify', 'commit'])
      const playbookKind = typeof item.playbookKind === 'string' && validKinds.has(item.playbookKind)
        ? (item.playbookKind as 'architecture' | 'module' | 'feature' | 'impact' | 'verify' | 'commit')
        : 'architecture'
      const symbolQuery = typeof item.symbolQuery === 'string' && item.symbolQuery.trim()
        ? item.symbolQuery.trim().slice(0, 200)
        : undefined
      const selectedSymbolId = typeof item.selectedSymbolId === 'string' && item.selectedSymbolId.trim()
        ? item.selectedSymbolId.trim().slice(0, 512)
        : undefined
      reference = `playbook.preview:${playbookKind}`
      const candidates: { id: string; label: string; kind?: string; file?: string; line?: number }[] = []
      if (selectedSymbolId && typeof graph.getNode === 'function') {
        try {
          const detail = await graph.getNode(projectId, selectedSymbolId)
          if (!detail.file || !isFileBlocked(root, detail.file, excludeMatcher, fileScope)) {
            candidates.push({
              id: escapeDisplayIdentifier(detail.id),
              label: escapeDisplayIdentifier(detail.label),
              kind: detail.kind,
              ...(detail.file ? { file: escapeDisplayIdentifier(detail.file) } : {}),
              ...(detail.line_start != null ? { line: detail.line_start } : {})
            })
          }
        } catch {
          // ignore missing/blocked symbol
        }
      } else if (symbolQuery && typeof graph.search === 'function') {
        try {
          const hits = await graph.search(projectId, symbolQuery, { limit: 5 })
          for (const hit of hits) {
            const node = hit.node
            if (node.file && isFileBlocked(root, node.file, excludeMatcher, fileScope)) continue
            candidates.push({
              id: escapeDisplayIdentifier(node.id),
              label: escapeDisplayIdentifier(node.label),
              kind: node.kind,
              ...(node.file ? { file: escapeDisplayIdentifier(node.file) } : {}),
              ...(node.line_start != null ? { line: node.line_start } : {})
            })
          }
        } catch {
          // ignore offline/search miss
        }
      }
      data = {
        mention: '@playbook.preview',
        readOnly: true,
        autoSwitchToEdit: false,
        mode: 'ask',
        playbookKind,
        ...(symbolQuery ? { symbolQuery: escapeDisplayIdentifier(symbolQuery) } : {}),
        ...(selectedSymbolId ? { selectedSymbolId: escapeDisplayIdentifier(selectedSymbolId) } : {}),
        candidates
      }
      const label = typeof item.label === 'string' && item.label.trim()
        ? escapeDisplayIdentifier(item.label).slice(0, 200)
        : `@playbook.preview:${playbookKind}`
      normalizedItem = {
        kind: 'playbook_preview',
        playbookKind,
        label,
        ...(symbolQuery ? { symbolQuery } : {}),
        ...(selectedSymbolId ? { selectedSymbolId } : {})
      }
      allowedEntry = { kind: 'playbook_preview', reference, label }
    } else if (item.kind === 'session_form') {
      const requestId = typeof item.requestId === 'string' && item.requestId.trim() ? item.requestId.trim().slice(0, 128) : undefined
      const sessionId = typeof item.sessionId === 'string' && item.sessionId.trim() ? item.sessionId.trim().slice(0, 128) : undefined
      reference = requestId ? `session.form:${requestId}` : 'session.form'
      const text = getSessionFormText
        ? await getSessionFormText(item)
        : '## @session.form (chỉ đọc)\n- Phiếu hỏi cấu trúc không cấp quyền duyệt ghi hoặc chạy lệnh (`approval_granting: false`).'
      data = { mention: '@session.form', readOnly: true, approval_granting: false, ...(sessionId ? { sessionId } : {}), ...(requestId ? { requestId } : {}), text }
      const label = typeof item.label === 'string' && item.label.trim() ? escapeDisplayIdentifier(item.label).slice(0, 200) : '@session.form'
      normalizedItem = { kind: 'session_form', ...(requestId ? { requestId } : {}), ...(sessionId ? { sessionId } : {}), label }
      allowedEntry = { kind: 'view' as AgentContextItem['kind'], reference, label }
    } else if (item.kind === 'tasks_status') {
      const sessionId = typeof item.sessionId === 'string' && item.sessionId.trim() ? item.sessionId.trim().slice(0, 128) : undefined
      const taskId = typeof item.taskId === 'string' && item.taskId.trim() ? item.taskId.trim().slice(0, 128) : undefined
      reference = sessionId ? `tasks.status:${sessionId}` : 'tasks.status'
      const text = getTasksStatusText
        ? await getTasksStatusText(item)
        : '## @tasks.status (chỉ đọc)\n- Trạng thái tác vụ nền chỉ đọc (`subagentEnabled: true` · nexgraph_reader cô lập 3 tầng).'
      data = { mention: '@tasks.status', readOnly: true, ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}), text }
      const label = typeof item.label === 'string' && item.label.trim() ? escapeDisplayIdentifier(item.label).slice(0, 200) : '@tasks.status'
      normalizedItem = { kind: 'tasks_status', ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}), label }
      allowedEntry = { kind: 'view' as AgentContextItem['kind'], reference, label }
    } else if (item.kind === 'composer_draft') {
      const captureId = typeof item.captureId === 'string' && item.captureId.trim() ? item.captureId.trim().slice(0, 128) : undefined
      const transcript = typeof item.transcript === 'string' ? item.transcript.slice(0, 4000) : undefined
      reference = captureId ? `composer.draft:${captureId}` : 'composer.draft'
      const text = getComposerDraftText
        ? await getComposerDraftText(item)
        : `## @composer.draft (chỉ đọc · cục bộ)\n${transcript ? `- Bản nháp giọng nói: ${transcript}` : '- Bản nháp giọng nói cục bộ chưa gửi (`auto_sent: false`).'}`
      data = { mention: '@composer.draft', readOnly: true, local_only: true, auto_sent: false, ...(captureId ? { captureId } : {}), text }
      const label = typeof item.label === 'string' && item.label.trim() ? escapeDisplayIdentifier(item.label).slice(0, 200) : '@composer.draft'
      normalizedItem = { kind: 'composer_draft', ...(captureId ? { captureId } : {}), ...(transcript ? { transcript } : {}), label }
      allowedEntry = { kind: 'view' as AgentContextItem['kind'], reference, label }
    } else throw new FsError('bad_param', 'Loại ngữ cảnh không được hỗ trợ')

    normalized.push(normalizedItem as AgentContextItem)
    allowed.push(allowedEntry)
    const record = { kind: item.kind, reference, data }
    records.push(record)
    if (serialize().length > MAX_CHARACTERS) {
      truncated = true
      const source = typeof data === 'object' && data !== null && 'text' in data && typeof data.text === 'string'
        ? data.text : JSON.stringify(data)
      let low = 0
      let high = source.length
      const setExcerpt = (count: number) => {
        record.data = item.kind === 'file' && typeof data === 'object' && data !== null
          ? { ...data, text: source.slice(0, count), truncated: true } : { excerpt: source.slice(0, count), truncated: true }
      }
      setExcerpt(0)
      if (serialize().length > MAX_CHARACTERS) {
        records.pop()
        normalized.pop()
        allowed.pop()
        break
      }
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        setExcerpt(mid)
        if (serialize().length <= MAX_CHARACTERS) low = mid
        else high = mid - 1
      }
      setExcerpt(low)
      const last = normalized.at(-1)
      if (last?.kind === 'file') last.text = source.slice(0, low)
      break
    }
  }
  const prompt = serialize()
  return {
    prompt,
    items: normalized,
    truncated,
    characters: prompt.length,
    allowed,
    excluded,
    requiresSummaryConfirmation,
    summaryGate
  }
}

/** Chỉ các mục người dùng đính kèm được đưa vào prompt. Đọc tệp dùng cùng phạm vi với editor. */
export async function prepareAgentContext(deps: ContextDeps): Promise<{
  prompt: string; items: AgentContextItem[]; truncated: boolean; characters: number
}> {
  const { prompt, items, truncated, characters } = await evaluateAgentContext(deps, false)
  return { prompt, items, truncated, characters }
}

/**
 * G008 (`@context.preview`): xem trước ngữ cảnh đã qua kiểm Main (bản được phép, mục bị loại,
 * và cổng 20 vs 21+ thực thể) trước khi gửi.
 */
export async function previewAgentContext(deps: ContextDeps): Promise<AgentContextPreviewResult> {
  const { items, allowed, excluded, truncated, characters, requiresSummaryConfirmation, summaryGate } = await evaluateAgentContext(deps, true)
  return {
    items,
    allowed,
    excluded,
    truncated,
    characters,
    requiresSummaryConfirmation,
    summaryGate
  }
}

const LAYER_ORDER: readonly ContextLayerKey[] = [
  'instructions',
  'history',
  'selection',
  'symbols',
  'neighbors',
  'docs',
  'changes',
  'tool_outputs'
]

function emptyLayerBreakdown(layer: ContextLayerKey): ContextLayerBreakdown {
  return {
    layer,
    tokens: 0,
    measuredTokens: 0,
    estimatedTokens: 0,
    measurement: layer === 'instructions' || layer === 'history' || layer === 'tool_outputs' ? 'measured' : 'estimated',
    itemCount: 0,
    dedupedCount: 0,
    excludedCount: 0,
    truncatedCount: 0,
    ...(layer === 'instructions' ? { hiddenInstructionRedacted: true } : {}),
    sources: []
  }
}

function isDocAttachmentPath(filePath: string): boolean {
  return /\.(?:md|markdown|txt|rst|adoc|pdf|docx)$/i.test(filePath)
}

function normalizeExcludeRef(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').trim()
}

function matchesSimulatedExclude(candidate: string, excludes: readonly string[]): boolean {
  const norm = normalizeExcludeRef(candidate)
  if (!norm) return false
  return excludes.some((pat) => norm === pat || norm.startsWith(`${pat}/`))
}

/**
 * G020 (`J04`): phân rã ngân sách theo 8 lớp + mô phỏng loại trừ nguồn (`exclude`) tại Main
 * mà không làm thay đổi lịch sử phiên hay kích hoạt lượt gửi mới.
 */
export async function simulateContextBudget(
  deps: ContextDeps & {
    exclude?: string[]
    tokenBudget?: number | null
    measured?: { instructions?: number; history?: number; toolOutputs?: number }
  }
): Promise<ContextBudgetBreakdown> {
  const excludes = (deps.exclude ?? []).map(normalizeExcludeRef).filter(Boolean)
  const preview = await evaluateAgentContext(deps, true)
  const layersMap = new Map<ContextLayerKey, ContextLayerBreakdown>(
    LAYER_ORDER.map((key) => [key, emptyLayerBreakdown(key)])
  )
  const getLayer = (key: ContextLayerKey): ContextLayerBreakdown => {
    let layer = layersMap.get(key)
    if (!layer) {
      layer = emptyLayerBreakdown(key)
      layersMap.set(key, layer)
    }
    return layer
  }

  const addMeasured = (key: ContextLayerKey, tokens: number | undefined, id: string, label: string) => {
    if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return
    const val = Math.round(tokens)
    const layer = getLayer(key)
    layer.measuredTokens += val
    layer.measurement = 'measured'
    if (val > 0) {
      layer.itemCount += 1
      layer.sources.push({ id, label, tokens: val, measurement: 'measured', reason: 'runtime_reported' })
    }
  }
  addMeasured('instructions', deps.measured?.instructions, 'runtime:instructions', 'Chỉ dẫn hệ thống (ẩn nội dung)')
  addMeasured('history', deps.measured?.history, 'runtime:history', 'Lịch sử hội thoại')
  addMeasured('tool_outputs', deps.measured?.toolOutputs, 'runtime:tool_outputs', 'Đầu ra công cụ')

  const seenScopes = new Set<string>()
  const excludedFiles: string[] = []
  let dedupedTokens = 0
  let dedupedCount = 0

  for (const item of preview.items) {
    let layerKey: ContextLayerKey = 'selection'
    let scopeKey = ''
    let ref = ''
    let file: string | undefined
    let est = 20

    if (item.kind === 'file') {
      file = item.file
      layerKey = isDocAttachmentPath(item.file) ? 'docs' : 'selection'
      const start = item.start ?? 1
      const end = item.end ?? start
      scopeKey = `file:${item.file}:${start}-${end}`
      ref = `${item.file}:${start}-${end}`
      est = Math.ceil((item.text?.length ?? 0) / 4) + 20
    } else if (item.kind === 'node') {
      layerKey = 'symbols'
      scopeKey = `node:${item.nodeId}`
      ref = item.nodeId
      est = 120
    } else if (item.kind === 'flow') {
      layerKey = 'neighbors'
      scopeKey = `flow:${item.flowId}`
      ref = `flow:${item.flowId}`
      est = 160
    } else if (item.kind === 'architecture') {
      layerKey = 'neighbors'
      scopeKey = `arch:${item.blockId}`
      ref = `arch:${item.blockId}`
      est = 140
    } else if (item.kind === 'database') {
      layerKey = 'symbols'
      scopeKey = `db:${item.tableId}`
      ref = item.tableId
      est = 120
    } else if (item.kind === 'advisor') {
      layerKey = 'changes'
      scopeKey = `advisor:${item.suggestionId}`
      ref = item.suggestionId
      est = 100
    } else if (item.kind === 'view') {
      layerKey = 'selection'
      scopeKey = `view:${item.viewId}`
      ref = `view:${item.viewId}`
      est = Math.ceil((item.title.length + item.summary.length) / 4) + (item.entityIds?.length ?? 0) * 8 + 20
    } else if (item.kind === 'study_trail') {
      layerKey = 'neighbors'
      scopeKey = `study_trail:${item.trailId ?? 'all'}`
      ref = item.trailId ? `@study.trail:${item.trailId}` : '@study.trail'
      est = 160
    } else if (item.kind === 'tools_policy') {
      layerKey = 'selection'
      scopeKey = 'tools_policy'
      ref = '@tools.policy'
      est = 220
    } else if (item.kind === 'approval_preview') {
      layerKey = 'selection'
      scopeKey = `approval_preview:${item.requestId ?? 'latest'}`
      ref = '@approval.preview'
      est = 180
    } else if (item.kind === 'diagram_validate') {
      layerKey = 'selection'
      scopeKey = 'diagram_validate'
      ref = '@diagram.validate'
      est = 80
    } else if (item.kind === 'runtime_capabilities') {
      layerKey = 'selection'
      scopeKey = 'runtime_capabilities'
      ref = '@runtime.capabilities'
      est = 220
    } else if (item.kind === 'session_usage') {
      layerKey = 'history'
      scopeKey = `session_usage:${item.sessionId ?? 'current'}`
      ref = '@session.usage'
      est = 180
    } else if (item.kind === 'context_compaction') {
      layerKey = 'history'
      scopeKey = `context_compaction:${item.sessionId ?? 'current'}`
      ref = '@context.compaction'
      est = 200
    } else if (item.kind === 'session_delivery') {
      layerKey = 'history'
      scopeKey = `session_delivery:${item.sessionId ?? 'current'}`
      ref = '@session.delivery'
      est = 160
    } else if (item.kind === 'branch_preview') {
      layerKey = 'history'
      scopeKey = `branch_preview:${item.sessionId ?? 'current'}`
      ref = '@session.branch_preview'
      est = 160
    } else if (item.kind === 'diagram_plan') {
      layerKey = 'selection'
      scopeKey = `diagram_plan:${item.diagramKind ?? 'auto'}`
      ref = '@diagram.plan'
      est = 240
    } else if (item.kind === 'diagram_review') {
      layerKey = 'selection'
      scopeKey = `diagram_review:${item.scope?.kind ?? 'all'}`
      ref = '@diagram.review'
      est = 220
    } else if (item.kind === 'export_preview') {
      layerKey = 'selection'
      scopeKey = `export_preview:${item.scope?.kind ?? 'all'}`
      ref = '@export.preview'
      est = 200
    } else if (item.kind === 'investigation') {
      layerKey = 'neighbors'
      scopeKey = `investigation:${item.investigationId ?? 'all'}`
      ref = item.investigationId ? `@investigation:${item.investigationId}` : '@investigation'
      est = 200
    } else if (item.kind === 'playbook_preview') {
      layerKey = 'selection'
      scopeKey = `playbook_preview:${item.playbookKind ?? 'architecture'}`
      ref = item.playbookKind ? `@playbook.preview:${item.playbookKind}` : '@playbook.preview'
      est = 120
    } else {
      const ext = item as unknown as AgentContextItemM5Extension
      if (ext.kind === 'session_form') {
        layerKey = 'selection'
        scopeKey = `session_form:${ext.requestId ?? 'current'}`
        ref = '@session.form'
        est = 160
      } else if (ext.kind === 'tasks_status') {
        layerKey = 'history'
        scopeKey = `tasks_status:${ext.sessionId ?? 'current'}`
        ref = '@tasks.status'
        est = 160
      } else if (ext.kind === 'composer_draft') {
        layerKey = 'selection'
        scopeKey = `composer_draft:${ext.captureId ?? 'current'}`
        ref = '@composer.draft'
        est = Math.ceil((ext.transcript?.length ?? 0) / 4) + 60
      }
    }

    const layer = getLayer(layerKey)
    const isExcluded = matchesSimulatedExclude(ref, excludes) || (file ? matchesSimulatedExclude(file, excludes) : false)
    if (isExcluded) {
      layer.excludedCount += 1
      const exLabel = escapeDisplayIdentifier(file ?? ref)
      if (!excludedFiles.includes(exLabel)) excludedFiles.push(exLabel)
      layer.sources.push({
        id: scopeKey,
        ...(file ? { file: escapeDisplayIdentifier(file) } : {}),
        label: exLabel,
        tokens: 0,
        measurement: 'estimated',
        reason: 'excluded_by_simulation',
        excluded: true
      })
      continue
    }

    if (seenScopes.has(scopeKey)) {
      layer.dedupedCount += 1
      dedupedCount += 1
      dedupedTokens += est
      layer.sources.push({
        id: scopeKey,
        ...(file ? { file: escapeDisplayIdentifier(file) } : {}),
        label: escapeDisplayIdentifier(ref),
        tokens: est,
        measurement: 'estimated',
        reason: 'duplicate_scope',
        deduped: true
      })
      continue
    }

    seenScopes.add(scopeKey)
    layer.estimatedTokens += est
    layer.itemCount += 1
    const sourceEntry: ContextLayerSource = {
      id: scopeKey,
      ...(file ? { file: escapeDisplayIdentifier(file) } : {}),
      label: escapeDisplayIdentifier(ref),
      tokens: est,
      measurement: 'estimated',
      reason: 'attached'
    }
    layer.sources.push(sourceEntry)
  }

  let measuredTokens = 0
  let estimatedTokens = 0
  const layers = LAYER_ORDER.map((key) => {
    const layer = getLayer(key)
    layer.tokens = layer.measuredTokens + layer.estimatedTokens
    measuredTokens += layer.measuredTokens
    estimatedTokens += layer.estimatedTokens
    return layer
  })

  const totalTokens = measuredTokens + estimatedTokens
  const budget = typeof deps.tokenBudget === 'number' && Number.isFinite(deps.tokenBudget) && deps.tokenBudget > 0
    ? Math.round(deps.tokenBudget)
    : null

  return {
    budget,
    totalTokens,
    measuredTokens,
    estimatedTokens,
    dedupedTokens,
    dedupedCount,
    truncated: preview.truncated || (budget !== null && totalTokens > budget),
    excludedFiles,
    layers,
    hiddenInstructionsRedacted: true,
    simulation: true
  }
}
