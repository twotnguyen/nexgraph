// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdvisorReport, UpgradeSuggestion } from '@nexgraph/contracts/advisor-types'
import { emptyAdvisorReport, installNexgraph } from '../../test-utils'
import { registerHandler, setPlatformOverrideForTest } from '../../shared/lib/commands'
import { setLocale } from '../../shared/lib/locale'
import { UpgradeAdvisorView } from './UpgradeAdvisorView'

afterEach(() => { setLocale('vi'); setPlatformOverrideForTest(null) })

const sampleSuggestions: UpgradeSuggestion[] = [
  {
    id: 'rule:t1:test_gaps',
    tier: 1,
    source: 'graph_rule',
    category: 'testing',
    priority: 'P0',
    effort: 'S',
    title: 'Bổ sung kiểm thử cho 2 điểm vào',
    problem: 'Các hàm trọng yếu chưa có TESTED_BY.',
    recommendation: 'Viết unit test cho các entrypoint chính.',
    steps: ['Tạo tệp test', 'Chạy lại pytest'],
    expected_impact: 'Giảm rủi ro hồi quy',
    evidence: [
      { label: 'handle_order', node_id: 'src/orders.py::handle_order#function', file: 'src/orders.py', line: 18, verified: true }
    ],
    status: 'open'
  },
  {
    id: 'rule:t2:import_cycles',
    tier: 2,
    source: 'graph_rule',
    category: 'modularity',
    priority: 'P1',
    effort: 'M',
    title: 'Phá vỡ 1 vòng lặp phụ thuộc import',
    problem: 'src/a.py và src/b.py import vòng.',
    recommendation: 'Tách kiểu dùng chung sang mô-đun lá.',
    steps: ['Tạo src/types.py', 'Cập nhật import'],
    expected_impact: 'Giảm phụ thuộc chéo',
    evidence: [
      { label: 'hub_node', node_id: 'src/a.py::hub#class', file: null, line: null, verified: true }
    ],
    status: 'open'
  },
  {
    id: 'rule:t3:arch_boundaries',
    tier: 3,
    source: 'graph_rule',
    category: 'architecture',
    priority: 'P2',
    effort: 'L',
    title: 'Chuẩn hóa ranh giới domain (Layered)',
    problem: 'Cần củng cố ranh giới tầng.',
    recommendation: 'Bổ sung kiểm tra biên phụ thuộc trong CI.',
    steps: ['Tài liệu hóa ranh giới', 'Thêm import-linter'],
    expected_impact: 'Giữ kiến trúc sạch dài hạn',
    evidence: [],
    status: 'open'
  }
]

const sampleReport = (over: Partial<AdvisorReport> = {}): AdvisorReport =>
  emptyAdvisorReport({
    health: {
      overall_score: 72,
      axes: { architecture: 78, modularity: 66, database: null, testing: 70 },
      metrics: { god_nodes: 1, cycles: 1, isolated_nodes: 2, layer_violations: 1, test_gaps: 2, db_issues: 0 }
    },
    suggestions: sampleSuggestions,
    ...over
  })

