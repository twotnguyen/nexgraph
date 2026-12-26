// @vitest-environment jsdom
import { createElement } from 'react'
import { act, render, renderHook, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_NAME,
  MAX_SAVED,
  MAX_TEXT,
  READONLY_PLAYBOOKS,
  buildPlaybookPreview,
  hasExcessBlankLinePadding,
  hasHiddenOrBidiChars,
  inspectPromptSafety,
  parseSavedPrompts,
  resolvePlaybookSymbols,
  suggestName,
  upsertPrompt,
  type PlaybookSymbolCandidate,
  type SavedPrompt
} from './savedPromptsStore'
import { SavedPrompts } from './SavedPrompts'
import { AgentMessageList } from './AgentMessageList'

const KEY = 'nexgraph.agent.savedPrompts'
/** Mô phỏng khởi động lại: nạp lại module để nó đọc localStorage từ đầu. */
const restart = async () => { vi.resetModules(); return await import('./savedPromptsStore') }
const listOf = (store: Awaited<ReturnType<typeof restart>>): SavedPrompt[] => renderHook(() => store.useSavedPrompts()).result.current
const item = (id: string, name = id, text = `nội dung ${id}`): SavedPrompt => ({ id, name, text, savedAt: 1 })

beforeEach(() => localStorage.clear())
afterEach(() => vi.restoreAllMocks())

describe('đọc kho tin đã lưu', () => {
  it('dữ liệu hỏng thì bỏ phần hỏng, giữ phần còn dùng được', () => {
    expect(parseSavedPrompts(null)).toEqual([])
    expect(parseSavedPrompts('{hỏng')).toEqual([])
    expect(parseSavedPrompts('{"id":"a"}')).toEqual([])
    const good = item('tốt')
    const raw = JSON.stringify([good, null, 7, { ...item('a'), name: '   ' }, { ...item('b'), text: '' }, { ...item('c'), name: 'x'.repeat(MAX_NAME + 1) },
      { ...item('d'), text: 'x'.repeat(MAX_TEXT + 1) }, { ...item('e'), savedAt: 'hôm qua' }, { ...item(''), name: 'không id' }, item('tốt', 'trùng id')])
    expect(parseSavedPrompts(raw)).toEqual([good])
  })

  it('không đọc quá giới hạn số tin', () => {
    const many = Array.from({ length: MAX_SAVED + 5 }, (_, index) => item(String(index)))
    expect(parseSavedPrompts(JSON.stringify(many))).toHaveLength(MAX_SAVED)
  })
})

describe('tên gợi ý và ghi đè theo tên', () => {
  it('tên gợi ý là dòng đầu có chữ, gọn khoảng trắng, cắt có dấu …', () => {
    expect(suggestName('\n\n  Xem   lại\tdiff  \nchi tiết')).toBe('Xem lại diff')
    expect(suggestName('')).toBe('')
    const long = suggestName('a'.repeat(100))
    expect(long).toHaveLength(40)
    expect(long.endsWith('…')).toBe(true)
  })

  it('trùng tên (không phân biệt hoa thường) thì thay nội dung, giữ id và đưa lên đầu', () => {
    const list = [item('1', 'Review'), item('2', 'Giải thích')]
    const next = upsertPrompt(list, 'giải THÍCH', 'bản mới', 5, 'id-mới')
    expect(next).toEqual([{ id: '2', name: 'giải THÍCH', text: 'bản mới', savedAt: 5 }, list[0]])
    expect(upsertPrompt(list, 'Khác', 'x', 5, 'id-mới')[0]).toMatchObject({ id: 'id-mới', name: 'Khác' })
  })
})

