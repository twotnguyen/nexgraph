import { createHash, randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  DiagramDirectEditMode,
  DiagramDirectEditPatch,
  DiagramIr,
  DiagramIrEdge,
  DiagramIrNode,
  DiagramKind,
  DiagramPlanSuggestion
} from '@nexgraph/contracts/m3-analysis'
import { isWithin } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'
import { DIAGRAM_LIMITS, SAFE_NODE_ID_RE, scanLightDomSecurity } from './diagram-validate'

/** Ngân sách cân bằng cho `@diagram.plan` (`diagram-design #673`): tối đa 9 nút / 12 cạnh. */
export const DIAGRAM_BALANCED_BUDGET = Object.freeze({
  maxNodes: 9,
  maxEdges: 12,
  maxInferredEdges: 3
})

/** 7 loại sơ đồ cấu trúc hỗ trợ di chuyển vị trí lẫn sửa nhãn (`movable`). */
export const STRUCTURAL_DIAGRAM_KINDS: ReadonlySet<DiagramKind> = new Set([
  'architecture',
  'state',
  'erd',
  'investigation',
  'c4',
  'flowchart',
  'custom'
])

/** 3 loại sơ đồ trình tự / thời gian chỉ cho phép sửa nhãn (`labels`-only). */
export const SEQUENTIAL_DIAGRAM_KINDS: ReadonlySet<DiagramKind> = new Set([
  'sequence',
  'timeline',
  'story'
])

const SAFE_ID_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/
const MAX_PATCH_BYTES = 256 * 1024
const MAX_LABEL_LENGTH = 200

export function directEditModeForKind(kind: DiagramKind): DiagramDirectEditMode {
  return SEQUENTIAL_DIAGRAM_KINDS.has(kind) ? 'labels' : 'movable'
}

function assertSafeSegment(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    !SAFE_ID_SEGMENT_RE.test(value) ||
    value === '.' ||
    value === '..'
  ) {
    throw new UserError('bad_param', `${label} không hợp lệ.`)
  }
  return value
}

export interface DiagramPlanInput {
  intent: string
  title?: string
  kind?: DiagramKind
  hasOrder?: boolean
  isBfsSet?: boolean
  revision?: string | null
  allowHypotheses?: boolean
  nodes: ReadonlyArray<{
    id: string
    label: string
    kind?: string
    source_node_id?: string | null
    file?: string | null
    line?: number | null
    group_id?: string | null
  }>
  edges: ReadonlyArray<{
    id?: string
    from: string
    to: string
    label?: string | null
    inferred?: boolean
    has_evidence?: boolean
    is_hypothesis?: boolean
    source_file?: string | null
    source_line?: number | null
  }>
}

function chooseDiagramKind(input: DiagramPlanInput): DiagramKind {
  if (input.kind) return input.kind
  const intentNorm = input.intent.trim().toLowerCase()
  if (input.hasOrder || /\b(?:sequence|trình tự|tuần tự|timeline|thời gian)\b/i.test(intentNorm)) {
    return /\b(?:timeline|thời gian)\b/i.test(intentNorm) ? 'timeline' : 'sequence'
  }
  if (/\b(?:erd|database|cơ sở dữ liệu|bảng|schema)\b/i.test(intentNorm)) return 'erd'
  if (/\b(?:state|trạng thái)\b/i.test(intentNorm)) return 'state'
  if (/\b(?:investigation|điều tra|giả thuyết)\b/i.test(intentNorm)) return 'investigation'
  if (/\b(?:c4)\b/i.test(intentNorm)) return 'c4'
  if (input.isBfsSet || /\b(?:bfs|quan hệ|luồng|flow)\b/i.test(intentNorm)) return 'flowchart'
  return 'architecture'
}

/**
 * Gợi ý dạng sơ đồ có kiểu (`@diagram.plan`) với ngân sách gọn `<= 9 nút / <= 12 cạnh`,
 * dựng lại hai lần cùng đầu vào cho cùng ID tất định, và loại hoặc đánh dấu giả thuyết cạnh thiếu nguồn.
 */
