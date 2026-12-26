// Hợp đồng JSON cho tính năng Database Schema (ERD), DB↔Code lineage, chẩn đoán và xuất offline (PR-3).
// Khớp chặt với `engine/src/nexgraph_engine/analysis/db/service.py` và `interfaces/api/routes_db.py`.

export type DbTableKind = 'table' | 'view' | 'collection'
export type DbSourceKind = 'sql' | 'prisma' | 'orm' | 'sqlite' | 'postgres'
export type DbReferentialAction = 'CASCADE' | 'RESTRICT' | 'SET NULL' | 'NO ACTION' | 'SET DEFAULT'
export type DbExportFormat = 'html' | 'svg' | 'mermaid' | 'sql' | 'markdown' | 'csv' | 'mermaid-seq' | 'mermaid-dfd' | 'docx'
export type DbExportTheme = 'light' | 'dark'
export type DbDiagnosticRule =
  | 'missing_fk_index'
  | 'deep_cascade_chain'
  | 'missing_primary_key'
  | 'unused_table'
  | 'fk_cycle'
  | 'schema_conflict'
  /** Gợi ý chuẩn hoá 1NF (mức info): nhóm cột lặp như phone1, phone2. */
  | 'repeating_columns'
  /** Gợi ý chuẩn hoá 1NF (mức info): cột JSON hoặc mảng chứa nhiều giá trị. */
  | 'non_atomic_column'
  /** Gợi ý chuẩn hoá 2NF (mức info): cột chép lại thuộc tính của bảng đích khoá ngoại nằm trong khoá chính ghép. */
  | 'partial_dependency'
  /** Gợi ý chuẩn hoá 3NF (mức info): cột chép lại thuộc tính của bảng đích khoá ngoại (phụ thuộc bắc cầu). */
  | 'transitive_dependency'

export interface DbColumn {
  id: string
  name: string
  data_type: string
  is_pk: boolean
  is_fk: boolean
  is_unique: boolean
  is_nullable: boolean
  default_value: string | null
  /** `db`: CSDL tự điền giá trị; `app`: ORM sinh lúc ghi (`cuid()`, `@updatedAt`); `null`: không có hoặc chưa rõ. */
  default_origin?: 'db' | 'app' | null
  order: number
  /** Mô tả lấy từ mã nguồn (`///` của Prisma, `COMMENT ON COLUMN`); chú thích người dùng nằm riêng ở `DbAnnotation`. */
  description?: string | null
  /** Tên enum mà cột dùng làm kiểu; giá trị tra trong `DbSchemaGraph.enums`. */
  enum?: string | null
}

export interface DbEnum {
  id: string
  schema: string
  name: string
  values: string[]
  file: string | null
  line: number | null
}

/** Loại chú thích người dùng tự nhập ở thẻ Cơ sở dữ liệu; khớp `chu_thich_db.loai` trong `app.db`. */
export type DbAnnotationKind = 'column_desc' | 'table_desc' | 'relation_label' | 'dfd_label' | 'dfd_actor'

export interface DbAnnotation {
  kind: DbAnnotationKind
  key: string
  value: string
  /** Giây Unix. */
  updated_at: number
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
  enums?: DbEnum[]
  ddl_warnings?: DbDdlParseWarning[]
  /** Phiên bản bộ phân tích đã dựng lược đồ; `outdated` thì giao diện mời lập chỉ mục lại. */
  analyzer?: {
    built: number | null
    current: number
    outdated: boolean
  }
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
  /** Đoạn mã gợi ý để người dùng tự dán vào lược đồ; chỉ có ở một số luật và khi sinh được an toàn. */
  fix?: { kind: 'prisma' | 'sql'; snippet: string }
}

export interface DbUsageRef {
  node_id: string
  label: string
  file: string | null
  line: number | null
}

/** Một bảng con bị ảnh hưởng khi xoá một bản ghi của bảng gốc, qua đúng một khoá ngoại. */
export interface DbDeleteImpactItem {
  table_id: string
  full_name: string
  via_column: string
  /** Bảng cha trực tiếp của khoá ngoại này: bảng gốc hoặc một bảng đã bị xoá lan truyền. Engine từ PR-C1 luôn gửi; thiếu thì coi bảng gốc là cha. */
  parent_id?: string
  /** Hành vi ON DELETE gốc (`CASCADE`, `RESTRICT`, `NO ACTION`, `SET NULL`, `SET DEFAULT`). */
  on_delete?: DbReferentialAction
}

