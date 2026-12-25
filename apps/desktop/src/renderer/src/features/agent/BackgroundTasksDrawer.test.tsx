// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SubagentTaskNode, SubagentTaskTree } from '@nexgraph/contracts/m5-extensions'
import {
  MAX_CONCURRENT_CHILDREN,
  MAX_DEPTH,
  SUBAGENT_FEATURE_ENABLED,
  SubagentTreeError,
  SubagentTreeManager,
  formatTasksStatusText,
  intersectPermissions,
  subagentFeatureEnabled
} from '../../../../main/features/agent/subagent-tree'
import { BackgroundTasksDrawer } from './BackgroundTasksDrawer'

function makeNode(over: Partial<SubagentTaskNode> = {}): SubagentTaskNode {
  return {
    task_id: 't-root',
    parent_task_id: null,
    owner_web_contents_id: 101,
    session_id: 'sess-a',
    depth: 0,
    title: 'Phân tích luồng xác thực',
    status: 'running',
    read_only: true,
    following: true,
    permission_intersection: ['read', 'grep', 'graph'],
    sources_read: ['src/auth.ts'],
    cost_usd: 0.0025,
    error: null,
    children: [],
    ...over
  }
}

function makeTree(over: Partial<SubagentTaskTree> = {}): SubagentTaskTree {
  return {
    session_id: 'sess-a',
    max_depth: MAX_DEPTH,
    max_children: MAX_CONCURRENT_CHILDREN,
    subagent_enabled: false,
    roots: [makeNode()],
    ...over
  }
}

