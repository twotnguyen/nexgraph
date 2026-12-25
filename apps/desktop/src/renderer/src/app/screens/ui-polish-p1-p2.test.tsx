// @vitest-environment jsdom
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ArchEvidence, FlowStep, GraphNode, GraphReport } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

vi.mock('../../features/architecture/layout/elkLayoutService', async () => ({
  layoutDiagram: async (nodes: { id: string }[]) => ({
    pos: Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 220, y: 0 }])),
    routes: {}
  })
}))

import { GraphCanvas } from '../../features/graph/GraphCanvas'
import { EvidencePopover } from '../../features/architecture/EvidencePopover'
import { FlowStepPanel } from '../../features/flows/FlowStepPanel'
import { NodeInspector } from '../../features/graph/NodeInspector'
import { ReportView } from '../../features/report/ReportView'
import { IntegrationsDialog } from '../../features/overview/IntegrationsDialog'
import { ConsentDialog } from '../../features/chat/ConsentDialog'
import { IndexingStepper } from './IndexingScreen'
import { useAgentWorkbench } from '../../features/agent/useAgentWorkbench'
import { WorkbenchStatus } from '../../features/agent/WorkbenchControls'

const gnode = (id: string, over: Partial<GraphNode> = {}): GraphNode => ({
  id, kind: 'method', label: id, qualified_name: id, language: 'typescript',
  file: 'src/auth.ts', line_start: 10, line_end: 20, is_test: false, origin: 'ast', signature: null, community: null, ...over
})

afterEach(() => { vi.restoreAllMocks() })

