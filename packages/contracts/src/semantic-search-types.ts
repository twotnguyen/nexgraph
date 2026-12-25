/** Hợp đồng H2: tìm kiếm ngữ nghĩa cục bộ opt-in (model ONNX + vector SQLite + RRF). */
export type SemanticSearchMode = 'keyword' | 'semantic' | 'hybrid'

export interface SemanticModelFile {
  name: string
  bytes: number
  sha256: string
}

export type VectorProvenanceStatus = 'verified' | 'unverified' | 'orphaned' | 'incompatible_encoder'

export interface SemanticSearchModelInfo {
  id: string
  ten: string
  /** Tên model gốc chưa gập/rút gọn (`cau_hinh`, G024 D07). */
  unfolded_name?: string
  encoder_version?: string | null
  license: string
  license_url: string
  source_url: string
  dim: number
  size_bytes: number
  sha256: string
  installed: boolean
  verified: boolean
  path: string | null
  files: SemanticModelFile[]
}

export interface SemanticIndexState {
  state: 'idle' | 'running' | 'done' | 'error'
  model: string | null
  embedded: number
  total: number
  done: number
  last_embedded: number
  last_unchanged: number
  last_removed: number
  updated_at: number
  error: string | null
  schema_version?: number
  index_fingerprint?: string | null
  unverified_count?: number
  orphaned_count?: number
  incompatible_count?: number
}

export interface SemanticDownloadState {
  state: 'idle' | 'downloading' | 'done' | 'error' | 'cancelled'
  file: string | null
  received: number
  total: number
  percent: number
  error: string | null
}

export interface SemanticSearchStatus {
  enabled: boolean
  weight: number
  /** Đã bật + model đã tải + có ít nhất một vector: UI cho phép chọn Ngữ nghĩa / Kết hợp. */
  available: boolean
  model: SemanticSearchModelInfo
  index: SemanticIndexState
  download: SemanticDownloadState
}

/** Provenance từng chunk/vector trong `semantic/<project_id>.db` v2 (G024 D07). Kho cũ thiếu metadata gắn `unverified`. */
export interface SemanticChunkProvenance {
  node_id: string
  model: string | null
  encoder_version: string | null
  dim: number
  line_start: number | null
  line_end: number | null
  file_hash: string | null
  provenance_status: VectorProvenanceStatus
  token_count?: number | null
  overlap_range?: [number, number] | null
}

/** Cursor phân trang tái lập được, ràng buộc `revision` + `policy_digest` + `index_fingerprint` (G024 D09). */
export interface SemanticSearchCursor {
  token: string
  revision: string | null
  policy_digest: string
  index_fingerprint: string
  scope: string
  mode: SemanticSearchMode
  page_size: number
  offset: number
  tie_breaker_id?: string | null
}

/** Lát cắt truy vấn đã lưu theo dự án (G024 D09). */
export interface SemanticSavedSlice {
  id: string
  project_id: string
  query: string
  mode: SemanticSearchMode
  scope: string
  index_fingerprint: string
  cursor?: SemanticSearchCursor | null
  compact_tree?: boolean
  created_at: number
}

export interface SemanticExplorePageResult<TItem = unknown> {
  items: TItem[]
  cursor: SemanticSearchCursor | null
  next_cursor: string | null
  has_more: boolean
  skipped_count: number
  /** `true` khi index hoặc quyền đã đổi giữa các trang (buộc chạy lại thay vì dùng cursor cũ). */
  stale_index_required: boolean
  stale_reason?: string | null
}
