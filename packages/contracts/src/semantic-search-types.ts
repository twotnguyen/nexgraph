/** Hợp đồng H2: tìm kiếm ngữ nghĩa cục bộ opt-in (model ONNX + vector SQLite + RRF). */
export type SemanticSearchMode = 'keyword' | 'semantic' | 'hybrid'

export interface SemanticModelFile {
  name: string
  bytes: number
  sha256: string
}

export interface SemanticSearchModelInfo {
  id: string
  ten: string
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
