import { createHash } from 'node:crypto'
import type { Citation, CitationMetrics, VerifyCitationClickResult } from '@nexgraph/contracts/graph-types'
import { parseCitations } from '@nexgraph/contracts/citations'
import type { EngineApi } from '../../platform/engine/api'

export { CITATION_SOURCE, type ParsedCitation, parseCitations } from '@nexgraph/contracts/citations'
export type { CitationMetrics, VerifyCitationClickResult }

function hashSnippet(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Trần số đường dẫn thử cho mỗi trích dẫn không ngoặc. Mỗi ứng viên là một lời gọi `code()` cục bộ;
 * không giới hạn thì một câu dài có thể thử hàng chục lần. Model thật viết tới 9 từ tiếng Anh trước
 * đường dẫn (“in this flow the session is stored inside the app/service.py”), nên trần 10 giữ đúng
 * các dạng đó mà vẫn chặn bùng nổ. Quá trần thì trích dẫn thành chip khoá (`file_not_found`) —
 * không có chip giả.
 */
const MAX_CANDIDATES = 10

/**
 * Đường dẫn không ngoặc có thể dính chữ của câu đứng trước (“Theo flow app/service.py”): thử nguyên cụm
 * trước, rồi bỏ dần từ đầu cho tới khi engine nhận ra tệp. Nhờ vậy đường dẫn có dấu cách vẫn mở đúng
 * tệp mà không phải đoán bằng regex.
 */
export function candidates(file: string): string[] {
  if (!file.includes(' ')) return [file]
  const parts = file.split(' ').filter(Boolean)
  const seen = new Set<string>()
  const out: string[] = []
  for (let i = 0; i < parts.length && out.length < MAX_CANDIDATES; i++) {
    const candidate = parts.slice(i).join(' ')
    if (seen.has(candidate)) continue
    seen.add(candidate)
    out.push(candidate)
  }
  return out
}

/** Hợp lệ khi tệp đã index và khoảng dòng nằm trong tệp; mọi lỗi khác của engine cũng là không kiểm chứng được. */
export async function verifyCitations(api: EngineApi, projectId: string, text: string): Promise<Citation[]> {
  return Promise.all(parseCitations(text).map(async (c): Promise<Citation> => {
    let reason: Citation['reason'] = 'file_not_found'
    for (const file of candidates(c.file)) {
      try {
        const slice = await api.code(projectId, file, c.start, c.end)
        if (slice.end >= c.end && slice.text !== '') {
          return { ...c, file, valid: true, reason: null, snippet_hash: hashSnippet(slice.text) }
        }
        reason = 'out_of_range'
      } catch (err) {
        if ((err as { code?: string }).code !== 'file_not_found') reason = 'out_of_range'
      }
    }
    return { ...c, valid: false, reason }
  }))
}

/**
 * G003: Xác minh lại trích dẫn tại thời điểm người dùng bấm chip (tồn tại, quyền truy cập AI
 * qua `forModel()` / `SourcePolicy`, khoảng dòng và mã băm SHA-256 của đoạn mã đã trích).
 */
export async function verifyCitationClick(
  api: Pick<EngineApi, 'code'> & { forModel?: () => Pick<EngineApi, 'code'> },
  projectId: string,
  citation: Pick<Citation, 'file' | 'start' | 'end' | 'snippet_hash'>
): Promise<VerifyCitationClickResult> {
  const scopedApi = typeof api.forModel === 'function' ? api.forModel() : api
  try {
    const slice = await scopedApi.code(projectId, citation.file, citation.start, citation.end)
    if (slice.end < citation.end || slice.text === '') {
      return {
        ok: false,
        reason: 'stale',
        message: 'Tệp đã thay đổi sau khi Nex trả lời — trích dẫn cũ có thể lệch dòng.'
      }
    }
    if (citation.snippet_hash && hashSnippet(slice.text) !== citation.snippet_hash) {
      return {
        ok: false,
        reason: 'stale',
        message: 'Tệp đã thay đổi sau khi Nex trả lời — trích dẫn cũ có thể lệch dòng.'
      }
    }
    if (!citation.snippet_hash && slice.stale) {
      return {
        ok: false,
        reason: 'stale',
        message: 'Tệp đã thay đổi sau khi Nex trả lời — trích dẫn cũ có thể lệch dòng.'
      }
    }
    return { ok: true }
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : ''
    const status = err && typeof err === 'object' && 'status' in err ? Number((err as { status: unknown }).status) : 0
    const message = err instanceof Error ? err.message : String(err ?? '')
    if (
      code === 'protected_source' ||
      code === 'protected_path' ||
      status === 403 ||
      /Nguồn bị loại|phạm vi/i.test(message)
    ) {
      return {
        ok: false,
        reason: 'revoked',
        message: 'Tệp đã bị thu hồi khỏi phạm vi truy cập AI.'
      }
    }
    if (code === 'out_of_range') {
      return {
        ok: false,
        reason: 'stale',
        message: 'Tệp đã thay đổi sau khi Nex trả lời — trích dẫn cũ có thể lệch dòng.'
      }
    }
    if (code === 'file_not_found' || status === 404) {
      return {
        ok: false,
        reason: 'missing',
        message: 'Không tìm thấy tệp hoặc tệp đã bị xoá.'
      }
    }
    throw err
  }
}

/**
 * W1.1: Kiểm tra đối chiếu khoảng dòng trích dẫn với khoảng dòng thật `[line_start, line_end]`
 * của symbol tại vị trí đó trong đồ thị (gọi `api.locate`). Trả về danh sách trích dẫn được làm giàu
 * `symbolMatched` / `symbolLabel` / `symbolRange` (nếu engine hỗ trợ `locate`).
 */
export async function verifySymbolRanges(
  api: Pick<EngineApi, 'locate'>,
  projectId: string,
  citations: readonly Citation[]
): Promise<Citation[]> {
  if (typeof api.locate !== 'function') return [...citations]
  return Promise.all(citations.map(async (c): Promise<Citation> => {
    if (!c.valid) return c
    try {
      const located = await api.locate(projectId, c.file, c.start)
      const node = located?.node
      if (!node || node.line_start == null || node.line_end == null) {
        return { ...c, symbolMatched: null, symbolLabel: node?.label ?? null, symbolRange: null }
      }
      const inRange = c.start >= node.line_start && c.end <= node.line_end
      return {
        ...c,
        symbolMatched: inRange,
        symbolLabel: node.label,
        symbolRange: [node.line_start, node.line_end]
      }
    } catch {
      return { ...c, symbolMatched: null, symbolLabel: null, symbolRange: null }
    }
  }))
}

/**
 * Chiếu khoảng trích dẫn về ranh giới symbol chứa dòng đầu khi AI trích tràn ra ngoài symbol:
 * end vượt cuối symbol (hoặc start vượt đầu symbol) tối đa một lần kích thước symbol thì kẹp lại
 * đúng ranh giới. Khoảng ôm nhiều symbol cố ý (vd liệt kê mọi model trong schema) và khoảng đã nằm
 * trọn trong symbol giữ nguyên — khoảng con hẹp vốn đã chuẩn, không nới lên cả thân hàm.
 */
export function snapCitationsToSymbols(citations: readonly Citation[]): Citation[] {
  return citations.map((c): Citation => {
    if (!c.valid || !c.symbolRange) return c
    const [s0, s1] = c.symbolRange
    const size = Math.max(1, s1 - s0 + 1)
    const span = c.end - c.start + 1
    if (span > 2 * size) return c
    const start = c.start < s0 ? s0 : c.start
    const end = c.end > s1 ? s1 : c.end
    if ((start === c.start && end === c.end) || end < start) return c
    return { ...c, start, end, snippet_hash: null }
  })
}

/**
 * G003: Tính lại `snippet_hash` cho các trích dẫn hợp lệ vừa bị `snapCitationsToSymbols`
 * nắn khoảng dòng (`snippet_hash === null`), giữ chế độ best-effort.
 */
export async function refreshCitationHashes(
  api: Pick<EngineApi, 'code'>,
  projectId: string,
  citations: readonly Citation[]
): Promise<Citation[]> {
  return Promise.all(citations.map(async (c): Promise<Citation> => {
    if (!c.valid || c.snippet_hash !== null) return c
    try {
      const slice = await api.code(projectId, c.file, c.start, c.end)
      if (slice.end >= c.end && slice.text !== '') {
        return { ...c, snippet_hash: hashSnippet(slice.text) }
      }
    } catch {
      // best-effort: giữ snippet_hash = null nếu lần đọc lại gặp lỗi
    }
    return c
  }))
}

const ABSTENTION_RE = /(?:không đủ bằng chứng|chưa đủ bằng chứng|không tìm thấy bằng chứng|chưa tìm thấy bằng chứng|insufficient evidence|not enough evidence|no direct evidence)/i
const CODE_CLAIM_SIGNAL_RE = /(?:\[\[[^\]]+:\d+|`[^`\n]+`|\b[A-Za-z_][A-Za-z0-9_]*\s*\(|\b(?:hàm|phương thức|lớp|biến|route|endpoint|module|tệp|file|function|method|class|handler|service|controller|calls|gọi|trả về|xử lý|định nghĩa|lưu|ghi|đọc)\b)/i

/** W1.1: Nhận diện câu trả lời tuân thủ quy tắc Abstain khi thiếu bằng chứng trực tiếp. */
export function isAbstentionResponse(text: string): boolean {
  return ABSTENTION_RE.test(text)
}

/**
 * W1.1: Tách các mệnh đề kỹ thuật (câu / gạch đầu dòng khẳng định hành vi mã nguồn) trong câu trả lời
 * để đo Citation Recall. Bỏ qua khối code fenced, tiêu đề Markdown và dòng thông báo Abstain.
 */
export function extractFactualClaims(text: string): string[] {
  const withoutFences = text.replace(/```[\s\S]*?```/g, '\n')
  const claims: string[] = []
  for (const rawLine of withoutFences.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^#{1,6}\s+/.test(line) || /^[-*_]{3,}$/.test(line)) continue
    const cleaned = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '').trim()
    if (!cleaned || ABSTENTION_RE.test(cleaned)) continue
    // Tách theo kết thúc câu ngoài trích dẫn/đường dẫn tệp (dấu chấm theo sau là khoảng trắng hoặc hết dòng).
    const sentences = cleaned.split(/(?<=[.!?])\s+(?=[A-ZÀ-Ỹ`[])/).map((s) => s.trim()).filter(Boolean)
    for (const sentence of sentences) {
      if (sentence.length >= 12 && CODE_CLAIM_SIGNAL_RE.test(sentence)) {
        claims.push(sentence)
      }
    }
  }
  return claims
}