export function planDiagramSuggestion(input: DiagramPlanInput): DiagramPlanSuggestion {
  if (!input || typeof input !== 'object' || typeof input.intent !== 'string' || !input.intent.trim()) {
    throw new UserError('bad_param', 'Ý định lập kế hoạch sơ đồ (@diagram.plan) không hợp lệ.')
  }
  const kind = chooseDiagramKind(input)
  const warnings: string[] = []

  const dedupNodes = new Map<string, DiagramIrNode>()
  const sortedRawNodes = [...(input.nodes ?? [])]
    .filter((n) => n && typeof n.id === 'string' && SAFE_NODE_ID_RE.test(n.id))
    .sort((a, b) => a.id.localeCompare(b.id))

  for (const n of sortedRawNodes) {
    if (dedupNodes.has(n.id)) continue
    dedupNodes.set(n.id, {
      id: n.id,
      label: (n.label || n.id).trim().slice(0, MAX_LABEL_LENGTH) || n.id,
      ...(n.kind ? { kind: n.kind } : {}),
      source_node_id: n.source_node_id ?? n.id,
      file: n.file ?? null,
      line: typeof n.line === 'number' && Number.isInteger(n.line) && n.line >= 1 ? n.line : null,
      group_id: n.group_id ?? null
    })
  }

  const allNodes = [...dedupNodes.values()]
  const keptNodes = allNodes.slice(0, DIAGRAM_BALANCED_BUDGET.maxNodes)
  const keptNodeIds = new Set(keptNodes.map((n) => n.id))
  let truncated = allNodes.length > DIAGRAM_BALANCED_BUDGET.maxNodes
  if (truncated) {
    warnings.push(
      `Đã thu gọn còn ${DIAGRAM_BALANCED_BUDGET.maxNodes}/${allNodes.length} nút theo ngân sách sơ đồ gọn.`
    )
  }

  const sortedRawEdges = [...(input.edges ?? [])]
    .filter((e) => e && typeof e.from === 'string' && typeof e.to === 'string')
    .sort((a, b) => `${a.from}->${a.to}`.localeCompare(`${b.from}->${b.to}`))

  const acceptedEdges: DiagramIrEdge[] = []
  const rejectedEdges: DiagramIrEdge[] = []
  const seenEdgeKeys = new Set<string>()
  let inferredCount = 0

  for (const e of sortedRawEdges) {
    if (!keptNodeIds.has(e.from) || !keptNodeIds.has(e.to)) continue
    const edgeKey = `${e.from}->${e.to}:${e.label ?? ''}`
    if (seenEdgeKeys.has(edgeKey)) continue
    seenEdgeKeys.add(edgeKey)

    const hasSourceLocation = typeof e.source_file === 'string' && e.source_file.trim().length > 0
    const hasEvidence = Boolean(e.has_evidence && hasSourceLocation)
    const deterministicEdgeId =
      e.id && SAFE_NODE_ID_RE.test(e.id)
        ? e.id
        : `edge-${createHash('sha256').update(`${kind}:${e.from}->${e.to}:${e.label ?? ''}`, 'utf8').digest('hex').slice(0, 10)}`

    const irEdge: DiagramIrEdge = {
      id: deterministicEdgeId,
      from: e.from,
      to: e.to,
      label: e.label ?? null,
      inferred: Boolean(e.inferred || !hasEvidence),
      has_evidence: hasEvidence,
      is_hypothesis: !hasEvidence || Boolean(e.is_hypothesis),
      source_file: hasSourceLocation ? e.source_file ?? null : null,
      source_line: typeof e.source_line === 'number' && Number.isInteger(e.source_line) && e.source_line >= 1 ? e.source_line : null
    }

    if (!hasEvidence) {
      if (input.allowHypotheses && inferredCount < DIAGRAM_BALANCED_BUDGET.maxInferredEdges) {
        inferredCount++
        if (acceptedEdges.length < DIAGRAM_BALANCED_BUDGET.maxEdges) {
          acceptedEdges.push({ ...irEdge, is_hypothesis: true, inferred: true })
        } else {
          truncated = true
          rejectedEdges.push(irEdge)
        }
      } else {
        rejectedEdges.push(irEdge)
      }
      continue
    }

    if (acceptedEdges.length < DIAGRAM_BALANCED_BUDGET.maxEdges) {
      acceptedEdges.push(irEdge)
    } else {
      truncated = true
    }
  }

  if (rejectedEdges.length > 0) {
    warnings.push(`Đã loại hoặc tách ${rejectedEdges.length} cạnh không có neo nguồn chứng cứ.`)
  }
  if (acceptedEdges.length >= DIAGRAM_BALANCED_BUDGET.maxEdges && sortedRawEdges.length > acceptedEdges.length) {
    truncated = true
  }

  const canonicalKey = JSON.stringify({
    kind,
    intent: input.intent.trim(),
    revision: input.revision ?? null,
    nodes: keptNodes.map((n) => n.id),
    edges: acceptedEdges.map((e) => e.id)
  })
  const irId = `diag-${createHash('sha256').update(canonicalKey, 'utf8').digest('hex').slice(0, 12)}`

  const ir: DiagramIr = {
    id: irId,
    kind,
    intent: input.intent.trim(),
    revision: input.revision ?? null,
    nodes: keptNodes,
    edges: acceptedEdges,
    ...(rejectedEdges.length > 0 ? { rejected_edges: rejectedEdges } : {}),
    node_budget: DIAGRAM_BALANCED_BUDGET.maxNodes,
    edge_budget: DIAGRAM_BALANCED_BUDGET.maxEdges,
    truncated
  }

  const coveragePct =
    allNodes.length === 0 ? 100 : Math.round((keptNodes.length / allNodes.length) * 100)

  return {
    kind,
    title: (input.title?.trim() || input.intent.trim()).slice(0, MAX_LABEL_LENGTH),
    intent: input.intent.trim(),
    node_ids: keptNodes.map((n) => n.id),
    coverage_pct: coveragePct,
    warnings,
    ir
  }
}

