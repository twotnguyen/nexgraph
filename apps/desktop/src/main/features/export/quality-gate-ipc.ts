import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, type Stats } from 'node:fs'
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { ExportFormat, ExportScope } from '@nexgraph/contracts/graph-types'
import type {
  DiagramQualityGroup,
  DiagramQualityIssue,
  DiagramReviewResult,
  OfflineExportFormat,
  OfflineExportFormatResult,
  OfflineExportManifest,
  OfflineExportRunResult
} from '@nexgraph/contracts/m3-analysis'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import type { IpcContext } from '../../platform/ipc-context'
import { FsError, isWithin, resolveInside } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'
import { verifyZeroExternalAssets } from './offline-libs'

/** 14 giá trị ExportFormat cũ được bảo toàn nguyên vẹn. */
export const LEGACY_EXPORT_FORMATS: readonly ExportFormat[] = [
  'html',
  'callflow_html',
  'tree_html',
  'canvas',
  'obsidian',
  'wiki',
  'svg',
  'graphml',
  'cypher',
  'json',
  'markdown',
  'mermaid',
  'svg_deterministic',
  'static_site'
]

/** Đúng 7 định dạng xuất bản ngoại tuyến M3 (G032 I05). */
export const OFFLINE_EXPORT_FORMATS: readonly OfflineExportFormat[] = [
  'html',
  'handout',
  'pdf',
  'svg',
  'graphml',
  'gexf',
  'obsidian'
]

/** Toàn bộ 17 giá trị ExportFormat (14 cũ + 3 mới M3: handout, pdf, gexf). */
export const ALL_EXPORT_FORMATS: readonly ExportFormat[] = [
  ...LEGACY_EXPORT_FORMATS,
  'handout',
  'pdf',
  'gexf'
]

export interface QualityBoxInput {
  id: string
  nodeId?: string | null
  label: string
  x: number
  y: number
  width: number
  height: number
  containerWidth?: number
  containerHeight?: number
  file?: string | null
  line?: number | null
}

export interface QualityNodeInput {
  id: string
  label: string
  file?: string | null
  line?: number | null
  excluded?: boolean
  hasEvidence?: boolean
}

export interface QualityEdgeInput {
  id?: string
  from: string
  to: string
  label?: string | null
  hasEvidence?: boolean
  simplified?: boolean
  file?: string | null
  line?: number | null
}

export interface QualityAnnotationInput {
  id: string
  body: string
  shared: boolean
}

export interface QualityGateInput {
  revision?: string | null
  scope?: ExportScope
  density?: 'compact' | 'balanced' | 'detailed'
  direction?: 'TB' | 'LR' | 'RL' | 'BT'
  fontSize?: number
  labelLimit?: number
  viewportWidth?: number
  viewportHeight?: number
  measuredGeometry?: boolean
  nodes?: readonly QualityNodeInput[]
  edges?: readonly QualityEdgeInput[]
  boxes?: readonly QualityBoxInput[]
  annotations?: readonly QualityAnnotationInput[]
  privateMarkers?: readonly string[]
  rawContent?: string
  allowStandardXmlns?: boolean
}

const DEFAULT_FONT_SIZE = 13
const DEFAULT_LABEL_LIMIT = 36
const DEFAULT_VIEWPORT_WIDTH = 1280
const DEFAULT_VIEWPORT_HEIGHT = 720

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

function estimateLabelWidthPx(label: string, fontSize: number): number {
  let units = 0
  for (const ch of label) {
    const cp = ch.codePointAt(0) ?? 0
    // Ký tự tiếng Việt mở rộng (U+1E00..U+1EFF) và chữ hoa cần thêm biên bề rộng nhẹ.
    if (cp >= 0x1e00 && cp <= 0x1eff) units += 0.68
    else if (cp >= 0x41 && cp <= 0x5a) units += 0.72
    else if (cp === 0x20) units += 0.35
    else units += 0.6
  }
  return Math.ceil(units * fontSize)
}

function countPrivateMarkers(texts: readonly string[], markers: readonly string[]): number {
  let hits = 0
  const activeMarkers = markers.filter((m) => typeof m === 'string' && m.length > 0)
  if (activeMarkers.length === 0) return 0
  for (const text of texts) {
    if (!text) continue
    for (const marker of activeMarkers) {
      if (text.includes(marker)) hits++
    }
  }
  return hits
}

function makeIssueId(group: DiagramQualityGroup, code: string, ref: string, index: number): string {
  const digest = createHash('sha256').update(`${group}:${code}:${ref}:${index}`, 'utf8').digest('hex').slice(0, 8)
  return `qg-${group}-${digest}`
}

