// @vitest-environment jsdom

import type {
  RuntimeStaticDiffResult,
  RuntimeTraceRun
} from '@nexgraph/contracts/m3-analysis'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RuntimeTraceImportPanel,
  type RuntimeTracePanelApi
} from './RuntimeTraceImportPanel'

afterEach(() => vi.unstubAllGlobals())

describe('RuntimeTraceImportPanel (G029 F04 & F05)', () => {
  it('thực hiện quy trình opt-in 3 bước, cảnh báo lệch commit_sha và che bí mật, không tự nạp trước khi xác nhận', async () => {
    const runsState: RuntimeTraceRun[] = []
    const importTrace = vi.fn(async (_pid: string, req) => {
      const created: RuntimeTraceRun = {
        run_id: req.run_id,
        format: 'nexgraph_json',
        signal_type: 'call_count',
        source_fingerprint: 'a'.repeat(64),
        commit_sha: 'deadbeef1234567890',
        imported_at: 1_700_000_000,
        observation_count: 3,
        unit: 'calls'
      }
      runsState.push(created)
      return {
        run: created,
        observations_recorded: 3,
        edges_added: 1,
        skipped_count: 2
      }
    })
    const preview = vi.fn(async () => ({
      format: 'nexgraph_json' as const,
      signal_type: 'call_count' as const,
      source_fingerprint: 'a'.repeat(64),
      commit_sha: 'deadbeef1234567890',
      observation_count: 3,
      matched_nodes: 2,
      skipped_items: [{ reason: 'secret_redacted', detail: 'Đã che 2 trường nhạy cảm' }],
      sample_observations: [
        {
          run_id: 'R1',
          source_node_id: 'fn:A',
          target_node_id: 'fn:B',
          file: 'src/a.ts',
          line: 7,
          col: 4,
          signal_type: 'call_count' as const,
          unit: 'calls',
          count: 2
        }
      ],
      redacted_secret_count: 2,
      commit_mismatch: true,
      current_head_sha: 'cafebabe00001111'
    }))

    const api: RuntimeTracePanelApi = {
      pickFile: vi.fn(async () => ({ path: 'traces/r1.json', sizeBytes: 512 })),
      preview,
      importTrace,
      listRuns: vi.fn(async () => [...runsState]),
      deleteRun: vi.fn(async () => ({ run_id: 'R1', deleted: true, observations_removed: 3 }))
    }

    render(
      <RuntimeTraceImportPanel
        projectId="p1"
        currentCommitSha="cafebabe00001111"
        api={api}
      />
    )

    // Bước 1: Chọn tệp — tuyệt đối không tự gọi importTrace
    fireEvent.click(screen.getByRole('button', { name: 'Chọn tệp…' }))
    await waitFor(() => expect(screen.getByLabelText('Đường dẫn tệp vết chạy')).toHaveValue('traces/r1.json'))
    expect(importTrace).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Mã lần chạy (run_id)'), { target: { value: 'R1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }))

    // Bước 2: Xem trước số quan sát, cảnh báo lệch commit_sha, che bí mật — vẫn chưa nạp
    await waitFor(() => expect(screen.getByText(/Số quan sát: 3/)).toBeInTheDocument())
    expect(screen.getByText(/Cảnh báo lệch commit_sha/)).toBeInTheDocument()
    expect(screen.getByText(/Đã che 2 trường bí mật/)).toBeInTheDocument()
    expect(importTrace).not.toHaveBeenCalled()

    // Bước 3: Chưa tick opt-in thì nút xác nhận bị vô hiệu
    const confirmBtn = screen.getByRole('button', { name: 'Xác nhận nạp theo run_id' })
    expect(confirmBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('checkbox', { name: /Tôi xác nhận nạp tệp vết chạy/ }))
    expect(confirmBtn).toBeEnabled()
    fireEvent.click(confirmBtn)

    await waitFor(() => expect(importTrace).toHaveBeenCalledWith('p1', {
      run_id: 'R1',
      file_path: 'traces/r1.json',
      opt_in: true,
      format: 'nexgraph_json',
      replace_run: true
    }))
    await waitFor(() => expect(screen.getByText(/Đã nạp run R1: 3 quan sát, \+1 cạnh mới/)).toBeInTheDocument())
  })

  it('quản lý danh sách run, xóa riêng R1 giữ nguyên R2 và hiển thị bảng diff + bảng adapter tách bạch unrecognized vs truncated', async () => {
    const deleteRun = vi.fn(async (_pid: string, runId: string) => ({
      run_id: runId,
      deleted: true,
      observations_removed: 3
    }))
    const diffPayload: RuntimeStaticDiffResult = {
      run_ids: ['R1', 'R2', 'R3'],
      graph_revision: 'rev-123456',
      counts: {
        matched: 1,
        runtime_only: 1,
        static_unobserved: 1,
        stale_revision: 1,
        coverage_only: 1
      },
      items: [
        {
          source_node_id: 'A',
          target_node_id: 'B',
          file: 'src/a.ts',
          line: 7,
          status: 'matched',
          signal_type: 'call_count',
          unit: 'calls',
          observed_value: 2,
          run_ids: ['R1', 'R2']
        },
        {
          source_node_id: 'A',
          target_node_id: 'C',
          file: 'src/a.ts',
          line: 9,
          status: 'runtime_only',
          signal_type: 'call_count',
          unit: 'calls',
          observed_value: 1,
          run_ids: ['R1']
        },
        {
          source_node_id: 'B',
          target_node_id: 'D',
          file: 'src/b.ts',
          line: 12,
          status: 'static_unobserved',
          signal_type: null,
          unit: null,
          observed_value: null,
          run_ids: []
        },
        {
          source_node_id: 'X',
          target_node_id: 'Y',
          file: 'src/x.ts',
          line: 3,
          status: 'stale_revision',
          signal_type: 'call_count',
          unit: 'calls',
          observed_value: 1,
          run_ids: ['R1'],
          stale_reason: 'caller_modified'
        },
        {
          source_node_id: null,
          target_node_id: null,
          file: 'src/a.ts',
          line: 7,
          status: 'coverage_only',
          signal_type: 'line_coverage',
          unit: 'lines',
          observed_value: 1,
          run_ids: ['R3']
        }
      ],
      adapters: [
        {
          format: 'v8',
          supported: true,
          signal_type: 'call_count',
          has_call_stack: false,
          unit: 'ranges',
          error_kind: null
        },
        {
          format: 'pprof',
          supported: false,
          signal_type: 'cpu_sample',
          has_call_stack: true,
          unit: 'samples',
          error_kind: 'unrecognized',
          note: 'Định dạng nhị phân chưa nhận dạng'
        },
        {
          format: 'har',
          supported: true,
          signal_type: 'http_request',
          has_call_stack: false,
          unit: 'requests',
          error_kind: 'truncated',
          note: 'Cắt bớt ở 5000 bản ghi'
        }
      ]
    }
    const openFile = vi.fn()
    const api: RuntimeTracePanelApi = {
      listRuns: vi.fn(async (): Promise<RuntimeTraceRun[]> => [
        {
          run_id: 'R1',
          format: 'nexgraph_json',
          signal_type: 'call_count',
          source_fingerprint: 'a'.repeat(64),
          commit_sha: 'abc',
          imported_at: 100,
          observation_count: 3
        },
        {
          run_id: 'R2',
          format: 'nexgraph_json',
          signal_type: 'call_count',
          source_fingerprint: 'b'.repeat(64),
          commit_sha: 'abc',
          imported_at: 200,
          observation_count: 1
        }
      ]),
      deleteRun,
      runtimeDiff: vi.fn(async () => diffPayload)
    }

    const { container } = render(
      <RuntimeTraceImportPanel projectId="p1" api={api} onOpenFile={openFile} />
    )

    await waitFor(() => expect(screen.getByText('R1')).toBeInTheDocument())
    expect(screen.getByText('R2')).toBeInTheDocument()

    // Xóa riêng R1 -> R2 vẫn còn
    fireEvent.click(screen.getByRole('button', { name: 'Xóa lần chạy R1' }))
    await waitFor(() => expect(deleteRun).toHaveBeenCalledWith('p1', 'R1'))
    await waitFor(() => expect(container.querySelector('[data-run-id="R1"]')).toBeNull())
    expect(container.querySelector('[data-run-id="R2"]')).not.toBeNull()

    // Mở bảng so sánh tĩnh vs thực tế & bảng adapter
    fireEvent.click(screen.getByRole('button', { name: 'So sánh tĩnh vs thực tế' }))
    await waitFor(() => expect(screen.getByRole('table', { name: 'Bảng diff dự đoán tĩnh và vết chạy thực tế' })).toBeInTheDocument())
    expect(screen.getByText(/chưa rõ số lượt gọi/)).toBeInTheDocument()
    expect(screen.getByText('caller_modified')).toBeInTheDocument()

    // Bảng adapter tách bạch unrecognized vs truncated
    const adapterTable = screen.getByRole('table', { name: 'Bảng trạng thái Adapter vết chạy' })
    expect(adapterTable).toBeInTheDocument()
    expect(screen.getByText('Không nhận dạng được (unrecognized)')).toBeInTheDocument()
    expect(screen.getByText('Bị cắt cụt (truncated)')).toBeInTheDocument()

    // Lọc chỉ còn Chỉ thấy lúc chạy
    fireEvent.click(screen.getByRole('button', { name: 'Chỉ thấy lúc chạy (1)' }))
    expect(container.querySelectorAll('tbody tr[data-diff-status]')).toHaveLength(1)

    // Bấm vào file:line nhảy về mã nguồn
    fireEvent.click(screen.getByRole('button', { name: 'src/a.ts:9' }))
    expect(openFile).toHaveBeenCalledWith('src/a.ts', 9)
  })

  it('nối đúng các phương thức preload window.nexgraph.debug.{runtimeTrace*, runtimeDiff} khi không truyền api prop', async () => {
    const runtimeTracePick = vi.fn(async () => ({ path: 'traces/preload.json', sizeBytes: 128 }))
    const runtimeTracePreview = vi.fn(async () => ({
      format: 'nexgraph_json' as const,
      signal_type: 'call_count' as const,
      source_fingerprint: 'c'.repeat(64),
      commit_sha: 'rev-preload',
      observation_count: 1,
      matched_nodes: 1,
      skipped_items: [],
      sample_observations: []
    }))
    const runtimeTraceImport = vi.fn(async (_pid: string, req: { run_id: string }) => ({
      run: {
        run_id: req.run_id,
        format: 'nexgraph_json' as const,
        signal_type: 'call_count' as const,
        source_fingerprint: 'c'.repeat(64),
        commit_sha: 'rev-preload',
        imported_at: 1_700_000_000,
        observation_count: 1,
        unit: 'calls'
      },
      observations_recorded: 1,
      edges_added: 1,
      skipped_count: 0
    }))
    const runtimeTraceRuns = vi.fn(async () => [
      {
        run_id: 'R-preload',
        format: 'nexgraph_json' as const,
        signal_type: 'call_count' as const,
        source_fingerprint: 'c'.repeat(64),
        commit_sha: 'rev-preload',
        imported_at: 1_700_000_000,
        observation_count: 1
      }
    ])
    const runtimeTraceDelete = vi.fn(async (_pid: string, runId: string) => ({
      run_id: runId,
      deleted: true,
      observations_removed: 1
    }))
    const runtimeDiff = vi.fn(async () => ({
      run_ids: ['R-preload'],
      graph_revision: 'rev-preload',
      counts: { matched: 1, runtime_only: 0, static_unobserved: 0, stale_revision: 0, coverage_only: 0 },
      items: [],
      adapters: []
    }))

    vi.stubGlobal('nexgraph', {
      debug: {
        runtimeTracePick,
        runtimeTracePreview,
        runtimeTraceImport,
        runtimeTraceRuns,
        runtimeTraceDelete,
        runtimeDiff
      }
    })

    render(<RuntimeTraceImportPanel projectId="p-preload" />)
    await waitFor(() => expect(runtimeTraceRuns).toHaveBeenCalledWith('p-preload'))
    expect(screen.getByText('R-preload')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Chọn tệp…' }))
    await waitFor(() => expect(runtimeTracePick).toHaveBeenCalledWith('p-preload'))
    await waitFor(() => expect(screen.getByLabelText('Đường dẫn tệp vết chạy')).toHaveValue('traces/preload.json'))

    fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }))
    await waitFor(() => expect(runtimeTracePreview).toHaveBeenCalledWith('p-preload', expect.objectContaining({
      filePath: 'traces/preload.json'
    })))

    fireEvent.click(screen.getByRole('checkbox', { name: /Tôi xác nhận nạp tệp vết chạy/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận nạp theo run_id' }))
    await waitFor(() => expect(runtimeTraceImport).toHaveBeenCalledWith('p-preload', expect.objectContaining({
      file_path: 'traces/preload.json',
      opt_in: true
    })))

    fireEvent.click(screen.getByRole('button', { name: 'So sánh tĩnh vs thực tế' }))
    await waitFor(() => expect(runtimeDiff).toHaveBeenCalledWith('p-preload'))

    fireEvent.click(screen.getByRole('button', { name: 'Xóa lần chạy R-preload' }))
    await waitFor(() => expect(runtimeTraceDelete).toHaveBeenCalledWith('p-preload', 'R-preload'))
  })
})