function sanitizeLabelText(raw: string): string {
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_LABEL_LENGTH)
  if (!cleaned) {
    throw new UserError('bad_param', 'Nhãn nút sau khi sửa không được rỗng.')
  }
  if (scanLightDomSecurity(cleaned).length > 0) {
    throw new UserError('bad_param', 'Nhãn nút chứa nội dung HTML/script không được phép.')
  }
  return cleaned
}

/** Kiểm biên và kỷ luật Direct Edit cho bản vá `.patch.json` (`movable` vs `labels`-only). */
export function validateDirectEditPatch(raw: unknown, kind?: DiagramKind): DiagramDirectEditPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError('bad_param', 'Dữ liệu bản vá sơ đồ (.patch.json) không hợp lệ.')
  }
  const obj = raw as Record<string, unknown>
  const diagramId = typeof obj.diagram_id === 'string' ? obj.diagram_id.trim() : ''
  if (!SAFE_NODE_ID_RE.test(diagramId) || diagramId === '__proto__' || diagramId === 'constructor' || diagramId === 'prototype') {
    throw new UserError('bad_param', 'diagram_id trong bản vá không hợp lệ.')
  }
  const expectedMode: DiagramDirectEditMode = kind
    ? directEditModeForKind(kind)
    : obj.mode === 'labels'
      ? 'labels'
      : 'movable'

  let nodePositions: Record<string, { x: number; y: number }> | undefined
  if (expectedMode === 'movable' && obj.node_positions !== undefined) {
    if (!obj.node_positions || typeof obj.node_positions !== 'object' || Array.isArray(obj.node_positions)) {
      throw new UserError('bad_param', 'node_positions trong bản vá không hợp lệ.')
    }
    const posEntries = Object.entries(obj.node_positions as Record<string, unknown>)
    if (posEntries.length > DIAGRAM_LIMITS.maxNodes) {
      throw new UserError('bad_param', 'Số lượng toạ độ node vượt giới hạn.')
    }
    const cleanPos: Record<string, { x: number; y: number }> = {}
    for (const [nid, pt] of posEntries) {
      if (!SAFE_NODE_ID_RE.test(nid) || nid === '__proto__' || nid === 'constructor' || nid === 'prototype') {
        throw new UserError('bad_param', `Mã nút không hợp lệ: ${nid}`)
      }
      if (!pt || typeof pt !== 'object' || Array.isArray(pt)) {
        throw new UserError('bad_param', `Toạ độ của nút ${nid} không hợp lệ.`)
      }
      const p = pt as Record<string, unknown>
      if (
        typeof p.x !== 'number' ||
        !Number.isFinite(p.x) ||
        Math.abs(p.x) > DIAGRAM_LIMITS.maxCachedCoordinate ||
        typeof p.y !== 'number' ||
        !Number.isFinite(p.y) ||
        Math.abs(p.y) > DIAGRAM_LIMITS.maxCachedCoordinate
      ) {
        throw new UserError('bad_param', `Toạ độ của nút ${nid} vượt giới hạn an toàn.`)
      }
      cleanPos[nid] = { x: p.x, y: p.y }
    }
    if (Object.keys(cleanPos).length > 0) nodePositions = cleanPos
  }

  let labelOverrides: Record<string, string> | undefined
  if (obj.label_overrides !== undefined) {
    if (!obj.label_overrides || typeof obj.label_overrides !== 'object' || Array.isArray(obj.label_overrides)) {
      throw new UserError('bad_param', 'label_overrides trong bản vá không hợp lệ.')
    }
    const labelEntries = Object.entries(obj.label_overrides as Record<string, unknown>)
    if (labelEntries.length > DIAGRAM_LIMITS.maxNodes) {
      throw new UserError('bad_param', 'Số lượng nhãn sửa vượt giới hạn.')
    }
    const cleanLabels: Record<string, string> = {}
    for (const [nid, val] of labelEntries) {
      if (!SAFE_NODE_ID_RE.test(nid) || nid === '__proto__' || nid === 'constructor' || nid === 'prototype') {
        throw new UserError('bad_param', `Mã nút không hợp lệ: ${nid}`)
      }
      if (typeof val !== 'string') {
        throw new UserError('bad_param', `Nhãn của nút ${nid} phải là chuỗi.`)
      }
      cleanLabels[nid] = sanitizeLabelText(val)
    }
    if (Object.keys(cleanLabels).length > 0) labelOverrides = cleanLabels
  }

  const updatedAt =
    typeof obj.updated_at === 'number' && Number.isFinite(obj.updated_at) && obj.updated_at >= 0
      ? obj.updated_at
      : Date.now()

  return {
    diagram_id: diagramId,
    mode: expectedMode,
    ...(typeof obj.base_revision === 'string' && obj.base_revision.trim() ? { base_revision: obj.base_revision.trim() } : {}),
    ...(nodePositions ? { node_positions: nodePositions } : {}),
    ...(labelOverrides ? { label_overrides: labelOverrides } : {}),
    updated_at: updatedAt
  }
}