function decodeHtmlEntitiesOnce(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos|#39);/gi, (full, entity: string) => {
    const low = entity.toLowerCase()
    if (low === 'lt') return '<'
    if (low === 'gt') return '>'
    if (low === 'amp') return '&'
    if (low === 'quot') return '"'
    if (low === 'apos' || low === '#39') return "'"
    if (low.startsWith('#x')) {
      const cp = Number.parseInt(low.slice(2), 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (low.startsWith('#')) {
      const cp = Number.parseInt(low.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    return full
  })
}

export function scanInlineXssTokens(rawContent: string): string[] {
  const variants = [rawContent]
  let decoded = rawContent
  for (let i = 0; i < 2; i++) {
    const next = decodeHtmlEntitiesOnce(decoded)
    if (next === decoded) break
    variants.push(next)
    decoded = next
  }

  const patterns: ReadonlyArray<{ label: string; regex: RegExp }> = [
    { label: '<template shadowrootmode>', regex: /<\s*template\b[^>]*\bshadowrootmode\b/i },
    { label: '<script>', regex: /<\s*script\b/i },
    { label: '<iframe>', regex: /<\s*iframe\b/i },
    { label: '<object>', regex: /<\s*object\b/i },
    { label: '<embed>', regex: /<\s*embed\b/i },
    { label: 'on*=', regex: /\bon[a-z0-9_]+\s*=/i },
    { label: 'javascript:/vbscript:', regex: /(?:javascript|vbscript)\s*:/i },
    { label: '@import', regex: /@import\b/i }
  ]

  const found: string[] = []
  for (const { label, regex } of patterns) {
    if (variants.some((v) => regex.test(v))) {
      found.push(label)
    }
  }
  return found
}

/**
 * Kiểm tra chất lượng sơ đồ theo 4 nhóm (`Nội dung`, `Hình học`, `Khả năng đọc`, `Nguồn`) cho G032 I04
 * và khóa cổng fail-closed khi còn lỗi nghiêm trọng, URL ngoài hoặc `privateMarkerCount > 0`.
 */
export function evaluateDiagramQualityGate(input: QualityGateInput): DiagramReviewResult {
  const issues: DiagramQualityIssue[] = []
  const fixSuggestions: string[] = []
  const fontSize = typeof input.fontSize === 'number' && Number.isFinite(input.fontSize) ? input.fontSize : DEFAULT_FONT_SIZE
  const labelLimit =
    typeof input.labelLimit === 'number' && Number.isFinite(input.labelLimit) && input.labelLimit > 0
      ? Math.floor(input.labelLimit)
      : DEFAULT_LABEL_LIMIT
  const viewportWidth =
    typeof input.viewportWidth === 'number' && Number.isFinite(input.viewportWidth) && input.viewportWidth > 0
      ? input.viewportWidth
      : DEFAULT_VIEWPORT_WIDTH
  const viewportHeight =
    typeof input.viewportHeight === 'number' && Number.isFinite(input.viewportHeight) && input.viewportHeight > 0
      ? input.viewportHeight
      : DEFAULT_VIEWPORT_HEIGHT

  const allNodes = input.nodes ?? []
  const includedNodes = allNodes.filter((n) => !n.excluded)
  const includedNodeIds = new Set(includedNodes.map((n) => n.id))
  const hiddenNodes = allNodes.length - includedNodes.length

  const allEdges = input.edges ?? []
  const includedEdges = allEdges.filter((e) => includedNodeIds.has(e.from) && includedNodeIds.has(e.to))
  const simplifiedEdges = includedEdges.filter((e) => e.simplified).length

  const allAnnotations = input.annotations ?? []
  const sharedAnnotations = allAnnotations.filter((a) => a.shared)
  const leakedPrivateAnnotations = allAnnotations.filter((a) => !a.shared)

  const markers = input.privateMarkers ?? []
  const publicTexts: string[] = [
    ...includedNodes.map((n) => n.label),
    ...includedEdges.map((e) => e.label ?? ''),
    ...sharedAnnotations.map((a) => a.body),
    ...(input.rawContent ? [input.rawContent] : [])
  ]
  const privateMarkerCount = countPrivateMarkers(publicTexts, markers)

  // 1. Nhóm Nội dung (content)
  if (allNodes.length > 0 && includedNodes.length === 0) {
    issues.push({
      id: makeIssueId('content', 'empty_scope', 'all', issues.length),
      group: 'content',
      severity: 'error',
      code: 'empty_scope',
      message: 'Phạm vi xuất không còn nút hợp lệ nào sau khi lọc quyền nguồn.',
      fix_hint: 'Mở rộng phạm vi cộng đồng hoặc kiểm tra lại SourcePolicy.'
    })
  }
  if (privateMarkerCount > 0) {
    issues.push({
      id: makeIssueId('content', 'private_marker_leak', 'markers', issues.length),
      group: 'content',
      severity: 'error',
      code: 'private_marker_leak',
      message: `Phát hiện ${privateMarkerCount} dấu vết nội dung riêng tư trong tập xuất công khai.`,
      fix_hint: 'Loại bỏ ghi chú riêng tư (shared=false) và dữ liệu nhạy cảm khỏi phạm vi xuất.'
    })
    fixSuggestions.push('Lọc sạch mọi ghi chú riêng tư trước khi xuất bản ngoại tuyến.')
  }
  if (leakedPrivateAnnotations.length > 0 && input.rawContent) {
    for (const priv of leakedPrivateAnnotations) {
      if (priv.body && input.rawContent.includes(priv.body)) {
        issues.push({
          id: makeIssueId('content', 'private_annotation_included', priv.id, issues.length),
          group: 'content',
          severity: 'error',
          code: 'private_annotation_included',
          message: `Ghi chú riêng tư (${priv.id}) xuất hiện trong nội dung xuất thô.`,
          fix_hint: 'Chỉ đưa ghi chú có shared=true vào gói xuất ngoại tuyến.'
        })
      }
    }
  }

  // 2. Nhóm Hình học (geometry)
  const boxes = input.boxes ?? []
  const measuredGeometry = input.measuredGeometry !== undefined ? Boolean(input.measuredGeometry) : boxes.length > 0
  let overlappingLabels = 0
  let clippedLabels = 0

  if (!measuredGeometry) {
    issues.push({
      id: makeIssueId('geometry', 'geometry_unmeasured', 'viewport', issues.length),
      group: 'geometry',
      severity: 'warning',
      code: 'geometry_unmeasured',
      message: 'Chưa đo hình học tại kích thước đích — không tự tuyên bố đạt hình học.',
      fix_hint: 'Chạy đo kích thước hộp và nhãn trên khung render đích trước khi xuất.'
    })
    fixSuggestions.push('Thực hiện đo hình học trên kích thước đích trước khi xuất.')
  } else {
    for (let i = 0; i < boxes.length; i++) {
      const a = boxes[i]
      for (let j = i + 1; j < boxes.length; j++) {
        const b = boxes[j]
        if (boxesOverlap(a, b)) {
          overlappingLabels++
          issues.push({
            id: makeIssueId('geometry', 'box_overlap', `${a.id}:${b.id}`, issues.length),
            group: 'geometry',
            severity: 'error',
            code: 'box_overlap',
            message: `Hộp nhãn "${escapeDisplayIdentifier(a.label)}" đè lên "${escapeDisplayIdentifier(b.label)}".`,
            node_id: a.nodeId ?? a.id,
            label: a.label,
            file: a.file ?? null,
            line: a.line ?? null,
            bounds: { x: a.x, y: a.y, width: a.width, height: a.height },
            fix_hint: 'Tăng giãn cách hoặc đổi hướng bố cục (TB/LR) / mật độ gọn.'
          })
        }
      }

      const estimatedWidth = estimateLabelWidthPx(a.label, fontSize)
      const boxLimitW = a.containerWidth ?? a.width
      const minLineHeight = Math.ceil(fontSize * 1.35)
      const outOfViewport =
        a.x < 0 || a.y < 0 || a.x + a.width > viewportWidth || a.y + a.height > viewportHeight
      const horizontalOverflow = estimatedWidth > boxLimitW
      const verticalClipped = a.height < minLineHeight
      if (horizontalOverflow || verticalClipped || outOfViewport) {
        clippedLabels++
        issues.push({
          id: makeIssueId('geometry', 'label_overflow', a.id, issues.length),
          group: 'geometry',
          severity: 'error',
          code: 'label_overflow',
          message: `Nhãn "${escapeDisplayIdentifier(a.label)}" bị tràn hoặc cắt ở kích thước đích.`,
          node_id: a.nodeId ?? a.id,
          label: a.label,
          file: a.file ?? null,
          line: a.line ?? null,
          bounds: { x: a.x, y: a.y, width: a.width, height: a.height },
          fix_hint: 'Giảm cỡ chữ, rút ngắn giới hạn nhãn hoặc mở rộng kích thước hộp.'
        })
      }
    }
    if (overlappingLabels > 0 || clippedLabels > 0) {
      fixSuggestions.push('Chỉnh mật độ, hướng sơ đồ, cỡ chữ hoặc giới hạn nhãn rồi kiểm lại hình học.')
    }
  }

  // 3. Nhóm Khả năng đọc (readability)
  if (fontSize < 10) {
    issues.push({
      id: makeIssueId('readability', 'font_too_small', String(fontSize), issues.length),
      group: 'readability',
      severity: 'warning',
      code: 'font_too_small',
      message: `Cỡ chữ ${fontSize}px quá nhỏ cho chữ Việt có dấu khi đọc ngoại tuyến.`,
      fix_hint: 'Đặt cỡ chữ tối thiểu 11–13px.'
    })
  }
  if (input.density === 'detailed' && includedEdges.length > 24) {
    issues.push({
      id: makeIssueId('readability', 'dense_layout', String(includedEdges.length), issues.length),
      group: 'readability',
      severity: 'warning',
      code: 'dense_layout',
      message: `Mật độ chi tiết có ${includedEdges.length} cạnh có thể gây rối mắt.`,
      fix_hint: 'Chuyển sang mật độ cân bằng hoặc gọn để giảm cạnh chồng chéo.'
    })
  }
  for (const node of includedNodes) {
    if (node.label.length > labelLimit && !boxes.some((b) => (b.nodeId ?? b.id) === node.id)) {
      clippedLabels++
      issues.push({
        id: makeIssueId('readability', 'label_exceeds_limit', node.id, issues.length),
        group: 'readability',
        severity: 'warning',
        code: 'label_exceeds_limit',
        message: `Nhãn "${escapeDisplayIdentifier(node.label)}" dài ${node.label.length} ký tự (vượt giới hạn ${labelLimit}).`,
        node_id: node.id,
        label: node.label,
        file: node.file ?? null,
        line: node.line ?? null,
        fix_hint: 'Tăng giới hạn nhãn hoặc rút gọn tên hiển thị.'
      })
    }
  }
  if (input.rawContent) {
    const assetCheck = verifyZeroExternalAssets(input.rawContent, {
      allowStandardXmlns: input.allowStandardXmlns !== false
    })
    if (!assetCheck.clean) {
      issues.push({
        id: makeIssueId('readability', 'external_url_or_import', 'rawContent', issues.length),
        group: 'readability',
        severity: 'error',
        code: 'external_url_or_import',
        message: `Phát hiện tài nguyên mạng ngoài / @import (${assetCheck.externalUrls.length + assetCheck.atImports.length} mục).`,
        fix_hint: 'Dùng thư viện nội bộ offline-libs và loại bỏ mọi @import / URL CDN.'
      })
      fixSuggestions.push('Loại bỏ toàn bộ CDN URL và @import để đạt chuẩn 0 yêu cầu mạng ngoài.')
    }
    const inlineXssMatches = scanInlineXssTokens(input.rawContent)
    if (inlineXssMatches.length > 0) {
      issues.push({
        id: makeIssueId('readability', 'unsafe_inline_xss', inlineXssMatches.join(','), issues.length),
        group: 'readability',
        severity: 'error',
        code: 'unsafe_inline_xss',
        message: `Phát hiện mã nhúng không an toàn trong nội dung xuất (${inlineXssMatches.join(', ')}).`,
        fix_hint: 'Loại bỏ toàn bộ thẻ script/iframe/object/embed, template shadowrootmode, sự kiện on*=, javascript:/vbscript: và @import.'
      })
      fixSuggestions.push('Xoá sạch mã kịch bản hoặc thẻ shadow DOM không tin cậy khỏi nội dung xuất.')
    }
  }

  // 4. Nhóm Nguồn (source)
  let evidencedCount = 0
  for (const node of includedNodes) {
    const hasFile = typeof node.file === 'string' && node.file.trim().length > 0
    const hasEv = node.hasEvidence ?? hasFile
    if (hasEv) {
      evidencedCount++
    } else {
      issues.push({
        id: makeIssueId('source', 'missing_evidence', node.id, issues.length),
        group: 'source',
        severity: 'error',
        code: 'missing_evidence',
        message: `Nút "${escapeDisplayIdentifier(node.label)}" thiếu bằng chứng tệp/dòng nguồn.`,
        node_id: node.id,
        label: node.label,
        file: node.file ?? null,
        line: node.line ?? null,
        fix_hint: 'Gắn neo nguồn thật từ đồ thị hoặc loại nút giả thuyết chưa xác minh.'
      })
    }
  }
  for (const edge of includedEdges) {
    const hasEv = edge.hasEvidence ?? (typeof edge.file === 'string' && edge.file.trim().length > 0)
    if (!hasEv) {
      issues.push({
        id: makeIssueId('source', 'edge_missing_evidence', `${edge.from}->${edge.to}`, issues.length),
        group: 'source',
        severity: 'warning',
        code: 'edge_missing_evidence',
        message: `Cạnh ${escapeDisplayIdentifier(edge.from)} → ${escapeDisplayIdentifier(edge.to)} chưa có neo nguồn trực tiếp.`,
        node_id: edge.from,
        file: edge.file ?? null,
        line: edge.line ?? null,
        fix_hint: 'Kiểm tra lại bằng chứng cạnh hoặc bật chế độ chỉ giữ cạnh có trích xuất.'
      })
    }
  }
  if (issues.some((i) => i.group === 'source')) {
    fixSuggestions.push('Bổ sung hoặc lọc bỏ nút/cạnh thiếu bằng chứng nguồn trước khi xuất.')
  }

  const sourceMatchPct =
    includedNodes.length === 0 ? 100 : Math.round((evidencedCount / includedNodes.length) * 100)
  const hasSeriousError = issues.some((i) => i.severity === 'error')
  const failClosedBlocked = hasSeriousError || privateMarkerCount > 0

  return {
    revision: input.revision ?? null,
    measured_geometry: measuredGeometry,
    fail_closed_blocked: failClosedBlocked,
    issues,
    stats: {
      source_match_pct: sourceMatchPct,
      simplified_edges: simplifiedEdges,
      hidden_nodes: hiddenNodes,
      overlapping_labels: overlappingLabels,
      clipped_labels: clippedLabels,
      private_marker_count: privateMarkerCount
    },
    fix_suggestions: Array.from(new Set(fixSuggestions))
  }
}

/**
 * Dựng manifest xuất bản ngoại tuyến (G032 I05) sau khi áp bộ lọc `SourcePolicy`,
 * khoá `revision`, lọc bỏ ghi chú riêng tư (`shared=false`) và ép `external_network_requests = 0`.
 */
export function buildOfflineExportManifest(input: QualityGateInput): OfflineExportManifest {
  const scope = input.scope ?? { kind: 'all' }
  const allNodes = input.nodes ?? []
  const includedNodes = allNodes.filter((n) => !n.excluded)
  const includedNodeIds = includedNodes.map((n) => n.id)
  const includedNodeSet = new Set(includedNodeIds)
  const excludedNodeCount = allNodes.length - includedNodes.length

  const allEdges = input.edges ?? []
  const includedEdgeCount = allEdges.filter((e) => includedNodeSet.has(e.from) && includedNodeSet.has(e.to)).length

  const includedAnnotationIds = (input.annotations ?? [])
    .filter((a) => a.shared)
    .map((a) => a.id)

  const qualityGate = evaluateDiagramQualityGate(input)

  return {
    revision: input.revision ?? null,
    scope: scope.kind,
    ...(scope.kind !== 'all' ? { scope_value: scope.value } : {}),
    included_node_ids: includedNodeIds,
    included_edge_count: includedEdgeCount,
    excluded_node_count: excludedNodeCount,
    included_annotation_ids: includedAnnotationIds,
    private_marker_count: qualityGate.stats.private_marker_count,
    external_network_requests: 0,
    quality_gate: qualityGate
  }
}

function resolveExplicitExportRoot(raw: string | null | undefined): string | null {
  const candidate = raw ?? process.env.NEXGRAPH_EXPORT_ROOT
  if (typeof candidate !== 'string' || !candidate.trim()) return null
  const trimmed = candidate.trim()
  try {
    const st = lstatSync(trimmed)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new FsError('outside_project', `NEXGRAPH_EXPORT_ROOT không hợp lệ hoặc là symlink: ${trimmed}`)
    }
    return trimmed
  } catch (error) {
    if (error instanceof FsError) throw error
    throw new FsError('outside_project', `NEXGRAPH_EXPORT_ROOT không tồn tại hoặc không truy cập được: ${trimmed}`)
  }
}

function validContainmentRoot(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const st = lstatSync(raw.trim())
    return !st.isSymbolicLink() && st.isDirectory() ? raw.trim() : null
  } catch {
    return null
  }
}

