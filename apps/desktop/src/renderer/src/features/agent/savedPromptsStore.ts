import { useSyncExternalStore } from 'react'
import { escapeDisplayIdentifier, scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'

/** Tin nhắn soạn sẵn cho trợ lý: lưu ở máy, dùng chung mọi dự án; chọn để chèn lại vào ô soạn. */
export type SavedPrompt = { id: string; name: string; text: string; savedAt: number }

export type PlaybookKind = 'architecture' | 'module' | 'feature' | 'impact' | 'verify' | 'commit'

export interface PlaybookInputSpec {
  key: string
  label: string
  kind: 'symbol' | 'file' | 'flow' | 'commit' | 'scope'
  required: boolean
  needsSymbolResolution?: boolean
}

export interface PlaybookStep {
  id: string
  order: number
  tool: string
  action: string
}

export interface PlaybookTemplate {
  id: PlaybookKind
  title: string
  summary: string
  readOnly: true
  mode: 'ask'
  inputs: readonly PlaybookInputSpec[]
  readingSteps: readonly PlaybookStep[]
  expectedTargets: readonly string[]
  template: string
}

export interface PlaybookSymbolCandidate {
  id: string
  label: string
  kind?: string | null
  file?: string | null
  line?: number | null
  qualifiedName?: string | null
}

export interface PromptSafetyInspection {
  safe: boolean
  hasExcessBlankLines: boolean
  hasHiddenChars: boolean
  sanitizedText: string
  reasons: string[]
}

export interface PlaybookPreviewResult {
  kind: PlaybookKind
  title: string
  readOnly: true
  mode: 'ask'
  autoSwitchToEdit: false
  modelCalls: 0
  offlineReady: true
  inputs: readonly PlaybookInputSpec[]
  readingSteps: readonly PlaybookStep[]
  expectedTargets: readonly string[]
  symbolQuery?: string
  resolvedSymbols: PlaybookSymbolCandidate[]
  unresolvedTokens: string[]
  promptText: string
  checklistMarkdown: string
  blocked: boolean
  warnings: string[]
  safety: PromptSafetyInspection
}

const STORE = 'nexgraph.agent.savedPrompts'
const CHANGED = 'nexgraph:agent-saved-prompts'
export const MAX_SAVED = 50
export const MAX_TEXT = 20_000
export const MAX_NAME = 60

/** Phát hiện khối nhiều dòng trống liên tiếp (≥ 3 dòng trống / ≥ 4 xuống dòng) có thể giấu chỉ dẫn dưới nếp gấp. */
export function hasExcessBlankLinePadding(value: string): boolean {
  if (!value) return false
  return /(?:\n[ \t]*){4,}/.test(value.replace(/\r\n?/g, '\n'))
}

/** Phát hiện ký tự vô hình, điều khiển C0/C1 (trừ `\n`, `\r`, `\t`), Bidi hoặc khoảng trắng đặc biệt trong prompt. */
export function hasHiddenOrBidiChars(value: string): boolean {
  if (!value) return false
  for (const ch of value) {
    const cp = ch.codePointAt(0)
    if (cp === undefined) continue
    if (cp === 0x0009 || cp === 0x000a || cp === 0x000d) continue
    if (cp <= 0x001f || (cp >= 0x007f && cp <= 0x009f)) return true
    if (cp === 0x061c) return true
    if (cp >= 0x200b && cp <= 0x200f) return true
    if (cp === 0x2028 || cp === 0x2029) return true
    if (cp >= 0x202a && cp <= 0x202e) return true
    if (cp >= 0x2066 && cp <= 0x2069) return true
    if (
      cp === 0x00a0 ||
      cp === 0x1680 ||
      (cp >= 0x2000 && cp <= 0x200a) ||
      cp === 0x202f ||
      cp === 0x205f ||
      cp === 0x3000
    ) {
      return true
    }
    if ((cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0xfeff) return true
    if (cp >= 0xe0100 && cp <= 0xe01ef) return true
  }
  return false
}

/** Kiểm tra an toàn nội dung playbook/prompt trước khi lưu hoặc xem trước (`zed@db0cc69ec8`). */
export function inspectPromptSafety(raw: string): PromptSafetyInspection {
  const hasExcessBlankLines = hasExcessBlankLinePadding(raw)
  const hasHiddenChars = hasHiddenOrBidiChars(raw)
  const sanitizedText = scrubPromptWhitespace(raw)
  const reasons: string[] = []
  if (hasExcessBlankLines) {
    reasons.push('Phát hiện khối nhiều dòng trống có thể che giấu chỉ dẫn dưới nếp gấp xem trước.')
  }
  if (hasHiddenChars) {
    reasons.push('Phát hiện ký tự ẩn hoặc ký tự điều hướng Bidi trong nội dung.')
  }
  return {
    safe: !hasExcessBlankLines && !hasHiddenChars,
    hasExcessBlankLines,
    hasHiddenChars,
    sanitizedText,
    reasons
  }
}

export const READONLY_PLAYBOOKS: readonly PlaybookTemplate[] = [
  {
    id: 'architecture',
    title: 'Giải thích kiến trúc',
    summary: 'Đọc các khối kiến trúc, tầng phụ thuộc và điểm vào chính ở chế độ chỉ đọc.',
    readOnly: true,
    mode: 'ask',
    inputs: [
      { key: 'scope', label: 'Khối kiến trúc hoặc thư mục đích', kind: 'scope', required: false },
      { key: '@symbol', label: 'Ký hiệu neo tuỳ chọn (@symbol)', kind: 'symbol', required: false, needsSymbolResolution: true }
    ],
    readingSteps: [
      { id: 'arch-1', order: 1, tool: 'get_architecture', action: 'Liệt kê các khối kiến trúc và cạnh phụ thuộc giữa chúng' },
      { id: 'arch-2', order: 2, tool: 'list_flows', action: 'Xác định các điểm vào chính của hệ thống' },
      { id: 'arch-3', order: 3, tool: 'read_code', action: 'Đối chiếu trực tiếp mã nguồn tại các biên giao tiếp' }
    ],
    expectedTargets: ['[[file:start-end]]', 'arch_blocks', 'layer_flow'],
    template: 'Hãy giải thích kiến trúc tổng thể (kèm ranh giới tầng và luồng chính) dựa trên đồ thị quanh @symbol ở chế độ chỉ đọc.'
  },
  {
    id: 'module',
    title: 'Học module',
    summary: 'Tìm hiểu trách nhiệm, đầu vào/đầu ra và láng giềng của một module hoặc ký hiệu.',
    readOnly: true,
    mode: 'ask',
    inputs: [
      { key: '@symbol', label: 'Ký hiệu / module cần học (@symbol)', kind: 'symbol', required: true, needsSymbolResolution: true }
    ],
    readingSteps: [
      { id: 'mod-1', order: 1, tool: 'get_node', action: 'Đọc định nghĩa và vị trí nguồn của @symbol' },
      { id: 'mod-2', order: 2, tool: 'get_neighbors', action: 'Xem các thành phần gọi tới và phụ thuộc ra ngoài' },
      { id: 'mod-3', order: 3, tool: 'read_code', action: 'Đọc thân hàm/lớp để xác minh hành vi thực tế' }
    ],
    expectedTargets: ['[[file:start-end]]', 'symbol_profile', 'neighbors'],
    template: 'Hãy hướng dẫn tôi hiểu module và vai trò của @symbol, gồm ai gọi nó và nó phụ thuộc gì (chỉ đọc).'
  },
  {
    id: 'feature',
    title: 'Lần chức năng',
    summary: 'Truy vết luồng thực thi từ điểm vào qua các bước và điều kiện nhánh.',
    readOnly: true,
    mode: 'ask',
    inputs: [
      { key: '@symbol', label: 'Điểm vào hoặc ký hiệu chức năng (@symbol)', kind: 'symbol', required: true, needsSymbolResolution: true },
      { key: 'flow', label: 'Luồng thực thi liên quan (@flow)', kind: 'flow', required: false }
    ],
    readingSteps: [
      { id: 'feat-1', order: 1, tool: 'list_flows', action: 'Tìm luồng thực thi chứa điểm vào của chức năng' },
      { id: 'feat-2', order: 2, tool: 'trace_flow', action: 'Đi từng bước gọi hàm kèm điều kiện nhánh và tác dụng phụ' },
      { id: 'feat-3', order: 3, tool: 'read_code', action: 'Xác minh dòng ghi trạng thái / dữ liệu thực tế' }
    ],
    expectedTargets: ['[[file:start-end]]', 'flow_steps', 'guards_effects'],
    template: 'Hãy lần theo từng bước thực thi của chức năng bắt đầu từ @symbol, nêu rõ nhánh điều kiện và điểm kết thúc (chỉ đọc).'
  },
  {
    id: 'impact',
    title: 'Đánh giá ảnh hưởng',
    summary: 'Kiểm tra các nơi bị tác động, chuỗi gọi ngược và test liên quan trước khi quyết định sửa.',
    readOnly: true,
    mode: 'ask',
    inputs: [
      { key: '@symbol', label: 'Ký hiệu dự kiến thay đổi (@symbol)', kind: 'symbol', required: true, needsSymbolResolution: true }
    ],
    readingSteps: [
      { id: 'imp-1', order: 1, tool: 'get_node', action: 'Xác nhận chữ ký và vị trí hiện tại của @symbol' },
      { id: 'imp-2', order: 2, tool: 'get_impact', action: 'Thu thập nút bị ảnh hưởng trực tiếp/gián tiếp và test liên quan' },
      { id: 'imp-3', order: 3, tool: 'read_code', action: 'Kiểm tra từng caller và test gap còn thiếu' }
    ],
    expectedTargets: ['[[file:start-end]]', 'impacted_nodes', 'related_tests'],
    template: 'Hãy đánh giá vùng ảnh hưởng và các test liên quan (cùng test còn thiếu) nếu thay đổi @symbol (chỉ đọc).'
  },
  {
    id: 'verify',
    title: 'Xác minh thay đổi',
    summary: 'Rà soát thay đổi mã nguồn, phân biệt neo hợp lệ với bằng chứng chứng minh nhận định.',
    readOnly: true,
    mode: 'ask',
    inputs: [
      { key: '@symbol', label: 'Ký hiệu hoặc vùng thay đổi (@symbol)', kind: 'symbol', required: true, needsSymbolResolution: true }
    ],
    readingSteps: [
      { id: 'ver-1', order: 1, tool: 'get_context', action: 'Gom ngữ cảnh tối thiểu quanh vùng mã vừa đổi' },
      { id: 'ver-2', order: 2, tool: 'get_impact', action: 'Đối chiếu caller, chữ ký và test liên quan' },
      { id: 'ver-3', order: 3, tool: 'read_code', action: 'Kiểm chứng từng nhận định bằng đoạn mã gốc' }
    ],
    expectedTargets: ['[[file:start-end]]', 'claim_evidence', 'test_gaps'],
    template: 'Hãy kiểm chứng các thay đổi quanh @symbol, tách rõ phần đã có bằng chứng trực tiếp và điều còn chưa rõ (chỉ đọc).'
  },
  {
    id: 'commit',
    title: 'Đọc commit',
    summary: 'Tóm tắt mục đích, các tệp chạm tới và rủi ro còn mở của một commit.',
    readOnly: true,
    mode: 'ask',
    inputs: [
      { key: 'commit', label: 'Mã commit hoặc vùng thay đổi', kind: 'commit', required: false },
      { key: '@symbol', label: 'Ký hiệu liên quan (@symbol)', kind: 'symbol', required: false, needsSymbolResolution: true }
    ],
    readingSteps: [
      { id: 'com-1', order: 1, tool: 'search', action: 'Xác định các ký hiệu và tệp thay đổi trong commit' },
      { id: 'com-2', order: 2, tool: 'get_neighbors', action: 'Kiểm tra quan hệ gọi/import quanh các điểm sửa' },
      { id: 'com-3', order: 3, tool: 'read_code', action: 'Đọc đoạn mã thực tế để xác minh tác động' }
    ],
    expectedTargets: ['[[file:start-end]]', 'changed_hunks', 'commit_rationale'],
    template: 'Hãy giải thích commit hiện tại quanh @symbol: đổi gì, ảnh hưởng tới đâu và còn câu hỏi mở nào không (chỉ đọc).'
  }
]

export function getPlaybookByKind(kind: PlaybookKind): PlaybookTemplate {
  return READONLY_PLAYBOOKS.find((item) => item.id === kind) ?? READONLY_PLAYBOOKS[0]
}

function formatSymbolReference(symbol: PlaybookSymbolCandidate): string {
  const safeLabel = escapeDisplayIdentifier(symbol.label)
  if (symbol.file && typeof symbol.line === 'number' && symbol.line >= 1) {
    return `${safeLabel} (${escapeDisplayIdentifier(symbol.file)}:${symbol.line})`
  }
  if (symbol.file) {
    return `${safeLabel} (${escapeDisplayIdentifier(symbol.file)})`
  }
  return safeLabel
}

/**
 * Phân giải `@symbol` chỉ đọc từ vùng chọn / danh sách symbol có sẵn trong đồ thị (không gọi model).
 * Trả về văn bản đã gắn tham chiếu và danh sách token chưa phân giải để nhắc người dùng trước khi gửi.
 */
export function resolvePlaybookSymbols(
  templateText: string,
  candidates: readonly PlaybookSymbolCandidate[] = [],
  selectedSymbol?: PlaybookSymbolCandidate | null,
  symbolQuery?: string
): {
  resolvedText: string
  resolvedSymbols: PlaybookSymbolCandidate[]
  unresolvedTokens: string[]
} {
  const needsSymbol = /@symbol\b/.test(templateText)
  if (!needsSymbol) {
    return { resolvedText: templateText, resolvedSymbols: [], unresolvedTokens: [] }
  }
  let matched: PlaybookSymbolCandidate | null = selectedSymbol ?? null
  const needle = symbolQuery?.trim().replace(/^@/, '').toLowerCase() ?? ''
  if (!matched && needle) {
    matched =
      candidates.find((c) => c.id.toLowerCase() === needle || (c.qualifiedName ?? '').toLowerCase() === needle) ??
      candidates.find((c) => c.label.toLowerCase() === needle) ??
      null
    if (!matched) {
      const partial = candidates.filter((c) => c.label.toLowerCase().includes(needle))
      if (partial.length === 1) matched = partial[0]
    }
  }
  if (!matched) {
    return {
      resolvedText: templateText,
      resolvedSymbols: [],
      unresolvedTokens: ['@symbol']
    }
  }
  const ref = formatSymbolReference(matched)
  return {
    resolvedText: templateText.replace(/@symbol\b/g, ref),
    resolvedSymbols: [matched],
    unresolvedTokens: []
  }
}

/**
 * Tạo bản xem trước `@playbook.preview` hoàn toàn cục bộ:
 * - **0 lần gọi model**, hoạt động ngay cả khi tắt/thiếu AI provider.
 * - **Không bao giờ** tự chuyển sang chế độ Sửa (`autoSwitchToEdit: false`, `mode: 'ask'`).
 * - Kiểm tra khối nhiều dòng trống và ký tự ẩn/Bidi trước khi cho xem trước hoặc chèn.
 */
export function buildPlaybookPreview(
  kind: PlaybookKind,
  opts: {
    selectedSymbol?: PlaybookSymbolCandidate | null
    candidates?: readonly PlaybookSymbolCandidate[]
    symbolQuery?: string
    customInput?: string
  } = {}
): PlaybookPreviewResult {
  const playbook = getPlaybookByKind(kind)
  const rawInput = opts.customInput ?? ''
  const safety = inspectPromptSafety(rawInput)
  const baseText = rawInput.trim() ? safety.sanitizedText : playbook.template
  const resolution = resolvePlaybookSymbols(
    baseText,
    opts.candidates ?? [],
    opts.selectedSymbol,
    opts.symbolQuery
  )

  const requiresSymbol = playbook.inputs.some((item) => item.needsSymbolResolution && item.required)
  const warnings: string[] = [...safety.reasons]
  if (resolution.unresolvedTokens.length > 0 && (requiresSymbol || opts.symbolQuery?.trim())) {
    warnings.push('Phải phân giải @symbol từ vùng chọn hoặc đồ thị trước khi gửi.')
  }

  const checklistLines = [
    `## @playbook.preview · ${playbook.title} (chỉ đọc · mode=${playbook.mode})`,
    `- Đầu vào: ${playbook.inputs.map((i) => i.label).join('; ')}`,
    `- Chuỗi bước đọc (${playbook.readingSteps.length}):`,
    ...playbook.readingSteps.map((st) => `  ${st.order}. [${st.tool}] ${st.action}`),
    `- Đích bằng chứng dự kiến: ${playbook.expectedTargets.join(', ')}`
  ]

  return {
    kind: playbook.id,
    title: playbook.title,
    readOnly: true,
    mode: 'ask',
    autoSwitchToEdit: false,
    modelCalls: 0,
    offlineReady: true,
    inputs: playbook.inputs,
    readingSteps: playbook.readingSteps,
    expectedTargets: playbook.expectedTargets,
    ...(opts.symbolQuery?.trim() ? { symbolQuery: opts.symbolQuery.trim() } : {}),
    resolvedSymbols: resolution.resolvedSymbols,
    unresolvedTokens: resolution.unresolvedTokens,
    promptText: resolution.resolvedText,
    checklistMarkdown: checklistLines.join('\n'),
    blocked: !safety.safe,
    warnings,
    safety
  }
}

const valid = (value: unknown): value is SavedPrompt => !!value && typeof value === 'object'
  && 'id' in value && typeof value.id === 'string' && value.id !== ''
  && 'name' in value && typeof value.name === 'string' && value.name.trim() !== '' && value.name.length <= MAX_NAME
  && 'text' in value && typeof value.text === 'string' && value.text.trim() !== '' && value.text.length <= MAX_TEXT
  && 'savedAt' in value && typeof value.savedAt === 'number' && Number.isFinite(value.savedAt)

/** Đọc kho đã lưu; dữ liệu hỏng thì bỏ mục hỏng chứ không bỏ cả danh sách. */
export function parseSavedPrompts(raw: string | null): SavedPrompt[] {
  try {
    const parsed: unknown = raw === null ? [] : JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const seen = new Set<string>()
    const list: SavedPrompt[] = []
    for (const item of parsed) if (valid(item) && !seen.has(item.id)) { seen.add(item.id); list.push(item) }
    return list.slice(0, MAX_SAVED)
  } catch { return [] }
}

/** Tên gợi ý: dòng đầu có chữ, gọn khoảng trắng, cắt ở 40 ký tự. */
export function suggestName(text: string): string {
  const line = (text.split('\n').find((part) => part.trim()) ?? '').replace(/\s+/g, ' ').trim()
  return line.length > 40 ? `${line.slice(0, 39).trimEnd()}…` : line
}

/** Thêm tin lên đầu danh sách; trùng tên (không phân biệt hoa thường) thì thay nội dung của tin cũ. */
export function upsertPrompt(list: readonly SavedPrompt[], name: string, text: string, now: number, id: string): SavedPrompt[] {
  const key = name.toLocaleLowerCase('vi')
  const same = list.find((item) => item.name.toLocaleLowerCase('vi') === key)
  return [{ id: same?.id ?? id, name, text, savedAt: now }, ...list.filter((item) => item !== same)]
}

let prompts: SavedPrompt[] = (() => { try { return parseSavedPrompts(localStorage.getItem(STORE)) } catch { return [] } })()

/** Ghi bền rồi mới đổi bộ nhớ: danh sách đang hiện luôn là danh sách sẽ còn sau khi khởi động lại. */
function commit(next: SavedPrompt[]): boolean {
  try { localStorage.setItem(STORE, JSON.stringify(next)) } catch { return false }
  prompts = next
  window.dispatchEvent(new Event(CHANGED))
  return true
}

/** Lưu nội dung ô soạn. Trả về lý do khi không lưu được, `null` khi xong. Tên trống thì lấy tên gợi ý. */
export function savePrompt(name: string, text: string): string | null {
  if (!text.trim()) return tr('Ô soạn đang trống.')
  if (text.length > MAX_TEXT) return tr('Tin dài quá {max} ký tự nên không lưu được.', { max: formatNumber(MAX_TEXT) })
  const safety = inspectPromptSafety(text)
  if (!safety.safe || hasHiddenOrBidiChars(name)) {
    return tr('Không thể lưu: phát hiện khối dòng trống thừa hoặc ký tự ẩn/Bidi.')
  }
  const title = name.trim().slice(0, MAX_NAME) || suggestName(text)
  const next = upsertPrompt(prompts, title, text, Date.now(), `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  if (next.length > MAX_SAVED) return tr('Chỉ lưu tối đa {max} tin. Hãy xóa bớt tin cũ.', { max: formatNumber(MAX_SAVED) })
  return commit(next) ? null : tr('Không ghi được vào bộ nhớ của ứng dụng.')
}

export function deletePrompt(id: string): void {
  commit(prompts.filter((item) => item.id !== id))
}

const subscribe = (notify: () => void) => {
  window.addEventListener(CHANGED, notify)
  return () => window.removeEventListener(CHANGED, notify)
}
export const useSavedPrompts = (): SavedPrompt[] => useSyncExternalStore(subscribe, () => prompts)