function safeDraftFilename(diagramId: string): string {
  const hash = createHash('sha256').update(diagramId, 'utf8').digest('hex').slice(0, 8)
  const slug = diagramId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'diagram'
  return `${slug}-${hash}.patch.json`
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function ensureSafeSubdir(realBase: string, candidate: string): Promise<string> {
  if (!isWithin(realBase, candidate)) {
    throw new UserError('outside_project', 'Thư mục bản nháp sơ đồ nằm ngoài vùng an toàn.')
  }
  const existing = await lstatOrNull(candidate)
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new UserError('outside_project', 'Thư mục bản nháp sơ đồ không hợp lệ.')
    }
  } else {
    await mkdir(candidate, { recursive: true })
  }
  const after = await lstatOrNull(candidate)
  if (!after || after.isSymbolicLink() || !after.isDirectory()) {
    throw new UserError('outside_project', 'Thư mục bản nháp sơ đồ không hợp lệ.')
  }
  const realCandidate = await realpath(candidate)
  if (!isWithin(realBase, realCandidate)) {
    throw new UserError('outside_project', 'Thư mục bản nháp sơ đồ thoát ra ngoài vùng cho phép.')
  }
  return realCandidate
}

async function resolveSessionDraftFile(opts: {
  dataDir: string
  projectId: string
  sessionId?: string
  diagramId: string
  createDirs: boolean
}): Promise<string | null> {
  if (typeof opts.dataDir !== 'string' || !opts.dataDir.trim()) {
    throw new UserError('bad_param', 'Thiếu thư mục dữ liệu ứng dụng để lưu nháp sơ đồ.')
  }
  const projectId = assertSafeSegment(opts.projectId, 'Mã dự án')
  const sessionId = assertSafeSegment(opts.sessionId ?? 'default-session', 'Mã phiên')
  const diagramId = opts.diagramId.trim()
  if (!SAFE_NODE_ID_RE.test(diagramId)) {
    throw new UserError('bad_param', 'Mã sơ đồ không hợp lệ.')
  }
  const filename = safeDraftFilename(diagramId)

  if (!opts.createDirs) {
    const dataStat = await lstatOrNull(opts.dataDir)
    if (!dataStat || dataStat.isSymbolicLink() || !dataStat.isDirectory()) return null
    const realDataDir = await realpath(opts.dataDir)
    const target = join(realDataDir, 'diagram-drafts', projectId, sessionId, filename)
    if (!isWithin(realDataDir, target)) return null
    const st = await lstatOrNull(target)
    if (!st || st.isSymbolicLink() || !st.isFile()) return null
    const realTarget = await realpath(target)
    return isWithin(realDataDir, realTarget) ? realTarget : null
  }

  await mkdir(opts.dataDir, { recursive: true })
  const dataStat = await lstatOrNull(opts.dataDir)
  if (!dataStat || dataStat.isSymbolicLink() || !dataStat.isDirectory()) {
    throw new UserError('outside_project', 'Thư mục dữ liệu ứng dụng không hợp lệ.')
  }
  const realDataDir = await realpath(opts.dataDir)
  const draftsBase = await ensureSafeSubdir(realDataDir, join(realDataDir, 'diagram-drafts'))
  const projDir = await ensureSafeSubdir(draftsBase, join(draftsBase, projectId))
  const sessionDir = await ensureSafeSubdir(projDir, join(projDir, sessionId))
  return join(sessionDir, filename)
}