describe('lưu và xóa', () => {
  it('tin đã lưu còn sau khi khởi động lại; xóa cũng còn hiệu lực sau khi khởi động lại', async () => {
    const first = await restart()
    expect(first.savePrompt('Review', 'Hãy xem lại diff này')).toBeNull()
    expect(first.savePrompt('Test', 'Viết test cho hàm vừa sửa')).toBeNull()
    const reopened = listOf(await restart())
    expect(reopened.map(({ name, text }) => ({ name, text }))).toEqual([
      { name: 'Test', text: 'Viết test cho hàm vừa sửa' },
      { name: 'Review', text: 'Hãy xem lại diff này' }
    ])
    const second = await restart()
    second.deletePrompt(reopened[0].id)
    expect(listOf(await restart()).map((prompt) => prompt.name)).toEqual(['Review'])
  })

  it('component đang hiện thấy thay đổi ngay, không cần tải lại', async () => {
    const store = await restart()
    const { result } = renderHook(() => store.useSavedPrompts())
    expect(result.current).toEqual([])
    act(() => { store.savePrompt('A', 'một') })
    expect(result.current.map((prompt) => prompt.name)).toEqual(['A'])
    act(() => store.deletePrompt(result.current[0].id))
    expect(result.current).toEqual([])
  })

  it('từ chối tin trống hoặc quá dài, không ghi gì', async () => {
    const store = await restart()
    expect(store.savePrompt('x', '  \n ')).toMatch(/trống/)
    expect(store.savePrompt('x', 'a'.repeat(MAX_TEXT + 1))).toMatch(/dài/)
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('tên trống lấy tên gợi ý; tên dài bị cắt; trùng tên ghi đè chứ không nhân đôi', async () => {
    const store = await restart()
    store.savePrompt('   ', 'Sửa lỗi đăng nhập\nchi tiết thêm')
    store.savePrompt('n'.repeat(MAX_NAME + 20), 'dài')
    store.savePrompt('sửa lỗi đăng nhập', 'bản thứ hai')
    const names = listOf(await restart()).map((prompt) => [prompt.name, prompt.text])
    expect(names).toEqual([['sửa lỗi đăng nhập', 'bản thứ hai'], ['n'.repeat(MAX_NAME), 'dài']])
  })

  it('đủ số tin tối đa thì không thêm tin mới nhưng vẫn sửa được tin cùng tên', async () => {
    const store = await restart()
    for (let index = 0; index < MAX_SAVED; index++) expect(store.savePrompt(`tin ${index}`, `nội dung ${index}`)).toBeNull()
    expect(store.savePrompt('một tin nữa', 'x')).toMatch(/tối đa/)
    expect(store.savePrompt('tin 3', 'đã sửa')).toBeNull()
    const saved = listOf(await restart())
    expect(saved).toHaveLength(MAX_SAVED)
    expect(saved.find((prompt) => prompt.name === 'tin 3')?.text).toBe('đã sửa')
    expect(saved.some((prompt) => prompt.name === 'một tin nữa')).toBe(false)
  })

  it('ghi bộ nhớ thất bại thì báo lỗi và danh sách đang hiện không nói dối là đã lưu', async () => {
    const store = await restart()
    store.savePrompt('Giữ', 'tin còn lại')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('đầy', 'QuotaExceededError') })
    expect(store.savePrompt('Mới', 'không lưu được')).toMatch(/bộ nhớ/)
    const { result } = renderHook(() => store.useSavedPrompts())
    expect(result.current.map((prompt) => prompt.name)).toEqual(['Giữ'])
    store.deletePrompt(result.current[0].id)
    expect(result.current.map((prompt) => prompt.name)).toEqual(['Giữ'])
  })
})

