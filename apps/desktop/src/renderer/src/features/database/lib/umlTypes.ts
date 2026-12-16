/**
 * Kiểu khái niệm cho UML class: rút kiểu SQL của từng hệ quản trị về vài kiểu mà sơ đồ lớp trong giáo trình dùng.
 * Kiểu không nhận ra thì giữ nguyên, để không bịa ra nghĩa cho kiểu lạ (`geometry`, `tsvector`...).
 */
export type UmlTypeMode = 'conceptual' | 'sql'

const RULES: readonly [RegExp, string][] = [
  [/^(tiny ?int\(1\)|bool(ean)?|bit(\(1\))?)$/, 'bool'],
  [/^(n?(var)?char|character( varying)?|n?(tiny|medium|long)?text|citext|string|clob|uuid|uniqueidentifier|objectid)\b/, 'string'],
  [/^(big|small|tiny|medium)?(int|integer|serial)\d*\b|^serial\b/, 'int'],
  [/^(decimal|numeric|money|float\d*|double( precision)?|real)\b/, 'decimal'],
  [/^(timestamp(tz)?|datetime\d*|date|time(tz)?)\b/, 'datetime'],
  [/^jsonb?\b/, 'json'],
  [/^(bytea|blob|bytes|(var)?binary|longblob|mediumblob)\b/, 'bytes']
]

export function conceptualType(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'unknown') return ''
  const isArray = trimmed.endsWith('[]')
  const base = isArray ? trimmed.slice(0, -2).trim() : trimmed
  const lower = base.toLowerCase()
  const mapped = RULES.find(([pattern]) => pattern.test(lower))?.[1] ?? base
  return isArray ? `${mapped}[]` : mapped
}

/** Kiểu hiện cho một cột theo chế độ đang chọn; cột enum luôn hiện tên enum. */
export function umlColumnType(column: { data_type: string; enum?: string | null } | undefined, mode: UmlTypeMode): string {
  if (!column) return ''
  const raw = column.data_type.trim()
  if (raw.toLowerCase() === 'unknown') return ''
  if (mode === 'sql') return raw
  if (column.enum) return raw.endsWith('[]') ? `${column.enum}[]` : column.enum
  return conceptualType(raw)
}

const STORAGE_KEY = 'nexgraph.db.umlTypes'

export function readUmlTypeMode(): UmlTypeMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'sql' ? 'sql' : 'conceptual'
  } catch {
    return 'conceptual'
  }
}

export function storeUmlTypeMode(mode: UmlTypeMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode)
  } catch {
    /* bỏ qua lỗi storage */
  }
}
