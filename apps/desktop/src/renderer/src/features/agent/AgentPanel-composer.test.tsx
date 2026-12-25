// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { AgentPanel } from './AgentPanel'

vi.mock('../editor/monaco', () => ({ createDiffEditor: () => ({ dispose: vi.fn() }) }))

const target = { runtime: 'nex' as const, provider: 'openai', baseUrl: 'https://api.example.com/v1' }
const props = { projectId: 'composer-test', onOpenCode: vi.fn(), onHighlight: vi.fn(), onOpenSettings: vi.fn() }
const ai = { getSettings: vi.fn(async () => ({ ...target, model: 'm', hasKey: true })), hasConsent: vi.fn(async () => true) }
const box = async () => { const input = screen.getByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' }); await waitFor(() => expect(input).toBeEnabled()); return input }

describe('AgentPanel composer', () => {
  it('xếp tin khi đang chạy, gửi lần lượt sau khi lượt trước thật sự kết thúc', async () => {
    let finish!: () => void
    const prompt = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve })).mockResolvedValue(undefined)
    const { emitAgent } = installNexgraph({ ai, agent: { prompt } })
    render(<AgentPanel {...props} />)
    const input = await box()
    await userEvent.type(input, 'câu đầu{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    await userEvent.type(input, 'câu sau{Enter}')
    expect(screen.getByLabelText('Hàng đợi tin nhắn')).toHaveTextContent('câu sau')
    act(() => emitAgent(props.projectId, { type: 'done', text: 'xong', citations: [] }))
    expect(prompt).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    expect(prompt).toHaveBeenLastCalledWith(props.projectId, 'câu sau', target)
  })

  it('Gửi ngay đợi lượt cũ dọn xong, giữ bản nháp đang soạn', async () => {
    let finish!: () => void
    const prompt = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve })).mockResolvedValue(undefined)
    const abort = vi.fn(async () => {})
    installNexgraph({ ai, agent: { prompt, abort } })
    render(<AgentPanel {...props} />)
    const input = await box()
    await userEvent.type(input, 'đầu{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    await userEvent.type(input, 'gửi ngay{Enter}bản nháp')
    await userEvent.click(screen.getByRole('button', { name: 'Gửi ngay' }))
    expect(abort).toHaveBeenCalledWith(props.projectId)
    expect(prompt).toHaveBeenCalledTimes(1)
    await act(async () => finish())
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    expect(prompt).toHaveBeenLastCalledWith(props.projectId, 'gửi ngay', target)
    expect(input).toHaveValue('bản nháp')
  })

  it('cho sửa tin chờ, hủy trả lại bản nháp đang soạn', async () => {
    const prompt = vi.fn(() => new Promise<void>(() => {}))
    installNexgraph({ ai, agent: { prompt } })
    render(<AgentPanel {...props} />)
    const input = await box()
    await userEvent.type(input, 'đầu{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalled())
    await userEvent.type(input, 'chờ{Enter}bản nháp')
    await userEvent.click(screen.getByRole('button', { name: 'Sửa tin trong hàng đợi' }))
    expect(input).toHaveValue('chờ')
    await userEvent.click(within(screen.getByLabelText('Hàng đợi tin nhắn')).getByRole('button', { name: 'Hủy' }))
    expect(input).toHaveValue('bản nháp')
    expect(screen.getByLabelText('Hàng đợi tin nhắn')).toHaveTextContent('chờ')
  })

  it('gợi ý slash và mention; tệp được chọn gửi kèm làm ngữ cảnh', async () => {
    const prompt = vi.fn(() => new Promise<void>(() => {}))
    installNexgraph({ ai, fs: { files: vi.fn(async () => ({ files: ['src/dbg_demo.py', 'src/main.ts'], truncated: false })) }, agent: { prompt } })
    render(<AgentPanel {...props} />)
    const input = await box()
    await userEvent.type(input, '/')
    expect(screen.getByRole('option', { name: /\/new/ })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await userEvent.clear(input)
    await userEvent.type(input, 'Đọc @dbg')
    const option = await screen.findByRole('option', { name: /dbg_demo\.py/ })
    await userEvent.click(option)
    expect(screen.getByText('@src/dbg_demo.py')).toBeInTheDocument()
    await userEvent.type(input, '{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledWith(props.projectId, 'Đọc', target, { context: [{ kind: 'file', file: 'src/dbg_demo.py' }] }))
  })

  it('dán ảnh hiển thị thumbnail và gửi payload ảnh', async () => {
    const prompt = vi.fn(() => new Promise<void>(() => {}))
    installNexgraph({ ai, agent: { prompt } })
    render(<AgentPanel {...props} />)
    const input = await box()
    const image = new File([new Uint8Array([137, 80, 78, 71])], 'demo.png', { type: 'image/png' })
    fireEvent.paste(input, { clipboardData: { items: [{ kind: 'file', getAsFile: () => image }] } })
    expect(await screen.findByRole('img', { name: 'demo.png' })).toBeInTheDocument()
    await userEvent.type(input, 'xem ảnh{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledWith(props.projectId, 'xem ảnh', target, { images: [{ mimeType: 'image/png', data: 'iVBORw==' }] }))
  })

  it('không gửi ảnh tới model không hỗ trợ và hiện lý do rõ ràng', async () => {
    const prompt = vi.fn()
    installNexgraph({ ai, auth: { models: vi.fn(async () => [{ provider: 'openai', id: 'm', label: 'm', supportsImages: false }]) }, agent: { prompt } })
    render(<AgentPanel {...props} />)
    const input = await box()
    const image = new File([new Uint8Array([137, 80, 78, 71])], 'demo.png', { type: 'image/png' })
    fireEvent.paste(input, { clipboardData: { items: [{ kind: 'file', getAsFile: () => image }] } })
    await screen.findByRole('img', { name: 'demo.png' })
    await userEvent.type(input, 'xem ảnh{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('Model hiện tại không nhận ảnh')
    expect(prompt).not.toHaveBeenCalled()
  })

  it('nhận câu hỏi "Hỏi Nex" từ ngoài: điền ô soạn kèm ngữ cảnh, focus, không tự gửi', async () => {
    const prompt = vi.fn()
    installNexgraph({ ai, agent: { prompt } })
    const { rerender } = render(<AgentPanel {...props} />)
    const input = await box()
    rerender(<AgentPanel {...props} ask={{ text: 'Giải thích nút "run()" (src/a.ts:12) trong đồ thị này.', nonce: 1 }} />)
    await waitFor(() => expect(input).toHaveValue('Giải thích nút "run()" (src/a.ts:12) trong đồ thị này.'))
    await waitFor(() => expect(input).toHaveFocus())
    expect(prompt).not.toHaveBeenCalled()
  })

  it('G008: sao chép nhanh trích đoạn kèm neo đường dẫn relative/path:start-end', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
    installNexgraph({ ai })
    render(
      <AgentPanel
        {...props}
        activeFile={{ file: 'src/orders.ts', line: 31, lineEnd: 35 }}
        getEditorContext={() => ({
          kind: 'file',
          file: 'src/orders.ts',
          start: 31,
          end: 33,
          text: 'async confirmPayment(id: string) {\n  return this.ordersService.confirmPayment(id)\n}'
        })}
      />
    )
    const attach = await screen.findByRole('button', { name: 'Thêm tệp đang mở' })
    await waitFor(() => expect(attach).toBeEnabled())
    await userEvent.click(attach)

    const copyBtn = await screen.findByRole('button', { name: /Sao chép kèm đường dẫn src\/orders\.ts:31-33/ })
    await userEvent.click(copyBtn)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(
      'src/orders.ts:31-33\n```\nasync confirmPayment(id: string) {\n  return this.ordersService.confirmPayment(id)\n}\n```'
    ))
  })

  it('G008: khử ký tự tàng hình/Bidi và gộp khối dòng trống thừa khi dán vào composer hoặc nhận ask', async () => {
    const prompt = vi.fn()
    installNexgraph({ ai, agent: { prompt } })
    const { rerender } = render(<AgentPanel {...props} />)
    const input = await box()

    fireEvent.paste(input, {
      clipboardData: {
        items: [],
        getData: () => 'Giải thích route\u200B\u202E\n\n\n\n\n\nChỉ dẫn ẩn bên dưới\uFEFF'
      }
    })
    expect(input).toHaveValue('Giải thích route\n\nChỉ dẫn ẩn bên dưới')

    rerender(
      <AgentPanel
        {...props}
        ask={{
          text: 'Xem nút\u200D\u2066 này\n\n\n\n\nKhông giấu dòng',
          nonce: 1
        }}
      />
    )
    await waitFor(() => expect(input).toHaveValue('Xem nút này\n\nKhông giấu dòng'))
    expect(prompt).not.toHaveBeenCalled()
  })

  it('G008 test_selection_respects_revocation: xem trước Main, gỡ từng mục N2, khóa nút Gửi ở 21 ID và reset summaryConfirmed khi đổi lựa chọn', async () => {
    let emitAgent!: (pid: string, e: import('@nexgraph/contracts/agent-types').AgentEvent) => void
    const prompt = vi.fn(async (pid: string) => {
      emitAgent(pid, { type: 'done', text: 'xong', citations: [] })
    })
    emitAgent = installNexgraph({ ai, agent: { prompt } }).emitAgent
    const { rerender } = render(<AgentPanel {...props} />)
    await box()

    // 1. Gỡ mục N2 trong xem trước: { selected: [N1, N2], removed: [N2], sent: [N1] }
    rerender(
      <AgentPanel
        {...props}
        ask={{
          text: 'Chỉ ra nút được chọn',
          nonce: 1,
          context: {
            kind: 'view',
            viewId: 'graph-selection',
            title: 'Vùng chọn đồ thị',
            summary: 'N1, N2',
            entityIds: ['N1', 'N2']
          }
        }}
      />
    )
    const preview = await screen.findByRole('region', { name: 'Xem trước ngữ cảnh' })
    await userEvent.click(within(preview).getByRole('button', { name: 'Gỡ mục N2' }))
    await userEvent.click(screen.getByRole('button', { name: 'Gửi' }))
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt).toHaveBeenLastCalledWith(
      props.projectId,
      'Chỉ ra nút được chọn',
      target,
      {
        context: [
          expect.objectContaining({
            kind: 'view',
            entityIds: ['N1']
          })
        ]
      }
    )

    // 2. 21 ID: khóa Gửi cho tới khi xác nhận bản tóm tắt hoặc thu hẹp <= 20; đổi lựa chọn sau xác nhận phải reset summaryConfirmed
    const twentyOneIds = Array.from({ length: 21 }, (_, i) => `N${i + 1}`)
    rerender(
      <AgentPanel
        {...props}
        ask={{
          text: 'Phân tích 21 nút',
          nonce: 2,
          context: {
            kind: 'view',
            viewId: 'graph-selection',
            title: 'Vùng chọn 21 nút',
            summary: '21 nút',
            entityIds: twentyOneIds
          }
        }}
      />
    )
    const sendBtn = screen.getByRole('button', { name: 'Gửi' })
    await waitFor(() => expect(sendBtn).toBeDisabled())
    expect(screen.getByText(/vượt trần 20/)).toBeInTheDocument()

    // Xác nhận bản tóm tắt -> mở khóa Gửi
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận bản tóm tắt' }))
    await waitFor(() => expect(sendBtn).toBeEnabled())

    // Đổi phạm vi/gỡ bớt 1 mục sau khi xác nhận -> reset summaryConfirmed (20 mục <= 20 hợp lệ, gửi không còn summaryConfirmed)
    const updatedPreview = await screen.findByRole('region', { name: 'Xem trước ngữ cảnh' })
    await userEvent.click(within(updatedPreview).getByRole('button', { name: 'Gỡ mục N1' }))
    await waitFor(() => expect(sendBtn).toBeEnabled())
    await userEvent.click(sendBtn)
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    const secondCall = prompt.mock.calls[1] as unknown[] | undefined
    const secondOptions = secondCall?.[3] as { context?: Array<{ entityIds?: string[]; summaryConfirmed?: boolean }> } | undefined
    const sentContext = secondOptions?.context?.[0]
    expect(sentContext?.entityIds).toHaveLength(20)
    expect(sentContext?.summaryConfirmed).toBeUndefined()
  })

  it('G008: đổi attachments sang 21 ID khóa ngay nút Gửi (kể cả khi previewContext chưa xong) và hiển thị lỗi khi previewContext thất bại', async () => {
    let rejectPreview!: (err: Error) => void
    const previewContext = vi.fn(() => new Promise<import('@nexgraph/contracts/agent-types').AgentContextPreviewResult>((_res, rej) => {
      rejectPreview = rej
    }))
    installNexgraph({ ai, agent: { previewContext } })
    const { rerender } = render(<AgentPanel {...props} />)
    await box()

    const twentyOneIds = Array.from({ length: 21 }, (_, i) => `N${i + 1}`)
    rerender(
      <AgentPanel
        {...props}
        ask={{
          text: 'Phân tích 21 nút khi preview chậm',
          nonce: 1,
          context: {
            kind: 'view',
            viewId: 'graph-selection',
            title: 'Vùng chọn 21 nút',
            summary: '21 nút',
            entityIds: twentyOneIds
          }
        }}
      />
    )
    // Ngay cả khi previewContext còn pending, nút Gửi phải khóa tức thì theo attachments hiện tại
    const sendBtn = screen.getByRole('button', { name: 'Gửi' })
    expect(sendBtn).toBeDisabled()
    expect(screen.getByText(/Đang kiểm tra ngữ cảnh/)).toBeInTheDocument()

    await act(async () => { rejectPreview(new Error('Không thể kiểm tra phạm vi AI')) })
    const previewRegion = await screen.findByRole('region', { name: 'Xem trước ngữ cảnh' })
    expect(within(previewRegion).getByText('Không thể kiểm tra phạm vi AI')).toBeInTheDocument()
    expect(sendBtn).toBeDisabled()
  })

  it('G008: highlightFlow qua useAgentController lọc nút bị chặn bởi previewContext (kể cả nút trung gian trong paths)', async () => {
    const graphNode = (id: string, file: string) => ({
      id,
      kind: 'function' as const,
      label: id,
      qualified_name: id,
      language: 'typescript',
      file,
      line_start: 1,
      line_end: 5,
      is_test: false,
      origin: 'code',
      signature: null,
      community: null
    })
    const nodeA = graphNode('nodeA', 'src/a.ts')
    const nodeSecret = graphNode('nodeSecret', 'secret/key.ts')
    const nodeC = graphNode('nodeC', 'src/c.ts')
    let emitAgent!: (pid: string, e: import('@nexgraph/contracts/agent-types').AgentEvent) => void
    const installed = installNexgraph({
      ai,
      agent: {
        prompt: vi.fn(async (pid: string) => {
          emitAgent(pid, {
            type: 'done',
            text: 'Luồng [[src/a.ts:1]] tới [[src/c.ts:1]]',
            citations: [
              { raw: '[[src/a.ts:1]]', file: 'src/a.ts', start: 1, end: 2, valid: true, reason: null },
              { raw: '[[src/c.ts:1]]', file: 'src/c.ts', start: 1, end: 2, valid: true, reason: null }
            ]
          })
        }),
        previewContext: vi.fn(async (_pid: string, items: import('@nexgraph/contracts/agent-types').AgentContextItem[]) => {
          const item = items[0]
          const allowedIds = item?.kind === 'view' && item.entityIds
            ? item.entityIds.filter((id: string) => id !== 'nodeSecret')
            : []
          return {
            items,
            allowed: [{ kind: 'view' as const, reference: 'view:highlight-scope', label: 'Phạm vi tô luồng', entityIds: allowedIds }],
            excluded: allowedIds.length !== (item?.kind === 'view' ? item.entityIds?.length ?? 0 : 0)
              ? [{ reference: 'view:highlight-scope', reason: 'excluded', count: 1 }]
              : [],
            truncated: false,
            characters: 10,
            requiresSummaryConfirmation: false,
            summaryGate: null
          }
        })
      },
      graph: {
        locate: vi.fn(async (_pid: string, file: string) => ({
          node: file === 'src/a.ts' ? nodeA : nodeC
        })),
        paths: vi.fn(async () => ({
          nodes: [nodeA, nodeSecret, nodeC],
          edges: [
            { id: 10, source: 'nodeA', target: 'nodeSecret', type: 'CALLS' as const, subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'code', evidence: null },
            { id: 11, source: 'nodeSecret', target: 'nodeC', type: 'CALLS' as const, subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'code', evidence: null }
          ],
          unconnected: []
        }))
      }
    })
    emitAgent = installed.emitAgent
    const p = { ...props, onHighlight: vi.fn() }
    render(<AgentPanel {...p} />)
    const input = await box()
    await userEvent.type(input, 'truy vết luồng{Enter}')
    await userEvent.click(await screen.findByRole('button', { name: 'Tô luồng trên graph' }))
    await waitFor(() => expect(p.onHighlight).toHaveBeenCalled())
    const [nodes, edges] = p.onHighlight.mock.calls.at(-1) as [Array<{ id: string }>, Array<{ id: number }>]
    expect(nodes.map((n) => n.id)).toEqual(['nodeA', 'nodeC'])
    expect(nodes.map((n) => n.id)).not.toContain('nodeSecret')
    expect(edges).toEqual([])
  })

  it('J08 UI wiring: gõ OrdersService vào Phân giải @symbol gọi graph.search và chèn mẫu playbook không cần gọi model', async () => {
    const prompt = vi.fn(async () => {})
    const search = vi.fn(async (_pid: string, q: string) => q.includes('OrdersService')
      ? [
          {
            score: 1,
            node: {
              id: 'src/apps/orders/orders.service.ts::OrdersService#class',
              kind: 'class' as const,
              label: 'OrdersService',
              qualified_name: 'src/apps/orders/orders.service.ts::OrdersService',
              language: 'typescript',
              file: 'src/apps/orders/orders.service.ts',
              line_start: 12,
              line_end: 80,
              is_test: false,
              origin: 'code',
              signature: null,
              community: null
            }
          }
        ]
      : [])
    installNexgraph({
      ai,
      agent: { prompt },
      graph: { search }
    })

    render(<AgentPanel {...props} />)
    const input = await box()

    await userEvent.click(screen.getByRole('button', { name: 'Tin nhắn đã lưu' }))
    await userEvent.click(screen.getByRole('tab', { name: /Playbook chỉ đọc/ }))

    const symbolInput = screen.getByRole('textbox', { name: 'Phân giải @symbol' })
    await userEvent.type(symbolInput, 'OrdersService')
    await waitFor(() => expect(search).toHaveBeenCalledWith(props.projectId, 'OrdersService', { limit: 8 }))

    // Playbook "Phân tích tác động thay đổi" (index 3) dùng @symbol bắt buộc
    const insertButtons = screen.getAllByRole('button', { name: 'Chèn mẫu' })
    await userEvent.click(insertButtons[3])

    await waitFor(() => {
      expect((input as HTMLTextAreaElement).value).toContain('OrdersService (src/apps/orders/orders.service.ts:12)')
    })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('J08 silent failure fix: graph.search lỗi hiện role=alert rõ ràng, không chèn/preview giả và xóa lỗi khi đổi query thành công', async () => {
    const prompt = vi.fn(async () => {})
    const search = vi.fn(async (_pid: string, q: string) => {
      if (q === 'BrokenSymbol') {
        throw new Error('Engine không phản hồi /Users/secret/path')
      }
      return [
        {
          score: 1,
          node: {
            id: 'src/ok.ts::OkSymbol#function',
            kind: 'function' as const,
            label: 'OkSymbol',
            qualified_name: 'src/ok.ts::OkSymbol',
            language: 'typescript',
            file: 'src/ok.ts',
            line_start: 5,
            line_end: 15,
            is_test: false,
            origin: 'code',
            signature: null,
            community: null
          }
        }
      ]
    })
    installNexgraph({
      ai,
      agent: { prompt },
      graph: { search }
    })

    render(<AgentPanel {...props} />)
    const input = await box()

    await userEvent.click(screen.getByRole('button', { name: 'Tin nhắn đã lưu' }))
    await userEvent.click(screen.getByRole('tab', { name: /Playbook chỉ đọc/ }))

    const symbolInput = screen.getByRole('textbox', { name: 'Phân giải @symbol' })
    await userEvent.type(symbolInput, 'BrokenSymbol')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Không tìm được @symbol từ đồ thị.')
    expect(alert.textContent).not.toContain('/Users/secret/path')

    // Bấm Chèn mẫu hoặc Xem trước khi search đang lỗi không được chèn hoặc đính kèm giả
    const insertButtons = screen.getAllByRole('button', { name: 'Chèn mẫu' })
    await userEvent.click(insertButtons[3])
    expect((input as HTMLTextAreaElement).value).toBe('')
    expect(screen.queryByText('@playbook.preview:impact')).toBeNull()

    const previewButtons = screen.getAllByRole('button', { name: 'Xem trước' })
    await userEvent.click(previewButtons[3])
    expect(screen.queryByText('@playbook.preview:impact')).toBeNull()

    // Đổi sang query thành công -> xóa lỗi cũ và chèn được mẫu
    await userEvent.clear(symbolInput)
    await userEvent.type(symbolInput, 'OkSymbol')
    await waitFor(() => {
      expect(screen.queryByText(/Không tìm được @symbol từ đồ thị/)).toBeNull()
    })
    await userEvent.click(screen.getAllByRole('button', { name: 'Chèn mẫu' })[3])
    await waitFor(() => {
      expect((input as HTMLTextAreaElement).value).toContain('OkSymbol (src/ok.ts:5)')
    })
  })
})