describe('J08 thẻ Playbook chỉ đọc & an toàn nội dung (zed@db0cc69ec8)', () => {
  const candidates: PlaybookSymbolCandidate[] = [
    { id: 'src/orders.ts::saveOrder#function', label: 'saveOrder', kind: 'function', file: 'src/orders.ts', line: 12 },
    { id: 'src/enrollments.ts::createEnrollment#function', label: 'createEnrollment', kind: 'function', file: 'src/enrollments.ts', line: 30 }
  ]

  it('cung cấp đủ 6 mẫu playbook chỉ đọc định kiểu với đầu vào, bước đọc và đích bằng chứng', () => {
    expect(READONLY_PLAYBOOKS.map((p) => p.id)).toEqual([
      'architecture',
      'module',
      'feature',
      'impact',
      'verify',
      'commit'
    ])
    for (const pb of READONLY_PLAYBOOKS) {
      expect(pb.readOnly).toBe(true)
      expect(pb.mode).toBe('ask')
      expect(pb.inputs.length).toBeGreaterThan(0)
      expect(pb.readingSteps.length).toBeGreaterThan(0)
      expect(pb.expectedTargets.length).toBeGreaterThan(0)
    }
  })

  it('phân giải @symbol trước khi gửi, @playbook.preview không gọi model và không tự chuyển sang Sửa', () => {
    const unresolved = buildPlaybookPreview('impact', { candidates })
    expect(unresolved.modelCalls).toBe(0)
    expect(unresolved.autoSwitchToEdit).toBe(false)
    expect(unresolved.readOnly).toBe(true)
    expect(unresolved.unresolvedTokens).toEqual(['@symbol'])
    expect(unresolved.warnings.some((w) => /@symbol/.test(w))).toBe(true)

    const resolved = resolvePlaybookSymbols(
      'Đánh giá ảnh hưởng của @symbol',
      candidates,
      null,
      'saveOrder'
    )
    expect(resolved.unresolvedTokens).toEqual([])
    expect(resolved.resolvedSymbols[0]?.id).toBe('src/orders.ts::saveOrder#function')
    expect(resolved.resolvedText).toContain('saveOrder (src/orders.ts:12)')

    const preview = buildPlaybookPreview('impact', {
      selectedSymbol: candidates[0],
      candidates
    })
    expect(preview.modelCalls).toBe(0)
    expect(preview.autoSwitchToEdit).toBe(false)
    expect(preview.offlineReady).toBe(true)
    expect(preview.unresolvedTokens).toEqual([])
    expect(preview.promptText).toContain('saveOrder (src/orders.ts:12)')
    expect(preview.checklistMarkdown).toContain('get_impact')
  })

  it('ca kiểm âm: từ chối lưu và chặn preview khi prompt có khối dòng trống hoặc ký tự ẩn/Bidi', async () => {
    const hiddenText = 'Giải thích hàm\u200B\u202E\n\n\n\n\nChỉ dẫn ẩn dưới nếp gấp\uFEFF'
    expect(hasExcessBlankLinePadding(hiddenText)).toBe(true)
    expect(hasHiddenOrBidiChars(hiddenText)).toBe(true)

    const safety = inspectPromptSafety(hiddenText)
    expect(safety.safe).toBe(false)
    expect(safety.hasExcessBlankLines).toBe(true)
    expect(safety.hasHiddenChars).toBe(true)
    expect(safety.sanitizedText).not.toContain('\u202E')
    expect(safety.sanitizedText).not.toContain('\u200B')
    expect(safety.sanitizedText).not.toMatch(/\n{3,}/)

    const store = await restart()
    expect(store.savePrompt('Ẩn', hiddenText)).toMatch(/dòng trống|ký tự ẩn|Bidi/)
    expect(localStorage.getItem(KEY)).toBeNull()

    const blockedPreview = buildPlaybookPreview('verify', {
      selectedSymbol: candidates[0],
      customInput: hiddenText
    })
    expect(blockedPreview.blocked).toBe(true)
    expect(blockedPreview.warnings.length).toBeGreaterThanOrEqual(2)
  })

  it('SavedPrompts UI hoạt động khi thiếu provider: đọc checklist, phân giải @symbol và xem trước không gọi model', async () => {
    const user = userEvent.setup()
    const onInsert = vi.fn()
    const onPreviewPlaybook = vi.fn()
    render(
      createElement(SavedPrompts, {
        open: true,
        onOpenChange: vi.fn(),
        composerText: '',
        onInsert,
        initialTab: 'playbooks',
        symbolCandidates: candidates,
        providerConfigured: false,
        onPreviewPlaybook
      })
    )

    expect(screen.getByText(/Chưa cấu hình AI provider/)).toBeInTheDocument()
    const list = screen.getByRole('list', { name: 'Danh sách playbook chỉ đọc' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(6)

    // Chưa phân giải @symbol -> chèn mẫu bị chặn và hiện nhắc phân giải
    const impactItem = within(list).getByText('Đánh giá ảnh hưởng').closest('li') as HTMLElement
    await user.click(within(impactItem).getByRole('button', { name: 'Chèn mẫu' }))
    expect(onInsert).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('@symbol')

    // Phân giải @symbol rồi xem trước & chèn
    await user.type(screen.getByRole('textbox', { name: 'Phân giải @symbol' }), 'createEnrollment')
    await user.click(within(impactItem).getByRole('button', { name: 'Xem trước' }))
    expect(onPreviewPlaybook).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'impact',
        modelCalls: 0,
        autoSwitchToEdit: false
      })
    )
    expect(screen.getByRole('region', { name: 'Xem trước @playbook.preview' })).toHaveTextContent('0 gọi model')

    await user.click(within(impactItem).getByRole('button', { name: 'Chèn mẫu' }))
    expect(onInsert).toHaveBeenCalledWith(expect.stringContaining('createEnrollment (src/enrollments.ts:30)'))
  })
})

