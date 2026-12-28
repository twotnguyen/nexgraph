// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { GraphNode, PrDetail, PrList, PrListItem } from '@nexgraph/contracts/graph-types'
import type { PrDiffTourHunk, PrDiffTourResult, PrTriageResult } from '@nexgraph/contracts/m4-review'
import {
  assertPrReviewProjectId,
  normalizePrDiffTourResult,
  normalizePrTriageResult,
  sanitizePrImpactOpts,
  sanitizeReadPrHunkInput,
  sanitizeTriagePrsOpts
} from '../../../../main/features/graph/prs-review-helpers'
import { installNexgraph } from '../../test-utils'
import { PrDiffTourPanel } from './PrDiffTourPanel'
import { PrsView } from './PrsView'

const gnode = (id: string, label: string, file = 'util.py'): GraphNode => ({ id, kind: 'function', label, qualified_name: label,
  language: 'python', file, line_start: 1, line_end: 2, is_test: false, origin: 'ast', signature: null, community: null })

const pr = (number: number, status: PrListItem['status'], over: Partial<PrListItem> = {}): PrListItem => ({
  number, title: `PR ${number}`, branch: `f${number}`, base: 'main', author: 'an', draft: false, review: null, ci: 'SUCCESS',
  updated_at: '2026-11-20T00:00:00Z', days_old: 1, status, url: null, files: ['util.py'], nodes_affected: 3, ...over
})

const list: PrList = { repo: 'acme/demo', default_branch: 'main', base: 'main', truncated: false,
  prs: [pr(6, 'APPROVED'), pr(8, 'READY'), pr(9, 'MERGED')], conflicts: [{ a: 6, b: 8, files: ['util.py'], nodes: 2, related: 5 }],
  conflicts_truncated: true }

const detail: PrDetail = {
  pr: pr(8, 'READY'), changed_files: [{ path: 'util.py', status: 'M', old_path: null }],
  changed_nodes: [gnode('util.py::helper#function', 'helper')],
  impacted: [{ node: gnode('main.py::step#method', 'step', 'main.py'), score: 0.8, hops: 1 }],
  tests: [], test_gaps: [gnode('main.py::run#function', 'run', 'main.py')],
  stale_docs: [{ node: { ...gnode('README.md::Demo#document', 'Demo', 'README.md'), kind: 'document' }, symbols: ['helper'] }],
  unreferenced: [{ node: gnode('util.py::orphan#function', 'orphan'), heuristic: true }],
  test_selection: { files: ['test_util.py'], commands: ['python -m pytest test_util.py'], run_all: true, reasons: ['1 symbol đổi chưa tìm được test'] },
  cross_repo: null, comment: '## Review cục bộ: PR #8', truncated: false
}

const BASE_SHA = '1'.repeat(40)
const HEAD_SHA = '2'.repeat(40)
const DIGEST_SIG = 'a'.repeat(64)
const DIGEST_FMT = 'b'.repeat(64)
const DIGEST_LOCK = 'c'.repeat(64)

