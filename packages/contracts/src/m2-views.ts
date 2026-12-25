import type {
  C4ProjectionData,
  C4ProjectionMode,
  EnvVarRef,
  HelmValuesLink,
  OciArtifactRef,
  TechDeprecationNotice,
  TechPackageUsageDetail,
  TechUsageKind
} from './m3-analysis'
import type { ViewConfidence, ViewEvidenceItem } from './view-shell'

// --- C4 Architecture (M2) ------------------------------------------------------------------------

/** Cấp độ mô hình C4 (từ tổng quan hệ thống xuống container và component nội bộ). */
export type C4Level = 'context' | 'container' | 'component'

/** Phân loại nút trong sơ đồ C4 để gắn huy hiệu và tô màu phân biệt. */
export type C4NodeKind =
  | 'person'
  | 'system'
  | 'external'
  | 'container'
  | 'database'
  | 'component'

export interface C4Node {
  id: string
  label: string
  kind: C4NodeKind
  /** Công nghệ chính (ví dụ: "NestJS", "PostgreSQL", "React", "Redis"). */
  technology?: string | null
  description?: string | null
  external?: boolean
  /** Đường dẫn tệp hoặc khối nguồn trong đồ thị (nếu ánh xạ được). */
  file?: string | null
  line?: number | null
  node_id?: string | null
  block_id?: string | null
  confidence?: ViewConfidence
  metrics?: {
    files?: number
    symbols?: number
    routes?: number
    tables?: number
  }
}

export interface C4Edge {
  id: string
  source: string
  target: string
  label?: string | null
  technology?: string | null
  protocol?: string | null
  edge_count?: number
  confidence?: ViewConfidence
  is_external?: boolean
}

export interface C4ModelData {
  level?: C4Level
  title?: string
  description?: string
  system_name?: string
  project_name?: string
  nodes?: C4Node[]
  edges?: C4Edge[]
  levels?: Partial<Record<C4Level, { nodes: C4Node[]; edges: C4Edge[] }>>
  /** Chiếu M3 `G027 B13` (structure | sequence | deployment). */
  projection?: C4ProjectionMode
  projection_data?: C4ProjectionData | null
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
  mermaid?: string | Partial<Record<C4Level, string>>
  plantuml?: string | Partial<Record<C4Level, string>>
  stats?: {
    persons?: number
    actors?: number
    systems?: number
    externals?: number
    external_services?: number
    containers?: number
    databases?: number
    components?: number
    edges?: number
  }
}

// --- Tech Stack & Dependencies (M2) --------------------------------------------------------------

/** Vòng đánh giá Tech Radar nội bộ (thuần tất định từ mức dùng thực tế & lockfile). */
export type TechRadarRing = 'Adopt' | 'Trial' | 'Assess' | 'Hold'

/** Nhóm chức năng của thư viện/phụ thuộc. */
export type TechCategory =
  | 'web'
  | 'orm_db'
  | 'ui'
  | 'state'
  | 'test'
  | 'build_cli'
  | 'security_auth'
  | 'ai_ml'
  | 'observability'
  | 'other'

export interface TechManifestInfo {
  path: string
  ecosystem: string
  kind: string
  has_lockfile?: boolean
  lockfile_path?: string | null
  dependency_count?: number
}

export interface TechDependencyItem {
  id?: string
  name: string
  ecosystem: string
  version: string | null
  resolved_version?: string | null
  license?: string | null
  category: TechCategory | string
  dev_only?: boolean
  is_dev?: boolean
  manifest_path?: string
  manifest_file?: string
  line?: number | null
  import_count?: number
  import_files_count?: number
  unused_declared: boolean
  /** `false` khi không suy ra được mức dùng từ import (Bundler/Composer autoload). */
  usage_tracked?: boolean
  /** Phân loại sử dụng chi tiết M3 (`G027 E06`). */
  usage_kind?: TechUsageKind
  workspace?: string | null
  reexported_from?: string[]
  deprecations?: TechDeprecationNotice[]
  radar_ring: TechRadarRing
  radar_reason?: string | null
  sample_files?: string[]
  importing_files?: string[]
  confidence?: ViewConfidence
}

export interface TechStackStats {
  total_manifests?: number
  manifests_count?: number
  total_dependencies?: number
  total_deps?: number
  direct_dependencies?: number
  runtime_deps?: number
  dev_dependencies?: number
  dev_deps?: number
  unused_declared?: number
  unused_count?: number
  ecosystems?: Record<string, number> | string[]
  categories?: Record<string, number>
  radar_counts?: Record<TechRadarRing, number>
}