describe('subagent-tree · khóa mặc định P0-16 và cô lập 3 tầng', () => {
  const managers: SubagentTreeManager[] = []

  const track = (mgr: SubagentTreeManager) => {
    managers.push(mgr)
    return mgr
  }

  afterEach(() => {
    vi.useRealTimers()
    while (managers.length > 0) {
      managers.pop()?.dispose()
    }
  })

  it('mặc định mở subagentFeatureEnabled = true sau xác minh 3 tầng và từ chối khi tường minh tắt', () => {
    expect(SUBAGENT_FEATURE_ENABLED).toBe(true)
    expect(subagentFeatureEnabled).toBe(true)

    const mgr = track(new SubagentTreeManager({ subagentFeatureEnabled: false }))
    expect(mgr.subagentFeatureEnabled).toBe(false)
    mgr.createRootTask({
      taskId: 'root-1',
      sessionId: 'sess-1',
      ownerWebContentsId: 10,
      title: 'Tác vụ nền chính',
      mode: 'ask'
    })

    expect(() =>
      mgr.spawnChild({
        parentTaskId: 'root-1',
        ownerWebContentsId: 10,
        title: 'Con thử',
        parentMode: 'ask',
        childProfile: { permissions: ['read'] }
      })
    ).toThrowError(SubagentTreeError)

    try {
      mgr.spawnChild({
        parentTaskId: 'root-1',
        ownerWebContentsId: 10,
        title: 'Con thử',
        parentMode: 'ask',
        childProfile: { permissions: ['read'] }
      })
    } catch (err) {
      expect((err as SubagentTreeError).code).toBe('subagent_disabled')
    }

    const tree = mgr.getTree('sess-1', 10)
    expect(tree.subagent_enabled).toBe(false)
    expect(tree.roots).toHaveLength(1)
  })

  it('Tầng 1: ask/plan CẤM sinh con có quyền edit/write/run_process/webfetch và chặn vượt scope', () => {
    for (const mode of ['ask', 'plan'] as const) {
      const res = intersectPermissions(mode, {
        permissions: ['read', 'grep', 'edit', 'write', 'run_process', 'webfetch', 'subagent', 'execute']
      })
      expect(res.allowedToSpawn).toBe(false)
      expect(res.containsWriteOrProcess).toBe(false)
      expect(res.effectivePermissions).toEqual(['read', 'grep'])
      expect(res.deniedPermissions.map((d) => d.permission)).toEqual(
        expect.arrayContaining(['edit', 'write', 'run_process', 'webfetch', 'subagent', 'execute'])
      )
    }

    const scopeBlocked = intersectPermissions('ask', {
      permissions: ['read'],
      scopePaths: ['../secret/key.txt']
    }, { parentScopePaths: ['src'] })
    expect(scopeBlocked.allowedToSpawn).toBe(false)

    const mgr = track(new SubagentTreeManager({
      subagentFeatureEnabled: true,
      isWorkspaceTrusted: () => true,
      checkApproval: () => true
    }))
    mgr.createRootTask({
      taskId: 'r-ask',
      sessionId: 's-ask',
      ownerWebContentsId: 1,
      title: 'Phiên hỏi',
      mode: 'ask'
    })

    for (const dangerous of ['edit', 'write', 'run_process', 'webfetch']) {
      expect(() =>
        mgr.spawnChild({
          parentTaskId: 'r-ask',
          ownerWebContentsId: 1,
          title: `Xin quyền ${dangerous}`,
          parentMode: 'ask',
          childProfile: { permissions: ['read', dangerous] }
        })
      ).toThrowError(SubagentTreeError)
    }

    mgr.createRootTask({
      taskId: 'r-plan',
      sessionId: 's-plan',
      ownerWebContentsId: 2,
      title: 'Phiên kế hoạch',
      mode: 'plan'
    })
    expect(() =>
      mgr.spawnChild({
        parentTaskId: 'r-plan',
        ownerWebContentsId: 2,
        title: 'Con sửa tệp từ plan',
        parentMode: 'plan',
        childProfile: { permissions: ['edit'] }
      })
    ).toThrowError(SubagentTreeError)
  })

  it('Tầng 1: ở chế độ edit, quyền ghi bắt buộc qua WorkspaceTrust & ApprovalGate của cửa sổ sở hữu', async () => {
    const untrustedEdit = intersectPermissions(
      'edit',
      { permissions: ['read', 'edit'] },
      { workspaceTrust: false, hasApprovalGate: true }
    )
    expect(untrustedEdit.allowedToSpawn).toBe(false)

    const noGateEdit = intersectPermissions(
      'edit',
      { permissions: ['read', 'write'] },
      { workspaceTrust: true, hasApprovalGate: false }
    )
    expect(noGateEdit.allowedToSpawn).toBe(false)

    const checkApproval = vi.fn(async (req: { tool: string }) => req.tool === 'edit')
    const mgr = track(new SubagentTreeManager({
      subagentFeatureEnabled: true,
      isWorkspaceTrusted: () => true,
      checkApproval
    }))
    mgr.createRootTask({
      taskId: 'r-edit',
      sessionId: 's-edit',
      ownerWebContentsId: 50,
      title: 'Phiên sửa',
      mode: 'edit',
      permissions: ['read', 'grep']
    })
    const child = mgr.spawnChild({
      taskId: 'c-edit',
      parentTaskId: 'r-edit',
      ownerWebContentsId: 50,
      title: 'Nhánh sửa có duyệt',
      parentMode: 'edit',
      parentAllowedTools: ['read', 'edit', 'write'],
      childProfile: { permissions: ['read', 'edit', 'write'] },
      workspaceTrusted: true,
      hasApprovalGate: true
    })
    expect(child.permission_intersection).toEqual(['read', 'edit', 'write'])

    await expect(mgr.authorizeToolCall({ taskId: 'c-edit', ownerWebContentsId: 50, tool: 'edit', target: 'a.ts' })).resolves.toEqual({ allowed: true })
    expect(checkApproval).toHaveBeenCalledWith(expect.objectContaining({ ownerWebContentsId: 50, tool: 'edit', target: 'a.ts' }))

    await expect(mgr.authorizeToolCall({ taskId: 'c-edit', ownerWebContentsId: 50, tool: 'write', target: 'b.ts' })).rejects.toMatchObject({
      code: 'write_approval_required'
    })
  })

  it('Tầng 2: giữ cứng MAX_DEPTH = 2, MAX_CONCURRENT_CHILDREN = 3, maxTurns và timeout', () => {
    vi.useFakeTimers()
    const interrupts: string[] = []
    const mgr = track(new SubagentTreeManager({
      subagentFeatureEnabled: true,
      onInterrupt: ({ taskId }) => { interrupts.push(taskId) }
    }))

    mgr.createRootTask({
      taskId: 'd0',
      sessionId: 's-cap',
      ownerWebContentsId: 11,
      title: 'Gốc',
      mode: 'ask'
    })

    // Độ sâu: 0 -> 1 -> 2 hợp lệ; 2 -> 3 bị từ chối
    const d1 = mgr.spawnChild({
      taskId: 'd1',
      parentTaskId: 'd0',
      ownerWebContentsId: 11,
      title: 'Con tầng 1',
      parentMode: 'ask',
      childProfile: { permissions: ['read'], maxTurns: 2, timeoutMs: 500 }
    })
    expect(d1.depth).toBe(1)

    const d2 = mgr.spawnChild({
      taskId: 'd2',
      parentTaskId: 'd1',
      ownerWebContentsId: 11,
      title: 'Cháu tầng 2',
      parentMode: 'ask',
      childProfile: { permissions: ['read'] }
    })
    expect(d2.depth).toBe(MAX_DEPTH)

    expect(() =>
      mgr.spawnChild({
        taskId: 'd3',
        parentTaskId: 'd2',
        ownerWebContentsId: 11,
        title: 'Chắt tầng 3',
        parentMode: 'ask',
        childProfile: { permissions: ['read'] }
      })
    ).toThrowError(expect.objectContaining({ code: 'depth_limit_exceeded' }))

    // Đồng thời tối đa 3 nhánh con dưới d0 (d1 đã là 1 -> thêm d1b, d1c -> đủ 3; thứ 4 bị chặn)
    mgr.spawnChild({ taskId: 'd1b', parentTaskId: 'd0', ownerWebContentsId: 11, title: 'Con 2', parentMode: 'ask', childProfile: { permissions: ['read'] } })
    mgr.spawnChild({ taskId: 'd1c', parentTaskId: 'd0', ownerWebContentsId: 11, title: 'Con 3', parentMode: 'ask', childProfile: { permissions: ['read'] } })
    expect(() =>
      mgr.spawnChild({ taskId: 'd1d', parentTaskId: 'd0', ownerWebContentsId: 11, title: 'Con 4', parentMode: 'ask', childProfile: { permissions: ['read'] } })
    ).toThrowError(expect.objectContaining({ code: 'concurrency_limit_exceeded' }))

    // Sau khi 1 nhánh hoàn tất thì cho phép sinh nhánh kế
    mgr.completeTask('d1c', 11)
    const d1d = mgr.spawnChild({ taskId: 'd1d', parentTaskId: 'd0', ownerWebContentsId: 11, title: 'Con 4 mới', parentMode: 'ask', childProfile: { permissions: ['read'] } })
    expect(d1d.status).toBe('running')

    // Trần lượt
    expect(mgr.recordTurn('d1b', 11)).toBe(1)
    expect(mgr.recordTurn('d1', 11)).toBe(1)
    expect(mgr.recordTurn('d1', 11)).toBe(2)
    expect(() => mgr.recordTurn('d1', 11)).toThrowError(expect.objectContaining({ code: 'turn_limit_exceeded' }))

    // Timeout
    vi.advanceTimersByTime(600)
    expect(interrupts).toContain('d1')
  })

  it('Tầng 2: stopTree lan truyền hủy toàn bộ cây con tức thì và không đè nút đã completed', () => {
    const interrupts: string[] = []
    const mgr = track(new SubagentTreeManager({
      subagentFeatureEnabled: true,
      onInterrupt: ({ taskId }) => { interrupts.push(taskId) }
    }))

    mgr.createRootTask({ taskId: 'root-a', sessionId: 's1', ownerWebContentsId: 1, title: 'Root A', mode: 'ask' })
    mgr.createRootTask({ taskId: 'root-b', sessionId: 's2', ownerWebContentsId: 2, title: 'Root B', mode: 'ask' })

    mgr.spawnChild({ taskId: 'a-c1', parentTaskId: 'root-a', ownerWebContentsId: 1, title: 'Con 1', parentMode: 'ask', childProfile: { permissions: ['read'] } })
    mgr.spawnChild({ taskId: 'a-c2', parentTaskId: 'root-a', ownerWebContentsId: 1, title: 'Con 2', parentMode: 'ask', childProfile: { permissions: ['read'] } })
    mgr.spawnChild({ taskId: 'a-g1', parentTaskId: 'a-c1', ownerWebContentsId: 1, title: 'Cháu 1', parentMode: 'ask', childProfile: { permissions: ['read'] } })

    // Con 2 hoàn tất ngay trước lúc hủy
    mgr.completeTask('a-c2', 1)

    const sigRoot = mgr.getAbortSignal('root-a', 1)
    const sigChild = mgr.getAbortSignal('a-c1', 1)
    const sigGrand = mgr.getAbortSignal('a-g1', 1)
    const sigSibling = mgr.getAbortSignal('root-b', 2)

    const stopRes = mgr.stopTree('root-a', 1)
    expect(stopRes.cancelledIds).toEqual(expect.arrayContaining(['a-g1', 'a-c1', 'root-a']))
    expect(stopRes.cancelledIds).not.toContain('a-c2')
    expect(stopRes.interruptCount).toBe(3)
    expect(interrupts).toEqual(expect.arrayContaining(['a-g1', 'a-c1', 'root-a']))

    expect(sigRoot.aborted).toBe(true)
    expect(sigChild.aborted).toBe(true)
    expect(sigGrand.aborted).toBe(true)
    expect(sigSibling.aborted).toBe(false)

    const treeA = mgr.getTree('s1', 1)
    expect(treeA.roots[0].status).toBe('cancelled')
    expect(treeA.roots[0].children.find((c) => c.task_id === 'a-c1')?.status).toBe('cancelled')
    expect(treeA.roots[0].children.find((c) => c.task_id === 'a-c2')?.status).toBe('completed')
    expect(treeA.roots[0].children[0].children[0].status).toBe('cancelled')
  })

  it('test_stop_following_is_not_cancel · tách Bỏ theo dõi khỏi Huỷ và chỉ báo OS 1 lần khi đang theo dõi', () => {
    const interrupts: string[] = []
    const notifications: Array<{ webContentsId: number; taskId: string; status: string }> = []
    let focusedWindow: number | null = null

    const mgr = track(new SubagentTreeManager({
      subagentFeatureEnabled: true,
      isWindowFocused: (id) => focusedWindow === id,
      onInterrupt: ({ taskId }) => { interrupts.push(taskId) },
      onNotify: (note) => { notifications.push({ webContentsId: note.webContentsId, taskId: note.taskId, status: note.status }) }
    }))

    mgr.createRootTask({ taskId: 't-follow', sessionId: 's-note', ownerWebContentsId: 101, title: 'Đọc đồ thị', mode: 'ask' })
    mgr.spawnChild({ taskId: 't-unfollow', parentTaskId: 't-follow', ownerWebContentsId: 101, title: 'Quét phụ', parentMode: 'ask', childProfile: { permissions: ['read'] } })

    const unfollowRes = mgr.unfollowTask('t-unfollow', 101)
    expect(unfollowRes).toEqual({
      taskId: 't-unfollow',
      following: false,
      running: true,
      cancelRequests: 0
    })
    expect(interrupts).toHaveLength(0)

    // Hoàn tất tác vụ đã bỏ theo dõi -> không gửi thông báo OS
    mgr.completeTask('t-unfollow', 101)
    expect(notifications).toHaveLength(0)

    // Hoàn tất tác vụ đang theo dõi (cửa sổ không focus) + phát lại sự kiện hoàn tất trùng -> chỉ báo đúng 1 lần
    mgr.applyRuntimeEvent({ taskId: 't-follow', sessionId: 's-note', ownerWebContentsId: 101, seq: 1, kind: 'completed' })
    mgr.applyRuntimeEvent({ taskId: 't-follow', sessionId: 's-note', ownerWebContentsId: 101, seq: 2, kind: 'completed' })
    expect(notifications).toEqual([{ webContentsId: 101, taskId: 't-follow', status: 'completed' }])

    // Cửa sổ đang focus -> không bắn thông báo OS
    focusedWindow = 202
    mgr.createRootTask({ taskId: 't-focused', sessionId: 's-focused', ownerWebContentsId: 202, title: 'Đang xem', mode: 'ask' })
    mgr.completeTask('t-focused', 202)
    expect(notifications).toHaveLength(1)

    // Huỷ tường minh qua cancelTree mới gửi interrupt
    mgr.createRootTask({ taskId: 't-cancel', sessionId: 's-cancel', ownerWebContentsId: 303, title: 'Cần huỷ', mode: 'ask' })
    const cancelled = mgr.cancelTree('t-cancel', 303)
    expect(cancelled.interruptCount).toBe(1)
    expect(interrupts).toContain('t-cancel')
  })

  it('Tầng 3: WindowOwners cô lập cửa sổ A/B cùng project, cập nhật retry mới nhất & lọc lại nguồn bị thu hồi', () => {
    const notifications: number[] = []
    let revokedSecret = false
    const mgr = track(new SubagentTreeManager({
      subagentFeatureEnabled: true,
      isSourceAllowed: (path) => !(revokedSecret && path.includes('.env')),
      onNotify: (note) => { notifications.push(note.webContentsId) }
    }))

    // Cửa sổ A (101) mở sess-a, Cửa sổ B (202) mở sess-b
    mgr.createRootTask({
      taskId: 'a-main',
      sessionId: 'sess-a',
      ownerWebContentsId: 101,
      title: 'Tác vụ A',
      mode: 'ask',
      sourcesRead: ['src/index.ts', '.env']
    })
    mgr.createRootTask({
      taskId: 'b-main',
      sessionId: 'sess-b',
      ownerWebContentsId: 202,
      title: 'Tác vụ B',
      mode: 'ask'
    })

    // Cửa sổ B không được thao tác trên cây của A
    expect(() => mgr.unfollowTask('a-main', 202)).toThrowError(expect.objectContaining({ code: 'forbidden_owner' }))
    expect(() => mgr.cancelTree('a-main', 202)).toThrowError(expect.objectContaining({ code: 'forbidden_owner' }))
    expect(() => mgr.getTree('sess-a', 202)).toThrowError(expect.objectContaining({ code: 'forbidden_owner' }))

    // Retry làm sạch lỗi cũ (zed@b47d928833)
    mgr.applyRuntimeEvent({ taskId: 'a-main', sessionId: 'sess-a', ownerWebContentsId: 101, seq: 1, kind: 'failed', error: 'Mạng chập chờn' })
    expect(mgr.getTree('sess-a', 101).roots[0]).toMatchObject({ status: 'failed', error: 'Mạng chập chờn' })
    mgr.applyRuntimeEvent({ taskId: 'a-main', sessionId: 'sess-a', ownerWebContentsId: 101, seq: 2, kind: 'retry' })
    mgr.applyRuntimeEvent({ taskId: 'a-main', sessionId: 'sess-a', ownerWebContentsId: 101, seq: 3, kind: 'completed', costUsd: 0.012 })
    expect(mgr.getTree('sess-a', 101).roots[0]).toMatchObject({ status: 'completed', error: null, cost_usd: 0.012 })

    // Thu hồi quyền nguồn -> lọc lại trước khi trả @tasks.status
    revokedSecret = true
    const mention = mgr.buildTasksStatusMention('sess-a', 101)
    expect(mention.readOnly).toBe(true)
    expect(mention.tree.roots[0].sources_read).toEqual(['src/index.ts'])
    expect(formatTasksStatusText(mention.tree)).not.toContain('.env')

    // Đóng cửa sổ A -> chỉ dọn A, B còn nguyên vẹn và không thừa hưởng notify của A
    const notifCountBeforeClose = notifications.length
    expect(mgr.releaseWindow(101)).toEqual(['sess-a'])
    expect(mgr.ownerOfSession('sess-a')).toBeUndefined()
    expect(mgr.ownerOfSession('sess-b')).toBe(202)
    expect(mgr.getTree('sess-b', 202).roots[0].status).toBe('running')
    expect(notifications).toHaveLength(notifCountBeforeClose)
  })
})

