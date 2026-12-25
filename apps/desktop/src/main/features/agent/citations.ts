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

/**
 * J03: Vai trò của bằng chứng đối với một nhận định thực tế.
 * Tách riêng `anchorValid` (`lineExists` — tệp/dòng tồn tại) với `claimRole` & `claimSupported`.
 */
export type ClaimRole = 'supporting' | 'contradicting' | 'unknown'

export interface ClaimCitationEvidence {
  raw: string
  file: string
  start: number
  end: number
  anchorValid: boolean
  lineExists: boolean
  symbolMatched: boolean | null
  role: ClaimRole
  reason: string | null
}

export interface VerifiedClaim {
  claimId: string
  text: string
  anchorValid: boolean
  lineExists: boolean
  claimRole: ClaimRole
  claimSupported: boolean
  questionOpen: boolean
  citations: ClaimCitationEvidence[]
  reason: string | null
}

export interface ClaimRoleOverride {
  claimId?: string
  claimText?: string
  citationRaw?: string
  role: ClaimRole
  reason?: string
}

export interface EvaluateCitationsOptions {
  claimRoles?: readonly ClaimRoleOverride[]
}

const ABSTENTION_RE = /(?:không đủ bằng chứng|chưa đủ bằng chứng|không tìm thấy bằng chứng|chưa tìm thấy bằng chứng|insufficient evidence|not enough evidence|no direct evidence)/i
const CODE_CLAIM_SIGNAL_RE = /(?:\[\[[^\]]+:\d+|`[^`\n]+`|\b[A-Za-z_][A-Za-z0-9_]*\s*\(|\b(?:hàm|phương thức|lớp|biến|route|endpoint|module|tệp|file|function|method|class|handler|service|controller|calls|gọi|trả về|xử lý|định nghĩa|lưu|ghi|đọc|chứng minh|ghi danh)\b)/i
const CLAIM_UNCERTAINTY_RE = /(?:\?\s*$|chưa đủ|không đủ|chưa chứng minh|không chứng minh|chưa xác nhận|chưa rõ|chưa chắc|chỉ xác nhận|chỉ kiểm|insufficient|not prove|unproven|unclear|only tests|only checks|\[unknown\]|\[chưa rõ\])/i
const CLAIM_CONTRADICTION_RE = /(?:phản chứng|mâu thuẫn|trái ngược|không đúng với mã|contradict|\[contradicting\]|\[phản chứng\])/i
const SNIPPET_CONTRADICTION_RE = /(?:\bthrow\s+new\b|\brollback\b|\bnot_implemented\b|\bdisabled\b|\breturn\s+(?:null|false)\b|\b(?:jest|vi)\.fn\b|\bmock\w*\b|\bstub\w*\b)/i
const CLAIM_ALLOWS_NEGATIVE_RE = /(?:ném lỗi|throw|rollback|hủy|huỷ|trả về null|trả về false|từ chối|chặn|mock|stub|retry|gọi lại|thất bại|disabled|chưa cài)/i

const CLAIM_CONCEPT_RULES: readonly { label: string; claimRe: RegExp; snippetRe: RegExp }[] = [
  {
    label: 'ghi danh',
    claimRe: /(?:ghi danh|đăng ký khóa|enrollment|\benroll\b)/i,
    snippetRe: /(?:enroll|enrollment|ghi_danh|dang_ky|registerMember|createEnrollment)/i
  },
  {
    label: 'thanh toán',
    claimRe: /(?:thanh toán|trả tiền|\bpayment\b|\bpaid\b|\bcharge\b)/i,
    snippetRe: /(?:pay|paid|payment|thanh_toan|charge|invoice)/i
  },
  {
    label: 'hoàn tất / thành công',
    claimRe: /(?:hoàn tất|thành công|\bcompleted\b|\bsucceeded\b|\bconfirmed\b)/i,
    snippetRe: /(?:complete|completed|confirm|confirmed|success|succeed|done|finished|hoan_tat|thanh_cong|paid|enrolled)/i
  },
  {
    label: 'gửi thông báo / email',
    claimRe: /(?:gửi email|gửi thông báo|\bemail\b|\bnotify\b|\bnotification\b)/i,
    snippetRe: /(?:email|mail|notify|notification|sendMail|sendMessage)/i
  }
]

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

/** J03: Tách từng nhận định kèm `claimId` ổn định (`claim-1`, `claim-2`, …) để gắn bằng chứng & kiểm chứng độc lập. */
export function extractFactualClaimItems(text: string): { claimId: string; text: string; index: number }[] {
  return extractFactualClaims(text).map((claimText, index) => ({
    claimId: `claim-${index + 1}`,
    text: claimText,
    index
  }))
}

function extractClaimCodeIdentifiers(claimText: string): string[] {
  const withoutCitations = claimText.replace(/\[\[[^\]]+\]\]/g, ' ')
  const found = new Set<string>()
  for (const m of withoutCitations.matchAll(/`([A-Za-z_][A-Za-z0-9_.]{1,64})(?:\(\))?`/g)) {
    found.add(m[1].replace(/\(\)$/, ''))
  }
  for (const m of withoutCitations.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\(/g)) {
    found.add(m[1])
  }
  return [...found]
}

function snippetSupportsIdentifier(snippet: string, identifier: string): boolean {
  const lowerSnippet = snippet.toLowerCase()
  const lowerId = identifier.toLowerCase()
  if (lowerSnippet.includes(lowerId)) return true
  const tail = lowerId.split('.').at(-1) ?? lowerId
  return tail.length >= 2 && lowerSnippet.includes(tail)
}

function evaluateSingleClaim(
  claimId: string,
  claimText: string,
  citations: readonly Citation[],
  snippetByCitationKey: ReadonlyMap<string, string>,
  overrides: readonly ClaimRoleOverride[]
): VerifiedClaim {
  const linked = citations.filter((c) => claimText.includes(c.raw))
  const validAnchorCitations = linked.filter((c) => c.valid && c.symbolMatched !== false)
  const lineExists = linked.some((c) => c.valid)
  const anchorValid = validAnchorCitations.length > 0

  const override = overrides.find(
    (ov) =>
      (ov.claimId && ov.claimId === claimId) ||
      (ov.claimText && ov.claimText === claimText) ||
      (ov.citationRaw && linked.some((c) => c.raw === ov.citationRaw))
  )

  const buildEvidenceList = (role: ClaimRole, roleReason: string | null): ClaimCitationEvidence[] =>
    linked.map((c) => {
      const cAnchorValid = c.valid && c.symbolMatched !== false
      return {
        raw: c.raw,
        file: c.file,
        start: c.start,
        end: c.end,
        anchorValid: cAnchorValid,
        lineExists: c.valid,
        symbolMatched: c.symbolMatched ?? null,
        role: cAnchorValid ? role : 'unknown',
        reason: cAnchorValid ? roleReason : (c.reason ?? 'symbol_mismatch')
      }
    })

  if (!anchorValid) {
    const reason = linked.length === 0
      ? 'Nhận định chưa có trích dẫn nguồn kiểm chứng được.'
      : lineExists
        ? 'Vị trí dòng tồn tại nhưng không khớp symbol được trích dẫn.'
        : 'Trích dẫn không tồn tại hoặc vượt quá phạm vi dòng của tệp.'
    return {
      claimId,
      text: claimText,
      anchorValid: false,
      lineExists,
      claimRole: 'unknown',
      claimSupported: false,
      questionOpen: true,
      citations: buildEvidenceList('unknown', reason),
      reason
    }
  }

  if (override) {
    const supported = override.role === 'supporting'
    const reason = override.reason ?? null
    return {
      claimId,
      text: claimText,
      anchorValid: true,
      lineExists: true,
      claimRole: override.role,
      claimSupported: supported,
      questionOpen: !supported,
      citations: buildEvidenceList(override.role, reason),
      reason
    }
  }

  const combinedSnippet = validAnchorCitations
    .map((c) => snippetByCitationKey.get(`${c.file}\0${c.start}\0${c.end}`) ?? '')
    .filter(Boolean)
    .join('\n')

  if (CLAIM_CONTRADICTION_RE.test(claimText)) {
    const reason = 'Nhận định nêu bằng chứng phản bác hoặc mâu thuẫn với khẳng định.'
    return {
      claimId,
      text: claimText,
      anchorValid: true,
      lineExists: true,
      claimRole: 'contradicting',
      claimSupported: false,
      questionOpen: true,
      citations: buildEvidenceList('contradicting', reason),
      reason
    }
  }

  if (CLAIM_UNCERTAINTY_RE.test(claimText)) {
    const reason = 'Vị trí trích dẫn hợp lệ nhưng nhận định còn câu hỏi mở hoặc chưa đủ chứng cứ kết luận.'
    return {
      claimId,
      text: claimText,
      anchorValid: true,
      lineExists: true,
      claimRole: 'unknown',
      claimSupported: false,
      questionOpen: true,
      citations: buildEvidenceList('unknown', reason),
      reason
    }
  }

  if (combinedSnippet) {
    if (SNIPPET_CONTRADICTION_RE.test(combinedSnippet) && !CLAIM_ALLOWS_NEGATIVE_RE.test(claimText)) {
      const reason = 'Đoạn mã tại trích dẫn có nhánh lỗi/ngăn chặn/mock không ủng hộ khẳng định thành công.'
      return {
        claimId,
        text: claimText,
        anchorValid: true,
        lineExists: true,
        claimRole: 'contradicting',
        claimSupported: false,
        questionOpen: true,
        citations: buildEvidenceList('contradicting', reason),
        reason
      }
    }

    const identifiers = extractClaimCodeIdentifiers(claimText)
    const missingId = identifiers.find((id) => !snippetSupportsIdentifier(combinedSnippet, id))
    if (missingId) {
      const reason = `Dòng trích dẫn hợp lệ nhưng đoạn mã không chứa ký hiệu "${missingId}" được khẳng định.`
      return {
        claimId,
        text: claimText,
        anchorValid: true,
        lineExists: true,
        claimRole: 'unknown',
        claimSupported: false,
        questionOpen: true,
        citations: buildEvidenceList('unknown', reason),
        reason
      }
    }

    for (const rule of CLAIM_CONCEPT_RULES) {
      if (rule.claimRe.test(claimText) && !rule.snippetRe.test(combinedSnippet)) {
        const reason = `Vị trí dòng tồn tại nhưng đoạn mã chưa có bằng chứng cho "${rule.label}".`
        return {
          claimId,
          text: claimText,
          anchorValid: true,
          lineExists: true,
          claimRole: 'unknown',
          claimSupported: false,
          questionOpen: true,
          citations: buildEvidenceList('unknown', reason),
          reason
        }
      }
    }

    const hasMatchedIdentifier = identifiers.length > 0
    const hasMatchedConcept = CLAIM_CONCEPT_RULES.some(
      (rule) => rule.claimRe.test(claimText) && rule.snippetRe.test(combinedSnippet)
    )
    const hasSaveEvidence = /(?:lưu|ghi|\bsave\b|\binsert\b|\bcreate\b)/i.test(claimText) &&
      /(?:\bsave\b|\binsert\b|\bcreate\b|\bpersist\b|\bwrite\b)/i.test(combinedSnippet)
    if (!hasMatchedIdentifier && !hasMatchedConcept && !hasSaveEvidence) {
      const reason = 'Vị trí trích dẫn hợp lệ nhưng chưa đủ bằng chứng trực tiếp cho nội dung nhận định.'
      return {
        claimId,
        text: claimText,
        anchorValid: true,
        lineExists: true,
        claimRole: 'unknown',
        claimSupported: false,
        questionOpen: true,
        citations: buildEvidenceList('unknown', reason),
        reason
      }
    }
  } else {
    const reason = 'Chưa đọc được nội dung đoạn mã để xác minh vai trò ủng hộ/phản chứng.'
    return {
      claimId,
      text: claimText,
      anchorValid: true,
      lineExists: true,
      claimRole: 'unknown',
      claimSupported: false,
      questionOpen: true,
      citations: buildEvidenceList('unknown', reason),
      reason
    }
  }

  return {
    claimId,
    text: claimText,
    anchorValid: true,
    lineExists: true,
    claimRole: 'supporting',
    claimSupported: true,
    questionOpen: false,
    citations: buildEvidenceList('supporting', null),
    reason: null
  }
}

/**
 * J03: Đánh giá từng nhận định trong câu trả lời, tách riêng tính hợp lệ vị trí (`anchorValid` / `lineExists`)
 * với vai trò chứng cứ (`supporting | contradicting | unknown`, `claimSupported`, `questionOpen`).
 */
export function evaluateClaims(
  text: string,
  citations: readonly Citation[],
  snippetByCitationKey: ReadonlyMap<string, string> = new Map(),
  overrides: readonly ClaimRoleOverride[] = []
): VerifiedClaim[] {
  const items = extractFactualClaimItems(text)
  return items.map((item) =>
    evaluateSingleClaim(item.claimId, item.text, citations, snippetByCitationKey, overrides)
  )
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

/**
 * W1.1 + J03: Kiểm chứng toàn diện trích dẫn (tệp/dòng + khoảng dòng symbol trong đồ thị + Precision/Recall
 * + tách neo vị trí vs vai trò bằng chứng cho từng nhận định).
 */
export async function evaluateCitations(
  api: Pick<EngineApi, 'code'> & Partial<Pick<EngineApi, 'locate'>>,
  projectId: string,
  text: string,
  opts: EvaluateCitationsOptions = {}
): Promise<{ citations: Citation[]; metrics: CitationMetrics; claims: VerifiedClaim[] }> {
  const snippetByKey = new Map<string, string>()
  const base = await Promise.all(parseCitations(text).map(async (c): Promise<Citation> => {
    let reason: Citation['reason'] = 'file_not_found'
    for (const file of candidates(c.file)) {
      try {
        const slice = await api.code(projectId, file, c.start, c.end)
        if (slice.end >= c.end && slice.text !== '') {
          snippetByKey.set(`${file}\0${c.start}\0${c.end}`, slice.text)
          return { ...c, file, valid: true, reason: null, snippet_hash: hashSnippet(slice.text) }
        }
        reason = 'out_of_range'
      } catch (err) {
        if ((err as { code?: string }).code !== 'file_not_found') reason = 'out_of_range'
      }
    }
    return { ...c, valid: false, reason }
  }))
  const citations = typeof api.locate === 'function'
    ? await verifySymbolRanges(api as Pick<EngineApi, 'locate'>, projectId, base)
    : base
  const claims = evaluateClaims(text, citations, snippetByKey, opts.claimRoles ?? [])
  return { citations, metrics: computeCitationMetrics(text, citations), claims }
}