/**
 * W1.1: Tính Citation Precision / Recall và độ chính xác khoảng dòng symbol từ danh sách trích dẫn đã kiểm chứng.
 * - Precision: tỉ lệ trích dẫn hợp lệ (tồn tại + không lệch khoảng dòng symbol) trên tổng trích dẫn.
 * - Recall: tỉ lệ mệnh đề kỹ thuật có kèm ít nhất một trích dẫn hợp lệ trên tổng mệnh đề cần dẫn chứng.
 */
export function computeCitationMetrics(text: string, citations: readonly Citation[]): CitationMetrics {
  const totalCitations = citations.length
  const isVerified = (c: Citation): boolean => c.valid && c.symbolMatched !== false
  const verified = citations.filter(isVerified)
  const verifiedCount = verified.length
  const symbolVerifiedCount = citations.filter((c) => c.valid && c.symbolMatched === true).length
  const symbolMismatches = citations.filter((c) => c.valid && c.symbolMatched === false).map((c) => c.raw)

  const claims = isAbstentionResponse(text) && totalCitations === 0 ? [] : extractFactualClaims(text)
  const totalClaims = claims.length
  const citedClaims = claims.filter((claim) => verified.some((c) => claim.includes(c.raw))).length

  const precision = totalCitations > 0 ? verifiedCount / totalCitations : (totalClaims === 0 ? 1 : 0)
  const recall = totalClaims > 0 ? citedClaims / totalClaims : 1

  return {
    precision: Math.round(precision * 10_000) / 10_000,
    recall: Math.round(recall * 10_000) / 10_000,
    verifiedCount,
    totalCitations,
    citedClaims,
    totalClaims,
    symbolVerifiedCount,
    symbolMismatches
  }
}

/** W1.1: Kiểm chứng toàn diện trích dẫn (tệp/dòng + khoảng dòng symbol trong đồ thị + Precision/Recall). */
export async function evaluateCitations(
  api: Pick<EngineApi, 'code'> & Partial<Pick<EngineApi, 'locate'>>,
  projectId: string,
  text: string
): Promise<{ citations: Citation[]; metrics: CitationMetrics }> {
  const base = await verifyCitations(api as EngineApi, projectId, text)
  const citations = typeof api.locate === 'function'
    ? await verifySymbolRanges(api as Pick<EngineApi, 'locate'>, projectId, base)
    : base
  return { citations, metrics: computeCitationMetrics(text, citations) }
}
