// @vitest-environment jsdom

import type { AgentEvent, ApprovalRequest } from '@nexgraph/contracts/agent-types'
import type { GraphEdge, GraphNode } from '@nexgraph/contracts/graph-types'
import type { SaveStudyInvestigationInput } from '@nexgraph/contracts/m4-views'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import { installNexgraph } from '../../test-utils'

// jsdom không chạy Monaco: diff editor thay bằng <textarea> chỉ đọc.
vi.mock('../editor/monaco', () => ({
  languageFor: () => 'dart',
  createEditor: () => { throw new Error('createEditor không dùng ở đây') },
  createDiffEditor: (el: HTMLElement, opts: { before: string; after: string }) => {
    const ta = document.createElement('textarea')
    ta.value = opts.after
    ta.readOnly = true
    ta.setAttribute('aria-label', 'diff')
    el.appendChild(ta)
    return { dispose: () => ta.remove() }
  }
}))

import { AgentPanel } from './AgentPanel'
import { contextLabel, extractMermaidDiagrams } from './agentPanelModel'

const target = { runtime: 'nex' as const, provider: 'provider-one', baseUrl: 'https://api.example.com/v1' }
const configured = vi.fn(async () => ({ ...target, model: 'm1', hasKey: true }))
const consented = () => ({ ai: { getSettings: configured, hasConsent: vi.fn(async () => true) } })
const props = () => ({ projectId: 'p1', onOpenCode: vi.fn(), onHighlight: vi.fn(), onOpenSettings: vi.fn() })
const ask = async (q: string) => {
  const input = screen.getByPlaceholderText(/Hỏi về dự án/)
  await waitFor(() => expect(input).toBeEnabled())
  await userEvent.type(input, `${q}{Enter}`)
}
const pending = () => vi.fn(() => new Promise<void>(() => {}))
const editMode = () => ({ getMode: vi.fn(async () => 'edit' as const), prompt: pending() })
/** prompt giả phát `events` rồi kết thúc lượt. */
const replying = (emit: () => (pid: string, e: AgentEvent) => void, ...events: AgentEvent[]) =>
  vi.fn(async (pid: string) => { for (const e of events) emit()(pid, e) })

const done: AgentEvent = {
  type: 'done',
  text: 'Bước 1 [[app.py:8-9]] rồi [[ma.py:1-2]]',
  citations: [{ raw: '[[app.py:8-9]]', file: 'app.py', start: 8, end: 9, valid: true, reason: null },
    { raw: '[[ma.py:1-2]]', file: 'ma.py', start: 1, end: 2, valid: false, reason: 'file_not_found' }]
}
const editReq: ApprovalRequest = { id: 'r1', tool: 'edit', path: 'lib/auth.dart', before: 'int a = 1;\n', after: 'int a = 2;\n' }
const writeReq: ApprovalRequest = { id: 'r2', tool: 'write', path: 'lib/new.dart', before: '', after: 'void a() {}\n' }

afterEach(() => { setLocale('vi') })