describe('Hoàn thiện UI/UX P1 & P2', () => {
  it('GraphCanvas ở chế độ Luồng chỉ tô strong cho bước hiện tại, tách màu visited và trung tính cho bước sau', async () => {
    installNexgraph()
    const n1 = gnode('s1', { label: 'AuthController.signIn()' })
    const n2 = gnode('s2', { label: 'AuthService.signIn()' })
    const n3 = gnode('s3', { label: 'JwtService.sign()' })
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          projectId="p1"
          startNodeId="s1"
          overlay={{ nodes: [n1, n2, n3], edges: [] }}
          highlights={{ s1: 'visited', s2: 'current' }}
          hideBackToRoot
        />
      </div>
    )
    await screen.findByText('AuthService.signIn()')
    const boxOf = (label: string) => screen.getByText(label).closest('.box-node') as HTMLElement
    expect(boxOf('AuthController.signIn()').style.getPropertyValue('--node-c')).toBe('var(--teal)')
    expect(boxOf('AuthController.signIn()')).not.toHaveClass('strong')
    expect(boxOf('AuthService.signIn()').style.getPropertyValue('--node-c')).toBe('var(--magenta)')
    expect(boxOf('AuthService.signIn()')).toHaveClass('strong')
    expect(boxOf('JwtService.sign()')).not.toHaveClass('strong')
    expect(screen.queryByRole('button', { name: 'Về gốc' })).toBeNull()
  })

  it('EvidencePopover hiển thị nhãn nguồn/đích dễ đọc và khử dòng IMPORTS tệp trùng cùng dòng', () => {
    const items: ArchEvidence[] = [
      {
        edge: { id: 1, source: 'src_apps_access#file', target: 'src_common_parse_id_pipe_parseidpipe#class', type: 'IMPORTS', subtype: null, confidence: 'EXTRACTED', confidence_score: 1, origin: 'ast', evidence: { file: 'src/apps/access.ts', line: 3, col: 0 } },
        file: 'src/apps/access.ts', line: 3, source_label: 'access.ts', target_label: 'ParseIdPipe', target_file: 'src/common/parse-id.pipe.ts'
      },
      {
        edge: { id: 2, source: 'src_apps_access#file', target: 'src_common_parse_id_pipe#file', type: 'IMPORTS', subtype: null, confidence: 'EXTRACTED', confidence_score: 1, origin: 'ast', evidence: { file: 'src/apps/access.ts', line: 3, col: 0 } },
        file: 'src/apps/access.ts', line: 3, source_label: 'access.ts', target_label: 'parse-id.pipe.ts', target_file: 'src/common/parse-id.pipe.ts'
      }
    ]
    render(<EvidencePopover items={items} loading={false} error={null} onOpenNode={() => {}} onClose={() => {}} />)
    expect(screen.getByText('access.ts → ParseIdPipe')).toBeInTheDocument()
    expect(screen.queryByText(/src_common_parse_id_pipe/)).toBeNull()
    expect(screen.queryByText('access.ts → parse-id.pipe.ts')).toBeNull()
  })

  it('FlowStepPanel dùng display_label và caller_label dễ đọc thay cho id nút thô', () => {
    const steps: FlowStep[] = [
      { order: 0, depth: 0, node: gnode('src_apps_auth_controller_signin#method', { label: '.signIn()' }), caller: null, line: null, display_label: 'AuthController.signIn()', caller_label: null },
      { order: 1, depth: 1, node: gnode('src_apps_auth_service_signin#method', { label: '.signIn()' }), caller: 'src_apps_auth_controller_signin#method', line: 28, display_label: 'AuthService.signIn()', caller_label: 'AuthController.signIn()' }
    ]
    render(
      <FlowStepPanel
        steps={steps}
        currentIndex={1}
        onSelectStep={() => {}}
        onOpenCode={() => {}}
        onOpenNode={() => {}}
      />
    )
    expect(screen.getAllByText('AuthService.signIn()').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('được gọi từ AuthController.signIn(), dòng 28 (src/auth.ts:28:1)')).toBeInTheDocument()
    expect(screen.queryByText(/src_apps_auth_controller_signin/)).toBeNull()
  })

  it('NodeInspector có nút đóng và định dạng tên cộng đồng sạch không lặp chữ cụm', async () => {
    installNexgraph({
      graph: {
        explain: vi.fn(async () => ({
          node: gnode('n1', { label: 'AuthService' }),
          degree: 12,
          community: { id: 'com:15', label: 'Community 15' },
          groups: []
        }))
      }
    })
    const onClose = vi.fn()
    render(<NodeInspector node={gnode('n1', { label: 'AuthService' })} projectId="p1" onClose={onClose} />)
    expect(await screen.findByText('12 liên kết · Cộng đồng 15')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Đóng chi tiết nút' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('ReportView gộp bảng Cộng đồng trên 10 mục và cho mở rộng/thu gọn, ẩn tên tệp ảo', async () => {
    const report: GraphReport = {
      god_nodes: [],
      communities: Array.from({ length: 12 }, (_, i) => ({ id: `com:${i}`, label: `Community ${i}`, size: 20 - i, cohesion: 0.5 })),
      surprising: [],
      questions: [],
      benchmark: null,
      truncated: false,
      cycles: { cycles: [], total: 0 },
      freshness: { indexed_at: null, index_commit: null, head_commit: null, changed_files: 0, stale: false },
      gaps: { isolated: { total: 1, nodes: [gnode('ext', { label: 'Ext', file: '__(graphify-external)', line_start: 1 })] }, ambiguous_edges: { total: 0, edges: [] } }
    }
    installNexgraph({ graph: { report: vi.fn(async () => report) } })
    render(<ReportView projectId="p1" onOpenNode={() => {}} onAsk={() => {}} onExportMarkdown={() => {}} onExportCommunity={() => {}} />)
    expect(await screen.findByText('Cộng đồng 0')).toBeInTheDocument()
    expect(screen.queryByText('Cộng đồng 11')).toBeNull()
    expect(screen.getByText('Thư viện ngoài')).toBeInTheDocument()
    expect(screen.queryByText(/graphify-external/)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Xem tất cả 12 cộng đồng' }))
    expect(screen.getByText('Cộng đồng 11')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Thu gọn' }))
    expect(screen.queryByText('Cộng đồng 11')).toBeNull()
  })

  it('IntegrationsDialog và ConsentDialog đặt thanh nút hành động trong footer chuẩn modal', async () => {
    installNexgraph({
      mcp: {
        plan: vi.fn(async () => [{ agent: 'claude' as const, part: 'mcp' as const, path: '.mcp.json', exists: false, status: 'new' as const, after: '{}', snippet: '{}' }])
      }
    })
    const { container, unmount } = render(
      <IntegrationsDialog
        project={{ project_id: 'p1', path: '/tmp/demo', name: 'demo', storage: 'in_project' }}
        onClose={() => {}}
      />
    )
    await screen.findByText('.mcp.json')
    const footer = container.querySelector('.modal > footer')
    expect(footer).not.toBeNull()
    expect(within(footer as HTMLElement).getByRole('button', { name: 'Ghi các tệp này' })).toBeInTheDocument()
    unmount()

    const { unmount: unmountConsent } = render(
      <ConsentDialog
        project="demo"
        target={{ runtime: 'nex', provider: 'openai', baseUrl: 'https://api.example.com' }}
        model="gpt-5"
        onOk={() => {}}
        onCancel={() => {}}
      />
    )
    const consentDialog = screen.getByRole('dialog')
    const consentFooter = consentDialog.querySelector('footer')
    expect(consentFooter).not.toBeNull()
    expect(consentDialog.closest('.modal-backdrop')).toHaveClass('modal-backdrop--elevated')
    expect(document.body.dataset.modalOpen).toBe('true')
    expect(within(consentFooter as HTMLElement).getByRole('button', { name: 'Hủy' })).toBeInTheDocument()
    expect(within(consentFooter as HTMLElement).getByRole('button', { name: 'Đồng ý và gửi' })).toBeInTheDocument()
    unmountConsent()
    expect(document.body.dataset.modalOpen).toBeUndefined()
  })

  it('IndexingStepper không tô active khi lập chỉ mục đã hủy/lỗi', () => {
    const { container } = render(<IndexingStepper activeIndex={0} completed={false} halted />)
    const statuses = [...container.querySelectorAll('.idx-step')].map((el) => el.getAttribute('data-status'))
    expect(statuses).toEqual(['pending', 'pending', 'pending', 'pending'])
  })

  it('WorkbenchStatus xoá thông báo Đang thử lại khi lượt chạy kết thúc lỗi', async () => {
    const { emitAgent } = installNexgraph()
    function Harness() {
      const work = useAgentWorkbench('p1', () => {})
      return <WorkbenchStatus projectId="p1" work={work} busy={false} />
    }
    render(<Harness />)
    act(() => emitAgent('p1', { type: 'retry', attempt: 2, maxAttempts: 2, delayMs: 2000, message: 'timeout' }))
    expect(screen.getByRole('status')).toHaveTextContent('Đang thử lại 2/2 sau 2 giây.')
    act(() => emitAgent('p1', { type: 'error', code: 'provider_error', message: 'Mất kết nối' }))
    expect(screen.queryByText(/Đang thử lại/)).toBeNull()
  })
})