const sampleTour: PrDiffTourResult = {
  pr_number: 8,
  repo_key: 'acme/demo',
  base_sha: BASE_SHA,
  head_sha: HEAD_SHA,
  goal: 'impact',
  hunks: [
    {
      hunk_id: 'h-sig-1',
      file_path: 'src/auth/pay.ts',
      kind: 'signature',
      goal_relevance: ['impact', 'correctness'],
      order: 1,
      priority_score: 95,
      reason: 'Đổi chữ ký hàm pay(x) -> pay(x, y) có 2 caller trực tiếp',
      old_start: 10,
      old_lines: 3,
      new_start: 10,
      new_lines: 4,
      header: '@@ -10,3 +10,4 @@ export function pay',
      diff_text: '-export function pay(x: number)\n+export function pay(x: number, y: number)',
      hunk_digest: DIGEST_SIG,
      read: false,
      base_sha: BASE_SHA,
      head_sha: HEAD_SHA,
      reversed_edge: true,
      test_paths: ['test/pay.test.ts']
    },
    {
      hunk_id: 'h-fmt-2',
      file_path: 'src/ui/format.ts',
      kind: 'format',
      goal_relevance: ['correctness'],
      order: 2,
      priority_score: 5,
      reason: 'Chỉ chỉnh khoảng trắng và định dạng',
      old_start: 1,
      old_lines: 2,
      new_start: 1,
      new_lines: 2,
      hunk_digest: DIGEST_FMT,
      read: false,
      base_sha: BASE_SHA,
      head_sha: HEAD_SHA,
      hidden_by_default: true
    },
    {
      hunk_id: 'h-lock-3',
      file_path: 'pnpm-lock.yaml',
      kind: 'lockfile',
      goal_relevance: ['security'],
      order: 3,
      priority_score: 20,
      reason: 'Nâng phiên bản gói phụ thuộc trong lockfile',
      old_start: 120,
      old_lines: 4,
      new_start: 120,
      new_lines: 4,
      hunk_digest: DIGEST_LOCK,
      read: false,
      base_sha: BASE_SHA,
      head_sha: HEAD_SHA,
      hidden_by_default: true,
      lockfile_package_deltas: [
        { name: 'lodash', old_version: '4.17.20', new_version: '4.17.21', ecosystem: 'npm' }
      ]
    }
  ],
  hidden_counts: { format: 1, lockfile: 1 },
  read_count: 0,
  total_count: 3
}

