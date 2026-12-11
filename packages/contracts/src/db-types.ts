// Hợp đồng JSON cho tính năng Database Schema (ERD), DB↔Code lineage, chẩn đoán và xuất offline (PR-3).
// Khớp chặt với `engine/src/nexgraph_engine/analysis/db/service.py` và `interfaces/api/routes_db.py`.

export type DbTableKind = 'table' | 'view' | 'collection'
export type DbSourceKind = 'sql' | 'prisma' | 'orm' | 'sqlite' | 'postgres'
export type DbReferentialAction = 'CASCADE' | 'RESTRICT' | 'SET NULL' | 'NO ACTION' | 'SET DEFAULT'
export type DbExportFormat = 'html' | 'svg' | 'mermaid' | 'sql'
export type DbExportTheme = 'light' | 'dark'
export type DbDiagnosticRule =
  | 'missing_fk_index'
  | 'deep_cascade_chain'
  | 'missing_primary_key'
  | 'unused_table'
  | 'fk_cycle'
  | 'schema_conflict'

export interface DbColumn {
  id: string
  name: string
  data_type: string
  is_pk: boolean
  is_fk: boolean
  is_unique: boolean
  is_nullable: boolean
  default_value: string | null
  order: number
}

export interface DbIndex {
  name: string
  columns: string[]
  is_unique: boolean
}

export interface DbTable {
  id: string
  node_id: string | null
  schema: string
  name: string
  full_name: string
  kind: DbTableKind
  source: DbSourceKind
  file: string | null
  line_start: number | null
  line_end: number | null
  description: string | null
  columns: DbColumn[]
  indexes: DbIndex[]
  has_cascade_in: boolean
}

export interface DbRelation {
  id: string
  source_table_id: string
  source_column_id: string
  source_column_name: string
  target_table_id: string
  target_column_id: string
  target_column_name: string
  constraint_name: string | null
  on_delete: DbReferentialAction
  on_update: DbReferentialAction
  file: string | null
  line: number | null
}

export interface DbSchemaGraph {
  status: 'ready' | 'empty' | 'needs_reindex'
  schemas: string[]
  tables: DbTable[]
  relations: DbRelation[]
  stats: {
    tables: number
    views: number
    columns: number
    foreign_keys: number
    cascade_edges: number
    sources_detected: DbSourceKind[]
  }
}

export interface DbDiagnostic {
  id: string
  severity: 'error' | 'warning' | 'info'
  rule: DbDiagnosticRule
  title: string
  detail: string
  table_id: string
  column_name?: string
  file: string | null
  line: number | null
}

export interface DbUsageRef {
  node_id: string
  label: string
  file: string | null
  line: number | null
}

export interface DbTableUsage {
  table: DbTable
  orm_models: DbUsageRef[]
  readers: DbUsageRef[]
  writers: DbUsageRef[]
  tests: DbUsageRef[]
  delete_impact: {
    cascades_to: { table_id: string; full_name: string; depth: number; via_column: string }[]
    blocked_by: { table_id: string; full_name: string; via_column: string }[]
    nullifies: { table_id: string; full_name: string; via_column: string }[]
  }
}

export interface DbExportOptions {
  format?: DbExportFormat
  theme?: DbExportTheme
  out_dir?: string
  lang?: 'vi' | 'en'
}

export interface DbExportResult {
  path: string
  format: DbExportFormat
  bytes: number
  tables: number
  theme?: DbExportTheme
  files?: string[]
  content?: string
}