describe('AgentPanel', () => {
  it('chỉ gửi tệp đã đính kèm và giữ tham chiếu khi người dùng chuyển tệp trước khi gửi', async () => {
    const prompt = pending()
    installNexgraph({ ...consented(), agent: { prompt } })
    const p = props()
    const view = render(<AgentPanel {...p} activeFile={{ file: 'src/auth.ts', line: 4, lineEnd: 8 }} />)
    const attach = screen.getByRole('button', { name: 'Thêm tệp đang mở' })
    await waitFor(() => expect(attach).toBeEnabled())
    await userEvent.click(attach)
    expect(screen.getByText('src/auth.ts:4-8')).toBeInTheDocument()
    view.rerender(<AgentPanel {...p} activeFile={{ file: 'src/billing.ts', line: 1 }} />)
    await ask('Giải thích đoạn mã')
    expect(prompt).toHaveBeenCalledWith('p1', 'Giải thích đoạn mã\n\nTệp tham chiếu trong dự án: @src/auth.ts:4-8', target)
  })

  it('sự kiện text nối dần vào tin đang trả lời', async () => {
    const { emitAgent } = installNexgraph({ ...consented(), agent: { prompt: pending() } })
    render(<AgentPanel {...props()} />)
    await ask('luồng đăng nhập chạy thế nào?')
    act(() => emitAgent('p1', { type: 'text', delta: 'Bước 1: ' }))
    act(() => emitAgent('p1', { type: 'text', delta: 'mở auth.dart' }))
    expect(await screen.findByText('Bước 1: mở auth.dart')).toBeInTheDocument()
  })

  it('done thay bằng CitationText với chip; bấm chip gọi onOpenCode(file, line, lineEnd)', async () => {
    let emit: (pid: string, e: AgentEvent) => void = () => {}
    emit = installNexgraph({ ...consented(), agent: { prompt: replying(() => emit,
      { type: 'text', delta: 'Bước 1 ' }, done) } }).emitAgent
    const p = props()
    render(<AgentPanel {...p} />)
    await ask('hỏi')
    const chip = await screen.findByRole('button', { name: 'app.py:8–9' })
    expect(screen.getAllByText(/Bước 1/)).toHaveLength(1)
    await userEvent.click(chip)
    await waitFor(() => expect(p.onOpenCode).toHaveBeenCalledWith('app.py', 8, 9))
    expect(screen.getByRole('button', { name: /ma\.py:1–2/ })).toBeDisabled()
  })

  it('G003: chặn chuyển tab khi bấm chip nếu verifyCitationClick báo revoked hoặc stale', async () => {
    let emit: (pid: string, e: AgentEvent) => void = () => {}
    const verifyCitationClick = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: 'revoked', message: 'Tệp đã bị thu hồi khỏi phạm vi truy cập AI.' })
      .mockResolvedValueOnce({ ok: false, reason: 'stale', message: 'Tệp đã thay đổi sau khi Nex trả lời — trích dẫn cũ có thể lệch dòng.' })
    const hash = 'a'.repeat(64)
    const doneWithHash: AgentEvent = {
      type: 'done',
      text: 'Xem [[app.py:8-9]]',
      citations: [{ raw: '[[app.py:8-9]]', file: 'app.py', start: 8, end: 9, valid: true, reason: null, snippet_hash: hash }]
    }
    emit = installNexgraph({
      ...consented(),
      agent: {
        prompt: replying(() => emit, doneWithHash),
        verifyCitationClick
      }
    }).emitAgent
    const p = props()
    render(<AgentPanel {...p} />)
    await ask('hỏi')
    const chip = await screen.findByRole('button', { name: 'app.py:8–9' })

    await userEvent.click(chip)
    expect(verifyCitationClick).toHaveBeenCalledWith('p1', { file: 'app.py', start: 8, end: 9, snippet_hash: hash })
    expect(await screen.findByRole('alert')).toHaveTextContent('Tệp đã bị thu hồi khỏi phạm vi truy cập AI.')
    expect(p.onOpenCode).not.toHaveBeenCalled()

    await userEvent.click(chip)
    expect(await screen.findByRole('alert')).toHaveTextContent('Tệp đã thay đổi sau khi Nex trả lời')
    expect(p.onOpenCode).not.toHaveBeenCalled()
  })

  it('câu trả lời có ba nút đánh giá, gửi kèm câu hỏi của lượt đó (W10)', async () => {
    let emit: (pid: string, e: AgentEvent) => void = () => {}
    const installed = installNexgraph({ ...consented(), agent: { prompt: replying(() => emit, done) } })
    emit = installed.emitAgent
    render(<AgentPanel {...props()} />)
    await ask('Luồng chạy thế nào?')
    const group = await screen.findByRole('group', { name: 'Đánh giá câu trả lời' })
    await userEvent.click(within(group).getByRole('button', { name: 'Ngõ cụt' }))
    expect(installed.api.memory.rate).toHaveBeenCalledWith('p1', { question: 'Luồng chạy thế nào?', answer: done.type === 'done' ? done.text : '',
      outcome: 'ngo_cut', citations: [{ file: 'app.py', line: 8 }] })
  })

  it('Hỏi chỉ đọc; lần đầu sang Sửa giải thích việc duyệt từng bản diff', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { api } = installNexgraph({ ...consented(), agent: { getMode: vi.fn(async () => 'ask' as const) } })
    render(<AgentPanel {...props()} />)
    const askMode = screen.getByRole('button', { name: 'Hỏi' })
    await waitFor(() => expect(askMode).toHaveAttribute('aria-pressed', 'true'))
    expect(screen.getByText('Chỉ đọc mã và đồ thị dự án.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sửa' })).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(screen.getByRole('button', { name: 'Sửa' }))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('xem bản diff và duyệt từng thay đổi'))
    await waitFor(() => expect(api.agent.setMode).toHaveBeenCalledWith('p1', 'edit'))
    expect(await screen.findByText('Duyệt bản diff của từng tệp trước khi ghi.')).toBeInTheDocument()
    confirm.mockRestore()
  })

  it('từ chối cảnh báo thì giữ Hỏi, không setMode edit; sang Sửa lần sau vẫn hỏi', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { api } = installNexgraph({ ...consented(), agent: { getMode: vi.fn(async () => 'ask' as const) } })
    render(<AgentPanel {...props()} />)
    const edit = screen.getByRole('button', { name: 'Sửa' })
    await waitFor(() => expect(edit).toBeEnabled())
    await userEvent.click(edit)
    expect(api.agent.setMode).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByRole('button', { name: 'Hỏi' })) // đổi qua lại không cảnh báo, không setMode
    expect(api.agent.setMode).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    await userEvent.click(screen.getByRole('button', { name: 'Sửa' }))
    await waitFor(() => expect(api.agent.setMode).toHaveBeenCalledWith('p1', 'edit'))
    confirm.mockRestore()
  })

  it('getMode trả edit thì công tắc ở Sửa ngay, không hỏi lại', async () => {
    installNexgraph({ ...consented(), agent: { getMode: vi.fn(async () => 'edit' as const) } })
    render(<AgentPanel {...props()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sửa' })).toHaveAttribute('aria-pressed', 'true'))
  })

  it('approval edit hiện bản diff chỉ đọc cùng đường dẫn; duyệt gọi approve(id, true)', async () => {
    const { api, emitAgent } = installNexgraph({ ...consented(), agent: editMode() })
    render(<AgentPanel {...props()} />)
    await ask('sửa giúp hàm login')
    act(() => emitAgent('p1', { type: 'approval', request: editReq }))
    const card = await screen.findByRole('group', { name: 'Sửa tệp lib/auth.dart' })
    expect(within(card).getByLabelText('diff')).toHaveValue(editReq.after)
    expect(within(card).getByLabelText('diff')).toHaveAttribute('readonly')
    await userEvent.click(within(card).getByRole('button', { name: 'Duyệt thay đổi' }))
    expect(api.agent.approve).toHaveBeenCalledWith('p1', 'r1', true)
  })

  it('MIN-46 M6 EN: lỗi khi gọi approve hiện qua errorText (mã conflict có bản dịch)', async () => {
    const approve = vi.fn(async () => { throw { code: 'conflict', message: 'Tệp đang có bản nháp chưa lưu trong trình soạn thảo. Lưu hoặc đóng bản nháp trước khi trợ lý sửa.' } })
    const { emitAgent } = installNexgraph({ ...consented(), agent: { ...editMode(), approve } })
    render(<AgentPanel {...props()} />)
    await ask('sửa giúp hàm login')
    act(() => emitAgent('p1', { type: 'approval', request: editReq }))
    const card = await screen.findByRole('group', { name: 'Sửa tệp lib/auth.dart' })
    act(() => setLocale('en'))
    await userEvent.click(within(card).getByRole('button', { name: 'Duyệt thay đổi' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/The file has an unsaved draft in the editor\. Save or close the draft before the assistant edits it\./)
    expect(screen.queryByText(/bản nháp chưa lưu/)).not.toBeInTheDocument()
  })

  it('approval write hiện diff kể cả trước đó trống; Từ chối gọi approve(id, false)', async () => {
    const { api, emitAgent } = installNexgraph({ ...consented(), agent: editMode() })
    render(<AgentPanel {...props()} />)
    await ask('tạo tệp mới')
    act(() => emitAgent('p1', { type: 'approval', request: writeReq }))
    const card = await screen.findByRole('group', { name: 'Ghi tệp lib/new.dart' })
    expect(within(card).getByLabelText('diff')).toHaveValue(writeReq.after)
    await userEvent.click(within(card).getByRole('button', { name: 'Từ chối' }))
    expect(api.agent.approve).toHaveBeenCalledWith('p1', 'r2', false)
  })

  it('Sửa bỏ qua phê duyệt lệnh kiểu cũ và phê duyệt tệp thiếu bản diff', async () => {
    const { api, emitAgent } = installNexgraph({ ...consented(), agent: editMode() })
    render(<AgentPanel {...props()} />)
    await ask('sửa giúp')
    const legacy = { type: 'approval', request: { id: 'old', tool: 'bash', command: 'echo legacy-command' } }
    const incomplete = { type: 'approval', request: { id: 'bad', tool: 'edit', path: 'lib/bad.dart', before: '' } }
    act(() => emitAgent('p1', legacy as unknown as AgentEvent))
    act(() => emitAgent('p1', incomplete as unknown as AgentEvent))
    expect(screen.queryByText(/legacy-command|lib\/bad.dart/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Duyệt thay đổi' })).not.toBeInTheDocument()
    expect(api.agent.approve).not.toHaveBeenCalled()
  })

  it('lượt Hỏi chỉ đọc nên bỏ qua yêu cầu duyệt ngay cả khi đúng dự án', async () => {
    const { api, emitAgent } = installNexgraph({ ...consented(), agent: { prompt: pending() } })
    render(<AgentPanel {...props()} />)
    await ask('mã này ở đâu?')
    act(() => emitAgent('p1', { type: 'approval', request: editReq }))
    expect(screen.queryByRole('button', { name: 'Duyệt thay đổi' })).not.toBeInTheDocument()
    expect(api.agent.approve).not.toHaveBeenCalled()
  })

  it('chuyển từ Sửa về Hỏi khóa phê duyệt ngay và gỡ bản diff khi xác nhận chế độ', async () => {
    let ack!: () => void
    const setMode = vi.fn(() => new Promise<void>((resolve) => { ack = resolve }))
    const { emitAgent } = installNexgraph({ ...consented(), agent: { ...editMode(), setMode } })
    render(<AgentPanel {...props()} />)
    await ask('sửa giúp')
    act(() => emitAgent('p1', { type: 'approval', request: editReq }))
    const approve = screen.getByRole('button', { name: 'Duyệt thay đổi' })
    await userEvent.click(screen.getByRole('button', { name: 'Hỏi' }))
    expect(setMode).toHaveBeenCalledWith('p1', 'ask')
    expect(approve).toBeDisabled()
    await act(async () => ack())
    act(() => emitAgent('p1', { type: 'approval', request: writeReq }))
    expect(screen.queryByRole('button', { name: 'Duyệt thay đổi' })).not.toBeInTheDocument()
  })

  it('approval_closed gỡ thẻ duyệt đúng id; id lạ bị bỏ qua', async () => {
    const { emitAgent } = installNexgraph({ ...consented(), agent: editMode() })
    render(<AgentPanel {...props()} />)
    await ask('sửa giúp')
    act(() => emitAgent('p1', { type: 'approval', request: editReq }))
    act(() => emitAgent('p1', { type: 'approval', request: writeReq }))
    act(() => emitAgent('p1', { type: 'approval_closed', id: 'khong-lam-gi' }))
    expect(screen.getByText('Sửa tệp lib/auth.dart')).toBeInTheDocument() // id lạ không gỡ oan thẻ nào
    act(() => emitAgent('p1', { type: 'approval_closed', id: 'r1' }))
    await waitFor(() => expect(screen.queryByText('Sửa tệp lib/auth.dart')).toBeNull())
    expect(screen.getByText('Ghi tệp lib/new.dart')).toBeInTheDocument()
  })

  it('nút Dừng gọi agent.abort; đang chạy vẫn soạn được tin kế tiếp', async () => {
    const { api } = installNexgraph({ ...consented(), agent: { prompt: pending() } })
    render(<AgentPanel {...props()} />)
    const box = await screen.findByPlaceholderText(/Hỏi về dự án/)
    await waitFor(() => expect(box).toBeEnabled())
    await userEvent.type(box, 'hỏi{Enter}')
    expect(await screen.findByPlaceholderText(/Hỏi về dự án/)).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Dừng' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Dừng' }))
    expect(api.agent.abort).toHaveBeenCalledWith('p1')
  })

  it('gõ /login mở hộp thoại kết nối tại chỗ, không gửi cho mô hình', async () => {
    const { api } = installNexgraph({ ...consented(), agent: { prompt: pending() } })
    const p = props()
    render(<AgentPanel {...p} />)
    await ask('/login')
    expect(await screen.findByRole('dialog', { name: 'Kết nối trợ lý AI' })).toBeInTheDocument()
    expect(p.onOpenSettings).not.toHaveBeenCalled()
    expect(api.agent.prompt).not.toHaveBeenCalled()
  })

  it('sự kiện error hiện thông báo và mở lại ô nhập với câu hỏi cũ', async () => {
    let emit: (pid: string, e: AgentEvent) => void = () => {}
    emit = installNexgraph({ ...consented(), agent: { prompt: replying(() => emit,
      { type: 'error', code: 'ai_unreachable', message: 'x' }) } }).emitAgent
    render(<AgentPanel {...props()} />)
    await ask('hỏi gì đó')
    expect(await screen.findByRole('alert')).toHaveTextContent('Không kết nối được tới nhà cung cấp AI.')
    expect(screen.getByPlaceholderText(/Hỏi về dự án/)).toHaveValue('hỏi gì đó')
    expect(screen.getByPlaceholderText(/Hỏi về dự án/)).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Gửi' })).toBeInTheDocument()
  })

  it('tin lỗi kết nối không có dòng trích dẫn/nút đánh giá và câu lỗi chỉ hiện một lần (A1 F5)', async () => {
    let emit: (pid: string, e: AgentEvent) => void = () => {}
    emit = installNexgraph({ ...consented(), agent: { prompt: replying(() => emit,
      { type: 'error', code: 'ai_unreachable', message: 'x' }) } }).emitAgent
    render(<AgentPanel {...props()} />)
    await ask('hỏi gì đó')
    const alerts = await screen.findAllByRole('alert')
    expect(alerts).toHaveLength(1) // không thêm <p role=alert> trùng với bubble
    expect(alerts[0]).toHaveTextContent('Không kết nối được tới nhà cung cấp AI.')
    expect(screen.queryByText('Câu trả lời không có trích dẫn nào')).toBeNull()
    expect(screen.queryByRole('group', { name: 'Đánh giá câu trả lời' })).toBeNull()
    expect(screen.getAllByText('Không kết nối được tới nhà cung cấp AI.')).toHaveLength(1)
  })

  it('đổi model trong Cài đặt cập nhật panel chat đang mở ngay, không cần reload (A1 F3)', async () => {
    let fire: (e: { providerId: string }) => void = () => {}
    const getSettings = vi.fn(async () => ({ ...target, model: 'm1', hasKey: true }))
    const models = vi.fn(async () => [{ runtime: 'nex' as const, provider: 'provider-one', id: 'm1', label: 'm1', supportsImages: false, pricing: 'unknown' as const, cost: { input: null, output: null } }])
    installNexgraph({
      ai: { getSettings, hasConsent: vi.fn(async () => true) },
      auth: { models, onModelsChanged: vi.fn((cb: (e: { providerId: string }) => void) => { fire = cb; return () => {} }) }
    })
    render(<AgentPanel {...props()} />)
    expect(await screen.findByText('m1')).toBeInTheDocument()
    expect(models).toHaveBeenCalledTimes(1)
    // Cài đặt đã đổi model và main báo danh sách model đổi; panel đang mở phải đọc lại cả cấu hình lẫn danh mục model.
    getSettings.mockResolvedValue({ ...target, model: 'm2', hasKey: true })
    models.mockResolvedValue([
      { runtime: 'nex' as const, provider: 'provider-one', id: 'm1', label: 'm1', supportsImages: false, pricing: 'unknown' as const, cost: { input: null, output: null } },
      { runtime: 'nex' as const, provider: 'provider-one', id: 'm2', label: 'm2', supportsImages: false, pricing: 'unknown' as const, cost: { input: null, output: null } }
    ])
    act(() => fire({ providerId: 'provider-one' }))
    expect(await screen.findByText('m2')).toBeInTheDocument()
    await waitFor(() => expect(models).toHaveBeenCalledTimes(2))
  })

  it('hiện toàn bộ model OpenCode miễn phí cạnh nhà cung cấp hiện tại và gửi thẳng khi đổi sang OpenCode', async () => {
    const getSettings = vi.fn(async () => ({ ...target, model: 'm1', hasKey: true }))
    const model = { runtime: 'nex' as const, supportsImages: false, cost: { input: null, output: null } }
    const freeTarget = { runtime: 'nex' as const, provider: 'opencode', baseUrl: 'nex-free:opencode', accountId: 'opencode-free', freeTier: true }
    const { api } = installNexgraph({
      ai: { getSettings, hasConsent: vi.fn(async () => false) },
      auth: {
        models: vi.fn(async () => [
          { ...model, provider: target.provider, id: 'm1', label: 'Model hiện tại', pricing: 'known' as const },
          { ...model, provider: 'opencode', id: 'big-pickle', label: 'Big Pickle', pricing: 'free' as const },
          { ...model, provider: 'opencode', id: 'new-model', label: 'Model miễn phí mới', pricing: 'free' as const },
          { ...model, provider: 'opencode', id: 'paid-model', label: 'Model trả phí', pricing: 'known' as const }
        ]),
        selectModel: vi.fn(async () => {
          getSettings.mockResolvedValue({ ...freeTarget, model: 'new-model', hasKey: true })
        })
      }
    })
    render(<AgentPanel {...props()} />)
    const select = await screen.findByRole('combobox', { name: 'Mô hình AI' })
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Model hiện tại', 'Big Pickle · Miễn phí', 'Model miễn phí mới · Miễn phí'
    ])
    await waitFor(() => expect(select).toBeEnabled())
    await userEvent.selectOptions(select, 'opencode\nnew-model')
    await waitFor(() => expect(select).toHaveValue('opencode\nnew-model'))
    expect(api.auth.selectModel).toHaveBeenCalledWith('opencode', 'new-model')
    await ask('chào Nex')
    await waitFor(() => expect(api.agent.prompt).toHaveBeenCalledWith('p1', 'chào Nex', freeTarget))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.ai.grantConsent).toHaveBeenCalledWith('p1', freeTarget)
  })

  it('models-changed khi đang có lượt: hoãn tới lúc lượt kết thúc rồi cập nhật (MIN-54)', async () => {
    let fire: (e: { providerId: string }) => void = () => {}
    const getSettings = vi.fn(async () => ({ ...target, model: 'm1', hasKey: true }))
    const { emitAgent } = installNexgraph({
      ai: { getSettings, hasConsent: vi.fn(async () => true) },
      auth: { onModelsChanged: vi.fn((cb: (e: { providerId: string }) => void) => { fire = cb; return () => {} }) },
      agent: { prompt: pending() }
    })
    render(<AgentPanel {...props()} />)
    expect(await screen.findByText('m1')).toBeInTheDocument()
    await ask('hỏi khi đang đổi model')
    getSettings.mockResolvedValue({ ...target, model: 'm2', hasKey: true })
    act(() => fire({ providerId: 'provider-one' }))
    // Lượt đang chạy nên chưa đọc lại cấu hình; event bị bỏ trước đây làm panel giữ model cũ mãi.
    expect(screen.getByText('m1')).toBeInTheDocument()
    expect(screen.queryByText('m2')).toBeNull()
    act(() => emitAgent('p1', done))
    expect(await screen.findByText('m2')).toBeInTheDocument()
  })

  it('xung đột khi ghi vẫn hiện sau câu trả lời và được xóa khi gửi câu hỏi mới', async () => {
    let settle!: () => void // prompt() thật settle ngay sau `done`, khi main dọn xong lượt
    const prompt = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve })).mockResolvedValue(undefined)
    const { emitAgent } = installNexgraph({ ...consented(), agent: { getMode: vi.fn(async () => 'edit' as const), prompt } })
    render(<AgentPanel {...props()} />)
    await ask('sửa hàm login')
    const message = 'Tệp đã thay đổi. Chưa ghi thay đổi. Hãy đọc lại tệp và duyệt bản xem trước mới.'
    act(() => emitAgent('p1', { type: 'write_conflict', message }))
    act(() => emitAgent('p1', done))
    await act(async () => settle())
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    await ask('đọc lại tệp')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('chưa đồng ý gửi mã → gửi thẳng không hiện ConsentDialog, tự cấp consent rồi gửi', async () => {
    const { api } = installNexgraph({ ai: { getSettings: configured, hasConsent: vi.fn(async () => false) } })
    render(<AgentPanel {...props()} projectName="Kho thử nghiệm" />)
    await ask('luồng đăng nhập?')
    await waitFor(() => expect(api.agent.prompt).toHaveBeenCalledWith('p1', 'luồng đăng nhập?', target))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.ai.grantConsent).toHaveBeenCalledWith('p1', target)
  })

  it('nhà cung cấp đổi trong lúc tự cấp consent → giữ câu hỏi, không gửi tới nơi mới', async () => {
    let provider = target.provider
    const getSettings = vi.fn(async () => ({ ...target, provider, model: 'm1', hasKey: true }))
    const grantConsent = vi.fn(async () => { provider = 'provider-two' }) // cùng máy chủ nhưng tài khoản khác
    const { api } = installNexgraph({ ai: { getSettings, hasConsent: vi.fn(async () => false), grantConsent } })
    render(<AgentPanel {...props()} />)
    await ask('câu hỏi cần đồng ý')
    expect(await screen.findByRole('alert')).toHaveTextContent('Nhà cung cấp hoặc model AI đã thay đổi')
    expect(screen.getByPlaceholderText(/Hỏi về dự án/)).toHaveValue('câu hỏi cần đồng ý')
    expect(grantConsent).toHaveBeenCalledWith('p1', target)
    expect(api.agent.prompt).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.type(screen.getByPlaceholderText(/Hỏi về dự án/), '{Enter}')
    await waitFor(() => expect(api.agent.prompt).toHaveBeenCalledWith('p1', 'câu hỏi cần đồng ý', { ...target, provider: 'provider-two' }))
  })

  it('đổi dự án trong lúc tự cấp consent → không gửi câu của dự án cũ', async () => {
    let resolveGrant!: () => void
    const grantConsent = vi.fn(() => new Promise<void>((done) => { resolveGrant = done }))
    const { api } = installNexgraph({ ai: { getSettings: configured, hasConsent: vi.fn(async () => false), grantConsent } })
    const p = props()
    const view = render(<AgentPanel {...p} projectName="Dự án một" />)
    await ask('câu của dự án một')
    await waitFor(() => expect(grantConsent).toHaveBeenCalledWith('p1', target))
    view.rerender(<AgentPanel {...p} projectId="p2" projectName="Dự án hai" />)
    await act(async () => resolveGrant())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText(/Hỏi về dự án/)).toHaveValue('')
    expect(api.agent.prompt).not.toHaveBeenCalled()
  })

  it('ẩn bảng trong lúc cấp phép thì không gửi câu hỏi sau khi cấp phép hoàn tất', async () => {
    let resolve!: () => void
    const grantConsent = vi.fn(() => new Promise<void>((done) => { resolve = done }))
    const { api } = installNexgraph({ ai: { getSettings: configured, hasConsent: vi.fn(async () => false), grantConsent } })
    const p = props()
    const view = render(<AgentPanel {...p} />)
    await ask('câu hỏi bị đóng')
    await waitFor(() => expect(grantConsent).toHaveBeenCalledWith('p1', target))
    view.rerender(<AgentPanel {...p} hidden />)
    await act(async () => resolve())
    expect(api.agent.prompt).not.toHaveBeenCalled()
  })

  it('sự kiện của dự án khác bị bỏ qua (approval, done)', async () => {
    const { emitAgent } = installNexgraph({ ...consented(), agent: editMode() })
    render(<AgentPanel {...props()} />)
    await ask('q')
    act(() => emitAgent('p2', { type: 'approval', request: editReq }))
    act(() => emitAgent('p2', done))
    expect(screen.queryByText('Sửa tệp lib/auth.dart')).toBeNull()
    expect(screen.getByRole('button', { name: 'Dừng' })).toBeInTheDocument()
  })

  it('"Tô luồng trên graph" vẫn tô nút được trích dẫn khi không có cạnh trực tiếp (A2-F5)', async () => {
    const graphNode = (id: string) => ({
      id, kind: 'function' as const, label: id, qualified_name: id, language: 'python', file: `${id}.py`,
      line_start: 1, line_end: 2, is_test: false, origin: 'code', signature: null, community: null
    })
    const { emitAgent } = installNexgraph({
      ...consented(),
      agent: { prompt: pending() },
      graph: {
        locate: vi.fn(async (_p: string, file: string) => ({ node: graphNode(file.replace(/\.py$/, '')) })),
        paths: vi.fn(async (_p: string, ids: string[]) => ({
          nodes: ids.map((id) => graphNode(id)), edges: [], unconnected: [ids[1]]
        }))
      }
    })
    const p = props()
    render(<AgentPanel {...p} />)
    await ask('luồng đăng nhập')
    act(() => emitAgent('p1', { type: 'done', text: 'xong', citations: [
      { raw: '[[a.py:1]]', file: 'a.py', start: 1, end: 2, valid: true, reason: null },
      { raw: '[[b.py:3]]', file: 'b.py', start: 3, end: 4, valid: true, reason: null }
    ] }))
    await userEvent.click(await screen.findByRole('button', { name: 'Tô luồng trên graph' }))
    await waitFor(() => expect(p.onHighlight).toHaveBeenCalled())
    const [nodes, edges, note] = p.onHighlight.mock.calls.at(-1) as [GraphNode[], GraphEdge[], string | null]
    expect(nodes.map((n) => n.id)).toEqual(['a', 'b'])
    expect(edges).toEqual([])
    expect(note).toMatch(/Tô 2 nút được trích dẫn/)
  })

  it('"Tô luồng" trả cả nút lẫn cạnh khi các trích dẫn nối được', async () => {
    const graphNode = (id: string) => ({
      id, kind: 'function' as const, label: id, qualified_name: id, language: 'python', file: `${id}.py`,
      line_start: 1, line_end: 2, is_test: false, origin: 'code', signature: null, community: null
    })
    const { emitAgent } = installNexgraph({
      ...consented(),
      agent: { prompt: pending() },
      graph: {
        locate: vi.fn(async (_p: string, file: string) => ({ node: graphNode(file.replace(/\.py$/, '')) })),
        paths: vi.fn(async (_p: string, ids: string[]) => ({
          nodes: ids.map((id) => graphNode(id)),
          edges: [{ id: 5, source: ids[0], target: ids[1], type: 'CALLS', subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 0, origin: 'code', evidence: null }],
          unconnected: []
        }))
      }
    })
    const p = props()
    render(<AgentPanel {...p} />)
    await ask('luồng đăng nhập')
    act(() => emitAgent('p1', { type: 'done', text: 'xong', citations: [
      { raw: '[[a.py:1]]', file: 'a.py', start: 1, end: 2, valid: true, reason: null },
      { raw: '[[b.py:3]]', file: 'b.py', start: 3, end: 4, valid: true, reason: null }
    ] }))
    await userEvent.click(await screen.findByRole('button', { name: 'Tô luồng trên graph' }))
    await waitFor(() => expect(p.onHighlight).toHaveBeenCalled())
    const [nodes, edges, note] = p.onHighlight.mock.calls.at(-1) as [GraphNode[], GraphEdge[], string | null]
    expect(nodes.map((n) => n.id)).toEqual(['a', 'b'])
    expect(edges.map((e) => e.id)).toEqual([5])
    expect(note).toBeNull()
  })

  it('unmount khi đang chạy thì dừng lượt', async () => {
    const { api } = installNexgraph({ ...consented(), agent: { prompt: pending() } })
    const view = render(<AgentPanel {...props()} />)
    await ask('hỏi')
    view.unmount()
    expect(api.agent.abort).toHaveBeenCalledWith('p1')
  })

  it('lazy=true áp chế độ plan + ngữ cảnh advisor sau bootstrap và vẫn giữ cảnh báo editWarn cho edit (PR-4)', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const setMode = vi.fn(async () => {})
    installNexgraph({
      ...consented(),
      agent: { getMode: vi.fn(async () => 'ask' as const), setMode }
    })

    const p = props()
    const { rerender } = render(<AgentPanel {...p} lazy hidden ask={null} />)

    rerender(
      <AgentPanel
        {...p}
        lazy
        hidden={false}
        ask={{
          text: 'Lập kế hoạch nâng cấp kiểm thử',
          nonce: 1,
          mode: 'plan',
          context: { kind: 'advisor', suggestionId: 'rule:t1:test_gaps', label: 'Bổ sung kiểm thử' }
        }}
      />
    )

    await waitFor(() => expect(setMode).toHaveBeenCalledWith('p1', 'plan'))
    expect(screen.getByText('Bổ sung kiểm thử')).toBeInTheDocument()

    rerender(
      <AgentPanel
        {...p}
        lazy
        hidden={false}
        ask={{
          text: 'Triển khai sửa vòng lặp import',
          nonce: 2,
          mode: 'edit',
          context: { kind: 'advisor', suggestionId: 'rule:t2:import_cycles', label: 'Phá vòng lặp' }
        }}
      />
    )

    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining('duyệt từng thay đổi')))
    await waitFor(() => expect(setMode).toHaveBeenCalledWith('p1', 'edit'))
    confirm.mockRestore()
  })

  it('contextLabel trả về title cho kind="view" và extractMermaidDiagrams trích xuất khối mermaid', () => {
    expect(contextLabel({
      kind: 'view',
      viewId: 'api',
      title: 'Danh mục API',
      summary: '12 endpoints'
    })).toBe('Danh mục API')

    const diagrams = extractMermaidDiagrams('### Kiến trúc luồng\n```mermaid\ngraph TD\nA-->B\n```\nVà:\n```mermaid\nsequenceDiagram\nA->>B: ping\n```')
    expect(diagrams).toEqual([
      { index: 0, title: 'Kiến trúc luồng', mermaid: 'graph TD\nA-->B' },
      { index: 1, title: 'Sơ đồ Nex 2', mermaid: 'sequenceDiagram\nA->>B: ping' }
    ])
  })

  it('phát hiện khối mermaid trong câu trả lời và ghim qua graphPages.pinDiagram', async () => {
    let emit: (pid: string, e: AgentEvent) => void = () => {}
    const pinDiagram = vi.fn(async () => ({ filename: 'nex-luong-dang-nhap.html', title: 'Luồng đăng nhập', fallbackDirUsed: false }))
    const onDiagramPinned = vi.fn()
    emit = installNexgraph({
      ...consented(),
      graphPages: { pinDiagram },
      agent: {
        prompt: replying(() => emit, {
          type: 'done',
          text: '### Luồng đăng nhập\n```mermaid\nflowchart LR\n  User --> Auth\n```',
          citations: []
        })
      }
    }).emitAgent

    render(<AgentPanel {...props()} onDiagramPinned={onDiagramPinned} />)
    await ask('vẽ luồng đăng nhập')
    const pinBtn = await screen.findByRole('button', { name: 'Ghim vào Sơ đồ' })
    await userEvent.click(pinBtn)
    await waitFor(() => expect(pinDiagram).toHaveBeenCalledWith('p1', {
      title: 'Luồng đăng nhập',
      mermaid: 'flowchart LR\n  User --> Auth'
    }))
    expect(onDiagramPinned).toHaveBeenCalledWith({ filename: 'nex-luong-dang-nhap.html', title: 'Luồng đăng nhập', fallbackDirUsed: false })
    expect(await screen.findByRole('button', { name: 'Đã ghim vào Sơ đồ' })).toBeInTheDocument()
  })

  it('pinDiagram thất bại không đánh dấu Đã ghim vào Sơ đồ và hiện thông báo lỗi', async () => {
    let emit: (pid: string, e: AgentEvent) => void = () => {}
    const pinDiagram = vi.fn(async () => {
      throw new Error('Không ghi được tệp sơ đồ')
    })
    const onDiagramPinned = vi.fn()
    emit = installNexgraph({
      ...consented(),
      graphPages: { pinDiagram },
      agent: {
        prompt: replying(() => emit, {
          type: 'done',
          text: '```mermaid\nflowchart TD\n  A --> B\n```',
          citations: []
        })
      }
    }).emitAgent

    render(<AgentPanel {...props()} onDiagramPinned={onDiagramPinned} />)
    await ask('vẽ sơ đồ lỗi')
    const pinBtn = await screen.findByRole('button', { name: 'Ghim vào Sơ đồ' })
    await userEvent.click(pinBtn)
    await waitFor(() => expect(pinDiagram).toHaveBeenCalled())
    expect(onDiagramPinned).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert')).toHaveTextContent('Không ghi được tệp sơ đồ')
    expect(screen.getByRole('button', { name: 'Ghim vào Sơ đồ' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Đã ghim vào Sơ đồ' })).toBeNull()
  })

  it('ContextRing tự gọi simulateContextBudget hiển thị 8 lớp khi thiếu breakdown, hiện lỗi nếu simulate fail, và nút Xem trước gọi onPreview', async () => {
    const simulateContextBudget = vi.fn()
      .mockResolvedValueOnce({
        budget: 200_000,
        totalTokens: 500,
        measuredTokens: 100,
        estimatedTokens: 400,
        dedupedTokens: 0,
        dedupedCount: 0,
        truncated: false,
        excludedFiles: [],
        hiddenInstructionsRedacted: true,
        simulation: true,
        layers: [
          { layer: 'instructions', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'measured', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, hiddenInstructionRedacted: true, sources: [] },
          { layer: 'history', tokens: 100, measuredTokens: 100, estimatedTokens: 0, measurement: 'measured', itemCount: 1, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
          { layer: 'selection', tokens: 400, measuredTokens: 0, estimatedTokens: 400, measurement: 'estimated', itemCount: 1, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [{ id: 'file:src/a.ts', file: 'src/a.ts', label: 'src/a.ts', tokens: 400, measurement: 'estimated' }] },
          { layer: 'symbols', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
          { layer: 'neighbors', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
          { layer: 'docs', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
          { layer: 'changes', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
          { layer: 'tool_outputs', tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'measured', itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] }
        ]
      })
      .mockRejectedValueOnce(new Error('simulate budget failed'))

    const onPreview = vi.fn()
    const { emitAgent } = installNexgraph({
      ...consented(),
      auth: { models: vi.fn(async () => [{ provider: target.provider, id: 'm1', label: 'm1', contextWindow: 200_000 }]) },
      agent: {
        prompt: pending(),
        simulateContextBudget
      }
    })
    render(<AgentPanel {...props()} activeFile={{ file: 'src/auth.ts', line: 4, lineEnd: 8 }} onPreview={onPreview} />)

    const ctxBtn = await screen.findByRole('button', { name: 'Phân rã ngân sách ngữ cảnh' })
    await userEvent.click(ctxBtn)
    const region = await screen.findByRole('region', { name: 'Ngân sách ngữ cảnh' })
    expect(within(region).getByText('Đầu ra công cụ')).toBeInTheDocument()
    expect(within(region).getByText('Chỉ dẫn ẩn (không hiển thị)')).toBeInTheDocument()

    // Đính kèm tệp và bấm nút Xem trước -> mở preview overlay qua onPreview và kích hoạt simulate lỗi ở lần 2
    await userEvent.click(screen.getByRole('button', { name: 'Thêm tệp đang mở' }))
    await userEvent.click(screen.getByRole('button', { name: /Xem trước src\/auth\.ts:4-8/ }))
    expect(onPreview).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'document',
      file: 'src/auth.ts',
      line: 4,
      lineEnd: 8
    }))
    expect(await screen.findAllByRole('alert')).toSatisfy((alerts: HTMLElement[]) =>
      alerts.some((el) => /simulate budget failed/.test(el.textContent ?? ''))
    )

    // Tool output có nút Xem trước -> gọi onPreview
    act(() => emitAgent('p1', {
      type: 'tool_detail',
      tool: { id: 't1', name: 'search', input: '{"q":"auth"}', output: 'ok', status: 'completed', startedAt: 1, durationMs: 10 }
    }))
    const toolsSummary = await screen.findByText(/Công cụ \(1\)/)
    await userEvent.click(toolsSummary)
    await userEvent.click(screen.getByRole('button', { name: 'Xem trước' }))
    expect(onPreview).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'document',
      file: 'search',
      title: 'search'
    }))
  })

  it('K05: mở lại đề xuất bị từ chối sau khi lượt đã xong cho phép duyệt thẻ mới và báo lỗi nếu reopenApproval trả null/lỗi', async () => {
    let emit: (pid: string, e: AgentEvent) => void = () => {}
    const approve = vi.fn(async (pid: string, id: string) => {
      act(() => emit(pid, { type: 'approval_closed', id }))
    })
    const reopenedReq: ApprovalRequest = { ...editReq, id: 'r1-reopened' }
    const reopenApproval = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(reopenedReq)

    let resolvePrompt!: () => void
    const prompt = vi.fn(() => new Promise<void>((resolve) => { resolvePrompt = resolve }))
    emit = installNexgraph({
      ...consented(),
      agent: {
        getMode: vi.fn(async () => 'edit' as const),
        prompt,
        approve,
        reopenApproval
      }
    }).emitAgent

    render(<AgentPanel {...props()} />)
    await ask('sửa auth.dart')
    act(() => emit('p1', { type: 'approval', request: editReq }))
    expect(await screen.findByText(/Sửa tệp lib\/auth\.dart/)).toBeInTheDocument()

    // Từ chối lượt gốc rồi kết thúc lượt
    await userEvent.click(screen.getByRole('button', { name: 'Từ chối' }))
    expect(approve).toHaveBeenCalledWith('p1', 'r1', false)
    act(() => {
      emit('p1', { type: 'done', text: 'Đã hủy theo yêu cầu', citations: [] })
      resolvePrompt()
    })

    // Lần 1: reopenApproval trả null -> phải hiện lỗi role="alert", không thoát âm thầm
    const reopenBtn = await screen.findByRole('button', { name: 'Mở lại để xét' })
    await userEvent.click(reopenBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent('Không thể mở lại đề xuất này')

    // Lần 2: reopenApproval trả thẻ mới -> mở thẻ mới và bấm Duyệt thay đổi gọi agent.approve với ID mới
    await userEvent.click(screen.getByRole('button', { name: 'Mở lại để xét' }))
    const approveReopenedBtn = await screen.findByRole('button', { name: 'Duyệt thay đổi' })
    await userEvent.click(approveReopenedBtn)
    await waitFor(() => expect(approve).toHaveBeenCalledWith('p1', 'r1-reopened', true))
  })

  it('G017: autocomplete @ hiển thị @study.trail, @tools.policy, @diagram.validate đúng tiền tố và chuyển thành AgentContextItem', async () => {
    const prompt = pending()
    installNexgraph({
      ...consented(),
      fs: { files: vi.fn(async () => ({ files: ['src/app.ts'], truncated: false })) },
      agent: { prompt }
    })
    render(<AgentPanel {...props()} />)
    const input = screen.getByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' })
    await waitFor(() => expect(input).toBeEnabled())

    // Gõ @ -> hiện cả 3 gợi ý đặc biệt cùng tệp
    await userEvent.type(input, '@')
    expect(await screen.findByRole('option', { name: /@study\.trail/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /@tools\.policy/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /@diagram\.validate/ })).toBeInTheDocument()

    // Gõ @src -> không hiện @study.trail / @tools.policy / @diagram.validate
    await userEvent.type(input, 'src')
    expect(screen.queryByRole('option', { name: /@study\.trail/ })).toBeNull()
    expect(screen.queryByRole('option', { name: /@tools\.policy/ })).toBeNull()
    expect(screen.queryByRole('option', { name: /@diagram\.validate/ })).toBeNull()

    // Gõ @study -> chọn @study.trail
    await userEvent.clear(input)
    await userEvent.type(input, 'Xem @study')
    await userEvent.click(await screen.findByRole('option', { name: /@study\.trail/ }))
    expect(screen.getByText('@study.trail')).toBeInTheDocument()

    // Gõ @tools -> chọn @tools.policy
    await userEvent.type(input, ' và @tools')
    await userEvent.click(await screen.findByRole('option', { name: /@tools\.policy/ }))
    expect(screen.getByText('@tools.policy')).toBeInTheDocument()

    // Gõ @diagram -> chọn @diagram.validate
    await userEvent.type(input, ' cùng @diagram')
    await userEvent.click(await screen.findByRole('option', { name: /@diagram\.validate/ }))
    expect(screen.getByText('@diagram.validate')).toBeInTheDocument()

    await userEvent.type(input, '{Enter}')
    await waitFor(() =>
      expect(prompt).toHaveBeenCalledWith(
        'p1',
        expect.any(String),
        target,
        {
          context: [
            { kind: 'study_trail', label: '@study.trail' },
            { kind: 'tools_policy' },
            { kind: 'diagram_validate', source: '', title: '@diagram.validate' }
          ]
        }
      )
    )
  })

  it('M2.4: autocomplete @investigation/@playbook.preview, hiện claims và nút Tạo câu hỏi điều tra lưu vào app.db', async () => {
    const prompt = pending()
    const saveInvestigation = vi.fn(async (pid: string, input: SaveStudyInvestigationInput) => ({
      id: 'inv-created',
      project_id: pid,
      title: input.title,
      status: 'open' as const,
      version: 1,
      updated_at: 1_700_000_000_000,
      hypothesis: input.hypothesis,
      questions: input.questions,
      evidence: input.evidence,
      revisions: []
    }))
    const onOpenStudyInvestigation = vi.fn()
    const emit = installNexgraph({
      ...consented(),
      study: { saveInvestigation },
      agent: { prompt }
    }).emitAgent

    render(<AgentPanel {...props()} onOpenStudyInvestigation={onOpenStudyInvestigation} />)
    const input = screen.getByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' })
    await waitFor(() => expect(input).toBeEnabled())

    await userEvent.type(input, '@investigation')
    await userEvent.click(await screen.findByRole('option', { name: /@investigation/ }))
    await userEvent.type(input, ' @playbook')
    await userEvent.click(await screen.findByRole('option', { name: /@playbook\.preview/ }))

    await userEvent.type(input, '{Enter}')
    await waitFor(() =>
      expect(prompt).toHaveBeenCalledWith(
        'p1',
        expect.any(String),
        target,
        {
          context: [
            { kind: 'investigation', label: '@investigation' },
            { kind: 'playbook_preview', playbookKind: 'architecture', label: '@playbook.preview:architecture' }
          ]
        }
      )
    )

    act(() => {
      emit('p1', {
        type: 'done',
        text: 'Hàm save() chỉ ghi nháp.',
        citations: [],
        claims: [
          {
            claimId: 'claim-1',
            text: 'Hàm save() chỉ ghi nháp.',
            anchorValid: true,
            lineExists: true,
            claimRole: 'unknown',
            claimSupported: false,
            questionOpen: true,
            citations: [
              {
                raw: '[[src/a.ts:1]]',
                file: 'src/a.ts',
                start: 1,
                end: 1,
                anchorValid: true,
                lineExists: true,
                symbolMatched: true,
                role: 'unknown',
                reason: 'Chưa chứng minh ghi danh'
              }
            ],
            reason: 'Chưa chứng minh ghi danh'
          }
        ]
      })
    })

    const createBtn = await screen.findByRole('button', { name: /Tạo câu hỏi điều tra/ })
    await userEvent.click(createBtn)
    await waitFor(() => {
      expect(saveInvestigation).toHaveBeenCalledWith(
        'p1',
        expect.objectContaining({
          status: 'open',
          hypothesis: 'Hàm save() chỉ ghi nháp.'
        })
      )
      expect(onOpenStudyInvestigation).toHaveBeenCalled()
    })
  })

  it('M2.4 review: không đánh dấu Đã tạo câu hỏi điều tra khi saveInvestigation lỗi và giữ giới hạn 12 mục cho @playbook.preview', async () => {
    const prompt = pending()
    const saveInvestigation = vi.fn(async () => {
      throw new Error('Lỗi lưu app.db')
    })
    const onOpenStudyInvestigation = vi.fn()
    const emit = installNexgraph({
      ...consented(),
      fs: { files: vi.fn(async () => ({ files: Array.from({ length: 13 }, (_, i) => `src/f${i}.ts`), truncated: false })) },
      study: { saveInvestigation },
      agent: { prompt }
    }).emitAgent

    render(<AgentPanel {...props()} onOpenStudyInvestigation={onOpenStudyInvestigation} />)
    const input = screen.getByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' })
    await waitFor(() => expect(input).toBeEnabled())

    // Gửi lượt hỏi để turn.current đang hoạt động, rồi phát done có claims
    await userEvent.type(input, 'Kiểm tra save{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))

    // Khi saveInvestigation reject -> không đổi nhãn thành "Đã tạo câu hỏi điều tra" và hiện lỗi
    act(() => {
      emit('p1', {
        type: 'done',
        text: 'Hàm save() chỉ ghi nháp.',
        citations: [],
        claims: [
          {
            claimId: 'claim-err',
            text: 'Hàm save() chỉ ghi nháp.',
            anchorValid: true,
            lineExists: true,
            claimRole: 'unknown',
            claimSupported: false,
            questionOpen: true,
            citations: [],
            reason: 'Thiếu chứng cứ'
          }
        ]
      })
    })
    const createBtn = await screen.findByRole('button', { name: 'Tạo câu hỏi điều tra' })
    await userEvent.click(createBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent('Lỗi lưu app.db')
    expect(screen.queryByRole('button', { name: 'Đã tạo câu hỏi điều tra' })).toBeNull()
    expect(onOpenStudyInvestigation).not.toHaveBeenCalled()

    // Nếu prompt bị chặn an toàn (ký tự ẩn/Bidi), bấm Xem trước playbook KHÔNG đính kèm @playbook.preview
    await userEvent.type(input, 'dong 1\u200Bdong 2')
    await userEvent.click(screen.getByRole('button', { name: 'Tin nhắn đã lưu' }))
    await userEvent.click(screen.getByRole('tab', { name: /Playbook chỉ đọc/ }))
    await userEvent.click(screen.getAllByRole('button', { name: 'Xem trước' })[0])
    expect(screen.queryByText('@playbook.preview:architecture')).toBeNull()

    // Xoá prompt lỗi, đính kèm đủ 12 tệp, rồi bấm Xem trước playbook -> vượt trần 12 mục phải gọi onError
    await userEvent.click(screen.getByRole('button', { name: 'Tin nhắn đã lưu' }))
    await userEvent.clear(input)
    for (let i = 0; i < 12; i++) {
      await userEvent.type(input, `@src/f${i}`)
      await userEvent.click(await screen.findByRole('option', { name: new RegExp(`f${i}\\.ts`) }))
    }
    await userEvent.click(screen.getByRole('button', { name: 'Tin nhắn đã lưu' }))
    await userEvent.click(screen.getByRole('tab', { name: /Playbook chỉ đọc/ }))
    await userEvent.click(screen.getAllByRole('button', { name: 'Xem trước' })[0])
    expect(await screen.findByText('Mỗi lượt hỗ trợ tối đa 12 mục ngữ cảnh.')).toBeInTheDocument()
  }, 15_000)

  it('G033: gõ thẳng @runtime.capabilities và @session.usage trong ô chat tự đính kèm khi gửi, và mở tab Chi phí dù đã có breakdown', async () => {
    const prompt = vi.fn(async () => {})
    const usageDetails = vi.fn(async () => ({
      sessionId: 'ses_ui',
      total: { inputTokens: 140, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null },
      turns: [{ turnId: 'U1', inputTokens: 140, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null }],
      seenEventIds: ['e1'],
      mostExpensiveTurnId: 'U1'
    }))
    const simulateContextBudget = vi.fn(async () => ({
      budget: 4000,
      totalTokens: 170,
      measuredTokens: 170,
      estimatedTokens: 0,
      dedupedTokens: 0,
      truncated: false,
      excludedFiles: [],
      layers: [
        { layer: 'instructions' as const, tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'measured' as const, itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'history' as const, tokens: 170, measuredTokens: 170, estimatedTokens: 0, measurement: 'measured' as const, itemCount: 1, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'selection' as const, tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated' as const, itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'symbols' as const, tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated' as const, itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'neighbors' as const, tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated' as const, itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'docs' as const, tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated' as const, itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'changes' as const, tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'estimated' as const, itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] },
        { layer: 'tool_outputs' as const, tokens: 0, measuredTokens: 0, estimatedTokens: 0, measurement: 'measured' as const, itemCount: 0, dedupedCount: 0, excludedCount: 0, truncatedCount: 0, sources: [] }
      ]
    }))

    const { emitAgent } = installNexgraph({
      ...consented(),
      agent: { prompt, usageDetails, simulateContextBudget }
    })

    render(<AgentPanel {...props()} />)
    const input = screen.getByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' })
    await waitFor(() => expect(input).toBeEnabled())

    await userEvent.click(input)
    await userEvent.paste('@runtime.capabilities kiểm tra runtime giúp')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledWith(
      'p1',
      'kiểm tra runtime giúp',
      target,
      { context: [{ kind: 'runtime_capabilities', label: '@runtime.capabilities' }] }
    ))

    act(() => {
      emitAgent('p1', { type: 'context', context: { tokens: 170, window: 4000 } })
    })
    const btn = await screen.findByRole('button', { name: 'Phân rã ngân sách ngữ cảnh' })
    await waitFor(() => expect(simulateContextBudget).toHaveBeenCalled())
    await userEvent.click(btn)
    await waitFor(() => expect(usageDetails).toHaveBeenCalledWith('p1'))
    const costTab = await screen.findByRole('tab', { name: 'Chi phí' })
    await userEvent.click(costTab)
    expect(await screen.findByText('Chi phí: Chưa rõ bảng giá')).toBeInTheDocument()
  })
})