export interface SaveDirectEditResult {
  patchPath: string
  patch: DiagramDirectEditPatch
  /** Luôn `false`: Direct Edit chỉ lưu `.patch.json` tách riêng theo phiên, không ghi đè nguồn/IR gốc. */
  overwrittenSource: false
}

export interface LoadDirectEditResult {
  patchPath: string
  patch: DiagramDirectEditPatch
  /** Luôn `false`: đọc file gốc không tự động áp dụng bản nháp lên sơ đồ nếu chưa duyệt. */
  autoApplied: false
}

/** Lưu nháp Direct Edit thành file `.patch.json` tách riêng theo phiên (atomic write, không ghi đè nguồn gốc). */
export async function saveDirectEditDraft(input: {
  dataDir: string
  projectId: string
  sessionId?: string
  patch: unknown
  kind?: DiagramKind
}): Promise<SaveDirectEditResult> {
  const patch = validateDirectEditPatch(input.patch, input.kind)
  const targetFile = await resolveSessionDraftFile({
    dataDir: input.dataDir,
    projectId: input.projectId,
    sessionId: input.sessionId,
    diagramId: patch.diagram_id,
    createDirs: true
  })
  if (!targetFile) {
    throw new UserError('outside_project', 'Không thể tạo đường dẫn nháp .patch.json an toàn.')
  }
  const existing = await lstatOrNull(targetFile)
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new UserError('outside_project', 'Đường dẫn tệp .patch.json không an toàn.')
  }
  const json = `${JSON.stringify(patch, null, 2)}\n`
  if (Buffer.byteLength(json, 'utf8') > MAX_PATCH_BYTES) {
    throw new UserError('bad_param', 'Bản vá .patch.json vượt quá kích thước cho phép.')
  }
  const tmpFile = join(
    dirname(targetFile),
    `.${safeDraftFilename(patch.diagram_id)}.${randomBytes(6).toString('hex')}.tmp`
  )
  try {
    await writeFile(tmpFile, json, { encoding: 'utf8', flag: 'wx' })
    const recheck = await lstatOrNull(targetFile)
    if (recheck && (recheck.isSymbolicLink() || !recheck.isFile())) {
      throw new UserError('outside_project', 'Đường dẫn tệp .patch.json không an toàn.')
    }
    await rename(tmpFile, targetFile)
  } catch (error) {
    await unlink(tmpFile).catch(() => {})
    throw error
  }
  return { patchPath: targetFile, patch, overwrittenSource: false }
}

