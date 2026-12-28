// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GitDiffView } from './GitDiffView'

vi.mock('../editor/monaco', () => ({
  createDiffEditor: vi.fn(() => ({ dispose: vi.fn() })),
  languageFor: vi.fn(() => 'typescript')
}))

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const oldSha = 'a'.repeat(40)
const newSha = 'b'.repeat(40)

function setup() {
  const diff = vi.fn(async (_pid: string, _file: string, _staged: boolean, _base?: string) => ({ before: 'cũ', after: 'mới' }))
  const hunks = vi.fn(async () => [{ id: 'h1', header: '@@ -1 +1 @@', oldStart: 1, newStart: 1 }])
  const history = vi.fn(async () => [
    { sha: oldSha, parents: [], subject: 'đầu tiên', author: 'A', time: 1, refs: '' },
    { sha: newSha, parents: [], subject: 'sau đó', author: 'A', time: 2, refs: '' }
  ])
  Object.assign(window, { nexgraph: { git: { diff, hunks, history }, index: { onEvent: () => () => {} } } })
  render(<GitDiffView projectId="p1" file="src/a.ts" staged={false} onClose={() => {}} onOpenFile={() => {}} />)
  return { diff, hunks, history }
}

describe('GitDiffView base', () => {
  it('chọn base từ lịch sử thì gọi diff với base và không vẽ hunk bar', async () => {
    const { diff, hunks } = setup()
    expect(await screen.findByRole('option', { name: `${oldSha.slice(0, 7)} đầu tiên` })).toBeTruthy()
    await screen.findByRole('button', { name: /Stage khối/ })
    expect(diff).toHaveBeenLastCalledWith('p1', 'src/a.ts', false, undefined)
    expect(hunks).toHaveBeenCalledWith('p1', 'src/a.ts', false)

    fireEvent.change(screen.getByRole('combobox', { name: 'Base để so sánh' }), { target: { value: newSha } })
    await waitFor(() => expect(diff).toHaveBeenLastCalledWith('p1', 'src/a.ts', false, newSha))
    expect(screen.queryByRole('button', { name: /Stage khối/ })).toBeNull()

    fireEvent.change(screen.getByRole('combobox', { name: 'Base để so sánh' }), { target: { value: '' } })
    await waitFor(() => expect(diff).toHaveBeenLastCalledWith('p1', 'src/a.ts', false, undefined))
    expect(await screen.findByRole('button', { name: /Stage khối/ })).toBeTruthy()
  })

  it('G06: ánh xạ con trỏ hunk hai phía, hủy phản hồi cũ đến muộn, giữ tọa độ khi đóng lớp phủ và cảnh báo thiếu snapshot', async () => {
    const svcNode = {
      id: 'src/svc.ts::ServiceS#function',
      kind: 'function',
      label: 'ServiceS',
      qualified_name: 'ServiceS',
      language: 'typescript',
      file: 'src/svc.ts',
      line_start: 10,
      line_end: 15,
      is_test: false,
      origin: 'ast',
      signature: null,
      community: null
    }
    const t1Node = {
      id: 'tests/t1.spec.ts::t1#test',
      kind: 'test',
      label: 't1',
      qualified_name: 't1',
      language: 'typescript',
      file: 'tests/t1.spec.ts',
      line_start: 2,
      line_end: 4,
      is_test: true,
      origin: 'ast',
      signature: null,
      community: null,
      evidence_type: 'direct'
    }
    const t2Node = {
      id: 'tests/t2.spec.ts::t2#test',
      kind: 'test',
      label: 't2',
      qualified_name: 't2',
      language: 'typescript',
      file: 'tests/t2.spec.ts',
      line_start: 3,
      line_end: 5,
      is_test: true,
      origin: 'ast',
      signature: null,
      community: null,
      evidence_type: 'via_caller',
      via_caller: 'src/ctrl.ts::ControllerC#function'
    }
    const t3Node = {
      id: 'tests/t3.spec.ts#file',
      kind: 'file',
      label: 't3.spec.ts',
      qualified_name: 'tests/t3.spec.ts',
      language: 'typescript',
      file: 'tests/t3.spec.ts',
      line_start: null,
      line_end: null,
      is_test: true,
      origin: 'ast',
      signature: null,
      community: null,
      evidence_type: 'import_only'
    }

    let resolveStaleLocate!: (v: { node: typeof svcNode }) => void
    const locate = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { resolveStaleLocate = r }))
      .mockResolvedValue({ node: svcNode })
    const impactOf = vi.fn(async () => ({
      node: svcNode,
      impacted: [{ node: { ...svcNode, id: 'src/ctrl.ts::ControllerC#function', label: 'ControllerC', qualified_name: 'ControllerC' }, score: 1, hops: 1 }],
      tests: [t1Node, t2Node, t3Node],
      truncated: false
    }))
    const testsFor = vi.fn(async () => ({
      node_id: svcNode.id,
      source: 'graph',
      tests: [t1Node, t2Node, t3Node]
    }))
    const stats = vi.fn(async () => ({ nodes_by_kind: { test: 2 }, edges_by_type: { TESTED_BY: 2 } }))

    const diff = vi.fn(async (_pid: string, _file: string, _staged: boolean, base?: string) => {
      if (base === newSha) {
        return { before: null as unknown as string, after: 'export function liveOnly() {}', missingBaseSnapshot: true }
      }
      return {
        before: 'export function ServiceS() {\n  return 1\n}\n',
        after: 'export function updated() {\n  return 2\n}\n'
      }
    })
    const hunks = vi.fn(async () => [
      { id: 'h1', header: '@@ -12,2 +10,2 @@', oldStart: 12, newStart: 10 },
      { id: 'h2', header: '@@ -30,2 +28,2 @@', oldStart: 30, newStart: 28 }
    ])
    const history = vi.fn(async () => [
      { sha: oldSha, parents: [], subject: 'base', author: 'A', time: 1, refs: '' },
      { sha: newSha, parents: [], subject: 'missing', author: 'A', time: 2, refs: '' }
    ])

    Object.assign(window, {
      nexgraph: {
        git: { diff, hunks, history },
        graph: { locate, impactOf, testsFor, stats },
        index: { onEvent: () => () => {} }
      }
    })
    const onOpenFile = vi.fn()
    const onOpenCode = vi.fn()
    const onAskNex = vi.fn()

    render(
      <GitDiffView
        projectId="p1"
        file="src/svc.ts"
        staged={false}
        onClose={() => {}}
        onOpenFile={onOpenFile}
        onOpenCode={onOpenCode}
        onAskNex={onAskNex}
      />
    )

    // Chờ hunks tải xong -> đổi sang hunk 2 trong khi request hunk 1 đang treo
    await screen.findByRole('button', { name: '@@ -30,2 +28,2 @@' })
    fireEvent.click(screen.getByRole('button', { name: '@@ -30,2 +28,2 @@' }))
    expect(screen.getByTestId('git-diff-cursor-coord').textContent).toContain('src/svc.ts:28')

    // Response cũ của hunk 1 đến muộn với node giả -> bị hủy, không ghi đè
    resolveStaleLocate({ node: { ...svcNode, id: 'stale#id', label: 'staleSymbol', qualified_name: 'staleSymbol' } })

    // Mở lớp phủ ảnh hưởng tại dòng 28
    fireEvent.click(screen.getByRole('button', { name: 'Ảnh hưởng tại con trỏ' }))
    const overlay = await screen.findByRole('region', { name: 'Vùng ảnh hưởng tại con trỏ' })
    expect(overlay).toHaveTextContent('ServiceS')
    expect(overlay).toHaveTextContent('Trực tiếp')
    expect(overlay).toHaveTextContent('Gián tiếp qua caller')
    expect(overlay).toHaveTextContent('Chỉ import (chưa chắc)')

    // Bấm vào T2 và hỏi Nex vì sao T3 chưa chắc
    fireEvent.click(screen.getByRole('button', { name: 't2' }))
    expect(onOpenCode).toHaveBeenCalledWith('tests/t2.spec.ts', 3)
    fireEvent.click(screen.getByRole('button', { name: 'Hỏi Nex vì sao chưa chắc' }))
    expect(onAskNex).toHaveBeenCalledWith(expect.stringContaining('t3.spec.ts'))

    // Đóng lớp phủ -> giữ nguyên tọa độ con trỏ
    fireEvent.click(screen.getByRole('button', { name: 'Đóng lớp phủ' }))
    expect(screen.queryByRole('region', { name: 'Vùng ảnh hưởng tại con trỏ' })).toBeNull()
    expect(screen.getByTestId('git-diff-cursor-coord').textContent).toContain('src/svc.ts:28')

    // Đổi sang phía trái (bản cũ) + ref thiếu snapshot -> hiện cảnh báo và nút xem bản hiện hành (không tự thay working tree)
    fireEvent.click(screen.getByRole('button', { name: 'Phía cũ (trái)' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Base để so sánh' }), { target: { value: newSha } })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Thiếu snapshot bản cũ')
    expect(alert).toHaveTextContent('không tự thay bằng working tree')
    fireEvent.click(screen.getByRole('button', { name: 'Xem phiên bản hiện hành' }))
    expect(onOpenFile).toHaveBeenCalledOnce()
  })

  it('side=left thiếu historicalLabel gọi impactOf theo diff_line left (không fallback locate), statsRes null giữ insufficient_test_index và lỗi hiện role=alert', async () => {
    const locate = vi.fn(async () => ({ node: null }))
    const impactOf = vi.fn(async () => ({
      node: null,
      impacted: [],
      tests: [],
      truncated: false,
      symbol: { label: 'oldHelper', qualified_name: 'oldHelper' }
    }))
    const diff = vi.fn(async () => ({ before: '// only comment\nconst x = 1\n', after: '// new\nconst x = 2\n' }))
    const hunks = vi.fn(async () => [{ id: 'h1', header: '@@ -1,2 +1,2 @@', oldStart: 1, newStart: 1 }])
    const history = vi.fn(async () => [{ sha: oldSha, parents: [], subject: 'base', author: 'A', time: 1, refs: '' }])

    Object.assign(window, {
      nexgraph: {
        git: { diff, hunks, history },
        graph: { locate, impactOf },
        index: { onEvent: () => () => {} }
      }
    })

    render(
      <GitDiffView
        projectId="p1"
        file="src/a.ts"
        staged={false}
        initialCursor={{ side: 'left', line: 2 }}
        onClose={() => {}}
        onOpenFile={() => {}}
      />
    )

    await waitFor(() => expect(impactOf).toHaveBeenCalledWith('p1', undefined, {
      anchor: { kind: 'diff_line', file: 'src/a.ts', line: 2, side: 'left', ref: 'HEAD' },
      diffScope: 'unstaged'
    }))
    expect(locate).not.toHaveBeenCalled()

    // statsRes == null (vắng graph.stats) không được mặc định hasIndexedTests = true
    fireEvent.click(screen.getByRole('button', { name: 'Ảnh hưởng tại con trỏ' }))
    const overlay = await screen.findByRole('region', { name: 'Vùng ảnh hưởng tại con trỏ' })
    expect(overlay).toHaveTextContent('Chỉ mục test chưa đủ độ phủ')

    // Khi impactOf lỗi -> không nuốt lỗi, hiển thị role="alert"
    impactOf.mockRejectedValueOnce(new Error('impact endpoint failed'))
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Dòng con trỏ diff' }), { target: { value: '1' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('impact endpoint failed')
  })

  it('side=left kể cả khi có historicalLabel vẫn KHÔNG gọi working-tree locate/search mà luôn gọi impactOf theo anchor left', async () => {
    const locate = vi.fn(async () => ({ node: null }))
    const search = vi.fn(async () => [])
    const impactOf = vi.fn(async () => ({
      node: null,
      impacted: [],
      tests: [],
      truncated: false,
      symbol: { label: 'oldDeletedFn', qualified_name: 'oldDeletedFn' },
      test_status: 'no_linked_tests'
    }))
    const diff = vi.fn(async () => ({
      before: 'export function oldDeletedFn() {\n  return 1\n}\n',
      after: 'export function newFn() {\n  return 2\n}\n'
    }))
    const hunks = vi.fn(async () => [{ id: 'h1', header: '@@ -1,3 +1,3 @@', oldStart: 1, newStart: 1 }])
    const history = vi.fn(async () => [{ sha: oldSha, parents: [], subject: 'base', author: 'A', time: 1, refs: '' }])
    const stats = vi.fn(async () => ({ nodes_by_kind: { test: 1 }, edges_by_type: { TESTED_BY: 1 } }))

    Object.assign(window, {
      nexgraph: {
        git: { diff, hunks, history },
        graph: { locate, search, impactOf, stats },
        index: { onEvent: () => () => {} }
      }
    })

    render(
      <GitDiffView
        projectId="p1"
        file="src/a.ts"
        staged={false}
        initialCursor={{ side: 'left', line: 2 }}
        onClose={() => {}}
        onOpenFile={() => {}}
      />
    )

    await waitFor(() => expect(impactOf).toHaveBeenCalledWith('p1', undefined, {
      anchor: { kind: 'diff_line', file: 'src/a.ts', line: 2, side: 'left', ref: 'HEAD' },
      diffScope: 'unstaged'
    }))
    expect(locate).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
    expect(await screen.findByText('oldDeletedFn')).toBeInTheDocument()
  })

  it('M4.3-int: hiển thị an toàn tệp nhị phân/đã xoá và thanh tour hunk PR tách khỏi con trỏ', async () => {
    const { createDiffEditor } = await import('../editor/monaco')
    const createDiffMock = vi.mocked(createDiffEditor)
    createDiffMock.mockClear()

    // 1. Tệp nhị phân đã xoá: không gọi Monaco diff editor, hiện thông báo an toàn
    const binDiff = vi.fn(async () => ({ before: '', after: '', binary: true, deleted: true }))
    const binHunks = vi.fn(async () => [])
    const history = vi.fn(async () => [])
    Object.assign(window, {
      nexgraph: {
        git: { diff: binDiff, hunks: binHunks, history },
        index: { onEvent: () => () => {} }
      }
    })
    const { unmount } = render(
      <GitDiffView projectId="p1" file="assets/logo.png" staged={false} onClose={() => {}} onOpenFile={() => {}} />
    )
    expect(await screen.findByTestId('git-diff-binary-notice')).toHaveTextContent('Tệp nhị phân đã bị xoá (assets/logo.png)')
    expect(createDiffMock).not.toHaveBeenCalled()
    unmount()

    // 2. Tệp văn bản đã xoá: hiện thông báo đã xoá và vẫn tạo diff editor với bản cũ
    const delDiff = vi.fn(async () => ({ before: 'export const x = 1\n', after: '', deleted: true }))
    Object.assign(window, {
      nexgraph: {
        git: { diff: delDiff, hunks: binHunks, history },
        index: { onEvent: () => () => {} }
      }
    })
    const delView = render(
      <GitDiffView projectId="p1" file="src/removed.ts" staged={false} onClose={() => {}} onOpenFile={() => {}} />
    )
    expect(await screen.findByTestId('git-diff-deleted-notice')).toHaveTextContent('Tệp đã bị xoá khỏi working tree')
    expect(createDiffMock).toHaveBeenCalledTimes(1)
    delView.unmount()

    // 3. Tour hunk PR: tách thanh tour PR khỏi con trỏ, đánh dấu đã đọc qua prs.markHunkRead & fallback patch khi thiếu commit cục bộ
    const commitDiff = vi.fn(async () => { throw new Error('Chưa fetch commit PR cục bộ') })
    const markHunkRead = vi.fn(async () => ({
      project_id: 'p1',
      repo_key: 'acme/demo',
      base_sha: oldSha,
      head_sha: newSha,
      file_path: 'src/pay.ts',
      hunk_digest: 'c'.repeat(64),
      read: true,
      read_at: 1_700_000_000_000
    }))
    const prStatus = vi.fn(async () => ({ available: true, reason: null, repo: 'acme/demo', default_branch: 'main' }))
    Object.assign(window, {
      nexgraph: {
        git: { diff: delDiff, commitDiff, hunks: binHunks, history },
        prs: { status: prStatus, list: vi.fn(), detail: vi.fn(), markHunkRead },
        index: { onEvent: () => () => {} }
      }
    })
    const onOpenCode = vi.fn()
    render(
      <GitDiffView
        projectId="p1"
        file="src/pay.ts"
        staged={false}
        rev={newSha}
        initialCursor={{ side: 'right', line: 12 }}
        prHunk={{
          hunk_id: 'h-pr-1',
          file_path: 'src/pay.ts',
          kind: 'signature',
          order: 1,
          priority_score: 95,
          reason: 'Đổi chữ ký hàm thanh toán',
          old_start: 10,
          old_lines: 2,
          new_start: 12,
          new_lines: 3,
          diff_text: '-export function pay(a: number)\n+export function pay(a: number, b: number)',
          hunk_digest: 'c'.repeat(64),
          read: false,
          base_sha: oldSha,
          head_sha: newSha
        }}
        onClose={() => {}}
        onOpenFile={() => {}}
        onOpenCode={onOpenCode}
      />
    )
    const tourBar = await screen.findByTestId('git-pr-tour-bar')
    expect(tourBar).toHaveTextContent('#1 · Chữ ký')
    expect(tourBar).toHaveTextContent('Đổi chữ ký hàm thanh toán')
    expect(await screen.findByTestId('git-pr-hunk-patch')).toHaveTextContent('+export function pay(a: number, b: number)')

    fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu đã đọc' }))
    await waitFor(() => expect(markHunkRead).toHaveBeenCalledWith('p1', {
      project_id: 'p1',
      repo_key: 'acme/demo',
      base_sha: oldSha,
      head_sha: newSha,
      file_path: 'src/pay.ts',
      hunk_digest: 'c'.repeat(64),
      read: true
    }))
    expect(await screen.findByRole('button', { name: 'Đã đọc' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Mở tại dòng 12' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/pay.ts', 12)
  })

  it('M4.3b: không nuốt lỗi prs.status và không fallback repo_key local khi thiếu prRepoKey', async () => {
    const binHunks = vi.fn(async () => [])
    const history = vi.fn(async () => [])
    const delDiff = vi.fn(async () => ({ before: 'a', after: 'b' }))
    const commitDiff = vi.fn(async () => ({ before: 'a', after: 'b' }))
    const markHunkRead = vi.fn()
    const prStatus = vi.fn(async () => { throw new Error('prs status unavailable') })
    Object.assign(window, {
      nexgraph: {
        git: { diff: delDiff, commitDiff, hunks: binHunks, history },
        prs: { status: prStatus, list: vi.fn(), detail: vi.fn(), markHunkRead },
        index: { onEvent: () => () => {} }
      }
    })
    render(
      <GitDiffView
        projectId="p1"
        file="src/pay.ts"
        staged={false}
        rev={newSha}
        prHunk={{
          hunk_id: 'h-pr-err',
          file_path: 'src/pay.ts',
          kind: 'signature',
          order: 1,
          priority_score: 90,
          reason: 'Đổi chữ ký',
          old_start: 1,
          old_lines: 1,
          new_start: 1,
          new_lines: 1,
          hunk_digest: 'd'.repeat(64),
          read: false,
          base_sha: oldSha,
          head_sha: newSha
        }}
        onClose={() => {}}
        onOpenFile={() => {}}
      />
    )

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('prs status unavailable')
    const markBtn = screen.getByRole('button', { name: 'Đánh dấu đã đọc' })
    expect(markBtn).toBeDisabled()
    expect(markHunkRead).not.toHaveBeenCalled()
  })

  it('Wave 2B: nối git.next_change/prev_change, editor.focus_split_left/right và Ctrl+Alt+Shift+M bật/tắt Ảnh hưởng tại con trỏ', async () => {
    const { runCommand } = await import('../../shared/lib/commands')
    const diff = vi.fn(async () => ({ before: 'old\n', after: 'new\n' }))
    const hunks = vi.fn(async () => [
      { id: 'h1', header: '@@ -5,1 +5,1 @@', oldStart: 5, newStart: 5 },
      { id: 'h2', header: '@@ -20,1 +22,1 @@', oldStart: 20, newStart: 22 }
    ])
    const history = vi.fn(async () => [])
    Object.assign(window, { nexgraph: { git: { diff, hunks, history }, index: { onEvent: () => () => {} } } })
    const { container } = render(<GitDiffView projectId="p1" file="src/a.ts" staged={false} onClose={() => {}} onOpenFile={() => {}} />)

    await screen.findByRole('button', { name: '@@ -20,1 +22,1 @@' })
    expect(screen.getByTestId('git-diff-cursor-coord').textContent).toContain('src/a.ts:5')

    expect(runCommand('git.next_change')).toBe(true)
    await waitFor(() => expect(screen.getByTestId('git-diff-cursor-coord').textContent).toContain('src/a.ts:22'))

    expect(runCommand('editor.focus_split_left')).toBe(true)
    await waitFor(() => expect(screen.getByTestId('git-diff-cursor-coord').textContent).toContain('bên trái'))
    expect(screen.getByTestId('git-diff-cursor-coord').textContent).toContain('src/a.ts:20')

    expect(runCommand('editor.focus_split_right')).toBe(true)
    await waitFor(() => expect(screen.getByTestId('git-diff-cursor-coord').textContent).toContain('bên phải'))

    expect(runCommand('git.prev_change')).toBe(true)
    await waitFor(() => expect(screen.getByTestId('git-diff-cursor-coord').textContent).toContain('src/a.ts:5'))

    const root = container.querySelector('.git-diff') as HTMLElement
    fireEvent.keyDown(root, { key: 'M', code: 'KeyM', ctrlKey: true, altKey: true, shiftKey: true })
    expect(await screen.findByRole('region', { name: 'Vùng ảnh hưởng tại con trỏ' })).toBeInTheDocument()
    fireEvent.keyDown(root, { key: 'M', code: 'KeyM', ctrlKey: true, altKey: true, shiftKey: true })
    expect(screen.queryByRole('region', { name: 'Vùng ảnh hưởng tại con trỏ' })).toBeNull()
  })
})