/**
 * Kiểm soát containment của đường dẫn xuất đích: tôn trọng `NEXGRAPH_EXPORT_ROOT`,
 * chặn `..`, symlink và đường dẫn nhạy cảm qua `resolveInside` / `isWithin`.
 */
export function resolveContainedExportPath(opts: {
  baseDir: string
  relativePath: string
  exportRoot?: string | null
}): string {
  const envRoot = resolveExplicitExportRoot(opts.exportRoot)
  const base = validContainmentRoot(opts.baseDir)
  if (!base) {
    throw new FsError('outside_project', `Thư mục xuất không hợp lệ hoặc là symlink: ${opts.baseDir}`)
  }
  if (envRoot && !isWithin(envRoot, base)) {
    throw new FsError('outside_project', `Thư mục xuất nằm ngoài NEXGRAPH_EXPORT_ROOT: ${base}`)
  }
  const resolved = resolveInside(base, opts.relativePath)
  if (envRoot && !isWithin(envRoot, resolved)) {
    throw new FsError('outside_project', `Tệp xuất nằm ngoài NEXGRAPH_EXPORT_ROOT: ${resolved}`)
  }
  return resolved
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Ghi tệp xuất ngoại tuyến qua tệp tạm rồi rename atomic:
 * - Nếu huỷ (`signal.aborted`) hoặc lỗi giữa chừng: dọn sạch `.tmp`, **giữ nguyên 100% nội dung tệp đích cũ**.
 * - Nếu `overwrite === false` và tệp đích đã tồn tại: không ghi đè, báo lỗi an toàn.
 */
export async function atomicPublishExportFile(
  targetPath: string,
  data: string | Buffer,
  opts?: {
    signal?: AbortSignal
    overwrite?: boolean
    baseDir?: string
    exportRoot?: string | null
  }
): Promise<{ written: boolean; cancelled: boolean; destinationPreserved: boolean; bytes: number }> {
  const effectiveRoot = resolveExplicitExportRoot(opts?.exportRoot)
  if (opts?.baseDir && !isWithin(opts.baseDir, targetPath)) {
    throw new FsError('outside_project', `Đường dẫn đích nằm ngoài thư mục xuất: ${targetPath}`)
  }
  if (effectiveRoot && !isWithin(effectiveRoot, targetPath)) {
    throw new FsError('outside_project', `Đường dẫn đích nằm ngoài NEXGRAPH_EXPORT_ROOT: ${targetPath}`)
  }

  const existing = await lstatOrNull(targetPath)
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new FsError('outside_project', `Tệp đích không an toàn (symlink hoặc không phải tệp thường): ${targetPath}`)
    }
    if (opts?.overwrite === false) {
      throw new UserError('bad_param', `Tệp đích đã tồn tại và không bật ghi đè: ${basename(targetPath)}`)
    }
  }

  if (opts?.signal?.aborted) {
    return { written: false, cancelled: true, destinationPreserved: true, bytes: 0 }
  }

  const dir = dirname(targetPath)
  await mkdir(dir, { recursive: true })
  const tmpFile = join(dir, `.${basename(targetPath)}.${randomBytes(6).toString('hex')}.tmp`)
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data

  try {
    await writeFile(tmpFile, buf)
    if (opts?.signal?.aborted) {
      return { written: false, cancelled: true, destinationPreserved: true, bytes: 0 }
    }
    const checkTarget = await lstatOrNull(targetPath)
    if (checkTarget && (checkTarget.isSymbolicLink() || !checkTarget.isFile())) {
      throw new FsError('outside_project', `Tệp đích không an toàn trước khi công bố: ${targetPath}`)
    }
    await rename(tmpFile, targetPath)
    return { written: true, cancelled: false, destinationPreserved: false, bytes: buf.length }
  } catch (error) {
    await unlink(tmpFile).catch(() => {})
    throw error
  } finally {
    await unlink(tmpFile).catch(() => {})
  }
}