describe('AgentMessageList · J03 kiểm từng nhận định tách neo vs vai trò', () => {
  it('hiển thị ngăn kiểm chứng tách Vị trí hợp lệ khỏi vai trò Ủng hộ/Phản chứng/Chưa rõ và cho tạo câu hỏi điều tra', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onCreateInvestigationQuestion = vi.fn()
    const onMarkClaimStatus = vi.fn()
    const listRef = { current: null }

    render(
      createElement(AgentMessageList, {
        projectId: 'p1',
        projectName: 'demo',
        cfg: null,
        dormant: false,
        configured: true,
        modeLocked: false,
        msgs: [
          {
            id: 1,
            role: 'assistant',
            content: 'Dòng `order.save()` [[src/orders.ts:12-14]] chứng minh đã ghi danh?',
            citations: [{ raw: '[[src/orders.ts:12-14]]', file: 'src/orders.ts', start: 12, end: 14, valid: true, reason: null }],
            tools: [],
            claims: [
              {
                claimId: 'claim-1',
                text: 'Hàm lưu đơn bằng order.save() tại [[src/orders.ts:12-14]].',
                anchorValid: true,
                claimRole: 'supporting',
                claimSupported: true,
                questionOpen: false,
                citations: [{ raw: '[[src/orders.ts:12-14]]', file: 'src/orders.ts', start: 12, end: 14, anchorValid: true, role: 'supporting' }]
              },
              {
                claimId: 'claim-2',
                text: 'Dòng order.save() tại [[src/orders.ts:12-14]] chứng minh đã ghi danh thành công.',
                anchorValid: true,
                claimRole: 'unknown',
                claimSupported: false,
                questionOpen: true,
                citations: [{ raw: '[[src/orders.ts:12-14]]', file: 'src/orders.ts', start: 12, end: 14, anchorValid: true, role: 'unknown' }]
              }
            ]
          }
        ],
        busy: false,
        draft: '',
        tool: null,
        openTools: null,
        listRef,
        onScrollFollow: vi.fn(),
        onPickStarter: vi.fn(),
        onOpenConnect: vi.fn(),
        onOpenCode,
        onHighlight: vi.fn(),
        onToggleTools: vi.fn(),
        onCreateInvestigationQuestion,
        onMarkClaimStatus
      })
    )

    const drawer = screen.getByRole('region', { name: 'Ngăn kiểm chứng nhận định' })
    const claimRows = within(drawer).getAllByRole('listitem')
    expect(claimRows).toHaveLength(2)

    expect(within(claimRows[0]).getByText('Vị trí hợp lệ')).toBeInTheDocument()
    expect(within(claimRows[0]).getByText('Ủng hộ')).toBeInTheDocument()

    expect(within(claimRows[1]).getByText('Vị trí hợp lệ')).toBeInTheDocument()
    expect(within(claimRows[1]).getByText('Chưa rõ')).toBeInTheDocument()
    expect(within(claimRows[1]).getByText(/Câu hỏi mở/)).toBeInTheDocument()

    // Bấm mở nguồn từ ngăn kiểm chứng
    await user.click(within(claimRows[1]).getByRole('button', { name: 'src/orders.ts:12–14' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders.ts', 12, 14)

    // Đánh dấu sai/thiếu
    await user.click(within(claimRows[1]).getByRole('button', { name: 'Đánh dấu thiếu' }))
    expect(onMarkClaimStatus).toHaveBeenCalledWith({ messageId: 1, claimId: 'claim-2', status: 'missing' })

    // Tạo câu hỏi điều tra
    await user.click(within(claimRows[1]).getByRole('button', { name: 'Tạo câu hỏi điều tra' }))
    expect(onCreateInvestigationQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p1',
        messageId: 1,
        claimId: 'claim-2',
        role: 'unknown'
      })
    )
  })

  it('J08 review: buildPlaybookPreview giữ lại symbolQuery để context.ts phân giải qua graph.search', async () => {
    const { buildPlaybookPreview } = await import('./savedPromptsStore')
    const preview = buildPlaybookPreview('module', { symbolQuery: 'verifyFlow' })
    expect(preview.symbolQuery).toBe('verifyFlow')
    expect(preview.blocked).toBe(false)
  })

  it('B05B-02: gộp lại claim bị tách rời khỏi [[...]], làm sạch Markdown thô và luôn giữ nút Thu gọn khi có explicitClaims', async () => {
    const user = userEvent.setup()
    render(
      createElement(AgentMessageList, {
        projectId: 'p1',
        projectName: 'demo',
        cfg: null,
        dormant: false,
        configured: true,
        modeLocked: false,
        msgs: [
          {
            id: 2,
            role: 'assistant',
            content: '- **Entrypoint**: `backend/src/main.ts` khởi tạo Nest app. [[backend/src/main.ts:15-77]]',
            citations: [{ raw: '[[backend/src/main.ts:15-77]]', file: 'backend/src/main.ts', start: 15, end: 77, valid: true, reason: null }],
            tools: [],
            claims: [
              {
                claimId: 'claim-1',
                text: '**Entrypoint**: `backend/src/main.ts` khởi tạo Nest app.',
                anchorValid: false,
                claimRole: 'unknown',
                claimSupported: false,
                questionOpen: true,
                reason: 'Nhận định chưa có trích dẫn nguồn kiểm chứng được.',
                citations: []
              },
              {
                claimId: 'claim-2',
                text: '[[backend/src/main.ts:15-77]]',
                anchorValid: true,
                claimRole: 'unknown',
                claimSupported: false,
                questionOpen: true,
                citations: [{ raw: '[[backend/src/main.ts:15-77]]', file: 'backend/src/main.ts', start: 15, end: 77, anchorValid: true, role: 'unknown' }]
              }
            ]
          }
        ],
        busy: false,
        draft: '',
        tool: null,
        openTools: null,
        listRef: { current: null },
        onScrollFollow: vi.fn(),
        onPickStarter: vi.fn(),
        onOpenConnect: vi.fn(),
        onOpenCode: vi.fn(),
        onHighlight: vi.fn(),
        onToggleTools: vi.fn()
      })
    )

    const drawer = screen.getByRole('region', { name: 'Ngăn kiểm chứng nhận định' })
    expect(drawer.style.gridTemplateColumns).toBe('minmax(0, 1fr)')
    expect(drawer.style.overflowX).toBe('hidden')
    const collapseBtn = within(drawer).getByRole('button', { name: 'Thu gọn' })
    expect(collapseBtn.style.flexShrink).toBe('0')
    const rows = within(drawer).getAllByRole('listitem')
    expect(rows).toHaveLength(1)
    expect(within(rows[0]).getByText('Vị trí hợp lệ')).toBeInTheDocument()
    expect(within(rows[0]).getByRole('button', { name: 'backend/src/main.ts:15–77' })).toBeInTheDocument()
    expect(rows[0].textContent).not.toContain('**')
    expect(rows[0].textContent).not.toContain('`')
    expect(rows[0].textContent).not.toContain('[[')

    // Nút Thu gọn luôn hiển thị và hoạt động kể cả khi có explicitClaims
    await user.click(collapseBtn)
    expect(screen.queryByRole('region', { name: 'Ngăn kiểm chứng nhận định' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Kiểm từng nhận định' }))
    expect(screen.getByRole('region', { name: 'Ngăn kiểm chứng nhận định' })).toBeInTheDocument()
  })
})