/** Đọc nháp `.patch.json` theo phiên mà KHÔNG tự động áp dụng lên IR hay nguồn gốc. */
export async function loadDirectEditDraft(input: {
  dataDir: string
  projectId: string
  sessionId?: string
  diagramId: string
  kind?: DiagramKind
}): Promise<LoadDirectEditResult | null> {
  const targetFile = await resolveSessionDraftFile({
    dataDir: input.dataDir,
    projectId: input.projectId,
    sessionId: input.sessionId,
    diagramId: input.diagramId,
    createDirs: false
  })
  if (!targetFile) return null
  const st = await lstatOrNull(targetFile)
  if (!st || st.size > MAX_PATCH_BYTES) return null
  try {
    const rawText = await readFile(targetFile, 'utf8')
    const parsed = JSON.parse(rawText) as unknown
    const patch = validateDirectEditPatch(parsed, input.kind)
    return { patchPath: targetFile, patch, autoApplied: false }
  } catch {
    // Tệp nháp trên đĩa bị hỏng hoặc khác phiên bản: bỏ qua an toàn thay vì làm vỡ giao diện.
    return null
  }
}

/** Xoá bản nháp `.patch.json` của phiên (không chạm vào nguồn hay IR gốc). */
export async function clearDirectEditDraft(input: {
  dataDir: string
  projectId: string
  sessionId?: string
  diagramId: string
}): Promise<boolean> {
  const targetFile = await resolveSessionDraftFile({
    dataDir: input.dataDir,
    projectId: input.projectId,
    sessionId: input.sessionId,
    diagramId: input.diagramId,
    createDirs: false
  })
  if (!targetFile) return false
  await unlink(targetFile)
  return true
}

/** Áp dụng bản vá tạm trên bộ nhớ để xem trước (không sửa IR gốc và tuân thủ chế độ `movable` vs `labels`). */
export function applyDirectEditDraftPreview(
  ir: DiagramIr,
  patch: DiagramDirectEditPatch
): {
  ir: DiagramIr
  mode: DiagramDirectEditMode
  positions: Record<string, { x: number; y: number }>
} {
  const mode = directEditModeForKind(ir.kind)
  const validated = validateDirectEditPatch(patch, ir.kind)
  const labelOverrides = validated.label_overrides ?? {}
  const nextNodes = ir.nodes.map((node) => ({
    ...node,
    label: labelOverrides[node.id] ?? node.label
  }))
  return {
    ir: { ...ir, nodes: nextNodes },
    mode,
    positions: mode === 'movable' ? { ...(validated.node_positions ?? {}) } : {}
  }
}

export function serializeDirectEditPatchJson(patch: unknown, kind?: DiagramKind): string {
  const validated = validateDirectEditPatch(patch, kind)
  return `${JSON.stringify(validated, null, 2)}\n`
}
