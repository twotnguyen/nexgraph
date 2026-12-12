import type {
  NarrativeCitation, NarrativeResult, NarrativeTarget
} from '@nexgraph/contracts/graph-types'

const TARGETS = new Set<NarrativeTarget>(['tour_narrative', 'overview_narrative', 'arch_labels'])

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const strOrNull = (v: unknown, max = 1000): string | null => {
  if (typeof v !== 'string') return null
  const s = v.trim().slice(0, max)
  return s ? s : null
}

const intOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : null

/**
 * Kiểm lại một trích dẫn ở biên main trước khi trả renderer (W3.6): engine đã đối chiếu SQLite,
 * main không hạ chuẩn — trích dẫn tự nhận `verified` mà không có node/tệp đính kèm bị hạ xuống false,
 * và khoảng dòng hỏng bị cắt thành null. Không có đường nào biến false thành true tại đây.
 */
export function sanitizeNarrativeCitation(raw: unknown): NarrativeCitation | null {
  if (!isRecord(raw)) return null
  const nodeId = strOrNull(raw.node_id, 500)
  const file = strOrNull(raw.file)
  let line = intOrNull(raw.line)
  let endLine = intOrNull(raw.end_line)
  if (line !== null && endLine !== null && endLine < line) endLine = null
  if (line === null && typeof raw.line === 'number' && raw.line >= 1) line = Math.floor(raw.line)
  const verified = raw.verified === true && (nodeId !== null || file !== null)
  return {
    node_id: nodeId,
    file,
    line,
    end_line: endLine,
    label: strOrNull(raw.label, 200),
    raw: strOrNull(raw.raw, 500),
    verified
  }
}

const sanitizeCitations = (raw: unknown): NarrativeCitation[] =>
  Array.isArray(raw)
    ? raw.map(sanitizeNarrativeCitation).filter((c): c is NarrativeCitation => c !== null)
    : []

/** Chuẩn hoá toàn bộ NarrativeResult từ engine: shape cứng, dedup trích dẫn gộp và tính lại evidence_ratio. */
export function sanitizeNarrativeResult(raw: unknown): NarrativeResult {
  const r = isRecord(raw) ? raw : {}
  const target = typeof r.target === 'string' && TARGETS.has(r.target as NarrativeTarget)
    ? (r.target as NarrativeTarget)
    : 'overview_narrative'
  const sections = (Array.isArray(r.sections) ? r.sections : [])
    .filter(isRecord)
    .map((s) => ({
      title: strOrNull(s.title, 200) ?? '',
      body: strOrNull(s.body, 4000) ?? '',
      citations: sanitizeCitations(s.citations)
    }))
    .filter((s) => s.title || s.body)
    .slice(0, 20)
  const dedup: NarrativeCitation[] = []
  const seen = new Set<string>()
  for (const c of [...sections.flatMap((s) => s.citations), ...sanitizeCitations(r.citations)]) {
    const key = `${c.node_id ?? ''}|${c.file ?? ''}|${c.line ?? ''}|${c.verified}`
    if (seen.has(key)) continue
    seen.add(key)
    dedup.push(c)
  }
  const labels: Record<string, string> = {}
  if (isRecord(r.labels)) {
    for (const [k, v] of Object.entries(r.labels)) {
      const key = strOrNull(k, 200)
      const val = strOrNull(v, 200)
      if (key && val) labels[key] = val
    }
  }
  return {
    target,
    lang: r.lang === 'en' ? 'en' : 'vi',
    commit_sha: strOrNull(r.commit_sha, 64),
    cached: r.cached === true,
    text: strOrNull(r.text, 8000) ?? '',
    sections,
    labels,
    citations: dedup,
    evidence_ratio: {
      verified: dedup.filter((c) => c.verified).length,
      total: dedup.length
    }
  }
}