export interface StagedOfflineExportItem {
  format: OfflineExportFormat
  relativePath: string
  content: string | Buffer
}

/**
 * Công bố nhiều định dạng xuất bản ngoại tuyến (Bước 05 G032 I05):
 * - Cổng fail-closed: chặn ngay nếu `manifest.quality_gate.fail_closed_blocked` hoặc `private_marker_count > 0`.
 * - Ghi tất cả vào `.tmp` trước, nếu chưa bị huỷ mới rename lần lượt; nếu huỷ giữa chừng dọn mọi `.tmp`
 *   và bảo toàn tệp đích cũ.
 * - Trả kết quả riêng cho từng định dạng (không lấy 1 định dạng đại diện cho cả 7).
 */
export async function stageAndPublishOfflineExports(opts: {
  baseDir: string
  exportRoot?: string | null
  manifest: OfflineExportManifest
  items: readonly StagedOfflineExportItem[]
  overwrite?: boolean
  signal?: AbortSignal
}): Promise<OfflineExportRunResult> {
  if (opts.manifest.quality_gate.fail_closed_blocked || opts.manifest.private_marker_count > 0) {
    throw new UserError(
      'bad_param',
      'Cổng chất lượng I04 đang chặn xuất ngoại tuyến: vẫn còn lỗi nghiêm trọng hoặc dữ liệu riêng tư.'
    )
  }

  const effectiveRoot = resolveExplicitExportRoot(opts.exportRoot)
  const resolvedBase = resolve(opts.baseDir)
  if (effectiveRoot && !isWithin(effectiveRoot, resolvedBase)) {
    throw new FsError('outside_project', `Thư mục xuất nằm ngoài NEXGRAPH_EXPORT_ROOT: ${resolvedBase}`)
  }

  const staged: Array<{
    item: StagedOfflineExportItem
    destPath: string
    tmpPath: string
    bytes: number
  }> = []
  const results: OfflineExportFormatResult[] = []

  const cleanupAllTemps = async (): Promise<void> => {
    for (const s of staged) {
      await unlink(s.tmpPath).catch(() => {})
    }
  }

  try {
    for (const item of opts.items) {
      if (opts.signal?.aborted) {
        await cleanupAllTemps()
        return {
          manifest: opts.manifest,
          results: opts.items.map((it) => ({
            format: it.format,
            output_paths: [],
            bytes: 0,
            error: 'Đã huỷ trước khi công bố'
          })),
          cancelled: true,
          destination_preserved: true
        }
      }

      const destPath = resolveContainedExportPath({
        baseDir: resolvedBase,
        relativePath: item.relativePath,
        exportRoot: effectiveRoot
      })
      const existing = await lstatOrNull(destPath)
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw new FsError('outside_project', `Tệp đích không an toàn: ${destPath}`)
        }
        if (opts.overwrite === false) {
          throw new UserError('bad_param', `Tệp đích đã tồn tại: ${item.relativePath}`)
        }
      }

      await mkdir(dirname(destPath), { recursive: true })
      const tmpPath = join(dirname(destPath), `.${basename(destPath)}.${randomBytes(6).toString('hex')}.tmp`)
      const buf = typeof item.content === 'string' ? Buffer.from(item.content, 'utf8') : item.content
      await writeFile(tmpPath, buf)
      staged.push({ item, destPath, tmpPath, bytes: buf.length })
    }

    if (opts.signal?.aborted) {
      await cleanupAllTemps()
      return {
        manifest: opts.manifest,
        results: opts.items.map((it) => ({
          format: it.format,
          output_paths: [],
          bytes: 0,
          error: 'Đã huỷ trong giai đoạn chuẩn bị'
        })),
        cancelled: true,
        destination_preserved: true
      }
    }

    for (const s of staged) {
      await rename(s.tmpPath, s.destPath)
      results.push({
        format: s.item.format,
        output_paths: [s.destPath],
        bytes: s.bytes
      })
    }

    return {
      manifest: opts.manifest,
      results,
      cancelled: false,
      destination_preserved: false
    }
  } catch (error) {
    await cleanupAllTemps()
    throw error
  }
}