export interface TechStackData {
  manifests: TechManifestInfo[]
  dependencies: TechDependencyItem[]
  ecosystems?: string[]
  categories?: string[]
  supported_manifests?: string[]
  stats: TechStackStats
  usage_details?: TechPackageUsageDetail[]
  deprecations?: TechDeprecationNotice[]
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

// --- Infrastructure & Config (M2) ----------------------------------------------------------------

export type InfraContainerKind =
  | 'dockerfile'
  | 'compose_service'
  | 'k8s_workload'
  | 'k8s_service'
  | 'k8s_ingress'
  | 'k8s_config'

export interface InfraContainerItem {
  id: string
  name: string
  kind: InfraContainerKind | string
  image?: string | null
  base_image?: string | null
  ports?: string[]
  depends_on?: string[]
  replicas?: number | null
  env_keys?: string[]
  file: string
  line?: number | null
  confidence?: ViewConfidence
}

export interface InfraPipelineStep {
  id: string
  name: string
  job?: string | null
  stage?: string | null
  uses_or_run?: string | null
  line?: number | null
}

export interface InfraPipelineItem {
  id: string
  name: string
  provider: 'github_actions' | 'gitlab_ci' | 'other' | string
  triggers?: string[]
  file: string
  line?: number | null
  env_keys?: string[]
  steps: InfraPipelineStep[]
  confidence?: ViewConfidence
}

export interface InfraEnvUsageRef {
  file: string
  line: number
  symbol?: string | null
}

export interface InfraEnvVarItem {
  key: string
  defined_in_example: boolean
  example_files?: string[]
  defined_in_infra?: string[]
  declared_in_infra?: string[]
  used_in: InfraEnvUsageRef[]
  missing_in_example: boolean
  confidence?: ViewConfidence
}

export interface InfraConfigStats {
  containers?: number
  dockerfiles?: number
  compose_services?: number
  k8s_resources?: number
  pipelines?: number
  ci_pipelines?: number
  pipeline_steps?: number
  env_vars?: number
  env_keys?: number
  missing_in_example?: number
  missing_example_keys?: number
  files_detected?: number
}

export interface InfraConfigData {
  containers: InfraContainerItem[]
  pipelines: InfraPipelineItem[]
  env_vars: InfraEnvVarItem[]
  /** Các trường mở rộng M3 `G027 E05` (luôn không đọc giá trị từ `.env`). */
  env_refs?: EnvVarRef[]
  helm_values_links?: HelmValuesLink[]
  oci_artifacts?: OciArtifactRef[]
  files_detected?: string[]
  /** Ghi chú bảo mật: tuyệt đối không đọc giá trị từ .env thật. */
  security_note?: string | null
  supported_formats?: string[]
  stats: InfraConfigStats
  confidence?: ViewConfidence
  evidence?: ViewEvidenceItem[]
}

// --- Pattern Comparison (M2) ---------------------------------------------------------------------

export interface CanonicalLayerDef {
  id: string
  role: string
  label: string
  description?: string | null
  allowed_targets: string[]
  order: number
}

export interface ActualLayerSummary {
  id: string
  role: string
  label: string
  files: number
  symbols: number
  sample_paths?: string[]
  block_ids?: string[]
}

export interface LayerFlowItem {
  from_layer: string
  from_label?: string
  to_layer: string
  to_label?: string
  edge_count: number
  is_violation: boolean
  rule_note?: string | null
}

export interface LayerViolationItem {
  id?: string
  from_layer: string
  from_label?: string
  to_layer: string
  to_label?: string
  source_file?: string
  file?: string
  source_line?: number
  line?: number
  source_symbol?: string | null
  target_file?: string
  target_line?: number | null
  target_symbol?: string | null
  edge_type?: string
  severity?: 'high' | 'medium' | 'low'
  reason?: string | null
  message?: string | null
  rule?: string | null
  edge_count?: number
  evidence?: { file: string; line: number; target_file?: string; source_symbol?: string; target_symbol?: string; edge_type?: string }[]
  confidence?: ViewConfidence
}

export interface PatternCompareData {
  pattern_id?: string
  pattern_name?: string
  confidence?: 'high' | 'medium' | 'low'
  score?: number
  summary?: string
  detected_pattern?: {
    id: string
    canonical_id?: string
    label: string
    confidence: 'high' | 'medium' | 'low'
    summary: string
  }
  canonical_layers: CanonicalLayerDef[]
  actual_layers: ActualLayerSummary[]
  actual_flows?: LayerFlowItem[]
  layer_flows?: LayerFlowItem[]
  violations: LayerViolationItem[]
  stats?: {
    canonical_layers?: number
    canonical_layers_count?: number
    detected_layers?: number
    total_flows?: number
    valid_flows?: number
    violation_flows?: number
    violation_edges?: number
    violations_count?: number
    adherence_pct?: number
  }
  evidence?: ViewEvidenceItem[]
}