export interface DbCascadeImpactItem extends DbDeleteImpactItem {
  /** Độ sâu lan truyền tính từ bảng gốc (bảng con trực tiếp là 1). */
  depth: number
}

export interface DbTableUsage {
  table: DbTable
  orm_models: DbUsageRef[]
  readers: DbUsageRef[]
  writers: DbUsageRef[]
  tests: DbUsageRef[]
  delete_impact: {
    cascades_to: DbCascadeImpactItem[]
    blocked_by: DbDeleteImpactItem[]
    nullifies: DbDeleteImpactItem[]
  }
  /** Cột cho thấy ứng dụng xoá mềm (`deletedAt`, `is_deleted`…): tác động ON DELETE chỉ xảy ra khi xoá thật. */
  soft_delete_columns?: string[]
}

export interface DbExportOptions {
  format?: DbExportFormat
  theme?: DbExportTheme
  out_dir?: string
  lang?: 'vi' | 'en'
  /** Chỉ dùng cho `csv` (Ma trận CRUD): hàng gộp theo tệp, khối kiến trúc hay hàm. Mặc định `file`. */
  group?: DbCrudGroup
  /** Chỉ dùng cho `mermaid-seq` (Luồng truy cập dữ liệu): luồng cần xuất. Bắt buộc với định dạng này. */
  flow_id?: number
  /** Chỉ dùng cho `mermaid-seq`: xuất đủ bước, bỏ giới hạn 5 lifeline / 12 thông điệp. */
  full?: boolean
  /** Chỉ dùng cho `mermaid-dfd`: mức DFD cần xuất (mặc định 1). */
  dfd_level?: DbDfdLevel
  /** Chỉ dùng cho `mermaid-dfd` mức 2: tiến trình mức 1 cần chia nhỏ. */
  process_id?: string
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

// ── Góc nhìn tài liệu (PR-B): ERD khái niệm và Từ điển dữ liệu. Khớp `analysis/db/conceptual.py` và `dictionary.py`. ──

/** Bản số theo kiểu giáo trình; chỉ ba giá trị vì engine không suy ra cận trên khác `*`. */
export type DbCardinality = '0..1' | '1..1' | '0..*'
export type DbRelationshipKind = 'one_to_one' | 'one_to_many' | 'many_to_many'

export interface DbConceptualEntity {
  id: string
  label: string
  schema: string
  full_name: string
  kind: DbTableKind
  /** Tên các cột khoá chính (rỗng với view). */
  key: string[]
  /** Cột không phải khoá chính và không phải khoá ngoại; khoá ngoại đã được thể hiện bằng quan hệ. */
  attributes: string[]
}

export interface DbConceptualRelationship {
  id: string
  /** Bảng con (giữ khoá ngoại); với N-N là bảng đầu của cặp. */
  from: string
  /** Bảng cha (được tham chiếu); với N-N là bảng thứ hai của cặp. */
  to: string
  /** Bản số đặt cạnh `from`: một dòng của `to` liên quan tới bao nhiêu dòng `from`. */
  from_card: DbCardinality
  /** Bản số đặt cạnh `to`: một dòng của `from` liên quan tới bao nhiêu dòng `to`. */
  to_card: DbCardinality
  kind: DbRelationshipKind
  /** Tên cột khoá ngoại (nối bằng ", "); với N-N là tên bảng trung gian. */
  via: string
  /** Id bảng trung gian khi `kind === 'many_to_many'`, ngược lại `null`. */
  junction: string | null
  on_delete: DbReferentialAction | null
  self_reference: boolean
  /** `true` khi suy từ heuristic (bảng trung gian), `false` khi là ràng buộc khai báo. */
  inferred: boolean
}

export interface DbConceptualJunction {
  table: string
  label: string
  /** Hai bảng được nối, theo thứ tự cột của bảng trung gian. */
  joins: [string, string]
  via: [string, string]
}

export interface DbConceptualModel {
  status: DbSchemaGraph['status']
  entities: DbConceptualEntity[]
  relationships: DbConceptualRelationship[]
  junctions: DbConceptualJunction[]
  stats: { entities: number; relationships: number; junctions: number; inferred: number }
}

export interface DbDictionaryReference {
  table_id: string
  table: string
  column: string
  on_delete: DbReferentialAction
}

export interface DbDictionaryColumn {
  name: string
  data_type: string
  nullable: boolean
  default: string | null
  default_origin?: 'db' | 'app' | null
  description?: string | null
  enum?: string | null
  /** Giá trị của enum mà cột dùng; rỗng nếu cột không phải enum. */
  enum_values?: string[]
  is_pk: boolean
  is_fk: boolean
  is_unique: boolean
  /** `PK`, `FK`, `PK, FK` hoặc rỗng. */
  key: string
  /** Bảng/cột mà khoá ngoại này trỏ tới. */
  references: DbDictionaryReference | null
}

export interface DbDictionaryTable {
  id: string
  schema: string
  name: string
  full_name: string
  kind: DbTableKind
  source: DbSourceKind
  source_file: string | null
  line_start: number | null
  description: string | null
  primary_key: string[]
  columns: DbDictionaryColumn[]
  indexes: DbIndex[]
  foreign_key_count: number
  /** Cột của bảng khác đang trỏ tới bảng này. */
  referenced_by: DbDictionaryReference[]
}

export interface DbDataDictionary {
  status: DbSchemaGraph['status']
  tables: DbDictionaryTable[]
  stats: { tables: number; columns: number }
}

// ── Góc nhìn Phụ thuộc và thứ tự (PR-C1). Khớp `analysis/db/dependency.py`. ──

export interface DbDependencyTable {
  id: string
  label: string
  schema: string
  full_name: string
  kind: DbTableKind
  /** 0 = tạo trước (không phụ thuộc bảng nào); các bảng trong cùng một vòng khoá ngoại dùng chung một hạng. */
  rank: number
  /** Số bảng *khác* tham chiếu tới bảng này. */
  fan_in: number
  /** Số bảng *khác* mà bảng này tham chiếu tới. */
  fan_out: number
  in_cycle: boolean
  /** Chỉ số trong `cycles` khi `in_cycle`, ngược lại `null`. */
  cycle: number | null
  /** Tự tham chiếu (ví dụ cây danh mục `parentID`): không phải vòng và không ảnh hưởng hạng. */
  self_reference: boolean
}

export interface DbDependencyEdge {
  id: string
  /** Bảng con (giữ khoá ngoại). */
  from: string
  /** Bảng cha (được tham chiếu); phải tạo trước `from`. */
  to: string
  /** Tên các cột khoá ngoại của `from` trỏ tới `to` (gộp mọi khoá ngoại giữa cặp bảng). */
  columns: string[]
  /** Các hành vi ON DELETE khác nhau của cặp, mạnh nhất (CASCADE) trước. */
  on_delete: DbReferentialAction[]
  in_cycle: boolean
}

export interface DbDependencyOrder {
  status: DbSchemaGraph['status']
  /** Sắp theo (hạng, tên). View không tham gia. */
  tables: DbDependencyTable[]
  edges: DbDependencyEdge[]
  /** Id bảng theo từng hạng, bắt đầu từ hạng 0. */
  ranks: string[][]
  create_order: string[]
  /** Bảng con trước bảng cha. */
  drop_order: string[]
  /** Mỗi vòng khoá ngoại (từ hai bảng) là danh sách id bảng. */
  cycles: string[][]
  stats: { tables: number; edges: number; ranks: number; cycles: number; self_references: number; views_skipped: number }
}

// ── Ma trận CRUD (PR-C2). Khớp `analysis/db/crud_matrix.py`. ──

/** Cách gộp hàng: `file` (mặc định, như bài tập CRUD matrix kinh điển), `block` (khối kiến trúc) hoặc `function` (từng hàm/lớp). */
export type DbCrudGroup = 'file' | 'block' | 'function'
/** C tạo, R đọc, U sửa, D xoá, W ghi nhưng không phân loại được (engine không đoán). */
export type DbCrudOp = 'C' | 'R' | 'U' | 'D' | 'W'

/** Nguồn suy diễn thao tác dữ liệu (G026 E04). */
export type DbOperationSource = 'sql' | 'orm' | 'prisma' | 'raw_dynamic' | 'unknown'

/** Biên giao dịch (transaction) gắn với thao tác DB (G026 E04). */
export interface DbTransactionBoundary {
  id: string
  kind: 'transaction' | 'unit_of_work' | 'session' | string
  file: string
  line_start: number
  line_end: number | null
}

/** Cảnh báo DDL hỏng cục bộ nhưng vẫn giữ được các bảng hợp lệ xung quanh (G026 E04). */
export interface DbDdlParseWarning {
  file: string
  line: number | null
  message: string
  partial_recovered: boolean
}

export interface DbCrudRef {
  file: string | null
  line: number | null
  /** Chữ cái thao tác của riêng dòng này (có thể ghép như `CU` khi một dòng làm nhiều việc). */
  op: string
  source?: DbOperationSource
  column?: string | null
  schema_ambiguous?: boolean
  schema_candidates?: string[]
  dynamic_sql?: boolean
  transaction?: DbTransactionBoundary | null
}

export interface DbCrudCell {
  /** Theo thứ tự C, R, U, D, W. */
  ops: DbCrudOp[]
  confidence: string
  /** Điểm tin cậy thấp nhất trong các liên kết của ô (0,8 = có neo ORM/SQL; 0,5 = chỉ khớp tên). */
  score: number
  ref_count: number
  /** Tối đa 12 dòng bằng chứng đầu tiên; `ref_count` là tổng thật. */
  refs: DbCrudRef[]
}

export interface DbCrudTable {
  id: string
  label: string
  full_name: string
  schema: string
  kind: DbTableKind
  /** Có ít nhất một ô; bảng chưa có mã nào truy cập thì không có cột trong ma trận và CSV. */
  covered: boolean
}

export interface DbCrudRow {
  /** `file:<đường dẫn>`, `block:<tên>` hoặc id nút của hàm/lớp. */
  id: string
  /** `file` | `block` hoặc loại nút của hàm (`function`, `method`, `class`...). */
  kind: string
  /** Rỗng khi tệp/khối không rõ (khối rỗng là mã chưa thuộc khối kiến trúc nào). */
  label: string
  file: string | null
  line: number | null
  block: string | null
  /** Số hàm/lớp được gộp vào hàng này (1 ở `group=function`). */
  members: number
  /** Khoá là id bảng. */
  cells: Record<string, DbCrudCell>
}

export interface DbUnresolvedDynamicSql {
  file: string
  line: number
  snippet?: string
}

export interface DbCrudMatrix {
  /** `empty`: không có bảng hoặc chưa có mã nào đọc/ghi bảng (thường cần lập chỉ mục lại). */
  status: DbSchemaGraph['status']
  group: DbCrudGroup
  tables: DbCrudTable[]
  rows: DbCrudRow[]
  /** Hàng bị cắt ở giới hạn của engine (3000). */
  truncated: boolean
  ddl_warnings?: DbDdlParseWarning[]
  unresolved_dynamic_count?: number
  unresolved_dynamic_queries?: DbUnresolvedDynamicSql[]
  stats: {
    tables: number
    tables_covered: number
    rows: number
    cells: number
    reads: number
    writes: number
    unclassified_writes: number
    test_refs_skipped: number
  }
}

// ── Luồng truy cập dữ liệu và DFD (PR-D). Khớp `analysis/db/access_flows.py` và `dfd.py`. ──

/** Loại điểm vào của luồng (`luong.loai_vao`). */
export type DbFlowKind = 'route' | 'cli' | 'event' | 'main' | 'root'
/** Chữ cái thao tác: C/U/D lấy từ dòng bằng chứng, `W` là ghi chưa phân loại được, `R` là đọc. */
export type DbAccessOp = 'C' | 'R' | 'U' | 'D' | 'W'

/** Bảng mà ít nhất một luồng chạm tới (id dạng `db:<schema.bảng>`, cùng id với `DbSchemaGraph`). */
export interface DbFlowTable {
  id: string
  label: string
  full_name: string
  schema: string | null
  kind: string
}

export interface DbAccessFlowSummary {
  /** `luong.ma_luong`: dùng để lấy sơ đồ tuần tự và để xuất Mermaid. */
  id: number
  name: string
  kind: DbFlowKind
  /** Mô tả điểm vào (ví dụ decorator của route) nếu có. */
  detail: string | null
  file: string | null
  line: number | null
  /** Khối kiến trúc của điểm vào; `null` khi mã chưa thuộc khối nào. */
  block: string | null
  /** Số bước của cả luồng gọi hàm (không chỉ nhánh dẫn tới bảng). */
  steps: number
  /** Số hàm trong luồng trực tiếp chạm bảng. */
  access_steps: number
  tables: string[]
  reads: number
  writes: number
  criticality: number
  /** Luồng gọi hàm gốc bị cắt ở giới hạn độ sâu/số bước. */
  truncated: boolean
  transactions?: DbTransactionBoundary[]
}

export interface DbAccessFlowList {
  /** `empty`: chưa có luồng nào chạm bảng (xem `reason`). */
  status: DbSchemaGraph['status']
  /** `no_flows`: dự án chưa có luồng nào; `no_links`: có luồng nhưng không hàm nào đọc/ghi bảng đã biết. */
  reason: 'no_flows' | 'no_links' | null
  flows: DbAccessFlowSummary[]
  tables: DbFlowTable[]
  /** Danh sách bị cắt ở giới hạn của engine (1000 luồng, theo độ quan trọng). */
  truncated: boolean
  stats: {
    flows_total: number
    flows_with_access: number
    tables: number
    tables_touched: number
    by_kind: Record<DbFlowKind, number>
  }
}

export interface DbSequenceLifeline {
  /** `L<n>` (mã), `T:<id bảng>` (một bảng) hoặc `D` (một lifeline CSDL gộp khi quá 5 lifeline). */
  id: string
  kind: 'code' | 'db'
  /** Lớp hoặc tên tệp (mã); tên bảng (CSDL một bảng); rỗng với lifeline CSDL gộp. */
  label: string
  file: string | null
  /** Chỉ với `kind: 'db'`: các bảng nằm trên lifeline này. */
  tables?: string[]
}

export interface DbSequenceMessage {
  index: number
  kind: 'call' | 'read' | 'write' | 'migrate'
  from: string
  to: string
  /** Tên hàm được gọi (`call`); rỗng với thông điệp tới bảng (dùng `ops` và `table_label`). */
  label: string
  table: string | null
  table_label: string | null
  ops: DbAccessOp[]
  /** Tệp và dòng để mở mã: dòng gọi (`call`) hoặc dòng bằng chứng đọc/ghi bảng. */
  file: string | null
  line: number | null
  /** Số bước trung gian bị ẩn nằm giữa hai lifeline còn hiện (chỉ khi `compact`). */
  collapsed: number
  confidence: string | null
  /** Liên kết chỉ khớp theo tên (chắc chắn thấp). */
  weak: boolean
  source?: DbOperationSource
  dynamic_sql?: boolean
}

export interface DbAccessFlowDetail {
  flow: DbAccessFlowSummary
  lifelines: DbSequenceLifeline[]
  messages: DbSequenceMessage[]
  /** `true`: đã áp giới hạn 5 lifeline / 12 thông điệp; `false` khi xin `full`. */
  compact: boolean
  /** Còn thông điệp bị cắt ở cuối (xem `stats.messages_hidden`). */
  truncated: boolean
  stats: {
    messages_total: number
    messages_shown: number
    messages_hidden: number
    lifelines_shown: number
    tables: number
    steps_total: number
    access_steps: number
    /** Số bước bị SourcePolicy loại khỏi luồng (khác với bước chỉ ẩn/thu gọn để vẽ). */
    steps_filtered?: number
  }
}

export type DbDfdDirection = 'read' | 'write' | 'migrate'
/** Mức DFD: 0 ngữ cảnh (một hệ thống, một CSDL), 1 theo module tính năng, 2 chia nhỏ một tiến trình thành các điểm vào. */
export type DbDfdLevel = 0 | 1 | 2

export interface DbDfdExternal {
  id: string
  kind: DbFlowKind
  flows: number
  /** Luôn `true`: tác nhân suy ra từ loại điểm vào, không phải tên nghiệp vụ. */
  inferred: true
}

export interface DbDfdProcess {
  id: string
  /** Rỗng với `source: 'root'` (mã nằm ở gốc dự án). */
  label: string
  /** `system`: mức 0 (cả hệ thống); `entry`: mức 2 (một điểm vào); còn lại là mức 1. */
  source: 'module' | 'block' | 'directory' | 'root' | 'system' | 'entry'
  flows: number
  tables: number
  kinds: DbFlowKind[]
  /** Chỉ `source: 'entry'`: nơi khai báo điểm vào, để mở mã. */
  file: string | null
  line: number | null
}

export interface DbDfdEntry {
  from: string
  to: string
  flows: number
}

export interface DbDfdFlow {
  id: string
  process: string
  store: string
  /** `read`: kho → tiến trình; `write`/`migrate`: tiến trình → kho. */
  direction: DbDfdDirection
  flows: number
  ops: DbAccessOp[]
  ref_count: number
  refs: { file: string | null; line: number | null }[]
  weak: boolean
}

export interface DbDfd {
  status: DbSchemaGraph['status']
  reason: 'no_flows' | 'no_links' | null
  level: DbDfdLevel
  /** Mức 2: tiến trình mức 1 đang được chia nhỏ; các mức khác `null`. */
  parent: { id: string; label: string; source: DbDfdProcess['source'] } | null
  externals: DbDfdExternal[]
  processes: DbDfdProcess[]
  stores: DbFlowTable[]
  entries: DbDfdEntry[]
  flows: DbDfdFlow[]
  stats: {
    flows_total: number
    flows_with_access: number
    flows_in_block: number
    processes: number
    stores: number
    externals: number
  }
}