/**
 * Đọc ngược GraphML / GEXF bằng parser tĩnh an toàn (chặn DTD/XXE `<!ENTITY` & `<!DOCTYPE`)
 * để đếm số nút và cạnh có hướng (G032 Bước 04).
 */
export function verifyGraphXmlRoundtrip(
  xmlText: string,
  format: 'graphml' | 'gexf'
): { safe: boolean; nodesReadBack: number; edgesReadBack: number; directedEdges: number; error: string | null } {
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    return { safe: false, nodesReadBack: 0, edgesReadBack: 0, directedEdges: 0, error: 'Nội dung XML rỗng' }
  }
  if (/<!ENTITY\b/i.test(xmlText) || /<!DOCTYPE\b/i.test(xmlText)) {
    return { safe: false, nodesReadBack: 0, edgesReadBack: 0, directedEdges: 0, error: 'Từ chối XML chứa DOCTYPE/ENTITY (XXE)' }
  }

  const rootTag = format === 'graphml' ? '<graphml' : '<gexf'
  if (!xmlText.toLowerCase().includes(rootTag)) {
    return { safe: false, nodesReadBack: 0, edgesReadBack: 0, directedEdges: 0, error: `Thiếu thẻ gốc ${rootTag}>` }
  }

  const nodeMatches = xmlText.match(/<node\b[^>]*\bid\s*=\s*["'][^"']+["'][^>]*>/gi) ?? []
  const edgeTags = xmlText.match(/<edge\b[^>]*>/gi) ?? []
  let directedEdges = 0
  for (const tag of edgeTags) {
    const hasSource = /\bsource\s*=\s*["'][^"']+["']/i.test(tag)
    const hasTarget = /\btarget\s*=\s*["'][^"']+["']/i.test(tag)
    if (hasSource && hasTarget) directedEdges++
  }

  return {
    safe: true,
    nodesReadBack: nodeMatches.length,
    edgesReadBack: edgeTags.length,
    directedEdges,
    error: null
  }
}

