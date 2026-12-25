// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AffectedResult, Changes, GraphNode } from '@nexgraph/contracts/graph-types'
import { emptyChanges, installNexgraph } from '../../test-utils'
import { useChanges } from './useChanges'
import { useAffectedRings } from './useAffectedRings'
import { msgText } from '../../shared/lib/messages'

const makeNode = (id: string, label = id): GraphNode => ({
  id, kind: 'function', label, qualified_name: label, language: 'ts',
  file: 'src/a.ts', line_start: 1, line_end: 5, is_test: false, origin: 'ast', signature: null, community: null
})

const makeAffectedResult = (over: Partial<AffectedResult> = {}): AffectedResult => ({
  seeds: [makeNode('D')],
  hits: [],
  total: 0,
  depth: 3,
  relations: ['CALLS'],
  exclude_hubs: false,
  truncated: false,
  ...over
})

const changed = (label: string): Changes =>
  emptyChanges({ changed_files: [{ path: `lib/${label}.dart`, status: 'M', old_path: null }] })

describe('useChanges', () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }))
  afterEach(() => vi.useRealTimers())

  it('loads on mount (with a refresh) and exposes the result', async () => {
    const { api } = installNexgraph({ graph: { changes: vi.fn(async () => changed('a')) } })
    const { result } = renderHook(() => useChanges('p1'))
    expect(result.current.loading).toBe(true)
    await waitFor(() => expect(result.current.changes?.changed_files[0].path).toBe('lib/a.dart'))
    expect(result.current.loading).toBe(false)
    expect(api.graph.changes).toHaveBeenCalledWith('p1', undefined)
  })

  it('ignores changes_updated of another project', async () => {
    const { api, emit } = installNexgraph()
    renderHook(() => useChanges('p1'))
    await waitFor(() => expect(api.graph.changes).toHaveBeenCalledTimes(1))
    act(() => emit({ type: 'changes_updated', project_id: 'other' }))
    await act(async () => void (await vi.advanceTimersByTimeAsync(1000)))
    expect(api.graph.changes).toHaveBeenCalledTimes(1)
  })

  it('merges a burst of events into a single reload without asking the engine to refresh again', async () => {
    const { api, emit } = installNexgraph()
    renderHook(() => useChanges('p1'))
    await waitFor(() => expect(api.graph.changes).toHaveBeenCalledTimes(1))
    act(() => {
      emit({ type: 'changes_updated', project_id: 'p1' })
      emit({ type: 'changes_updated', project_id: 'p1' })
      emit({ type: 'changes_updated', project_id: 'p1' })
    })
    await act(async () => void (await vi.advanceTimersByTimeAsync(400)))
    expect(api.graph.changes).toHaveBeenCalledTimes(2)
    expect(api.graph.changes).toHaveBeenLastCalledWith('p1', { refresh: false })
  })

  it('drops a stale answer that arrives after a newer one', async () => {
    let first: (c: Changes) => void = () => {}
    const changes = vi.fn()
      .mockImplementationOnce(() => new Promise<Changes>((r) => (first = r)))
      .mockResolvedValue(changed('new'))
    const { emit } = installNexgraph({ graph: { changes } })
    const { result } = renderHook(() => useChanges('p1'))
    act(() => emit({ type: 'graph_updated', project_id: 'p1' }))
    await act(async () => void (await vi.advanceTimersByTimeAsync(400)))
    await waitFor(() => expect(result.current.changes?.changed_files[0].path).toBe('lib/new.dart'))
    await act(async () => first(changed('old')))
    expect(result.current.changes?.changed_files[0].path).toBe('lib/new.dart')
  })

  it('reports errors and recovers on reload', async () => {
    const changes = vi.fn().mockRejectedValueOnce({ code: 'unknown_project', message: 'Không có dự án' }).mockResolvedValue(changed('a'))
    installNexgraph({ graph: { changes } })
    const { result } = renderHook(() => useChanges('p1'))
    await waitFor(() => expect(msgText(result.current.error)).toBe('Không có dự án'))
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.error).toBeNull())
    expect(result.current.changes?.changed_files).toHaveLength(1)
  })

  it('nạp tỷ lệ phân giải lời gọi và số tham chiếu chưa phân giải từ graph.stats', async () => {
    installNexgraph({
      graph: {
        changes: vi.fn(async () => changed('a')),
        stats: vi.fn(async () => ({
          files: 10, nodes_by_kind: {}, edges_by_type: {}, languages: {}, unresolved: 4,
          call_resolution_rate: 0.94, unresolved_ref_count: 4
        }))
      }
    })
    const { result } = renderHook(() => useChanges('p1'))
    await waitFor(() => expect(result.current.callResolutionRate).toBe(0.94))
    expect(result.current.unresolvedRefCount).toBe(4)
  })

  it('lỗi graph.stats không làm hỏng kết quả thay đổi chính nhưng vẫn báo statsError', async () => {
    installNexgraph({
      graph: {
        changes: vi.fn(async () => changed('a')),
        stats: vi.fn(async () => { throw new Error('stats failed') })
      }
    })
    const { result } = renderHook(() => useChanges('p1'))
    await waitFor(() => expect(result.current.changes?.changed_files[0].path).toBe('lib/a.dart'))
    expect(result.current.error).toBeNull()
    expect(msgText(result.current.statsError)).toBe('stats failed')
    expect(result.current.callResolutionRate).toBeNull()
    expect(result.current.unresolvedRefCount).toBeNull()
  })

  it('G004 sửa: triggerRefresh trả skipped báo lý do trong refreshError và giữ stale; trả ok với 0 thay đổi vẫn đồng bộ cả changes và stats', async () => {
    const changesFn = vi.fn(async () => changed('a'))
    let serverStats = {
      files: 4, nodes_by_kind: {}, edges_by_type: {}, languages: {}, unresolved: 0,
      indexed_at: 1_700_000_000, changed_files: 0, stale: true, stale_reasons: ['resolution_config']
    }
    const statsFn = vi.fn(async () => serverStats)
    const refreshFn = vi.fn()
      .mockResolvedValueOnce({ status: 'skipped' as const, reason: 'pipeline_mismatch' as const, added: 0, changed: 0, removed: 0, seconds: 0 })
      .mockImplementationOnce(async () => {
        serverStats = {
          files: 4, nodes_by_kind: {}, edges_by_type: {}, languages: {}, unresolved: 0,
          indexed_at: 1_700_000_050, changed_files: 0, stale: false, stale_reasons: []
        }
        return { status: 'ok' as const, reason: null, added: 0, changed: 0, removed: 0, seconds: 0.1 }
      })

    installNexgraph({
      index: { refresh: refreshFn },
      graph: { changes: changesFn, stats: statsFn }
    })

    const { result: primary } = renderHook(() => useChanges('p1'))
    const { result: headerMirror } = renderHook(() => useChanges('p1'))
    await waitFor(() => expect(primary.current.freshness?.stale).toBe(true))
    await waitFor(() => expect(headerMirror.current.freshness?.stale).toBe(true))

    await act(async () => { await primary.current.triggerRefresh() })
    expect(msgText(primary.current.refreshError)).toContain('chế độ lập chỉ mục khác')
    expect(primary.current.freshness?.stale).toBe(true)

    await act(async () => { await primary.current.triggerRefresh() })
    await waitFor(() => expect(primary.current.freshness?.stale).toBe(false))
    await waitFor(() => expect(headerMirror.current.freshness?.stale).toBe(false))
    expect(primary.current.refreshError).toBeNull()
    expect(changesFn).toHaveBeenCalledTimes(4)
  })

  it('G004 A04: giữ nguyên snapshot và stale khi job đang chạy hoặc bị hủy/lỗi; chỉ xóa stale khi công bố bản mới', async () => {
    const statsFn = vi.fn()
      .mockResolvedValueOnce({
        files: 4, nodes_by_kind: {}, edges_by_type: {}, languages: {}, unresolved: 0,
        indexed_at: 1_700_000_000, changed_files: 1, stale: true,
        stale_reasons: ['resolution_config_changed'], resolution_config_changed: true,
        changed_file_paths: ['tsconfig.json']
      })
      .mockResolvedValueOnce({
        files: 4, nodes_by_kind: {}, edges_by_type: {}, languages: {}, unresolved: 0,
        indexed_at: 1_700_000_120, changed_files: 0, stale: false,
        stale_reasons: [], resolution_config_changed: false, changed_file_paths: []
      })
    const { emit } = installNexgraph({
      graph: {
        changes: vi.fn(async () => changed('a')),
        stats: statsFn
      }
    })
    const { result } = renderHook(() => useChanges('p1'))
    await waitFor(() => expect(result.current.freshness?.stale).toBe(true))
    expect(result.current.freshness?.resolution_config_changed).toBe(true)

    // Job bắt đầu chạy -> refreshing=true nhưng vẫn giữ snapshot cũ và stale=true
    act(() => {
      emit({ type: 'job_progress', job_id: 'j1', project_id: 'p1', state: 'structure', files_done: 1, files_total: 4, message: null })
    })
    expect(result.current.refreshing).toBe(true)
    expect(result.current.freshness?.stale).toBe(true)
    expect(result.current.changes?.changed_files[0].path).toBe('lib/a.dart')

    // Job bị hủy -> KHÔNG được xóa stale hoặc ghi đè snapshot
    act(() => {
      emit({ type: 'job_progress', job_id: 'j1', project_id: 'p1', state: 'cancelled', files_done: 1, files_total: 4, message: null })
    })
    expect(result.current.refreshing).toBe(false)
    expect(result.current.freshness?.stale).toBe(true)
    expect(result.current.changes?.changed_files[0].path).toBe('lib/a.dart')
    expect(statsFn).toHaveBeenCalledTimes(1)

    // Chỉ khi công bố bản mới (`done` + `graph_updated`) mới nạp stats mới và xóa stale
    act(() => {
      emit({ type: 'job_progress', job_id: 'j2', project_id: 'p1', state: 'done', files_done: 4, files_total: 4, message: null })
      emit({ type: 'graph_updated', project_id: 'p1' })
    })
    await act(async () => void (await vi.advanceTimersByTimeAsync(400)))
    await waitFor(() => expect(result.current.freshness?.stale).toBe(false))
    expect(result.current.freshness?.indexed_at).toBe(1_700_000_120)
  })

  it('G004 A04: bỏ qua phản hồi triggerRefresh cũ và giữ nguyên stale khi refresh thất bại', async () => {
    let resolveFirst!: (r: { status: 'ok' | 'skipped'; reason: null; added: number; changed: number; removed: number; seconds: number }) => void
    const refreshMock = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r }))
      .mockRejectedValueOnce(new Error('refresh failed'))
    const statsFn = vi.fn(async () => ({
      files: 4, nodes_by_kind: {}, edges_by_type: {}, languages: {}, unresolved: 0,
      indexed_at: 1_700_000_000, changed_files: 1, stale: true, stale_reasons: ['uncommitted_edits']
    }))
    installNexgraph({
      index: { refresh: refreshMock },
      graph: { changes: vi.fn(async () => changed('a')), stats: statsFn }
    })
    const { result } = renderHook(() => useChanges('p1'))
    await waitFor(() => expect(result.current.freshness?.stale).toBe(true))

    let firstPromise!: Promise<void>
    let secondPromise!: Promise<void>
    act(() => {
      firstPromise = result.current.triggerRefresh()
      secondPromise = result.current.triggerRefresh()
    })
    await act(async () => { await secondPromise })
    expect(result.current.freshness?.stale).toBe(true)
    expect(result.current.refreshError).not.toBeNull()

    // Phản hồi 'ok' cũ đến muộn sau lượt thứ 2 phải bị bỏ qua (không gọi lại stats)
    await act(async () => {
      resolveFirst({ status: 'ok', reason: null, added: 1, changed: 0, removed: 0, seconds: 0.1 })
      await firstPromise
    })
    expect(statsFn).toHaveBeenCalledTimes(1)
    expect(result.current.freshness?.stale).toBe(true)
  })
})

