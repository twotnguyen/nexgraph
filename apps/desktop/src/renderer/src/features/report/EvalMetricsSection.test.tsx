// @vitest-environment jsdom
import type { GraphNode, GraphReport } from '@nexgraph/contracts/graph-types'
import type { EvalSummaryPayload } from '@nexgraph/contracts/m5-extensions'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import { installNexgraph } from '../../test-utils'
import { EvalMetricsSection } from './EvalMetricsSection'
import { ReportView } from './ReportView'

function buildSummary(over: Partial<EvalSummaryPayload> = {}): EvalSummaryPayload {
  return {
    version: '1.0.0',
    revision: '4c0799f4abcdef',
    model_version: 'multilingual-e5-small',
    created_at: 1_763_632_800,
    k_values: [1, 5],
    tuning_approved: false,
    deferral_reason: 'RWR weights chưa thắng có ý nghĩa thống kê trên holdout (p=0.1840).',
    splits: [
      {
        split: 'dev',
        method: 'hybrid_rwr',
        baseline_method: 'bm25',
        recall_at_k: { '1': 0.55, '5': 0.85 },
        ndcg_at_k: { '1': 0.55, '5': 0.742 },
        mrr: 0.712,
        avg_latency_ms: 42,
        total_tokens: 1840,
        denominators: {
          total_queries: 24,
          labeled_queries: 22,
          paired_queries: 21,
          excluded_missing_label: 2,
          error_queries: 0,
          timeout_queries: 1
        },
        bootstrap_ci_95: {
          mrr: { low: 0.015, high: 0.112, p_value: 0.021, n: 21, seed: 42 },
          'recall@5': { low: 0.02, high: 0.18, p_value: 0.019, n: 21, seed: 42 },
          'ndcg@5': { low: 0.01, high: 0.13, p_value: 0.032, n: 21, seed: 42 }
        }
      },
      {
        split: 'holdout',
        method: 'hybrid_rwr',
        baseline_method: 'bm25',
        recall_at_k: { '1': 0.5, '5': 0.8 },
        ndcg_at_k: { '1': 0.5, '5': 0.691 },
        mrr: 0.654,
        avg_latency_ms: 47,
        total_tokens: 1920,
        denominators: {
          total_queries: 22,
          labeled_queries: 20,
          paired_queries: 19,
          excluded_missing_label: 1,
          error_queries: 1,
          timeout_queries: 0
        },
        bootstrap_ci_95: {
          mrr: { low: -0.04, high: 0.08, p_value: 0.184, n: 19, seed: 42 },
          'recall@5': { low: -0.05, high: 0.1, p_value: 0.24, n: 19, seed: 42 },
          'ndcg@5': { low: -0.03, high: 0.07, p_value: 0.29, n: 19, seed: 42 }
        }
      }
    ],
    comparisons: [
      {
        baseline: 'bm25',
        candidate: 'hybrid_rwr',
        split: 'holdout',
        regressed_queries: [
          {
            query_id: 'Q-07',
            question: 'Luồng xác thực JWT xử lý refresh token ở đâu?',
            split: 'holdout',
            baseline_rank: 1,
            candidate_rank: 4,
            rank_delta: 3,
            status: 'regressed',
            top_hit_ids: ['src/auth/jwt.ts::verifyToken#function']
          },
          {
            query_id: 'Q-12',
            question: 'Câu hỏi chưa gắn nhãn chuẩn',
            split: 'holdout',
            baseline_rank: null,
            candidate_rank: null,
            rank_delta: null,
            status: 'missing_label'
          },
          {
            query_id: 'Q-19',
            question: 'Truy vấn bị quá thời gian chờ',
            split: 'holdout',
            baseline_rank: 2,
            candidate_rank: null,
            rank_delta: null,
            status: 'timeout',
            error_detail: 'Timeout sau 3000ms khi mở rộng đồ thị RWR'
          }
        ]
      }
    ],
    ...over
  }
}

const gnode = (id: string, label: string): GraphNode => ({
  id,
  kind: 'function',
  label,
  qualified_name: label,
  language: 'typescript',
  file: 'src/auth/jwt.ts',
  line_start: 10,
  line_end: 25,
  is_test: false,
  origin: 'ast',
  signature: null,
  community: null
})

const minimalReport = (): GraphReport => ({
  god_nodes: [{ node: gnode('src/auth/jwt.ts::verifyToken#function', 'verifyToken'), degree: 8 }],
  communities: [{ id: 'com:0', label: 'Xác thực', size: 5, cohesion: 0.5 }],
  surprising: [],
  questions: [],
  benchmark: null,
  truncated: false,
  cycles: { cycles: [], total: 0 },
  freshness: { indexed_at: 1_763_632_800, index_commit: null, head_commit: null, changed_files: 0, stale: false },
  gaps: { isolated: { total: 0, nodes: [] }, ambiguous_edges: { total: 0, edges: [] } }
})