describe('PrsView', () => {
  it('nút Xếp hạng bằng AI mở hộp thoại đồng ý với target pr_triage', async () => {
    const { api } = installNexgraph({ prs: { list: vi.fn(async () => list) } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xếp hạng bằng AI' }))
    expect(await screen.findByRole('dialog', { name: 'Xếp hạng pull request bằng AI' })).toBeInTheDocument()
    expect(api.semantic.getSettings).toHaveBeenCalledWith('p1')
  })

  it('liệt kê PR với nhãn và xung đột', async () => {
    installNexgraph({ prs: { list: vi.fn(async () => list) } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    expect(await screen.findByText('Đã duyệt')).toBeInTheDocument()
    expect(screen.getByText('Sẵn sàng')).toBeInTheDocument()
    expect(screen.getByText('#6 và #8')).toBeInTheDocument()
    expect(screen.getByText('cùng tệp: util.py')).toBeInTheDocument()
    expect(screen.getByText('5 nút chung trong vùng ảnh hưởng')).toBeInTheDocument()
    expect(screen.getByText('Chỉ hiện các cặp xung đột đáng chú ý nhất.')).toBeInTheDocument()
    expect(screen.getByText('Đã merge')).toBeInTheDocument()
  })

  it('chọn PR hiện review, mở nút và sao chép nhận xét', async () => {
    const detailFn = vi.fn(async () => detail)
    installNexgraph({ prs: { list: vi.fn(async () => list), detail: detailFn } })
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const onOpenNode = vi.fn()
    render(<PrsView projectId="p1" onOpenNode={onOpenNode} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))
    expect(detailFn).toHaveBeenCalledWith('p1', 8)
    expect(await screen.findByText('Tài liệu có thể đã cũ')).toBeInTheDocument()
    expect(screen.getByText('Code có thể không còn ai gọi (heuristic)')).toBeInTheDocument()
    expect(screen.getByText(/Chưa chắc chắn, nên chạy toàn bộ test/)).toBeInTheDocument()
    expect(screen.getByText('python -m pytest test_util.py')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'orphan' }))
    expect(onOpenNode).toHaveBeenCalledWith('util.py::orphan#function')
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép nhận xét' }))
    expect(writeText).toHaveBeenCalledWith('## Review cục bộ: PR #8')
    expect(await screen.findByText('Đã sao chép')).toBeInTheDocument()
  })

  it('[MIN-P2c] tác động sang repo khác: danh sách rỗng ghi một câu, có phần tử thì liệt kê — không in JSON thô', async () => {
    const hit = { project_id: 'p2', node_id: 'app.ts::useHelper#function', via: 'util.py::helper#function', direction: 'in', type: 'CALLS', subtype: null, file: 'app.ts', line: 7 }
    const detailFn = vi.fn().mockResolvedValueOnce({ ...detail, cross_repo: [] }).mockResolvedValueOnce({ ...detail, cross_repo: [hit] })
    installNexgraph({ prs: { list: vi.fn(async () => list), detail: detailFn } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))
    expect(await screen.findByText('Không có nút nào ở dự án khác trong graph chung phụ thuộc thay đổi này.')).toBeInTheDocument()
    expect(screen.queryByText('[]')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Xem review của PR #6' }))
    expect(await screen.findByText('app.ts::useHelper#function')).toBeInTheDocument()
    expect(screen.getByText('dự án p2 · phụ thuộc util.py::helper#function · app.ts:7')).toBeInTheDocument()
  })

  it('hiện lỗi gh có nút thử lại', async () => {
    const listFn = vi.fn().mockRejectedValueOnce({ code: 'gh_auth', message: 'GitHub CLI chưa đăng nhập' }).mockResolvedValueOnce(list)
    installNexgraph({ prs: { list: listFn } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('GitHub CLI chưa đăng nhập')
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(await screen.findByText('Đã duyệt')).toBeInTheDocument()
  })

  it('CH-19: lọc pull request theo state, base và wrongBase', async () => {
    const listFn = vi.fn(async () => list)
    installNexgraph({ prs: { list: listFn } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    expect(await screen.findByText('Đã duyệt')).toBeInTheDocument()
    expect(listFn).toHaveBeenLastCalledWith('p1')

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Trạng thái PR' }), 'closed')
    expect(listFn).toHaveBeenLastCalledWith('p1', { state: 'closed' })

    await userEvent.type(await screen.findByRole('textbox', { name: 'Lọc theo nhánh gốc' }), 'develop')
    await userEvent.click(screen.getByRole('button', { name: 'Áp dụng' }))
    expect(listFn).toHaveBeenLastCalledWith('p1', { state: 'closed', base: 'develop' })

    await userEvent.click(await screen.findByRole('checkbox', { name: 'Chỉ sai nhánh gốc' }))
    expect(listFn).toHaveBeenLastCalledWith('p1', { state: 'closed', base: 'develop', wrongBase: true })
  })

  it('W2.5: nút So với nhánh gốc trong review PR gọi arch.delta với nhánh base của PR', async () => {
    const deltaFn = vi.fn(async () => ({
      base_commit: 'a'.repeat(40), head_commit: 'b'.repeat(40),
      base_source: 'git_show' as const, head_source: 'current' as const,
      added_blocks: [], removed_blocks: [], changed_blocks: [], added_links: [], removed_links: [], changed_links: [],
      new_reverse_links: [], new_cycle_link: true,
      summary: { added_blocks: 2, removed_blocks: 0, changed_blocks: 1, added_links: 3, removed_links: 1, changed_links: 0, new_reverse_links: 1, new_cycle_links: 1 }
    }))
    installNexgraph({ prs: { list: vi.fn(async () => list), detail: vi.fn(async () => detail) }, arch: { delta: deltaFn } })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))
    await userEvent.click(await screen.findByRole('button', { name: 'So với nhánh gốc' }))
    expect(deltaFn).toHaveBeenCalledWith('p1', { base: 'main' })
    const deltaBar = await screen.findByRole('region', { name: 'Khác biệt kiến trúc PR' })
    expect(deltaBar).toHaveTextContent('+2 khối · +3 cạnh')
    expect(deltaBar).toHaveTextContent('Phát sinh vòng phụ thuộc mới')
  })

  it('G05: hiển thị hàng đợi ưu tiên PR kèm risk_breakdown và phân biệt yếu tố chưa đo được', async () => {
    const triageResult: PrTriageResult = {
      repo: 'acme/demo',
      base: 'main',
      availability: { available: true, reason: null, repo: 'acme/demo', default_branch: 'main' },
      items: [
        {
          pr: pr(8, 'READY', { title: 'Đổi API thanh toán' }),
          priority_score: 88.5,
          priority_rank: 1,
          risk_level: 'HIGH',
          action: 'Review ngay: đổi chữ ký kèm đường dẫn bảo mật',
          unmeasured_factors: ['coverage'],
          risk_breakdown: [
            {
              factor: 'security_path',
              label: 'Đường dẫn nhạy cảm',
              contribution: 30,
              measured: true,
              reason: 'Chạm đường dẫn tương đối src/auth/pay.ts',
              relative_paths: ['src/auth/pay.ts']
            },
            {
              factor: 'coverage',
              label: 'Độ phủ kiểm thử',
              contribution: null,
              measured: false,
              reason: 'Chưa có báo cáo coverage cho nhánh PR'
            }
          ]
        }
      ],
      conflict_matrix: []
    }

    const prsMock = {
      list: vi.fn(async () => list),
      triage: vi.fn(async () => triageResult)
    }
    installNexgraph({ prs: prsMock as never })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)

    const queue = await screen.findByRole('region', { name: 'Hàng đợi ưu tiên PR' })
    expect(queue).toHaveTextContent('PR #8: Đổi API thanh toán')
    expect(queue).toHaveTextContent('HIGH')
    expect(queue).toHaveTextContent('Điểm: 88.5')
    expect(queue).toHaveTextContent('Đường dẫn nhạy cảm')
    expect(queue).toHaveTextContent('+30')
    expect(queue).toHaveTextContent('src/auth/pay.ts')
    expect(queue).toHaveTextContent('Độ phủ kiểm thử')
    expect(queue).toHaveTextContent('Chưa đo được')
  })

  it('G05: ma trận xung đột phân biệt rõ Cùng cụm (sameCluster) vs Chồng hunk (sharedHunks)', async () => {
    const triageResult: PrTriageResult = {
      repo: 'acme/demo',
      base: 'main',
      availability: { available: true, reason: null, repo: 'acme/demo', default_branch: 'main' },
      items: [],
      conflict_matrix: [
        {
          pr_a: 1,
          pr_b: 3,
          sameCluster: true,
          sharedHunks: 0,
          shared_files: [],
          shared_clusters: ['payments'],
          advisory_only: true
        },
        {
          pr_a: 1,
          pr_b: 2,
          sameCluster: true,
          sharedHunks: 2,
          shared_files: ['src/auth/pay.ts'],
          shared_clusters: ['payments'],
          advisory_only: false
        }
      ]
    }
    installNexgraph({
      prs: {
        list: vi.fn(async () => list),
        triage: vi.fn(async () => triageResult)
      } as never
    })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)

    const matrix = await screen.findByRole('region', { name: 'Ma trận xung đột PR' })
    const p1p3 = matrix.querySelector('[data-pair="1-3"]') as HTMLElement
    expect(p1p3).toBeTruthy()
    expect(within(p1p3).getByText('Cùng cụm')).toBeInTheDocument()
    expect(within(p1p3).getByText('0 hunk chồng')).toBeInTheDocument()
    expect(within(p1p3).getByText('Chỉ gợi ý cùng cụm')).toBeInTheDocument()

    const p1p2 = matrix.querySelector('[data-pair="1-2"]') as HTMLElement
    expect(p1p2).toBeTruthy()
    expect(within(p1p2).getByText('Chồng hunk: 2')).toBeInTheDocument()
  })

  it('G05 fail-closed: thiếu gh hoặc sai remote không được giả 0 PR xanh và không nuốt lỗi IPC', async () => {
    installNexgraph({
      prs: {
        status: vi.fn(async () => ({ available: false, reason: 'not_github' as const, repo: null, default_branch: null })),
        list: vi.fn(async () => ({
          repo: null,
          default_branch: 'main',
          base: 'main',
          prs: [],
          conflicts: [],
          conflicts_truncated: false,
          truncated: false
        })),
        triage: vi.fn().mockRejectedValueOnce(new Error('triage failed'))
      } as never
    })

    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Remote Git hiện tại không khớp kho GitHub/)
    expect(screen.queryByText('Không có pull request nào đang mở.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeInTheDocument()
  })

  it('G05: lỗi từ triage IPC khi list vẫn chạy vẫn phải hiện alert với nút thử lại', async () => {
    installNexgraph({
      prs: {
        list: vi.fn(async () => list),
        triage: vi.fn().mockRejectedValueOnce(new Error('Lỗi tính điểm triage'))
      } as never
    })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Lỗi tính điểm triage')
  })

  it('G11: PrDiffTourPanel ẩn mặc định format/lockfile nhưng mở lại được bằng chip và hiện chi tiết lockfile', async () => {
    const onOpenHunk = vi.fn()
    const onOpenCode = vi.fn()
    const onToggleRead = vi.fn()

    render(
      <PrDiffTourPanel
        projectId="p1"
        prNumber={8}
        tour={sampleTour}
        onToggleRead={onToggleRead}
        onOpenHunk={onOpenHunk}
        onOpenCode={onOpenCode}
      />
    )

    expect(screen.getByText(/Đổi chữ ký hàm pay/)).toBeInTheDocument()
    expect(screen.queryByText(/Chỉ chỉnh khoảng trắng và định dạng/)).not.toBeInTheDocument()
    expect(screen.queryByText(/lodash/)).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /Hiện hunk định dạng/ }))
    expect(screen.getByText(/Chỉ chỉnh khoảng trắng và định dạng/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /Hiện thay đổi lockfile/ }))
    expect(screen.getByText(/lodash/)).toBeInTheDocument()
    expect(screen.getByText('4.17.20')).toBeInTheDocument()
    expect(screen.getByText('4.17.21')).toBeInTheDocument()

    const openDiffButtons = screen.getAllByRole('button', { name: 'Mở hunk trong Diff' })
    await userEvent.click(openDiffButtons[0])
    expect(onOpenHunk).toHaveBeenCalledWith(expect.objectContaining({ hunk_id: 'h-sig-1', file_path: 'src/auth/pay.ts' }))

    const openCodeButtons = screen.getAllByRole('button', { name: 'Mở tệp' })
    await userEvent.click(openCodeButtons[0])
    expect(onOpenCode).toHaveBeenCalledWith('src/auth/pay.ts', 10)
  })

  it('G11: đánh dấu Đã đọc gắn base_sha/head_sha/hunk_digest và không nuốt lỗi khi markHunkRead thất bại', async () => {
    const markHunkRead = vi
      .fn()
      .mockResolvedValueOnce({ read: true, read_at: 1_700_000_001 })
      .mockRejectedValueOnce(new Error('Không ghi được trạng thái đã đọc'))
    const diffTour = vi.fn(async () => sampleTour)
    const onOpenHunk = vi.fn()

    installNexgraph({
      prs: {
        list: vi.fn(async () => list),
        detail: vi.fn(async () => detail),
        diffTour,
        markHunkRead
      } as never
    })

    render(<PrsView projectId="p1" onOpenNode={vi.fn()} onOpenHunk={onOpenHunk} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))

    const progress = await screen.findByTestId('pr-tour-progress')
    expect(progress).toHaveTextContent('Đã đọc 0/3 hunk')
    expect(screen.getByTestId(`hunk-sha-${DIGEST_SIG.slice(0, 8)}`)).toHaveTextContent(`base ${BASE_SHA.slice(0, 7)} · head ${HEAD_SHA.slice(0, 7)}`)

    const markBtn = screen.getByRole('button', { name: /Đánh dấu đã đọc hunk src\/auth\/pay\.ts/ })
    await userEvent.click(markBtn)

    expect(markHunkRead).toHaveBeenCalledWith('p1', {
      project_id: 'p1',
      repo_key: 'acme/demo',
      base_sha: BASE_SHA,
      head_sha: HEAD_SHA,
      file_path: 'src/auth/pay.ts',
      hunk_digest: DIGEST_SIG,
      read: true
    })
    expect(await screen.findByTestId('pr-tour-progress')).toHaveTextContent('Đã đọc 1/3 hunk')

    const unmarkBtn = screen.getByRole('button', { name: /Đã đọc hunk src\/auth\/pay\.ts/ })
    await userEvent.click(unmarkBtn)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Không ghi được trạng thái đã đọc')
  })

  it('prs-review-helpers: sanitize tham số & lọc isProtectedRel khỏi kết quả', () => {
    expect(() => assertPrReviewProjectId('../evil')).toThrow()
    expect(() => sanitizeTriagePrsOpts({ base: '-bad-ref' })).toThrow()
    expect(() => sanitizeTriagePrsOpts({ base: 'main..evil' })).toThrow()
    expect(() => sanitizePrImpactOpts(0, { view: 'review_first' })).toThrow()
    expect(() =>
      sanitizeReadPrHunkInput({
        repo_key: 'acme/demo',
        base_sha: '-bad',
        head_sha: HEAD_SHA,
        file_path: 'src/app.ts',
        hunk_digest: DIGEST_SIG,
        read: true
      })
    ).toThrow()
    expect(() =>
      sanitizeReadPrHunkInput({
        repo_key: 'acme/demo',
        base_sha: BASE_SHA,
        head_sha: HEAD_SHA,
        file_path: '.env.local',
        hunk_digest: DIGEST_SIG,
        read: true
      })
    ).toThrow()
    expect(() =>
      sanitizeReadPrHunkInput({
        repo_key: 'acme/demo',
        base_sha: BASE_SHA,
        head_sha: HEAD_SHA,
        file_path: '../secret.ts',
        hunk_digest: DIGEST_SIG,
        read: true
      })
    ).toThrow()
    expect(() =>
      sanitizeReadPrHunkInput({
        repo_key: 'acme/demo',
        base_sha: BASE_SHA,
        head_sha: HEAD_SHA,
        file_path: 'src/app.ts',
        hunk_digest: 'not-hex',
        read: true
      })
    ).toThrow()

    const safeInput = sanitizeReadPrHunkInput({
      projectId: 'p1',
      repoKey: 'acme/demo',
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      filePath: './src/auth/pay.ts',
      hunkDigest: DIGEST_SIG.toUpperCase(),
      read: true
    })
    expect(safeInput).toEqual({
      project_id: 'p1',
      repo_key: 'acme/demo',
      base_sha: BASE_SHA,
      head_sha: HEAD_SHA,
      file_path: 'src/auth/pay.ts',
      hunk_digest: DIGEST_SIG,
      read: true
    })

    const filteredTriage = normalizePrTriageResult({
      repo: 'acme/demo',
      base: 'main',
      items: [
        {
          pr: pr(1, 'READY', { files: ['src/app.ts', '.env', '.git/hooks/pre-commit'] }),
          priority_score: 50,
          priority_rank: 1,
          risk_level: 'MEDIUM',
          unmeasured_factors: [],
          action: 'Review',
          risk_breakdown: [
            {
              factor: 'security_path',
              label: 'Đường dẫn nhạy cảm',
              contribution: 20,
              measured: true,
              reason: 'test',
              relative_paths: ['src/auth.ts', '.env.prod', '/abs/secret/auth.ts']
            }
          ]
        }
      ],
      conflict_matrix: [
        {
          pr_a: 1,
          pr_b: 2,
          sameCluster: true,
          sharedHunks: 0,
          shared_files: ['src/app.ts', '.env'],
          shared_clusters: ['core']
        }
      ]
    })
    expect(filteredTriage.items[0].pr.files).toEqual(['src/app.ts'])
    expect(filteredTriage.items[0].risk_breakdown[0].relative_paths).toEqual(['src/auth.ts'])
    expect(filteredTriage.conflict_matrix[0].shared_files).toEqual(['src/app.ts'])

    const filteredTour = normalizePrDiffTourResult({
      ...sampleTour,
      hunks: [
        ...sampleTour.hunks,
        {
          ...(sampleTour.hunks[0] as PrDiffTourHunk),
          hunk_id: 'secret-hunk',
          file_path: '.env.production'
        }
      ]
    })
    expect(filteredTour.hunks.some((h) => h.file_path === '.env.production')).toBe(false)
    expect(filteredTour.total_count).toBe(3)
  })

  it('regression [HIGH #2]: impact trả về trước detail vẫn giữ nguyên risk_breakdown & diff_tour và tách lỗi impact/diffTour', async () => {
    let resolveDetail!: (value: PrDetail) => void
    const detailPromise = new Promise<PrDetail>((res) => {
      resolveDetail = res
    })
    const impactFn = vi.fn(async () => ({
      ...detail,
      risk_breakdown: [
        {
          factor: 'callers',
          label: 'Caller bị ảnh hưởng',
          contribution: 25,
          measured: true,
          reason: '2 caller gọi trực tiếp pay()',
          relative_paths: ['src/auth/pay.ts']
        }
      ],
      unmeasured_factors: ['coverage'],
      diff_tour: sampleTour
    }))

    installNexgraph({
      prs: {
        list: vi.fn(async () => list),
        detail: vi.fn(() => detailPromise),
        impact: impactFn
      } as never
    })

    const first = render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))

    // impact đã về trước detail
    expect(await screen.findByText('Caller bị ảnh hưởng')).toBeInTheDocument()
    expect(await screen.findByTestId('pr-tour-progress')).toHaveTextContent('Đã đọc 0/3 hunk')

    // detail về sau KHÔNG được ghi đè mất risk_breakdown hoặc diff_tour
    resolveDetail(detail)
    expect(await screen.findByText('Tài liệu có thể đã cũ')).toBeInTheDocument()
    expect(screen.getByText('Caller bị ảnh hưởng')).toBeInTheDocument()
    expect(screen.getByTestId('pr-tour-progress')).toHaveTextContent('Đã đọc 0/3 hunk')
    first.unmount()

    // Tách lỗi impactError với tour thành công từ diffTour
    installNexgraph({
      prs: {
        list: vi.fn(async () => list),
        detail: vi.fn(async () => detail),
        impact: vi.fn().mockRejectedValueOnce(new Error('Lỗi phân tích rủi ro impact')),
        diffTour: vi.fn(async () => sampleTour)
      } as never
    })

    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Lỗi phân tích rủi ro impact')
    expect(await screen.findByTestId('pr-tour-progress')).toHaveTextContent('Đã đọc 0/3 hunk')
  })

  it('regression [MEDIUM #6]: So với nhánh gốc fail-closed khi ArchDelta shallow_clone hoặc comparable: false', async () => {
    const deltaFn = vi.fn(async () => ({
      base_commit: null,
      head_commit: 'b'.repeat(40),
      status: 'shallow_clone',
      comparable: false,
      partial_reason: 'Kho Git dạng shallow clone — thiếu commit nhánh gốc để so sánh',
      base_source: 'empty' as const,
      head_source: 'current' as const,
      added_blocks: [],
      removed_blocks: [],
      changed_blocks: [],
      added_links: [],
      removed_links: [],
      changed_links: [],
      new_reverse_links: [],
      new_cycle_link: false,
      summary: {
        added_blocks: 0,
        removed_blocks: 0,
        changed_blocks: 0,
        added_links: 0,
        removed_links: 0,
        changed_links: 0,
        new_reverse_links: 0,
        new_cycle_links: 0
      }
    }))

    installNexgraph({
      prs: { list: vi.fn(async () => list), detail: vi.fn(async () => detail) },
      arch: { delta: deltaFn }
    })

    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))
    await userEvent.click(await screen.findByRole('button', { name: 'So với nhánh gốc' }))

    const deltaBar = await screen.findByRole('region', { name: 'Khác biệt kiến trúc PR' })
    const alert = within(deltaBar).getByRole('alert')
    expect(alert).toHaveTextContent('shallow clone')
    expect(deltaBar).not.toHaveTextContent('+0 khối · +0 cạnh')
    expect(within(deltaBar).getByRole('button', { name: 'Thử lại' })).toBeInTheDocument()
  })

  it('Wave 2B: phím J/K chuyển hunk, R đánh dấu đã đọc và / + Mod+F focus ô lọc (chặn khi đang gõ input)', async () => {
    const twoHunkTour: PrDiffTourResult = {
      ...sampleTour,
      hunks: [
        sampleTour.hunks[0],
        {
          ...sampleTour.hunks[0],
          hunk_id: 'h-body-2',
          file_path: 'src/auth/login.ts',
          kind: 'body',
          order: 2,
          hunk_digest: 'd'.repeat(64),
          read: false
        }
      ],
      hidden_counts: { format: 0, lockfile: 0 },
      total_count: 2
    }
    const markHunkRead = vi.fn(async (_pid: string, input: { read: boolean }) => ({ read: input.read, read_at: Date.now() }))
    installNexgraph({
      prs: {
        list: vi.fn(async () => list),
        detail: vi.fn(async () => detail),
        diffTour: vi.fn(async () => twoHunkTour),
        markHunkRead
      } as never
    })
    render(<PrsView projectId="p1" onOpenNode={vi.fn()} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xem review của PR #8' }))
    await screen.findByText('src/auth/login.ts')

    // Nhấn J để sang hunk 2, rồi R đánh dấu đã đọc hunk 2
    fireEvent.keyDown(document.body, { key: 'j', code: 'KeyJ' })
    fireEvent.keyDown(document.body, { key: 'r', code: 'KeyR' })
    await waitFor(() => expect(markHunkRead).toHaveBeenCalledWith('p1', expect.objectContaining({
      file_path: 'src/auth/login.ts',
      hunk_digest: 'd'.repeat(64),
      read: true
    })))

    // Nhấn K quay về hunk 1, rồi R đánh dấu đã đọc hunk 1
    fireEvent.keyDown(document.body, { key: 'k', code: 'KeyK' })
    fireEvent.keyDown(document.body, { key: 'r', code: 'KeyR' })
    await waitFor(() => expect(markHunkRead).toHaveBeenCalledWith('p1', expect.objectContaining({
      file_path: 'src/auth/pay.ts',
      hunk_digest: DIGEST_SIG,
      read: true
    })))

    // Nhấn / focus ô lọc nhánh gốc; khi focus trong input, nhấn R không gọi markHunkRead nữa
    const filterInput = screen.getByRole('textbox', { name: 'Lọc theo nhánh gốc' })
    fireEvent.keyDown(document.body, { key: '/', code: 'Slash' })
    expect(document.activeElement).toBe(filterInput)
    const callsBefore = markHunkRead.mock.calls.length
    fireEvent.keyDown(filterInput, { key: 'r', code: 'KeyR' })
    expect(markHunkRead).toHaveBeenCalledTimes(callsBefore)
  })
})