describe('UpgradeAdvisorView', () => {
  it('hiển thị ngay Health Score 4 trục (Không có DB khi database=null) và 3 cấp gợi ý nền offline', async () => {
    const { api } = installNexgraph({
      advisor: { get: vi.fn(async () => sampleReport()) },
      graph: { architecture: vi.fn(async () => ({ parent: null, blocks: [{ id: 'dir:src', label: 'src', kind: 'directory' as const, size: 4, symbols: 10, drillable: true }], links: [] })) }
    })

    const onOpenCode = vi.fn()
    const onOpenNode = vi.fn()
    const onAskNex = vi.fn()
    render(
      <UpgradeAdvisorView
        projectId="p1"
        projectName="demo"
        onOpenCode={onOpenCode}
        onOpenNode={onOpenNode}
        onAskNex={onAskNex}
      />
    )

    expect(await screen.findByText('Cố vấn nâng cấp dự án')).toBeInTheDocument()
    expect(screen.getByText('Không có DB')).toBeInTheDocument()
    expect(screen.getByText('72')).toBeInTheDocument()
    expect(screen.getByText(/Phạm vi chấm điểm:.*Báo cáo/)).toBeInTheDocument()
    const metricsList = screen.getByRole('list', { name: 'Chỉ số tín hiệu đồ thị' })
    const isolatedItem = within(metricsList).getByText('Điểm cô lập').closest('[role="listitem"]') as HTMLElement
    expect(isolatedItem).toHaveAttribute('title', expect.stringContaining('Báo cáo'))
    expect(api.advisor.analyze).not.toHaveBeenCalled()

    // Đủ cả 3 cấp độ.
    expect(screen.getByText('Cấp độ 1 — Nền tảng & Vệ sinh mã nguồn')).toBeInTheDocument()
    expect(screen.getByText('Cấp độ 2 — Cấu trúc, Coupling & Hiệu năng')).toBeInTheDocument()
    expect(screen.getByText('Cấp độ 3 — Kiến trúc, Bảo mật & Mở rộng dài hạn')).toBeInTheDocument()

    // Bấm evidence chip có file -> mở Monaco đúng dòng; chip chỉ có node_id -> mở nút đồ thị.
    await userEvent.click(screen.getByRole('button', { name: /handle_order/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/orders.py', 18)

    await userEvent.click(screen.getByRole('button', { name: /hub_node/ }))
    expect(onOpenNode).toHaveBeenCalledWith('src/a.py::hub#class')

    // 1-click Nex: Lập kế hoạch (plan) & Nhờ Nex thực hiện (edit).
    const planButtons = screen.getAllByRole('button', { name: 'Lập kế hoạch với Nex' })
    await userEvent.click(planButtons[0])
    expect(onAskNex).toHaveBeenCalledWith(
      expect.stringContaining('Bổ sung kiểm thử cho 2 điểm vào'),
      { mode: 'plan', context: { kind: 'advisor', suggestionId: 'rule:t1:test_gaps', label: 'Bổ sung kiểm thử cho 2 điểm vào' } }
    )

    const editButtons = screen.getAllByRole('button', { name: 'Nhờ Nex thực hiện' })
    await userEvent.click(editButtons[0])
    expect(onAskNex).toHaveBeenCalledWith(
      expect.stringContaining('Bổ sung kiểm thử cho 2 điểm vào'),
      { mode: 'edit', context: { kind: 'advisor', suggestionId: 'rule:t1:test_gaps', label: 'Bổ sung kiểm thử cho 2 điểm vào' } }
    )
  })

  it('lọc theo cấp độ, ưu tiên, phạm vi và đánh dấu trạng thái xong / bỏ qua', async () => {
    const report = sampleReport()
    const setStatus = vi.fn(async (_pid: string, id: string, status: 'open' | 'done' | 'dismissed') =>
      sampleReport({ suggestions: report.suggestions.map((s) => (s.id === id ? { ...s, status } : s)) })
    )
    const get = vi.fn(async () => report)
    installNexgraph({
      advisor: { get, setStatus },
      graph: { architecture: vi.fn(async () => ({ parent: null, blocks: [{ id: 'dir:src', label: 'src', kind: 'directory' as const, size: 4, symbols: 10, drillable: true }], links: [] })) }
    })

    render(
      <UpgradeAdvisorView
        projectId="p1"
        projectName="demo"
        onOpenCode={vi.fn()}
        onOpenNode={vi.fn()}
        onAskNex={vi.fn()}
      />
    )
    await screen.findByText('Bổ sung kiểm thử cho 2 điểm vào')

    // Lọc Cấp 2.
    await userEvent.click(screen.getByRole('button', { name: 'Cấp 2 (1)' }))
    expect(screen.queryByText('Bổ sung kiểm thử cho 2 điểm vào')).not.toBeInTheDocument()
    expect(screen.getByText('Phá vỡ 1 vòng lặp phụ thuộc import')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Tất cả cấp (3)' }))
    await userEvent.click(screen.getByRole('button', { name: 'P0' }))
    expect(screen.getByText('Bổ sung kiểm thử cho 2 điểm vào')).toBeInTheDocument()
    expect(screen.queryByText('Chuẩn hóa ranh giới domain (Layered)')).not.toBeInTheDocument()

    // Đánh dấu xong.
    await userEvent.click(screen.getByRole('button', { name: 'Đánh dấu xong' }))
    expect(setStatus).toHaveBeenCalledWith('p1', 'rule:t1:test_gaps', 'done', { scope: 'all', lang: 'vi' })
    expect(await screen.findByRole('button', { name: 'Mở lại' })).toBeInTheDocument()

    // Đổi phạm vi phân tích.
    const scopeSelect = await screen.findByRole('combobox', { name: 'Phạm vi phân tích' })
    await waitFor(() => expect(within(scopeSelect).getByRole('option', { name: 'src' })).toBeInTheDocument())
    await userEvent.selectOptions(scopeSelect, 'dir:src')
    await waitFor(() => expect(get).toHaveBeenCalledWith('p1', { scope: 'dir:src', lang: 'vi' }))
  })

  it('luồng phân tích sâu bằng AI mở ConsentDialog khi gặp consent_required và tự chạy lại sau khi đồng ý', async () => {
    const aiTarget = { runtime: 'nex' as const, provider: 'opencode', baseUrl: 'nex-free:opencode', freeTier: true }
    const aiReport = sampleReport({
      model_label: 'opencode / gpt-free',
      stale_against_graph: true,
      suggestions: [
        ...sampleSuggestions,
        {
          id: 'ai:t2:1:decouple-auth',
          tier: 2,
          source: 'ai_nex',
          category: 'security',
          priority: 'P0',
          effort: 'M',
          title: 'Tách middleware xác thực tập trung',
          problem: 'Logic kiểm tra token rải rác.',
          recommendation: 'Gom về một guard duy nhất.',
          steps: ['Tạo AuthGuard', 'Gắn vào mọi route'],
          expected_impact: 'Giảm rủi ro bỏ sót phân quyền',
          evidence: [{ label: 'src/orders.py:10', file: 'src/orders.py', line: 10, verified: true }],
          status: 'open'
        }
      ]
    })

    const consentErr = Object.assign(new Error('Chưa đồng ý gửi dữ liệu'), { code: 'consent_required' })
    const analyze = vi.fn()
      .mockRejectedValueOnce(consentErr)
      .mockResolvedValueOnce(aiReport)
    const grantConsent = vi.fn(async () => {})

    installNexgraph({
      advisor: { get: vi.fn(async () => sampleReport()), analyze },
      ai: {
        getSettings: vi.fn(async () => ({ ...aiTarget, model: 'gpt-free', hasKey: true })),
        grantConsent
      }
    })

    render(
      <UpgradeAdvisorView
        projectId="p1"
        projectName="demo"
        onOpenCode={vi.fn()}
        onOpenNode={vi.fn()}
        onAskNex={vi.fn()}
      />
    )
    await screen.findByText('Bổ sung kiểm thử cho 2 điểm vào')

    await userEvent.click(screen.getByRole('button', { name: 'Phân tích sâu bằng AI (Nex)' }))
    const dialog = await screen.findByRole('dialog', { name: 'Gửi dữ liệu tới nhà cung cấp AI' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Đồng ý và gửi' }))

    await waitFor(() => expect(grantConsent).toHaveBeenCalledWith('p1', aiTarget))
    await waitFor(() => expect(analyze).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('Tách middleware xác thực tập trung')).toBeInTheDocument()
    expect(screen.getByText('AI: opencode / gpt-free')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Phân tích lại bằng AI' })).toBeInTheDocument()
  })

  it('cho phép hủy lượt phân tích AI đang chạy', async () => {
    let rejectAnalyze!: (e: unknown) => void
    const analyze = vi.fn(() => new Promise<AdvisorReport>((_res, rej) => { rejectAnalyze = rej }))
    const cancel = vi.fn(async () => {
      rejectAnalyze(Object.assign(new Error('Đã hủy'), { code: 'ai_cancelled' }))
    })
    installNexgraph({
      advisor: { get: vi.fn(async () => sampleReport()), analyze, cancel }
    })

    render(
      <UpgradeAdvisorView
        projectId="p1"
        projectName="demo"
        onOpenCode={vi.fn()}
        onOpenNode={vi.fn()}
        onAskNex={vi.fn()}
      />
    )
    await screen.findByText('Bổ sung kiểm thử cho 2 điểm vào')

    await userEvent.click(screen.getByRole('button', { name: 'Phân tích sâu bằng AI (Nex)' }))
    const cancelBtn = await screen.findByRole('button', { name: 'Hủy phân tích AI' })
    await userEvent.click(cancelBtn)
    expect(cancel).toHaveBeenCalledWith('p1')
    expect(await screen.findByRole('button', { name: 'Phân tích sâu bằng AI (Nex)' })).toBeInTheDocument()
  })

  it('phím tắt Advisor: Ctrl+Alt+Enter chạy/huỷ AI, / & Mod+F lọc, ? mở Cheatsheet, thẻ gợi ý hỗ trợ Enter/P/E/D/X', async () => {
    setPlatformOverrideForTest(false)
    let rejectAnalyze!: (e: unknown) => void
    const analyze = vi.fn(() => new Promise<AdvisorReport>((_res, rej) => { rejectAnalyze = rej }))
    const cancel = vi.fn(async () => {
      rejectAnalyze(Object.assign(new Error('Đã hủy'), { code: 'ai_cancelled' }))
    })
    const setStatus = vi.fn(async (_pid: string, id: string, status: 'open' | 'done' | 'dismissed') =>
      sampleReport({ suggestions: sampleSuggestions.map((s) => (s.id === id ? { ...s, status } : s)) })
    )
    const onOpenCode = vi.fn()
    const onOpenNode = vi.fn()
    const onAskNex = vi.fn()
    const onOpenShortcuts = vi.fn()
    const unregisterCheatsheet = registerHandler('help.shortcuts', onOpenShortcuts)

    installNexgraph({
      advisor: { get: vi.fn(async () => sampleReport()), analyze, cancel, setStatus }
    })

    const { container } = render(
      <UpgradeAdvisorView
        projectId="p1"
        projectName="demo"
        onOpenCode={onOpenCode}
        onOpenNode={onOpenNode}
        onAskNex={onAskNex}
      />
    )
    await screen.findByText('Bổ sung kiểm thử cho 2 điểm vào')

    const advisorRoot = container.querySelector('.advisor-view') as HTMLElement
    // / và Ctrl+F focus ô lọc; ? mở bảng phím tắt.
    fireEvent.keyDown(advisorRoot, { key: '/', code: 'Slash' })
    const searchInput = screen.getByRole('searchbox', { name: 'Lọc gợi ý nâng cấp' })
    expect(searchInput).toHaveFocus()

    // Khi đang ở ô lọc (inputFocus), phím đơn P/E/D/X không kích hoạt hành động thẻ.
    fireEvent.keyDown(searchInput, { key: 'p', code: 'KeyP' })
    expect(onAskNex).not.toHaveBeenCalled()

    // Lọc bằng chữ
    await userEvent.type(searchInput, 'vòng lặp')
    expect(screen.queryByText('Bổ sung kiểm thử cho 2 điểm vào')).not.toBeInTheDocument()
    expect(screen.getByText('Phá vỡ 1 vòng lặp phụ thuộc import')).toBeInTheDocument()
    await userEvent.clear(searchInput)
    expect(screen.getByText('Bổ sung kiểm thử cho 2 điểm vào')).toBeInTheDocument()

    // Mod+F từ thẻ vẫn focus lại ô lọc.
    const firstCard = container.querySelector('[data-suggestion-id="rule:t1:test_gaps"]') as HTMLElement
    firstCard.focus()
    fireEvent.keyDown(firstCard, { key: 'f', code: 'KeyF', ctrlKey: true })
    expect(searchInput).toHaveFocus()

    // Focus thẻ gợi ý: ? mở cheatsheet, Enter mở bằng chứng, P lập kế hoạch, E nhờ sửa, D xong, X bỏ qua.
    firstCard.focus()
    fireEvent.keyDown(firstCard, { key: '?', code: 'Slash', shiftKey: true })
    expect(onOpenShortcuts).toHaveBeenCalledOnce()

    fireEvent.keyDown(firstCard, { key: 'Enter', code: 'Enter' })
    expect(onOpenCode).toHaveBeenCalledWith('src/orders.py', 18)

    fireEvent.keyDown(firstCard, { key: 'p', code: 'KeyP' })
    expect(onAskNex).toHaveBeenLastCalledWith(
      expect.stringContaining('Bổ sung kiểm thử cho 2 điểm vào'),
      expect.objectContaining({ mode: 'plan' })
    )

    fireEvent.keyDown(firstCard, { key: 'e', code: 'KeyE' })
    expect(onAskNex).toHaveBeenLastCalledWith(
      expect.stringContaining('Bổ sung kiểm thử cho 2 điểm vào'),
      expect.objectContaining({ mode: 'edit' })
    )

    fireEvent.keyDown(firstCard, { key: 'd', code: 'KeyD' })
    await waitFor(() => expect(setStatus).toHaveBeenCalledWith('p1', 'rule:t1:test_gaps', 'done', { scope: 'all', lang: 'vi' }))

    const secondCard = container.querySelector('[data-suggestion-id="rule:t2:import_cycles"]') as HTMLElement
    secondCard.focus()
    fireEvent.keyDown(secondCard, { key: 'x', code: 'KeyX' })
    await waitFor(() => expect(setStatus).toHaveBeenCalledWith('p1', 'rule:t2:import_cycles', 'dismissed', { scope: 'all', lang: 'vi' }))

    // Ctrl+Alt+Enter chạy phân tích sâu AI, bấm lần nữa để hủy.
    fireEvent.keyDown(advisorRoot, { key: 'Enter', code: 'Enter', ctrlKey: true, altKey: true })
    await waitFor(() => expect(analyze).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: 'Hủy phân tích AI' })).toBeInTheDocument()

    fireEvent.keyDown(advisorRoot, { key: 'Enter', code: 'Enter', ctrlKey: true, altKey: true })
    await waitFor(() => expect(cancel).toHaveBeenCalledWith('p1'))
    expect(await screen.findByRole('button', { name: 'Phân tích sâu bằng AI (Nex)' })).toBeInTheDocument()

    unregisterCheatsheet()
  })
})