describe('BackgroundTasksDrawer · UI @tasks.status chỉ đọc', () => {
  it('hiển thị trạng thái Hoãn có điều kiện khi subagent_enabled = false và giữ nhãn chỉ đọc', () => {
    render(<BackgroundTasksDrawer tree={makeTree({ subagent_enabled: false })} />)
    expect(screen.getByTestId('subagent-deferred-badge')).toHaveTextContent('Hoãn có điều kiện')
    expect(screen.getByTestId('subagent-deferred-notice')).toHaveTextContent('P0-16')
    expect(screen.getByText('@tasks.status · Chỉ đọc')).toBeInTheDocument()
  })

  it('tách biệt nút Bỏ theo dõi với nút Huỷ cây tác vụ và chờ xác nhận khi đang huỷ', async () => {
    const onUnfollow = vi.fn()
    const onCancelTree = vi.fn()
    const child = makeNode({
      task_id: 't-child',
      parent_task_id: 't-root',
      depth: 1,
      title: 'Nhánh đọc phụ',
      sources_read: ['src/login.ts']
    })
    const tree = makeTree({
      subagent_enabled: true,
      roots: [makeNode({ children: [child] })]
    })

    const { rerender } = render(
      <BackgroundTasksDrawer
        tree={tree}
        onUnfollow={onUnfollow}
        onCancelTree={onCancelTree}
      />
    )

    const rootCard = screen.getByTestId('task-node-t-root')
    await userEvent.click(within(rootCard).getByRole('button', { name: 'Bỏ theo dõi Phân tích luồng xác thực' }))
    expect(onUnfollow).toHaveBeenCalledWith('t-root')
    expect(onCancelTree).not.toHaveBeenCalled()

    await userEvent.click(within(rootCard).getByRole('button', { name: 'Huỷ cây tác vụ Phân tích luồng xác thực' }))
    expect(onCancelTree).toHaveBeenCalledWith('t-root')
    expect(onUnfollow).toHaveBeenCalledTimes(1)

    rerender(
      <BackgroundTasksDrawer
        tree={tree}
        cancellingIds={['t-root']}
        onUnfollow={onUnfollow}
        onCancelTree={onCancelTree}
      />
    )
    const cancelBtn = within(screen.getByTestId('task-node-t-root')).getByRole('button', {
      name: 'Huỷ cây tác vụ Phân tích luồng xác thực'
    })
    expect(cancelBtn).toBeDisabled()
    expect(cancelBtn).toHaveTextContent('Đang chờ xác nhận huỷ…')
  })

  it('hiển thị lỗi với role="alert", xóa lỗi cũ sau retry và không cướp focus', () => {
    const outsideButton = document.createElement('button')
    outsideButton.textContent = 'Ngoài'
    document.body.appendChild(outsideButton)
    outsideButton.focus()

    const failedTree = makeTree({
      roots: [makeNode({ status: 'failed', error: 'Hết thời gian chờ\u202E' })]
    })
    const { rerender } = render(<BackgroundTasksDrawer tree={failedTree} error="Lỗi đồng bộ" />)

    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    expect(alerts[0]).toHaveTextContent('Lỗi đồng bộ')
    expect(alerts[1]).toHaveTextContent('Hết thời gian chờ\\u{202E}')
    expect(document.activeElement).toBe(outsideButton)

    // Sau khi retry thành công: không còn kẹt lỗi cũ
    rerender(
      <BackgroundTasksDrawer
        tree={makeTree({ roots: [makeNode({ status: 'completed', error: null })] })}
        error={null}
      />
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Hoàn tất')).toBeInTheDocument()
    expect(document.activeElement).toBe(outsideButton)
    outsideButton.remove()
  })

  it('hiển thị ổn định ở cả kích thước responsive 1440×900 và 1024×700', () => {
    const tree = makeTree({
      roots: [
        makeNode({
          children: [
            makeNode({
              task_id: 'c1',
              parent_task_id: 't-root',
              depth: 1,
              title: 'Tầng 1',
              children: [
                makeNode({ task_id: 'c2', parent_task_id: 'c1', depth: 2, title: 'Tầng 2' })
              ]
            })
          ]
        })
      ]
    })

    for (const [width, height] of [[1440, 900], [1024, 700]] as const) {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height })
      window.dispatchEvent(new Event('resize'))
      const { unmount } = render(<BackgroundTasksDrawer tree={tree} />)
      const drawer = screen.getByTestId('background-tasks-drawer')
      expect(drawer).toBeInTheDocument()
      expect(screen.getByTestId('task-node-c2')).toHaveAttribute('data-depth', '2')
      unmount()
    }
  })
})