/**
 * Kiểm tra đầu ra Obsidian vault: mọi tệp nằm gọn trong `vaultDir`, đếm wikilink `[[...]]`
 * và phát hiện trùng tên tệp chưa được phân biệt (G032 Bước 04).
 */
export function verifyObsidianVaultLinks(
  files: ReadonlyArray<{ relPath: string; content: string }>,
  vaultDir: string
): { safe: boolean; wikilinkCount: number; duplicateStems: string[]; outsidePaths: string[] } {
  const outsidePaths: string[] = []
  const stemCounts = new Map<string, number>()
  let wikilinkCount = 0

  for (const entry of files) {
    if (
      !entry.relPath ||
      entry.relPath.startsWith('/') ||
      entry.relPath.includes('..') ||
      !isWithin(vaultDir, join(vaultDir, entry.relPath))
    ) {
      outsidePaths.push(entry.relPath)
      continue
    }
    const stem = basename(entry.relPath, '.md').toLowerCase()
    stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1)
    const links = entry.content.match(/\[\[[^[\]]+\]\]/g) ?? []
    wikilinkCount += links.length
  }

  const duplicateStems = Array.from(stemCounts.entries())
    .filter(([, count]) => count > 1)
    .map(([stem]) => stem)

  return {
    safe: outsidePaths.length === 0,
    wikilinkCount,
    duplicateStems,
    outsidePaths
  }
}