describe('EvalMetricsSection', () => {
  afterEach(() => {
    setLocale('vi')
    vi.restoreAllMocks()
  })

  it('hiển thị dev vs holdout, MRR, Recall@5, Paired Bootstrap 95% CI, denominators và huy hiệu Hoãn có điều kiện', () => {
    const summary = buildSummary()
    render(<EvalMetricsSection projectId="p1" summary={summary} />)

    const root = screen.getByRole('region', { name: 'Phòng đo đánh giá truy hồi' })
    expect(root).toHaveTextContent('Hoãn có điều kiện')
    expect(root).toHaveTextContent('RWR weights chưa thắng có ý nghĩa thống kê trên holdout (p=0.1840).')

    const devCard = within(root).getByRole('article', { name: 'Tập chỉnh (dev)' })
    expect(devCard).toHaveTextContent('0.712')
    expect(devCard).toHaveTextContent('0.850')
    expect(devCard).toHaveTextContent('CI 95%: [0.015, 0.112] (n = 21) · p=0.0210 · seed 42')
    expect(devCard).toHaveTextContent('CI 95%: [0.020, 0.180] (n = 21) · p=0.0190 · seed 42')

    const devDenom = within(devCard).getByLabelText('Mẫu số đánh giá dev')
    expect(devDenom).toHaveTextContent('24')
    expect(devDenom).toHaveTextContent('22')
    expect(devDenom).toHaveTextContent('21')
    expect(devDenom).toHaveTextContent('2')

    const holdoutCard = within(root).getByRole('article', { name: 'Tập giữ riêng (holdout)' })
    expect(holdoutCard).toHaveTextContent('0.654')
    expect(holdoutCard).toHaveTextContent('0.800')
    expect(holdoutCard).toHaveTextContent('CI 95%: [-0.040, 0.080] (n = 19) · p=0.1840 · seed 42')
  })

  it('hiển thị huy hiệu Đang bật khi tuning_approved=true', () => {
    const summary = buildSummary({
      tuning_approved: true,
      deferral_reason: null
    })
    render(<EvalMetricsSection projectId="p1" summary={summary} />)

    const root = screen.getByRole('region', { name: 'Phòng đo đánh giá truy hồi' })
    expect(root).toHaveTextContent('Đang bật')
    expect(root).not.toHaveTextContent('Hoãn có điều kiện')
  })

  it('không hiện số 0 giả khi thiếu nhãn, thiếu metric hoặc n=0 trong Paired Bootstrap CI', () => {
    const sparse = buildSummary({
      splits: [
        {
          split: 'dev',
          method: 'bm25',
          recall_at_k: { '1': null, '5': null },
          ndcg_at_k: { '1': null, '5': null },
          mrr: null,
          avg_latency_ms: null,
          total_tokens: null,
          denominators: {
            total_queries: 5,
            labeled_queries: 0,
            paired_queries: 0,
            excluded_missing_label: 5,
            error_queries: 0,
            timeout_queries: 0
          },
          bootstrap_ci_95: {
            mrr: { low: 0, high: 0, p_value: null, n: 0, seed: 42 },
            'recall@5': null
          }
        }
      ],
      comparisons: [
        {
          baseline: 'bm25',
          candidate: 'bm25',
          split: 'dev',
          regressed_queries: [
            {
              query_id: 'Q-EMPTY',
              question: 'Thiếu nhãn hoàn toàn',
              split: 'dev',
              baseline_rank: null,
              candidate_rank: null,
              rank_delta: null,
              status: 'missing_label'
            }
          ]
        }
      ]
    })

    render(<EvalMetricsSection projectId="p1" summary={sparse} />)

    const devCard = screen.getByRole('article', { name: 'Tập chỉnh (dev)' })
    expect(devCard).toHaveTextContent('—')
    expect(devCard).toHaveTextContent('CI 95%: — (n = 0)')
    expect(devCard).not.toHaveTextContent('0.000')
    expect(devCard).not.toHaveTextContent('[0.000, 0.000]')

    const holdoutCard = screen.getByRole('article', { name: 'Tập giữ riêng (holdout)' })
    expect(holdoutCard).toHaveTextContent('Không nội suy hoặc điền 0 thay thế')

    const deltaRegion = screen.getByRole('region', { name: 'Bảng chênh lệch từng truy vấn' })
    expect(deltaRegion).toHaveTextContent('— → —')
    expect(deltaRegion).not.toHaveTextContent('#0')
  })

  it('hiển thị trạng thái trống rõ ràng khi summary=null ở cả standalone và embedded', () => {
    const { rerender } = render(<EvalMetricsSection projectId="p1" summary={null} />)
    expect(screen.getByText(/Chưa có báo cáo đánh giá truy hồi offline/)).toBeInTheDocument()

    rerender(<EvalMetricsSection projectId="p1" summary={null} embedded />)
    const embeddedRegion = screen.getByRole('region', { name: 'Phòng đo đánh giá truy hồi' })
    expect(embeddedRegion).toHaveTextContent(/Chưa có báo cáo đánh giá truy hồi offline/)
    expect(within(embeddedRegion).getByRole('button', { name: 'Kiểm tra lại' })).toBeInTheDocument()
  })

  it('lọc bảng query delta theo trạng thái/tìm kiếm, mở node và hỏi Nex', async () => {
    const user = userEvent.setup()
    const onOpenNode = vi.fn()
    const onAsk = vi.fn()
    render(
      <EvalMetricsSection
        projectId="p1"
        summary={buildSummary()}
        onOpenNode={onOpenNode}
        onAsk={onAsk}
      />
    )

    const deltaRegion = screen.getByRole('region', { name: 'Bảng chênh lệch từng truy vấn' })
    expect(deltaRegion).toHaveTextContent('Q-07')
    expect(deltaRegion).toHaveTextContent('Q-12')
    expect(deltaRegion).toHaveTextContent('Q-19')
    expect(deltaRegion).toHaveTextContent('Timeout sau 3000ms khi mở rộng đồ thị RWR')

    await user.click(within(deltaRegion).getByRole('button', { name: 'src/auth/jwt.ts::verifyToken#function' }))
    expect(onOpenNode).toHaveBeenCalledWith('src/auth/jwt.ts::verifyToken#function')

    await user.selectOptions(within(deltaRegion).getByRole('combobox', { name: 'Lọc theo trạng thái câu hỏi' }), 'regressed')
    expect(deltaRegion).toHaveTextContent('Q-07')
    expect(deltaRegion).not.toHaveTextContent('Q-12')
    expect(deltaRegion).not.toHaveTextContent('Q-19')

    await user.click(within(deltaRegion).getByRole('button', { name: 'Hỏi Nex' }))
    expect(onAsk).toHaveBeenCalledWith(expect.stringContaining('Q-07'))
  })

  it('chuyển đổi giữa nhiều phương án đánh giá trong cùng payload', async () => {
    const user = userEvent.setup()
    const multi = buildSummary({
      splits: [
        ...buildSummary().splits,
        {
          split: 'dev',
          method: 'semantic_e5',
          baseline_method: 'bm25',
          recall_at_k: { '5': 0.91 },
          ndcg_at_k: { '5': 0.805 },
          mrr: 0.777,
          denominators: {
            total_queries: 24,
            labeled_queries: 24,
            paired_queries: 24,
            excluded_missing_label: 0,
            error_queries: 0,
            timeout_queries: 0
          }
        }
      ]
    })

    render(<EvalMetricsSection projectId="p1" summary={multi} />)
    await user.click(screen.getByRole('button', { name: 'semantic_e5' }))
    const devCard = screen.getByRole('article', { name: 'Tập chỉnh (dev)' })
    expect(devCard).toHaveTextContent('0.777')
    expect(devCard).toHaveTextContent('0.910')
  })

  it('không nuốt lỗi IPC: hiện role="alert" và tải lại thành công khi bấm Thử lại', async () => {
    const user = userEvent.setup()
    const loadSummary = vi
      .fn()
      .mockRejectedValueOnce(new Error('eval stats endpoint timeout'))
      .mockResolvedValueOnce(buildSummary())

    render(<EvalMetricsSection projectId="p1" loadSummary={loadSummary} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('eval stats endpoint timeout')

    await user.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByText('0.712')).toBeInTheDocument()
  })

  it('kích hoạt chế độ compact ở độ rộng hẹp (<= 720px, tương ứng 1024×700 / 1023×700) không tràn ngang', () => {
    let observerCb: ((entries: ResizeObserverEntry[]) => void) | null = null
    class MockResizeObserver {
      constructor(cb: (entries: ResizeObserverEntry[]) => void) {
        observerCb = cb
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)

    render(<EvalMetricsSection projectId="p1" summary={buildSummary()} />)
    const root = screen.getByRole('region', { name: 'Phòng đo đánh giá truy hồi' })
    expect(root.classList.contains('is-compact')).toBe(false)

    act(() => {
      observerCb?.([{ contentRect: { width: 640 } } as ResizeObserverEntry])
    })
    expect(root.classList.contains('is-compact')).toBe(true)

    act(() => {
      observerCb?.([{ contentRect: { width: 1120 } } as ResizeObserverEntry])
    })
    expect(root.classList.contains('is-compact')).toBe(false)
  })

  it('tích hợp gọn trong ReportView: đọc graph.stats(sections=eval) và hiện lỗi IPC nếu thất bại', async () => {
    const statsFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('eval section unavailable'))
      .mockResolvedValueOnce({
        files: 12,
        nodes_by_kind: {},
        edges_by_type: {},
        languages: {},
        unresolved: 0,
        eval: buildSummary()
      })

    installNexgraph({
      graph: {
        report: vi.fn(async () => minimalReport()),
        stats: statsFn
      }
    })

    const user = userEvent.setup()
    render(
      <ReportView
        projectId="p1"
        onOpenNode={vi.fn()}
        onAsk={vi.fn()}
        onExportMarkdown={vi.fn()}
        onExportCommunity={vi.fn()}
      />
    )

    const evalRegion = await screen.findByRole('region', { name: 'Phòng đo đánh giá truy hồi' })
    expect(await within(evalRegion).findByRole('alert')).toHaveTextContent('eval section unavailable')
    expect(statsFn).toHaveBeenCalledWith('p1', { sections: ['eval'] })

    await user.click(within(evalRegion).getByRole('button', { name: 'Thử lại' }))
    expect(await within(evalRegion).findByText('0.712')).toBeInTheDocument()
    expect(evalRegion).toHaveTextContent('Hoãn có điều kiện')
  })

  it('không crash khi split thiếu denominators hoặc thiếu từng trường denominators', () => {
    const missingDenomSummary = buildSummary({
      splits: [
        {
          split: 'dev',
          method: 'bm25',
          recall_at_k: { '5': 0.8 },
          ndcg_at_k: { '5': 0.7 },
          mrr: 0.65,
          denominators: undefined as unknown as EvalSummaryPayload['splits'][number]['denominators']
        },
        {
          split: 'holdout',
          method: 'bm25',
          recall_at_k: { '5': 0.75 },
          ndcg_at_k: { '5': 0.66 },
          mrr: 0.61,
          denominators: {
            total_queries: 20
          } as unknown as EvalSummaryPayload['splits'][number]['denominators']
        }
      ]
    })

    render(<EvalMetricsSection projectId="p1" summary={missingDenomSummary} />)

    const devCard = screen.getByRole('article', { name: 'Tập chỉnh (dev)' })
    expect(devCard).toHaveTextContent('Thiếu dữ liệu mẫu số cho Tập chỉnh (dev). Không hiển thị số 0 giả.')

    const holdoutCard = screen.getByRole('article', { name: 'Tập giữ riêng (holdout)' })
    const holdoutDenom = within(holdoutCard).getByLabelText('Mẫu số đánh giá holdout')
    expect(holdoutDenom).toHaveTextContent('20')
    expect(holdoutDenom).toHaveTextContent('—')
  })

  it('hiển thị trạng thái chờ rõ ràng khi status === "not_run", bỏ 1970 và khử lặp tiền tố Hoãn có điều kiện', () => {
    const notRunPayload = buildSummary({
      created_at: 0,
      splits: [],
      comparisons: [],
      tuning_approved: false,
      deferral_reason: 'Hoãn có điều kiện: chưa có báo cáo đánh giá offline đã kiểm định.'
    }) as EvalSummaryPayload & { status: string }
    notRunPayload.status = 'not_run'

    render(<EvalMetricsSection projectId="p1" summary={notRunPayload} embedded />)

    const root = screen.getByRole('region', { name: 'Phòng đo đánh giá truy hồi' })
    expect(root).toHaveTextContent('Chưa có lượt chạy đánh giá nào')
    expect(root).toHaveTextContent('Hoãn có điều kiện: chưa có báo cáo đánh giá offline đã kiểm định.')
    expect(root.textContent).not.toContain('Hoãn có điều kiện: Hoãn có điều kiện:')
    expect(root.textContent).not.toContain('1970')
    expect(within(root).queryByRole('article', { name: 'Tập chỉnh (dev)' })).toBeNull()
    expect(within(root).queryByRole('article', { name: 'Tập giữ riêng (holdout)' })).toBeNull()
    expect(within(root).queryByRole('region', { name: 'Bảng chênh lệch từng truy vấn' })).toBeNull()
  })
})
