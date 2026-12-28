import type {
  DiagramDiffResult,
  DiagramDirectEditPatch,
  DiagramIr,
  DiagramPlanSuggestion,
  DiagramReviewResult,
  OfflineExportManifest
} from './m3-analysis'

/** Kiểu dữ liệu của chế độ xem các trang HTML trong `<root>/.nexgraph/` (ADR 0024). */

export interface GraphPagesStatus {
  /** Thư mục `.nexgraph` của dự án (để hiện trong thông báo khi thiếu trang). */
  dir: string
  graph: boolean
  tree: boolean
  /** Tên tệp `<project>-callflow.html` thật, null nếu chưa xuất. */
  callflow: string | null
  /**
   * Các trang wiki đã xuất (`<thư-mục>-wiki/<tệp>.html`, đường dẫn tương đối posix), rỗng khi chưa xuất wiki.
   * Chỉ tên tương đối được trả cho renderer; main phục vụ qua cùng scheme `nxpage://` với containment thật.
   */
  wiki: string[]
  /**
   * Các sơ đồ Mermaid do trợ lý Nex ghim (`nex-*.html` trong `.nexgraph/` hoặc thư mục dự phòng `app_dir`).
   * Tuỳ chọn để tương thích ngược với caller cũ.
   */
  nexDiagrams?: string[]
  /**
   * F3: bộ trang đang hiển thị là bộ hoàn chỉnh gần nhất nhưng lần dựng mới đã thất bại —
   * dữ liệu có thể cũ hơn SQLite. Vắng mặt/false khi bộ trang khớp lần dựng cuối.
   */
  stale?: boolean
  /** Partition + preload mà khung nhúng phải dùng (main kiểm lại khi gắn webview). */
  partition: string
  preload: string
}

/** Yêu cầu ghim sơ đồ Mermaid do Nex vẽ thành trang HTML offline trong thẻ Sơ đồ. */
export interface PinDiagramRequest {
  title: string
  mermaid: string
}

/** Kết quả ghim sơ đồ Mermaid: tên tệp khớp `^nex-[a-z0-9-]+\\.html$` và cờ thư mục dự phòng. */
export interface PinDiagramResult {
  filename: string
  title: string
  fallbackDirUsed: boolean
}

export interface DiagramValidateInput {
  source: string
  allowedNodeIds?: readonly string[]
  allowedLocations?: Readonly<Record<string, string>>
}

export interface DiagramValidateResult {
  valid: boolean
  shortMessage: string | null
  line: number | null
  column: number | null
  allowedLocation: string | null
  edgeCount: number
  nodeIds: string[]
  /** Vi phạm hợp đồng Light-DOM (`<template shadowrootmode>`, CSS `url()`/`@import`, G031 I03). */
  lightDomViolations?: string[]
  /** Thuộc tính trùng tên giữa parser tĩnh và trình duyệt (`G031 I03`). */
  duplicateAttributes?: string[]
  /** Số cạnh suy luận/giả thuyết bị loại vì thiếu nguồn hoặc vượt ngân sách (`G031 I02`). */
  rejectedEdges?: number
}

export type {
  DiagramDiffResult,
  DiagramDirectEditPatch,
  DiagramIr,
  DiagramPlanSuggestion,
  DiagramReviewResult,
  OfflineExportManifest
}

/** Nút được chọn trong trang, đã làm giàu `source_location` từ engine. */
export interface GraphPageSelection {
  projectId: string
  id: string
  label: string
  sourceFile: string | null
  sourceLine: number | null
  sourceLocation: string | null
  via: string | null
  /** Cộng đồng của nút (trang gộp và trang cộng đồng đều gửi). */
  community: number | null
  /** Số thành viên nếu nút là nút cộng đồng của đồ thị bị gộp; null với nút thường. */
  memberCount: number | null
}

/** Scheme + URL của khung nhúng; main đăng ký `nxpage` là scheme chuẩn (protocol.ts). */
export const GRAPH_PAGE_SCHEME = 'nxpage'
export const graphPageUrl = (projectId: string, file: string): string =>
  `${GRAPH_PAGE_SCHEME}://${projectId}/${encodeURIComponent(file)}`

/** URL trang wiki trong cùng scheme, cùng containment `nxpage://` (W3.2). */
export const wikiPageUrl = (projectId: string, file: string): string =>
  `${GRAPH_PAGE_SCHEME}://${projectId}/${encodeURIComponent(file)}`

/** NG-ACT-2: trang cộng đồng sinh từ graph.json, cùng scheme để dùng lại cầu nối chọn nút. */
export const COMMUNITY_PAGE_FILE = 'community.html'
export const communityPageUrl = (projectId: string, community: number): string =>
  `${graphPageUrl(projectId, COMMUNITY_PAGE_FILE)}?c=${community}`

/**
 * NG-ACT-1: "Mở mã" chỉ dùng được với tệp thật trong dự án. Nguồn ảo (`nguon://cargo`),
 * đường dẫn tuyệt đối và đường dẫn thoát ra ngoài (`..`) đều không mở được trong editor.
 */
export function canOpenPageSource(file: string | null | undefined): boolean {
  if (!file || file.includes('://')) return false
  if (file.startsWith('/') || file.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(file)) return false
  return !file.split(/[\\/]/).includes('..')
}

/** Kênh IPC giữa preload của trang, main và renderer của app (một chỗ để không lệch tên). */
export const GRAPH_PAGE_NODE_CHANNEL = 'graph-pages:node'
export const GRAPH_PAGE_NODE_SELECTED = 'graph-pages:node-selected'
export const GRAPH_PAGE_SHORTCUT_CHANNEL = 'graph-pages:shortcut'
export const GRAPH_PAGE_THEME_CHANNEL = 'nxpage:theme'
export const GRAPH_PAGE_LOCALE_CHANNEL = 'nxpage:locale'

/** Phím tắt điều hướng toàn cục được main chuyển tiếp từ `<webview>` (`nxpage://`) về cửa sổ chủ. */
export interface GraphPageShortcutEvent {
  key: string
  code: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}

export type LocalWikiGoal = 'learn' | 'debug' | 'modify'

export interface LocalWikiPage {
  community: {
    id: string
    label: string
    slug?: string
    size: number
    cohesion: number
    file_count: number
  }
  offline: boolean
  synopsis: string
  files: Array<{ path: string; symbols: number; degree: number; has_parse_error?: boolean }>
  exports: Array<{
    id: string
    label: string
    kind: string
    file: string
    line_start: number
    line_end?: number
    signature?: string | null
  }>
  dependencies: {
    incoming: Array<Record<string, unknown>>
    outgoing: Array<Record<string, unknown>>
    neighbor_communities?: Array<{ id: string; label: string; edge_count: number }>
    incoming_count: number
    outgoing_count: number
  }
  adrs: Array<{ id: string; kind: string; title: string; content: string; file?: string | null }>
  blind_spots: Array<{ kind: string; file?: string | null; line?: number; ref_name?: string; label?: string; detail?: string }>
  wikilinks: Array<{ target_id: string; target_label: string; edge_count: number }>
  backlinks: Array<{ source_id: string; source_label: string; edge_count: number }>
  depends_on_files?: string[]
  stale: boolean
  stale_files?: string[]
  goal_views?: Record<LocalWikiGoal, { title: string; steps: string[] }>
}

export interface LocalWikiData {
  offline: boolean
  project_name?: string
  lang?: string
  pages: LocalWikiPage[]
  stale_pages?: string[]
  glossary?: Array<{ term: string; kind: string; definition: string; file?: string | null; line?: number | null }>
}