const GROUP_LABELS: Readonly<Record<DiagramQualityGroup, string>> = {
  content: 'Nội dung',
  geometry: 'Hình học',
  readability: 'Khả năng đọc',
  source: 'Nguồn'
}

/**
 * Hàm định dạng ngữ cảnh `@diagram.review` cho trợ lý Nex (sẵn sàng để `M3.3-int` nối vào `agent/context.ts`).
 * Chỉ đọc, không chứa nội dung riêng tư và thoát mọi định danh qua `escapeDisplayIdentifier`.
 */
export function formatDiagramReviewForNex(review: DiagramReviewResult): string {
  const lines: string[] = [
    '## @diagram.review (chỉ đọc · cổng chất lượng I04)',
    `- Revision: ${review.revision ? escapeDisplayIdentifier(review.revision) : '(chưa có)'}`,
    `- Đo hình học trên kích thước đích: ${review.measured_geometry ? 'Đã đo' : 'Chưa đo (không tự tuyên bố đạt)'}`,
    `- Cổng fail-closed: ${review.fail_closed_blocked ? 'ĐANG CHẶN XUẤT' : 'ĐẠT'}`,
    `- Tỷ lệ khớp nguồn: ${review.stats.source_match_pct}% · Cạnh giản lược: ${review.stats.simplified_edges} · Nút ẩn: ${review.stats.hidden_nodes}`,
    `- Nhãn chồng chéo: ${review.stats.overlapping_labels} · Nhãn tràn/cắt: ${review.stats.clipped_labels} · Dấu vết riêng tư: ${review.stats.private_marker_count}`
  ]

  if (review.issues.length > 0) {
    lines.push('- Danh sách vấn đề (tối đa 10 mục):')
    for (const issue of review.issues.slice(0, 10)) {
      const groupName = GROUP_LABELS[issue.group] ?? issue.group
      const loc = issue.file ? ` @ ${escapeDisplayIdentifier(issue.file)}${issue.line ? `:${issue.line}` : ''}` : ''
      const box = issue.bounds ? ` [${issue.bounds.x},${issue.bounds.y} ${issue.bounds.width}x${issue.bounds.height}]` : ''
      lines.push(`  - [${issue.severity.toUpperCase()}][${groupName}] ${escapeDisplayIdentifier(issue.message)}${loc}${box}`)
    }
  } else {
    lines.push('- Không phát hiện lỗi chất lượng nào.')
  }

  if (review.fix_suggestions.length > 0) {
    lines.push('- Gợi ý khắc phục:')
    for (const hint of review.fix_suggestions.slice(0, 5)) {
      lines.push(`  - ${escapeDisplayIdentifier(hint)}`)
    }
  }
  return lines.join('\n')
}

/**
 * Hàm định dạng ngữ cảnh `@export.preview` cho trợ lý Nex (sẵn sàng để `M3.3-int` nối vào `agent/context.ts`).
 * Chỉ trình bày manifest đã lọc qua `SourcePolicy`; Nex không được tự ghi tệp hay vượt cổng chất lượng.
 */
