// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { emptyAgentSnapshot, installNexgraph } from '../../test-utils'
import { AgentPanel } from './AgentPanel'
import { BranchPreviewDialog } from './BranchPreviewDialog'
import { VoiceCaptureController } from './voiceCapture'
import {
  filterEligibleQueued,
  markQueueUnknownAck,
  reorderQueued,
  resolveDeliveryKind,
  withdrawQueued
} from './composer'
import { useAgentController } from './useAgentController'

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

  it('G034 K01: BranchPreviewDialog hiển thị tin cuối giữ, tin đầu bỏ, cảnh báo thiếu history replay và tách cứng khỏi tệp workspace', async () => {
    const onConfirmFork = vi.fn()
    const onConfirmRewind = vi.fn()
    const onChangeForkPolicy = vi.fn()
    const onExplainWithNex = vi.fn()
    const onClose = vi.fn()
    const preview = {
      sessionId: 'ses-1',
      beforeMessageId: 'm3',
      forkPolicy: 'asOf' as const,
      lastKeptMessageId: 'm2',
      lastKeptPreview: 'Nội dung M2',
      firstDroppedMessageId: 'm3',
      firstDroppedPreview: 'Nội dung M3',
      keptCount: 2,
      droppedCount: 1,
      missingHistoryReplay: true,
      workspaceFilesUntouched: true as const
    }

    render(
      <BranchPreviewDialog
        open
        preview={preview}
        mode="ask"
        onChangeForkPolicy={onChangeForkPolicy}
        onConfirmFork={onConfirmFork}
        onConfirmRewind={onConfirmRewind}
        onExplainWithNex={onExplainWithNex}
        onClose={onClose}
      />
    )

    const dialog = screen.getByRole('dialog', { name: 'Xem trước rẽ nhánh & tua lại hội thoại' })
    expect(dialog).toHaveStyle({ position: 'fixed', zIndex: '80', display: 'flex' })
    expect(dialog.firstElementChild).toHaveStyle({ maxWidth: '560px' })
    expect(within(dialog).getByText(/Nội dung M2/)).toBeInTheDocument()
    expect(within(dialog).getByText(/Nội dung M3/)).toBeInTheDocument()
    expect(within(dialog).getByRole('alert')).toHaveTextContent('fork sống thiếu history replay')
    const safety = within(dialog).getByRole('status')
    expect(safety).toHaveTextContent('Chế độ chỉ đọc (Hỏi)')
    expect(safety).not.toHaveTextContent('(ask)')
    expect(safety).toHaveStyle({ gap: '6px' })
    expect(within(dialog).getByRole('group', { name: 'Chính sách dữ liệu phụ khi rẽ nhánh' })).toHaveStyle({ gap: '8px' })

    await userEvent.click(within(dialog).getByRole('radio', { name: /Khởi tạo sạch/ }))
    expect(onChangeForkPolicy).toHaveBeenCalledWith('initial')

    await userEvent.click(within(dialog).getByRole('button', { name: /Hỏi Nex/ }))
    expect(onExplainWithNex).toHaveBeenCalledWith(preview)

    await userEvent.click(within(dialog).getByRole('button', { name: /Tua lại hội thoại/ }))
    expect(onConfirmRewind).toHaveBeenCalledTimes(1)

    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo nhánh từ mốc này' }))
    expect(onConfirmFork).toHaveBeenCalledWith('asOf')
  })

  it('G034 K02: composer helpers rút Q2 giữ thứ tự, đổi thứ tự, hạ steer khi thiếu hỗ trợ và chặn phát lại unknown_ack', () => {
    expect(resolveDeliveryKind('steer', false)).toBe('queue_next')
    expect(resolveDeliveryKind('steer', true)).toBe('steer')

    const q = [
      { id: 1, sessionId: 's1', text: 'Q2a', deliveryKind: 'queue_next' as const, deliveryStatus: 'queued' as const },
      { id: 2, sessionId: 's1', text: 'Q2b', deliveryKind: 'queue_next' as const, deliveryStatus: 'queued' as const },
      { id: 3, sessionId: 's1', text: 'Q2c', deliveryKind: 'queue_next' as const, deliveryStatus: 'queued' as const }
    ]
    const withdrawn = withdrawQueued(q, 2)
    expect(withdrawn?.item.text).toBe('Q2b')
    expect(withdrawn?.queue.map((x) => x.text)).toEqual(['Q2a', 'Q2c'])

    const reordered = reorderQueued(withdrawn?.queue ?? [], 3, 'up')
    expect(reordered.map((x) => x.text)).toEqual(['Q2c', 'Q2a'])

    const withLostAck = markQueueUnknownAck(reordered, 3)
    expect(withLostAck[0]).toMatchObject({ deliveryStatus: 'unknown_ack', ackUncertain: true, autoRetryAllowed: false })
    expect(filterEligibleQueued(withLostAck, 's1').map((x) => x.id)).toEqual([1])
    expect(filterEligibleQueued(withLostAck, 's2')).toEqual([])
  })

  it('G034 K02: useAgentController giữ an toàn mất ACK (autoReplayAllowed: false), side_question và cô lập chuyển phiên', async () => {
    let rejectPrompt!: (err: Error & { code?: string }) => void
    const prompt = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_res, rej) => { rejectPrompt = rej }))
      .mockResolvedValue(undefined)
    installNexgraph({
      ai,
      agent: {
        prompt,
        snapshot: vi.fn(async () => ({
          session: { id: 'ses-a', title: 'A', createdAt: 1, updatedAt: 1, provider: 'openai', baseUrl: target.baseUrl, model: 'm', messageCount: 0 },
          messages: [],
          task: null,
          mode: 'ask' as const,
          policy: 'review' as const,
          execution: { policy: 'review' as const, allowCommands: false },
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null }
        })),
        listSessions: vi.fn(async () => [
          { id: 'ses-a', title: 'A', createdAt: 1, updatedAt: 1, provider: 'openai', baseUrl: target.baseUrl, model: 'm', messageCount: 0 }
        ])
      }
    })

    const { result } = renderHook(() =>
      useAgentController({
        ...props,
        hidden: false,
        lazy: false
      })
    )
    await waitFor(() => expect(result.current.mode).toBe('ask'))
    await waitFor(() => expect(result.current.work.sessionId).toBe('ses-a'))

    act(() => {
      result.current.setText('Q1 lệnh gửi đi')
    })
    await act(async () => {
      await result.current.submitWithKind('send_now')
    })
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(result.current.busy).toBe(true)

    // Trong lúc Q1 đang chạy: xếp Q2 và hỏi bên lề Q3
    act(() => {
      result.current.setText('Q2 chờ')
    })
    await act(async () => {
      await result.current.submitWithKind('queue_next')
    })
    act(() => {
      result.current.setText('Q3 bên lề')
    })
    await act(async () => {
      await result.current.submitWithKind('side_question')
    })
    expect(result.current.sessionQueue.map((item) => item.text)).toEqual(['Q2 chờ', 'Q3 bên lề'])

    // Giả lập đứt kênh trước khi ACK cho Q1 -> đánh dấu unknown_ack, autoRetryAllowed: false, KHÔNG tự gửi lại Q1
    await act(async () => {
      rejectPrompt(Object.assign(new Error('network error'), { code: 'ai_unreachable' }))
    })
    await waitFor(() => expect(result.current.busy).toBe(false))
    const dlvQ1 = result.current.deliveryItems.find((item) => item.text === 'Q1 lệnh gửi đi')
    expect(dlvQ1?.status).toBe('unknown_ack')
    expect(dlvQ1?.autoRetryAllowed).toBe(false)
    expect(result.current.autoReplayCount).toBe(0)
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('G034 K02: useAgentController đồng bộ đủ 5 kênh IPC delivery-queue với Main (deliveryState, enqueueDelivery, steer, withdrawDelivery, reorderDelivery, reconcileDelivery)', async () => {
    const prompt = vi.fn(() => new Promise<void>(() => {}))
    const deliveryState = vi.fn(async () => ({
      sessionId: 'ses-ipc',
      steerSupported: true,
      items: [
        {
          id: 'dlv-lost',
          sessionId: 'ses-ipc',
          turnId: 'turn-lost',
          kind: 'send_now' as const,
          status: 'unknown_ack' as const,
          text: 'Lệnh mất ACK trước đó',
          createdAt: 1,
          updatedAt: 1,
          steerSupported: true,
          autoRetryAllowed: false as const
        }
      ]
    }))
    const enqueueDelivery = vi.fn(async (_pid: string, input: { id?: string; sessionId?: string; kind: 'send_now' | 'steer' | 'queue_next' | 'side_question'; text: string; status?: 'composing' | 'queued'; turnId?: string | null }) => ({
      id: input.id ?? 'dlv-gen',
      sessionId: input.sessionId ?? 'ses-ipc',
      turnId: input.turnId ?? null,
      kind: input.kind,
      status: input.status ?? ('queued' as const),
      text: input.text,
      createdAt: 2,
      updatedAt: 2,
      steerSupported: true,
      autoRetryAllowed: false as const
    }))
    const withdrawDelivery = vi.fn(async () => null)
    const reorderDelivery = vi.fn(async () => [])
    const reconcileDelivery = vi.fn(async (_pid: string, sid: string, ids: string[]) => ({
      acknowledged: ids.map((id) => ({
        id,
        sessionId: sid,
        turnId: 'turn-lost',
        kind: 'send_now' as const,
        status: 'acknowledged' as const,
        text: 'Lệnh mất ACK trước đó',
        createdAt: 1,
        updatedAt: 3,
        steerSupported: true,
        autoRetryAllowed: false as const
      })),
      stillUncertain: [],
      provenAbsent: [],
      autoReplayCount: 0 as const
    }))

    installNexgraph({
      ai,
      agent: {
        prompt,
        deliveryState,
        enqueueDelivery,
        withdrawDelivery,
        reorderDelivery,
        reconcileDelivery,
        snapshot: vi.fn(async () => ({
          session: { id: 'ses-ipc', title: 'IPC', createdAt: 1, updatedAt: 1, provider: 'openai', baseUrl: target.baseUrl, model: 'm', messageCount: 0 },
          messages: [],
          task: null,
          mode: 'ask' as const,
          policy: 'review' as const,
          execution: { policy: 'review' as const, allowCommands: false },
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null }
        })),
        listSessions: vi.fn(async () => [
          { id: 'ses-ipc', title: 'IPC', createdAt: 1, updatedAt: 1, provider: 'openai', baseUrl: target.baseUrl, model: 'm', messageCount: 0 }
        ])
      }
    })

    const { result } = renderHook(() => useAgentController({ ...props, hidden: false, lazy: false }))
    await waitFor(() => expect(result.current.mode).toBe('ask'))
    await waitFor(() => expect(deliveryState).toHaveBeenCalledWith(props.projectId, 'ses-ipc'))
    await waitFor(() => expect(result.current.steerSupported).toBe(true))
    expect(result.current.deliveryItems.some((item) => item.id === 'dlv-lost' && item.status === 'unknown_ack')).toBe(true)

    // 1. Gửi Q1 -> enqueueDelivery('send_now')
    act(() => { result.current.setText('Q1 đang chạy') })
    await act(async () => { await result.current.submitWithKind('send_now') })
    expect(enqueueDelivery).toHaveBeenCalledWith(props.projectId, expect.objectContaining({ sessionId: 'ses-ipc', kind: 'send_now', text: 'Q1 đang chạy' }))

    // 2. Steer giữa lượt khi steerSupported === true -> enqueueDelivery('steer') và giữ busy=true
    act(() => { result.current.setText('Steer hướng') })
    await act(async () => { await result.current.submitWithKind('steer') })
    expect(enqueueDelivery).toHaveBeenCalledWith(props.projectId, expect.objectContaining({ sessionId: 'ses-ipc', kind: 'steer', text: 'Steer hướng' }))
    expect(result.current.busy).toBe(true)

    // 3. Xếp Q2a, Q2b rồi reorderDelivery & withdrawDelivery
    act(() => { result.current.setText('Q2a') })
    await act(async () => { await result.current.submitWithKind('queue_next') })
    act(() => { result.current.setText('Q2b') })
    await act(async () => { await result.current.submitWithKind('queue_next') })
    const q2b = result.current.sessionQueue.find((item) => item.text === 'Q2b')
    expect(q2b).toBeDefined()
    act(() => { result.current.reorderQueuedItem(q2b?.id ?? -1, 'up') })
    expect(reorderDelivery).toHaveBeenCalledWith(props.projectId, 'ses-ipc', expect.any(Array))

    const q2a = result.current.sessionQueue.find((item) => item.text === 'Q2a')
    expect(q2a).toBeDefined()
    act(() => { result.current.withdrawQueuedItem(q2a?.id ?? -1) })
    expect(withdrawDelivery).toHaveBeenCalledWith(props.projectId, 'ses-ipc', expect.any(String))
    expect(result.current.text).toBe('Q2a')

    // 4. Đối chiếu mục mất ACK -> reconcileDelivery
    await act(async () => { await result.current.reconcileDeliveryItem('dlv-lost', true) })
    await waitFor(() => expect(reconcileDelivery).toHaveBeenCalledWith(props.projectId, 'ses-ipc', ['dlv-lost'], { completeAuthoritativeList: false }))
    expect(result.current.deliveryItems.find((item) => item.id === 'dlv-lost')?.status).toBe('acknowledged')
  })

  it('G034 K02: reconcileDelivery bị reject không chuyển sang acknowledged giả và báo lỗi rõ ràng; fail() đồng bộ deliveryState hoặc báo lỗi nếu thất bại', async () => {
    let rejectPrompt!: (err: Error & { code?: string }) => void
    const prompt = vi.fn(() => new Promise<void>((_res, rej) => { rejectPrompt = rej }))
    const deliveryState = vi.fn()
      .mockResolvedValueOnce({
        sessionId: 'ses-reconcile-fail',
        steerSupported: false,
        items: [
          {
            id: 'dlv-lost',
            sessionId: 'ses-reconcile-fail',
            turnId: 'turn-lost',
            kind: 'send_now' as const,
            status: 'unknown_ack' as const,
            text: 'Lệnh mất ACK',
            createdAt: 1,
            updatedAt: 1,
            steerSupported: false,
            autoRetryAllowed: false as const
          }
        ]
      })
      .mockResolvedValueOnce({
        sessionId: 'ses-reconcile-fail',
        steerSupported: false,
        items: [
          {
            id: 'dlv-from-main',
            sessionId: 'ses-reconcile-fail',
            turnId: 'turn-main',
            kind: 'queue_next' as const,
            status: 'queued' as const,
            text: 'Đồng bộ từ Main',
            createdAt: 2,
            updatedAt: 2,
            steerSupported: false,
            autoRetryAllowed: false as const
          }
        ]
      })
    const reconcileDelivery = vi.fn().mockRejectedValueOnce(new Error('Không đối chiếu được với máy chủ'))

    installNexgraph({
      ai,
      agent: {
        prompt,
        deliveryState,
        reconcileDelivery,
        snapshot: vi.fn(async () => ({
          session: { id: 'ses-reconcile-fail', title: 'R', createdAt: 1, updatedAt: 1, provider: 'openai', baseUrl: target.baseUrl, model: 'm', messageCount: 0 },
          messages: [],
          task: null,
          mode: 'ask' as const,
          policy: 'review' as const,
          execution: { policy: 'review' as const, allowCommands: false },
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null }
        })),
        listSessions: vi.fn(async () => [
          { id: 'ses-reconcile-fail', title: 'R', createdAt: 1, updatedAt: 1, provider: 'openai', baseUrl: target.baseUrl, model: 'm', messageCount: 0 }
        ])
      }
    })

    const { result } = renderHook(() => useAgentController({ ...props, hidden: false, lazy: false }))
    await waitFor(() => expect(result.current.mode).toBe('ask'))
    await waitFor(() => expect(result.current.deliveryItems.some((i) => i.id === 'dlv-lost')).toBe(true))

    // reconcileDelivery bị reject -> giữ nguyên unknown_ack, autoRetryAllowed: false, báo lỗi qua error
    await act(async () => { await result.current.reconcileDeliveryItem('dlv-lost', true) })
    const lostAfterFail = result.current.deliveryItems.find((i) => i.id === 'dlv-lost')
    expect(lostAfterFail?.status).toBe('unknown_ack')
    expect(lostAfterFail?.autoRetryAllowed).toBe(false)
    expect(result.current.error).toBeTruthy()

    // fail() với ai_unreachable -> đồng bộ thêm items từ deliveryState trả về
    act(() => { result.current.setText('Gửi thử mất ACK') })
    await act(async () => { await result.current.submitWithKind('send_now') })
    await act(async () => {
      rejectPrompt(Object.assign(new Error('network down'), { code: 'ai_unreachable' }))
    })
    await waitFor(() => expect(result.current.busy).toBe(false))
    await waitFor(() => expect(result.current.deliveryItems.some((i) => i.id === 'dlv-from-main')).toBe(true))
    const failedQ = result.current.deliveryItems.find((i) => i.text === 'Gửi thử mất ACK')
    expect(failedQ?.status).toBe('unknown_ack')
    expect(failedQ?.autoRetryAllowed).toBe(false)
  })

  it('M3.3-int: gõ trực tiếp @diagram.review và @export.preview tự đính kèm AgentContextItem tương ứng', async () => {
    const prompt = vi.fn(async () => {})
    installNexgraph({ ai, agent: { prompt } })
    render(<AgentPanel {...props} />)
    const input = await box()
    await userEvent.type(input, 'Kiểm tra @diagram.review và @export.preview giúp tôi{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt).toHaveBeenCalledWith(
      props.projectId,
      'Kiểm tra và giúp tôi',
      target,
      expect.objectContaining({
        context: expect.arrayContaining([
          expect.objectContaining({ kind: 'diagram_review', title: '@diagram.review' }),
          expect.objectContaining({ kind: 'export_preview', title: '@export.preview' })
        ])
      })
    )
  })

  it('M5.2-int: VoiceDraftButton đồng bộ voiceStatus, voiceCapture chặn error/model_missing khỏi green draft_ready, và popover Công cụ mở lên trên', async () => {
    const prompt = vi.fn(async () => {})
    const voiceStatus = vi.fn(async () => ({
      available: false,
      status: 'model_missing' as const,
      modelId: 'small',
      local_only: true as const
    }))
    const { api } = installNexgraph({ ai, agent: { prompt, voiceStatus } })
    render(<AgentPanel {...props} />)
    await box()

    // 1. Khi voiceStatus báo model_missing -> nút mic báo aria-disabled, không chèn banner inline làm vỡ hàng nút, bấm mic hiện popover Hoãn có điều kiện
    await waitFor(() => expect(voiceStatus).toHaveBeenCalledWith(props.projectId))
    const micButton = screen.getByRole('button', { name: 'Nhập bằng giọng nói' })
    await waitFor(() => expect(micButton).toHaveAttribute('aria-disabled', 'true'))
    expect(screen.queryByText(/Hoãn có điều kiện: thiếu model faster-whisper cục bộ/)).toBeNull()
    await userEvent.click(micButton)
    expect(await screen.findByText(/Hoãn có điều kiện: thiếu model faster-whisper cục bộ/)).toBeInTheDocument()

    // 2. Mở danh mục công cụ từ composer -> popover mở lên trên (bottom: calc(100% + 6px)) trong vùng neo .agent-composer-slot bao quanh .agent-composer
    await userEvent.click(screen.getByRole('button', { name: 'Danh mục công cụ và Query Studio' }))
    const catalogHeader = await screen.findByText('@tools.catalog')
    const catalogWrap = catalogHeader.closest('.agent-composer-catalog')
    const slotWrap = catalogWrap?.parentElement
    expect(slotWrap).toHaveClass('agent-composer-slot')
    expect(slotWrap).toHaveStyle({ position: 'relative' })
    expect(slotWrap?.querySelector('.agent-composer')).toBeInTheDocument()
    expect(catalogWrap).toHaveStyle({
      position: 'absolute',
      bottom: 'calc(100% + 6px)'
    })
    expect((catalogWrap as HTMLElement).style.maxHeight).toBe('min(420px, 55vh)')

    // 3. voiceCapture không bao giờ biến status='error' hoặc 'model_missing' thành draft_ready xanh
    const onDraftReady = vi.fn()
    const makeFakeStream = () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream
    const makeRecorder = () => {
      const rec: {
        state: RecordingState
        mimeType: string
        ondataavailable: ((ev: { data: Blob }) => void) | null
        onstop: (() => void) | null
        start: () => void
        stop: () => void
      } = {
        state: 'inactive',
        mimeType: 'audio/webm',
        ondataavailable: null,
        onstop: null,
        start() { rec.state = 'recording' },
        stop() {
          rec.state = 'inactive'
          rec.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }) })
          rec.onstop?.()
        }
      }
      return rec as unknown as MediaRecorder
    }

    const ctrlErr = new VoiceCaptureController({
      projectId: props.projectId,
      onDraftReady,
      getUserMedia: async () => makeFakeStream(),
      createRecorder: () => makeRecorder(),
      onTranscribe: async () => ({ status: 'error', transcript: '', message: 'Lỗi giải mã cục bộ' })
    })
    await ctrlErr.start()
    await ctrlErr.stopAndTranscribe()
    expect(ctrlErr.snapshot().status).toBe('error')
    expect(ctrlErr.snapshot().error).toBe('Lỗi giải mã cục bộ')
    expect(onDraftReady).not.toHaveBeenCalled()
    expect(api.agent.prompt).not.toHaveBeenCalled()
  })

  it('M5.2-int: FormBridge push onFormEvent vào AgentPanel, báo lỗi rõ khi thiếu bridge và xoá lỗi cũ khi retry tác vụ nền', async () => {
    const { emitFormEvent } = installNexgraph({
      ai,
      agent: {
        snapshot: vi.fn(async () => ({
          ...emptyAgentSnapshot(),
          session: { id: 'ses-1', title: 'S1', createdAt: 1, updatedAt: 1, provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm', messageCount: 0 }
        })),
        submitForm: undefined,
        unfollowTask: vi.fn()
          .mockRejectedValueOnce(new Error('Lỗi tạm thời'))
          .mockResolvedValueOnce({
            session_id: 'ses-1',
            max_depth: 2,
            max_children: 3,
            subagent_enabled: false,
            roots: []
          }),
        listBackgroundTasks: vi.fn(async () => ({
          session_id: 'ses-1',
          max_depth: 2,
          max_children: 3,
          subagent_enabled: false,
          roots: [
            {
              task_id: 't-sub-1',
              owner_web_contents_id: 1,
              session_id: 'ses-1',
              depth: 1,
              title: 'Tác vụ nền 1',
              status: 'running' as const,
              read_only: true as const,
              following: true,
              permission_intersection: ['search'],
              sources_read: [],
              children: []
            }
          ]
        }))
      }
    })
    render(<AgentPanel {...props} />)
    await box()

    // 1. Push form qua onFormEvent + báo lỗi rõ khi submitForm bridge thiếu (không đóng form im lặng)
    act(() => {
      emitFormEvent(props.projectId, {
        request_id: 'req-push-1',
        session_id: 'ses-1',
        turn_id: 'turn-1',
        idempotency_key: 'idem-1',
        title: 'Phiếu hỏi từ runtime',
        fields: [{ id: 'q1', label: 'Chọn hướng', kind: 'text', required: true }],
        status: 'pending',
        approval_granting: false
      })
    })
    expect(await screen.findByText('Phiếu hỏi từ runtime')).toBeInTheDocument()
    await userEvent.type(screen.getByLabelText(/Chọn hướng/), 'A')
    await userEvent.click(screen.getByRole('button', { name: 'Gửi trả lời' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Kênh gửi phiếu hỏi chưa sẵn sàng')
    expect(screen.getByText('Phiếu hỏi từ runtime')).toBeInTheDocument()

    // 2. Retry unfollowTask -> xoá lỗi cũ khi thành công
    await userEvent.click(screen.getByRole('button', { name: /Tác vụ nền/ }))
    const unfollowBtn = await screen.findByRole('button', { name: /Bỏ theo dõi/ })
    await userEvent.click(unfollowBtn)
    expect(await screen.findByText(/Lỗi tạm thời/)).toBeInTheDocument()
    await userEvent.click(unfollowBtn)
    await waitFor(() => expect(screen.queryByText(/Lỗi tạm thời/)).not.toBeInTheDocument())
  })
})