describe('useAffectedRings (G007)', () => {
  it('tự chọn changed_nodes[0], loại HTTP khi includeHttp tắt, thêm HTTP khi bật và hủy phản hồi cũ đến muộn', async () => {
    let resolveFirst!: (r: AffectedResult) => void
    const affectedFn = vi.fn()
      .mockImplementationOnce(() => new Promise<AffectedResult>((r) => { resolveFirst = r }))
      .mockResolvedValueOnce(makeAffectedResult({
        depth: 2,
        hits: [{
          node: makeNode('B'),
          depth: 2,
          via_relation: 'CALLS',
          via_file: 'src/b.ts',
          via_line: 12,
          via_target_id: 'C',
          path_ids: ['B', 'C', 'D'],
          confidence: 'EXTRACTED',
          compatibility_status: 'distance_only',
          compatibility_reason: null
        }]
      }))
      .mockResolvedValueOnce(makeAffectedResult({
        depth: 2,
        hits: [{
          node: makeNode('Client'),
          depth: 2,
          via_relation: 'HTTP_CALLS',
          via_file: 'src/client.ts',
          via_line: 8,
          via_target_id: 'D',
          path_ids: ['Client', 'D'],
          confidence: 'INFERRED',
          compatibility_status: 'needs_review',
          compatibility_reason: 'Xuyên HTTP'
        }]
      }))

    installNexgraph({ graph: { affected: affectedFn } })
    const nodes = [makeNode('D'), makeNode('E')]
    const { result } = renderHook(() => useAffectedRings({ projectId: 'p1', changedNodes: nodes }))

    await waitFor(() => expect(affectedFn).toHaveBeenCalledTimes(1))
    const firstOpts = affectedFn.mock.calls[0][1]
    expect(firstOpts.seed).toBe('D')
    expect(firstOpts.depth).toBe(3)
    expect(firstOpts.include_http).toBe(false)
    expect(firstOpts.relation_filter).not.toContain('HTTP_CALLS')
    expect(firstOpts.relation_filter).not.toContain('HANDLES')

    // Đổi depth khi request đầu chưa xong -> response đầu đến muộn phải bị bỏ qua
    act(() => result.current.setDepthFilter(2))
    await waitFor(() => expect(result.current.result?.hits[0]?.node.id).toBe('B'))
    await act(async () => {
      resolveFirst(makeAffectedResult({
        depth: 3,
        hits: [{
          node: makeNode('STALE'),
          depth: 1,
          via_relation: 'CALLS',
          via_file: null,
          via_line: null,
          confidence: 'EXTRACTED'
        }]
      }))
    })
    expect(result.current.result?.hits[0]?.node.id).toBe('B')

    // Bật includeHttp -> đưa HTTP_CALLS/HANDLES vào relation_filter và include_http=true
    act(() => result.current.setIncludeHttp(true))
    await waitFor(() => expect(affectedFn).toHaveBeenCalledTimes(3))
    const thirdOpts = affectedFn.mock.calls[2][1]
    expect(thirdOpts.include_http).toBe(true)
    expect(thirdOpts.relation_filter).toContain('HTTP_CALLS')
    expect(thirdOpts.relation_filter).toContain('HANDLES')
  })

  it('reset state khi đổi projectId và báo lỗi rõ ràng khi affected thất bại', async () => {
    const affectedFn = vi.fn()
      .mockResolvedValueOnce(makeAffectedResult({
        hits: [{
          node: makeNode('C'),
          depth: 1,
          via_relation: 'CALLS',
          via_file: 'src/c.ts',
          via_line: 4,
          confidence: 'EXTRACTED',
          compatibility_status: 'confirmed_break',
          compatibility_reason: 'Thiếu đối số bắt buộc'
        }]
      }))
      .mockResolvedValueOnce(makeAffectedResult())
      .mockRejectedValueOnce(new Error('Engine affected timeout'))

    installNexgraph({ graph: { affected: affectedFn } })
    const p1Nodes = [makeNode('D1')]
    const p2Nodes = [makeNode('D2')]

    const { result, rerender } = renderHook(
      ({ pid, nodes }) => useAffectedRings({ projectId: pid, changedNodes: nodes }),
      { initialProps: { pid: 'p1', nodes: p1Nodes } }
    )
    await waitFor(() => expect(result.current.result?.hits).toHaveLength(1))

    act(() => {
      result.current.setDepthFilter(1)
      result.current.setIncludeHttp(true)
    })
    await waitFor(() => expect(result.current.includeHttp).toBe(true))
    await waitFor(() => expect(affectedFn).toHaveBeenCalledTimes(2))

    rerender({ pid: 'p2', nodes: p2Nodes })
    expect(result.current.depthFilter).toBe('all')
    expect(result.current.includeHttp).toBe(false)
    expect(result.current.selectedSeedId).toBe('D2')

    await waitFor(() => expect(msgText(result.current.error)).toBe('Engine affected timeout'))
  })
})