export function formatExportPreviewForNex(
  manifest: OfflineExportManifest,
  selectedFormats: readonly OfflineExportFormat[] = OFFLINE_EXPORT_FORMATS
): string {
  const scopeDesc =
    manifest.scope === 'all'
      ? 'Toàn bộ dự án'
      : `${manifest.scope}:${escapeDisplayIdentifier(manifest.scope_value ?? '')}`
  const lines: string[] = [
    '## @export.preview (chỉ đọc · manifest trước khi xuất ngoại tuyến I05)',
    `- Revision khóa: ${manifest.revision ? escapeDisplayIdentifier(manifest.revision) : '(chưa có)'}`,
    `- Phạm vi: ${scopeDesc}`,
    `- Nút được phép xuất: ${manifest.included_node_ids.length} (đã loại theo SourcePolicy: ${manifest.excluded_node_count})`,
    `- Cạnh được phép xuất: ${manifest.included_edge_count} · Ghi chú công khai đính kèm: ${manifest.included_annotation_ids.length}`,
    `- privateMarkerCount: ${manifest.private_marker_count} · Yêu cầu mạng ngoài / CDN: ${manifest.external_network_requests}`,
    `- Định dạng ngoại tuyến M3: ${selectedFormats.join(', ')}`,
    `- Cổng chất lượng I04: ${manifest.quality_gate.fail_closed_blocked ? 'CHẶN (fail-closed)' : 'Sẵn sàng'} · Khớp nguồn: ${manifest.quality_gate.stats.source_match_pct}%`,
    '- Lưu ý bảo mật: Chỉ người dùng chọn thư mục đích trong ExportDialog; trợ lý AI không tự ghi tệp.'
  ]
  const sourceWarnings = manifest.quality_gate.issues.filter((i) => i.group === 'source').slice(0, 5)
  if (sourceWarnings.length > 0) {
    lines.push('- Cảnh báo thiếu nguồn:')
    for (const w of sourceWarnings) {
      lines.push(`  - ${escapeDisplayIdentifier(w.message)}`)
    }
  }
  return lines.join('\n')
}

export interface ExportQualityCheckResponse {
  review: DiagramReviewResult
  manifest: OfflineExportManifest
}

export function resolveOfflineExportTargetDir(opts: {
  requestedOutDir?: unknown
  savedDir?: string | null
  exportRoot?: string | null
}): string {
  const envRoot = resolveExplicitExportRoot(opts.exportRoot)
  const validSaved = validContainmentRoot(opts.savedDir)
  const base = envRoot ?? validSaved

  if (opts.requestedOutDir !== undefined && opts.requestedOutDir !== null && opts.requestedOutDir !== '') {
    if (typeof opts.requestedOutDir !== 'string' || opts.requestedOutDir.includes('\0')) {
      throw new UserError('bad_param', 'Thư mục xuất ngoại tuyến không hợp lệ')
    }
    const raw = opts.requestedOutDir.trim()
    if (!raw) {
      throw new UserError('bad_param', 'Thư mục xuất ngoại tuyến không hợp lệ')
    }
    if (!base) {
      throw new FsError('outside_project', `Chưa có thư mục gốc hợp lệ để xuất tới: ${raw}`)
    }
    if (envRoot && !isWithin(envRoot, base)) {
      throw new FsError('outside_project', `Thư mục xuất nằm ngoài NEXGRAPH_EXPORT_ROOT: ${base}`)
    }
    if (raw.split(/[/\\]/).some((seg) => seg === '..')) {
      throw new FsError('outside_project', `Đường dẫn xuất chứa '..' không an toàn: ${raw}`)
    }
    if (!isAbsolute(raw)) {
      return resolveInside(base, raw)
    }
    const resolved = resolve(raw)
    try {
      const st = lstatSync(resolved)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new FsError('outside_project', `Thư mục xuất không an toàn (symlink hoặc không phải thư mục): ${resolved}`)
      }
    } catch (error) {
      if (error instanceof FsError) throw error
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new FsError('outside_project', `Không truy cập được thư mục xuất: ${resolved}`)
      }
    }
    const rootBoundary = envRoot ?? validSaved
    if (!rootBoundary || !isWithin(rootBoundary, resolved)) {
      throw new FsError(
        'outside_project',
        `Đường dẫn xuất nằm ngoài phạm vi cho phép (${envRoot ? 'NEXGRAPH_EXPORT_ROOT' : 'thư mục xuất đã chọn'}): ${resolved}`
      )
    }
    return resolved
  }

  if (!base) {
    throw new UserError('bad_param', 'Chưa chọn thư mục lưu kết quả xuất')
  }
  if (envRoot && !isWithin(envRoot, base)) {
    throw new FsError('outside_project', `Thư mục xuất nằm ngoài NEXGRAPH_EXPORT_ROOT: ${base}`)
  }
  return base
}

/**
 * Helper sẵn sàng để `M3.3-int` nối vào `main/features/export/ipc.ts`
 * cho kênh `export:quality-check` và `export:preview-manifest`.
 */
export function registerExportQualityGateIpc(
  ctx: Pick<IpcContext, 'on' | 'rootOf'>,
  evaluateFn: (projectId: string, rawInput: QualityGateInput) => Promise<ExportQualityCheckResponse> | ExportQualityCheckResponse = (
    _pid,
    rawInput
  ) => {
    const manifest = buildOfflineExportManifest(rawInput)
    return { review: manifest.quality_gate, manifest }
  }
): void {
  ctx.on('export:quality-check', async (pid: string, rawOpts?: unknown) => {
    await ctx.rootOf(pid)
    const opts = rawOpts && typeof rawOpts === 'object' && !Array.isArray(rawOpts) ? (rawOpts as QualityGateInput) : {}
    return evaluateFn(pid, opts)
  })
  ctx.on('export:preview-manifest', async (pid: string, rawOpts?: unknown) => {
    await ctx.rootOf(pid)
    const opts = rawOpts && typeof rawOpts === 'object' && !Array.isArray(rawOpts) ? (rawOpts as QualityGateInput) : {}
    const res = await evaluateFn(pid, opts)
    return res.manifest
  })
}
