import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApprovalGate } from '../src/main/features/agent/approval'
import {
  NEX_DISABLED_TOOLS,
  NEX_REMOVED_PLUGINS,
  NEX_THREAD_DISABLED_FEATURES,
  nexAccountConfig,
  nexBasePermissionRules,
  nexConfig,
  nexRuntimePolicyMetadata
} from '../src/main/features/agent/nex/config'
import {
  DEFAULT_MAX_TURNS,
  HARD_MAX_TIMEOUT_MS,
  HARD_MAX_TURNS,
  MAX_CONCURRENT_CHILDREN,
  MAX_DEPTH,
  SUBAGENT_FEATURE_ENABLED,
  SubagentTreeError,
  SubagentTreeManager,
  formatTasksStatusText,
  intersectPermissions,
  subagentFeatureEnabled
} from '../src/main/features/agent/subagent-tree'
import { WorkspaceTrustStore, resolveEffectiveToolPolicy } from '../src/main/features/agent/trust'

const SAMPLE_ENGINE = { command: 'nexgraph-engine', args: [] as string[] }
const SAMPLE_PROVIDER = {
  id: 'custom-1',
  label: 'NexGraph QA',
  model: 'gpt-6-luna',
  contextWindow: 128_000,
  maxTokens: 8_192,
  supportsTools: true
}

function expectSubagentErrorCode(fn: () => unknown, code: SubagentTreeError['code']): void {
  let caught: unknown
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(caught).toBeInstanceOf(SubagentTreeError)
  expect((caught as SubagentTreeError).code).toBe(code)
}

describe('G050 · Đóng P0-16 với cô lập 3 tầng chỉ đọc (nexgraph_reader)', () => {
  const managers: SubagentTreeManager[] = []
  const track = (mgr: SubagentTreeManager): SubagentTreeManager => {
    managers.push(mgr)
    return mgr
  }

  afterEach(() => {
    vi.useRealTimers()
    while (managers.length > 0) managers.pop()?.dispose()
  })

  it('bật subagent chỉ đọc với hàng rào 3 tầng: gỡ general/explore, depth=1, guard plugin và không mở cross-session', () => {
    expect(SUBAGENT_FEATURE_ENABLED).toBe(true)
    expect(subagentFeatureEnabled).toBe(true)

    expect(NEX_DISABLED_TOOLS).toEqual(
      expect.arrayContaining([
        'execute',
        'skill',
        'opencode_session_create',
        'opencode_session_prompt',
        'opencode_session_interrupt'
      ])
    )
    expect(NEX_DISABLED_TOOLS).not.toContain('subagent')
    expect(NEX_REMOVED_PLUGINS).toEqual(
      expect.arrayContaining(['opencode.tool.cross-session', 'opencode.browser'])
    )
    expect(NEX_REMOVED_PLUGINS).not.toContain('opencode.tool.subagent')
    expect(NEX_THREAD_DISABLED_FEATURES).toEqual(
      expect.arrayContaining(['opencode.tool.cross-session', 'opencode.browser'])
    )

    const runtimeMeta = nexRuntimePolicyMetadata()
    expect(runtimeMeta.subagentEnabled).toBe(true)
    expect(runtimeMeta.disabledTools).not.toContain('subagent')
    expect(runtimeMeta.removedPlugins).not.toContain('opencode.tool.subagent')

    const baseRules = nexBasePermissionRules()
    expect(baseRules.findLast((r) => r.action === 'subagent' && r.resource === '*')).toEqual({
      action: 'subagent',
      resource: '*',
      effect: 'deny'
    })
    expect(baseRules.findLast((r) => r.action === 'subagent' && r.resource === 'nexgraph_reader')).toEqual({
      action: 'subagent',
      resource: 'nexgraph_reader',
      effect: 'allow'
    })

    const viaProvider = nexConfig({
      root: '/tmp/proj',
      engine: SAMPLE_ENGINE,
      dataDir: '/tmp/data',
      configDir: '/tmp/cfg',
      provider: SAMPLE_PROVIDER
    })
    const viaAccount = nexAccountConfig({
      root: '/tmp/proj',
      engine: SAMPLE_ENGINE,
      dataDir: '/tmp/data',
      configDir: '/tmp/cfg',
      providerID: 'opencode',
      model: 'big-pickle'
    })

    for (const cfg of [viaProvider, viaAccount]) {
      expect(cfg.plugins).not.toContain('-opencode.tool.subagent')
      expect(cfg.plugins).toContain('-opencode.tool.cross-session')
      expect((cfg.experimental as Record<string, unknown>)?.subagent_depth).toBe(1)
      const agents = cfg.agents as Record<string, Record<string, unknown>>
      expect(agents.general).toEqual({ disabled: true })
      expect(agents.explore).toEqual({ disabled: true })
      expect(agents.nexgraph_reader).toMatchObject({ mode: 'subagent', steps: 8 })
      const rules = cfg.permissions as Array<{ action: string; resource: string; effect: string }>
      expect(rules.findLast((r) => r.action === 'subagent' && r.resource === 'nexgraph_reader')).toEqual({
        action: 'subagent',
        resource: 'nexgraph_reader',
        effect: 'allow'
      })
    }

    for (const mode of ['ask', 'plan', 'edit'] as const) {
      const report = resolveEffectiveToolPolicy({
        mode,
        execution: { policy: 'review', allowCommands: false },
        trusted: true
      })
      expect(report.subagentEnabled).toBe(true)
      expect(report.tools.find((t) => t.tool === 'subagent')?.effect).toBe('read_only')
    }
  })

  it('SubagentTreeManager vẫn chặn sinh nhánh con khi tường minh đặt subagentFeatureEnabled: false', () => {
    const mgr = track(
      new SubagentTreeManager({
        subagentFeatureEnabled: false,
        isWorkspaceTrusted: () => true,
        checkApproval: () => true
      })
    )
    expect(mgr.subagentFeatureEnabled).toBe(false)

    mgr.createRootTask({
      taskId: 'root-locked',
      sessionId: 'sess-locked',
      ownerWebContentsId: 10,
      title: 'Phiên edit bị khóa subagent',
      mode: 'edit'
    })

    expectSubagentErrorCode(
      () =>
        mgr.spawnChild({
          parentTaskId: 'root-locked',
          ownerWebContentsId: 10,
          title: 'Con không được phép',
          parentMode: 'edit',
          childProfile: { permissions: ['read'] },
          workspaceTrusted: true,
          hasApprovalGate: true
        }),
      'subagent_disabled'
    )

    const tree = mgr.getTree('sess-locked', 10)
    expect(tree.subagent_enabled).toBe(false)
    expect(tree.roots[0].children).toHaveLength(0)
  })
})

describe('G050 · Tầng 1: Giao quyền cha-con (parent ∩ child), ApprovalGate & WorkspaceTrust', () => {
  const managers: SubagentTreeManager[] = []
  const tempDirs: string[] = []

  const track = (mgr: SubagentTreeManager): SubagentTreeManager => {
    managers.push(mgr)
    return mgr
  }

  afterEach(() => {
    while (managers.length > 0) managers.pop()?.dispose()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each([
    ['ask', 'edit'],
    ['ask', 'write'],
    ['ask', 'run_process'],
    ['ask', 'shell'],
    ['ask', 'webfetch'],
    ['ask', 'websearch'],
    ['ask', 'nexgraph_remember'],
    ['plan', 'edit'],
    ['plan', 'write'],
    ['plan', 'run_process'],
    ['plan', 'shell'],
    ['plan', 'webfetch'],
    ['plan', 'websearch'],
    ['plan', 'nexgraph_remember']
  ] as const)('chế độ cha %s cấm tuyệt đối sinh con yêu cầu %s', (parentMode, dangerousPerm) => {
    const intersection = intersectPermissions(parentMode, {
      permissions: ['read', 'grep', dangerousPerm]
    })
    expect(intersection.allowedToSpawn).toBe(false)
    expect(intersection.containsWriteOrProcess).toBe(false)
    expect(intersection.effectivePermissions).toEqual(['read', 'grep'])
    expect(intersection.deniedPermissions.map((d) => d.permission)).toContain(dangerousPerm)

    const mgr = track(
      new SubagentTreeManager({
        subagentFeatureEnabled: true,
        isWorkspaceTrusted: () => true,
        checkApproval: () => true
      })
    )
    mgr.createRootTask({
      taskId: `root-${parentMode}-${dangerousPerm}`,
      sessionId: `sess-${parentMode}-${dangerousPerm}`,
      ownerWebContentsId: 11,
      title: 'Phiên chỉ đọc',
      mode: parentMode
    })

    expectSubagentErrorCode(
      () =>
        mgr.spawnChild({
          parentTaskId: `root-${parentMode}-${dangerousPerm}`,
          ownerWebContentsId: 11,
          title: `Thử leo thang ${dangerousPerm}`,
          parentMode,
          childProfile: { permissions: ['read', dangerousPerm] },
          workspaceTrusted: true,
          hasApprovalGate: true
        }),
      'permission_denied'
    )
  })

  it('luôn chặn công cụ bị khóa cứng, công cụ lạ (fail-closed) và phạm vi đường dẫn vượt chuẩn', () => {
    const hardBlocked = intersectPermissions(
      'edit',
      {
        permissions: [
          'subagent',
          'execute',
          'skill',
          'browser',
          'glob',
          'classify',
          'generate_image',
          'generate_video',
          'opencode_session_create',
          'opencode_session_prompt',
          'opencode_session_interrupt',
          'unknown_custom_tool'
        ]
      },
      { workspaceTrust: true, hasApprovalGate: true }
    )
    expect(hardBlocked.allowedToSpawn).toBe(false)
    expect(hardBlocked.effectivePermissions).toEqual([])
    expect(hardBlocked.deniedPermissions).toHaveLength(12)

    for (const badScope of ['../secret', 'src/../../outside', '/etc/passwd', 'C:\\Windows\\System32', 'apps/web']) {
      const scoped = intersectPermissions(
        'ask',
        { permissions: ['read'], scopePaths: [badScope] },
        { parentScopePaths: ['apps/api'] }
      )
      expect(scoped.allowedToSpawn, badScope).toBe(false)
    }

    const okScoped = intersectPermissions(
      'ask',
      { permissions: ['read', 'nexgraph_search'], scopePaths: ['apps/api/routes'] },
      { parentScopePaths: ['apps/api'] }
    )
    expect(okScoped.allowedToSpawn).toBe(true)
    expect(okScoped.effectivePermissions).toEqual(['read', 'nexgraph_search'])
  })

  it('chế độ edit vẫn bắt buộc qua WorkspaceTrust & ApprovalGate của cửa sổ sở hữu (không tự kế thừa quyền ghi)', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'ng-g050-trust-'))
    tempDirs.push(rootDir)
    writeFileSync(join(rootDir, 'demo.ts'), 'export const v = 1\n', 'utf8')

    const trustStore = new WorkspaceTrustStore({ platform: process.platform })
    expect(trustStore.isTrusted(rootDir)).toBe(false)

    // Chưa tin cậy: con chỉ đọc vẫn hợp lệ, con xin edit bị chặn
    expect(
      intersectPermissions('edit', { permissions: ['read', 'grep'] }, { workspaceTrust: false, hasApprovalGate: false })
        .allowedToSpawn
    ).toBe(true)
    expect(
      intersectPermissions('edit', { permissions: ['read', 'edit'] }, { workspaceTrust: false, hasApprovalGate: true })
        .allowedToSpawn
    ).toBe(false)
    expect(
      intersectPermissions('edit', { permissions: ['read', 'write'] }, { workspaceTrust: true, hasApprovalGate: false })
        .allowedToSpawn
    ).toBe(false)
    const narrowed = intersectPermissions(
      'edit',
      { permissions: ['read', 'edit'] },
      { parentAllowedTools: ['read'], workspaceTrust: true, hasApprovalGate: true }
    )
    expect(narrowed.allowedToSpawn).toBe(true)
    expect(narrowed.containsWriteOrProcess).toBe(false)
    expect(narrowed.effectivePermissions).toEqual(['read'])
    expect(narrowed.deniedPermissions.map((d) => d.permission)).toEqual(['edit'])
    expect(
      intersectPermissions(
        'edit',
        { permissions: ['edit'] },
        { parentAllowedTools: ['read'], workspaceTrust: true, hasApprovalGate: true }
      ).allowedToSpawn
    ).toBe(false)

    trustStore.setTrust(rootDir, true)
    const askedTargets: string[] = []
    const gate = createApprovalGate({
      root: rootDir,
      getMode: () => 'edit',
      canRunCommands: () => true,
      ask: (req) => {
        switch (req.tool) {
          case 'command':
            askedTargets.push(req.executable)
            break
          case 'edit':
          case 'write':
            askedTargets.push(req.path)
            break
          case 'webfetch':
          case 'websearch':
            askedTargets.push(req.target)
            break
        }
        const allow = req.tool === 'edit'
        gate.resolve(req.id, allow)
      },
      preview: async () => ({ path: 'demo.ts', before: 'export const v = 1\n', after: 'export const v = 2\n' })
    })

    const approvalChecks: Array<{ ownerWebContentsId: number; tool: string }> = []
    const mgr = track(
      new SubagentTreeManager({
        subagentFeatureEnabled: true,
        isWorkspaceTrusted: () => trustStore.isTrusted(rootDir),
        checkApproval: async (input) => {
          approvalChecks.push({ ownerWebContentsId: input.ownerWebContentsId, tool: input.tool })
          if (input.tool === 'edit') {
            const decision = await gate.check('edit', { path: input.target ?? 'demo.ts' })
            return decision.allow
          }
          const webDecision = await gate.request({
            id: `req-${input.taskId}-${input.tool}`,
            tool: 'webfetch',
            target: input.target ?? 'https://example.test'
          })
          return webDecision.allow
        }
      })
    )

    mgr.createRootTask({
      taskId: 'r-edit',
      sessionId: 's-edit',
      ownerWebContentsId: 77,
      title: 'Phiên edit thật',
      mode: 'edit',
      permissions: ['read', 'grep']
    })

    const child = mgr.spawnChild({
      taskId: 'c-edit',
      parentTaskId: 'r-edit',
      ownerWebContentsId: 77,
      title: 'Nhánh sửa demo.ts',
      parentMode: 'edit',
      parentAllowedTools: ['read', 'edit', 'webfetch'],
      childProfile: { permissions: ['read', 'edit', 'webfetch', 'shell'] },
      workspaceTrusted: trustStore.isTrusted(rootDir),
      hasApprovalGate: true
    })
    // `shell` không có trong `parentAllowedTools` nên giao quyền tự cắt bỏ
    expect(child.permission_intersection).toEqual(['read', 'edit', 'webfetch'])

    // `edit` qua ApprovalGate cho phép -> thành công, ghi nhận đúng cửa sổ #77
    await expect(
      mgr.authorizeToolCall({ taskId: 'c-edit', ownerWebContentsId: 77, tool: 'edit', target: 'demo.ts' })
    ).resolves.toEqual({ allowed: true })
    expect(approvalChecks).toEqual([{ ownerWebContentsId: 77, tool: 'edit' }])
    expect(askedTargets).toContain('demo.ts')

    // `webfetch` bị ApprovalGate từ chối -> bị chặn
    await expect(
      mgr.authorizeToolCall({ taskId: 'c-edit', ownerWebContentsId: 77, tool: 'webfetch', target: 'https://example.test' })
    ).rejects.toMatchObject({ code: 'write_approval_required' })

    // `shell` ngoài giao quyền -> permission_denied
    await expect(
      mgr.authorizeToolCall({ taskId: 'c-edit', ownerWebContentsId: 77, tool: 'shell' })
    ).rejects.toMatchObject({ code: 'permission_denied' })

    // Thu hồi Workspace Trust giữa chừng -> Main re-check chặn ngay lượt ghi kế tiếp
    trustStore.setTrust(rootDir, false)
    await expect(
      mgr.authorizeToolCall({ taskId: 'c-edit', ownerWebContentsId: 77, tool: 'edit', target: 'demo.ts' })
    ).rejects.toMatchObject({ code: 'workspace_untrusted' })
  })
})

describe('G050 · Tầng 2: Giới hạn depth/con/lượt/timeout & truyền hủy stopTree vs unfollow', () => {
  const managers: SubagentTreeManager[] = []
  const track = (mgr: SubagentTreeManager): SubagentTreeManager => {
    managers.push(mgr)
    return mgr
  }

  afterEach(() => {
    vi.useRealTimers()
    while (managers.length > 0) managers.pop()?.dispose()
  })

  it('kẹp cứng MAX_DEPTH = 2, MAX_CONCURRENT_CHILDREN = 3, HARD_MAX_TURNS và timeout', () => {
    vi.useFakeTimers()
    const interrupts: string[] = []
    const notifications: Array<{ taskId: string; status: string }> = []

    const mgr = track(
      new SubagentTreeManager({
        subagentFeatureEnabled: true,
        // Cố truyền vượt trần để kiểm tra constructor kẹp trần cứng
        maxDepth: 9,
        maxConcurrentChildren: 12,
        defaultMaxTurns: 99,
        defaultTimeoutMs: HARD_MAX_TIMEOUT_MS + 50_000,
        onInterrupt: ({ taskId }) => {
          interrupts.push(taskId)
        },
        onNotify: (note) => {
          notifications.push({ taskId: note.taskId, status: note.status })
        }
      })
    )

    expect(mgr.maxDepth).toBe(MAX_DEPTH)
    expect(mgr.maxConcurrentChildren).toBe(MAX_CONCURRENT_CHILDREN)
    expect(mgr.defaultMaxTurns).toBe(HARD_MAX_TURNS)
    expect(mgr.defaultTimeoutMs).toBe(HARD_MAX_TIMEOUT_MS)
    expect(DEFAULT_MAX_TURNS).toBe(8)

    mgr.createRootTask({
      taskId: 'r0',
      sessionId: 's-tier2',
      ownerWebContentsId: 1,
      title: 'Root',
      mode: 'ask'
    })

    const d1 = mgr.spawnChild({
      taskId: 'd1',
      parentTaskId: 'r0',
      ownerWebContentsId: 1,
      title: 'Depth 1',
      parentMode: 'ask',
      childProfile: { permissions: ['read'], maxTurns: 2, timeoutMs: 2_000 }
    })
    const d2 = mgr.spawnChild({
      taskId: 'd2',
      parentTaskId: 'd1',
      ownerWebContentsId: 1,
      title: 'Depth 2',
      parentMode: 'ask',
      childProfile: { permissions: ['read'], timeoutMs: 5_000 }
    })
    expect(d1.depth).toBe(1)
    expect(d2.depth).toBe(2)

    expectSubagentErrorCode(
      () =>
        mgr.spawnChild({
          taskId: 'd3',
          parentTaskId: 'd2',
          ownerWebContentsId: 1,
          title: 'Depth 3 forbidden',
          parentMode: 'ask',
          childProfile: { permissions: ['read'] }
        }),
      'depth_limit_exceeded'
    )

    // Giới hạn 3 nhánh con đồng thời dưới r0
    mgr.spawnChild({
      taskId: 'c2',
      parentTaskId: 'r0',
      ownerWebContentsId: 1,
      title: 'Con 2',
      parentMode: 'ask',
      childProfile: { permissions: ['read'], maxTurns: 2, timeoutMs: 400 }
    })
    mgr.spawnChild({
      taskId: 'c3',
      parentTaskId: 'r0',
      ownerWebContentsId: 1,
      title: 'Con 3',
      parentMode: 'ask',
      childProfile: { permissions: ['read'] }
    })
    expectSubagentErrorCode(
      () =>
        mgr.spawnChild({
          taskId: 'c4',
          parentTaskId: 'r0',
          ownerWebContentsId: 1,
          title: 'Con 4 bị chặn',
          parentMode: 'ask',
          childProfile: { permissions: ['read'] }
        }),
      'concurrency_limit_exceeded'
    )

    // Giải phóng 1 slot khi c3 hoàn tất -> cho phép sinh nhánh kế
    mgr.completeTask('c3', 1)
    const c4 = mgr.spawnChild({
      taskId: 'c4',
      parentTaskId: 'r0',
      ownerWebContentsId: 1,
      title: 'Con 4 hợp lệ sau hoàn tất',
      parentMode: 'ask',
      childProfile: { permissions: ['read'], maxTurns: 1 }
    })
    expect(c4.status).toBe('running')

    // Vượt maxTurns = 1 trên c4 -> dừng nhánh & fail
    const c4Signal = mgr.getAbortSignal('c4', 1)
    expect(mgr.recordTurn('c4', 1)).toBe(1)
    expectSubagentErrorCode(() => mgr.recordTurn('c4', 1), 'turn_limit_exceeded')
    expect(c4Signal.aborted).toBe(true)
    expect(interrupts).toContain('c4')

    // Timeout trên c2 (400ms) -> hủy c2 & phát thông báo thất bại đúng 1 lần
    const c2Signal = mgr.getAbortSignal('c2', 1)
    vi.advanceTimersByTime(450)
    expect(c2Signal.aborted).toBe(true)
    expect(interrupts).toContain('c2')
    expect(notifications).toContainEqual({ taskId: 'c2', status: 'failed' })
  })

  it('stopTree hủy đệ quy mọi nhánh con & PTY tức thì, giữ nguyên nhánh đã completed và cây cửa sổ khác', () => {
    const interrupts: string[] = []
    const mgr = track(
      new SubagentTreeManager({
        subagentFeatureEnabled: true,
        onInterrupt: ({ taskId }) => {
          interrupts.push(taskId)
        }
      })
    )

    mgr.createRootTask({ taskId: 'a-root', sessionId: 'sess-a', ownerWebContentsId: 1, title: 'Root A', mode: 'ask' })
    mgr.createRootTask({ taskId: 'b-root', sessionId: 'sess-b', ownerWebContentsId: 2, title: 'Root B', mode: 'ask' })

    mgr.spawnChild({
      taskId: 'a-c1',
      parentTaskId: 'a-root',
      ownerWebContentsId: 1,
      title: 'Con 1',
      parentMode: 'ask',
      childProfile: { permissions: ['read'] }
    })
    mgr.spawnChild({
      taskId: 'a-c2',
      parentTaskId: 'a-root',
      ownerWebContentsId: 1,
      title: 'Con 2 xong sớm',
      parentMode: 'ask',
      childProfile: { permissions: ['read'] }
    })
    mgr.spawnChild({
      taskId: 'a-g1',
      parentTaskId: 'a-c1',
      ownerWebContentsId: 1,
      title: 'Cháu 1',
      parentMode: 'ask',
      childProfile: { permissions: ['read'] }
    })
    mgr.completeTask('a-c2', 1)

    const ptyAborted: string[] = []
    for (const id of ['a-root', 'a-c1', 'a-g1']) {
      mgr.getAbortSignal(id, 1).addEventListener('abort', () => {
        ptyAborted.push(id)
      })
    }
    const bSignal = mgr.getAbortSignal('b-root', 2)

    const res = mgr.stopTree('a-root', 1)
    expect(res.rootTaskId).toBe('a-root')
    expect(res.cancelledIds).toEqual(expect.arrayContaining(['a-g1', 'a-c1', 'a-root']))
    expect(res.cancelledIds).not.toContain('a-c2')
    expect(res.interruptCount).toBe(3)
    expect(ptyAborted).toEqual(expect.arrayContaining(['a-g1', 'a-c1', 'a-root']))
    expect(interrupts).toEqual(expect.arrayContaining(['a-g1', 'a-c1', 'a-root']))
    expect(bSignal.aborted).toBe(false)

    const treeA = mgr.getTree('sess-a', 1)
    expect(treeA.roots[0].status).toBe('cancelled')
    expect(treeA.roots[0].children.find((c) => c.task_id === 'a-c1')?.status).toBe('cancelled')
    expect(treeA.roots[0].children.find((c) => c.task_id === 'a-c2')?.status).toBe('completed')
    expect(treeA.roots[0].children[0].children[0].status).toBe('cancelled')
  })

  it('tách biệt unfollowTask (0 interrupt, tiếp tục chạy) khỏi cancelTree (gửi interrupt)', () => {
    const interrupts: string[] = []
    const notifications: string[] = []
    const mgr = track(
      new SubagentTreeManager({
        subagentFeatureEnabled: true,
        onInterrupt: ({ taskId }) => {
          interrupts.push(taskId)
        },
        onNotify: ({ taskId }) => {
          notifications.push(taskId)
        }
      })
    )

    mgr.createRootTask({ taskId: 't-bg', sessionId: 's-u', ownerWebContentsId: 10, title: 'Chạy nền', mode: 'ask' })
    mgr.spawnChild({
      taskId: 't-sub',
      parentTaskId: 't-bg',
      ownerWebContentsId: 10,
      title: 'Nhánh bỏ theo dõi',
      parentMode: 'ask',
      childProfile: { permissions: ['read'] }
    })

    const subSig = mgr.getAbortSignal('t-sub', 10)
    const unfollowed = mgr.unfollowTask('t-sub', 10)
    expect(unfollowed).toEqual({
      taskId: 't-sub',
      following: false,
      running: true,
      cancelRequests: 0
    })
    expect(subSig.aborted).toBe(false)
    expect(interrupts).toEqual([])

    // Hoàn tất sau unfollow không phát thông báo OS
    mgr.completeTask('t-sub', 10)
    expect(notifications).toEqual([])

    // Hủy tường minh qua cancelTree mới ngắt cây & gửi interrupt
    const cancelled = mgr.cancelTree('t-bg', 10)
    expect(cancelled.interruptCount).toBe(1)
    expect(interrupts).toEqual(['t-bg'])
  })
})

describe('G050 · Tầng 3: WindowOwners A/B, retry xóa lỗi cũ, chống notify trùng & SourcePolicy', () => {
  const managers: SubagentTreeManager[] = []
  const track = (mgr: SubagentTreeManager): SubagentTreeManager => {
    managers.push(mgr)
    return mgr
  }

  afterEach(() => {
    while (managers.length > 0) managers.pop()?.dispose()
  })

  it('cô lập hoàn toàn cửa sổ A (#101) và B (#202); đóng A không ảnh hưởng B', async () => {
    const mgr = track(
      new SubagentTreeManager({
        subagentFeatureEnabled: true,
        isWorkspaceTrusted: () => true,
        checkApproval: () => true
      })
    )

    mgr.createRootTask({ taskId: 'a1', sessionId: 'sess-a', ownerWebContentsId: 101, title: 'Cửa sổ A', mode: 'ask' })
    mgr.createRootTask({ taskId: 'b1', sessionId: 'sess-b', ownerWebContentsId: 202, title: 'Cửa sổ B', mode: 'ask' })

    // B không được chiếm session của A hoặc gọi bất kỳ thao tác nào lên cây của A
    expectSubagentErrorCode(
      () => mgr.createRootTask({ taskId: 'hijack', sessionId: 'sess-a', ownerWebContentsId: 202, title: 'Chiếm', mode: 'ask' }),
      'forbidden_owner'
    )
    expectSubagentErrorCode(
      () =>
        mgr.spawnChild({
          parentTaskId: 'a1',
          ownerWebContentsId: 202,
          title: 'Con lén',
          parentMode: 'ask',
          childProfile: { permissions: ['read'] }
        }),
      'forbidden_owner'
    )
    await expect(mgr.authorizeToolCall({ taskId: 'a1', ownerWebContentsId: 202, tool: 'read' })).rejects.toMatchObject({
      code: 'forbidden_owner'
    })
    expectSubagentErrorCode(() => mgr.getAbortSignal('a1', 202), 'forbidden_owner')
    expectSubagentErrorCode(() => mgr.recordTurn('a1', 202), 'forbidden_owner')
    expectSubagentErrorCode(
      () => mgr.applyRuntimeEvent({ taskId: 'a1', sessionId: 'sess-a', ownerWebContentsId: 202, seq: 1, kind: 'progress' }),
      'forbidden_owner'
    )
    expectSubagentErrorCode(() => mgr.unfollowTask('a1', 202), 'forbidden_owner')
    expectSubagentErrorCode(() => mgr.cancelTree('a1', 202), 'forbidden_owner')
    expectSubagentErrorCode(() => mgr.stopTree('a1', 202), 'forbidden_owner')
    expectSubagentErrorCode(() => mgr.completeTask('a1', 202), 'forbidden_owner')
    expectSubagentErrorCode(() => mgr.failTask('a1', 202, 'lỗi giả'), 'forbidden_owner')
    expectSubagentErrorCode(() => mgr.getTree('sess-a', 202), 'forbidden_owner')
    expectSubagentErrorCode(() => mgr.buildTasksStatusMention('sess-a', 202), 'forbidden_owner')

    // Đóng cửa sổ A -> chỉ dọn A, B còn nguyên vẹn
    expect(mgr.releaseWindow(101)).toEqual(['sess-a'])
    expect(mgr.ownerOfSession('sess-a')).toBeUndefined()
    expect(mgr.ownerOfSession('sess-b')).toBe(202)
    expect(mgr.getTree('sess-b', 202).roots[0].status).toBe('running')
  })

  it('retry làm sạch lỗi cũ + seq đơn điệu + notify tối đa 1 lần + lọc lại SourcePolicy', () => {
    const notifications: Array<{ webContentsId: number; taskId: string; status: string; title: string }> = []
    let focusedWindow: number | null = null
    let hideEnv = false

    const mgr = track(
      new SubagentTreeManager({
        subagentFeatureEnabled: true,
        isWindowFocused: (id) => focusedWindow === id,
        isSourceAllowed: (path) => !(hideEnv && path.includes('.env')),
        onNotify: (note) => {
          notifications.push({
            webContentsId: note.webContentsId,
            taskId: note.taskId,
            status: note.status,
            title: note.title
          })
        }
      })
    )

    mgr.createRootTask({
      taskId: 'r-retry',
      sessionId: 's-retry',
      ownerWebContentsId: 301,
      title: 'Phân tích\u202Eauth',
      mode: 'ask',
      sourcesRead: ['src/auth.ts', '.env']
    })

    // Sự kiện lỗi lần 1 -> bắn 1 notification failed
    mgr.applyRuntimeEvent({
      taskId: 'r-retry',
      sessionId: 's-retry',
      ownerWebContentsId: 301,
      seq: 2,
      kind: 'failed',
      error: 'Timeout tạm thời'
    })
    expect(mgr.getTree('s-retry', 301).roots[0]).toMatchObject({ status: 'failed', error: 'Timeout tạm thời' })
    expect(notifications).toHaveLength(1)
    expect(notifications[0].status).toBe('failed')
    expect(notifications[0].title).toContain('\\u{202E}')

    // Sự kiện trễ có seq <= lastSeq bị bỏ qua
    mgr.applyRuntimeEvent({
      taskId: 'r-retry',
      sessionId: 's-retry',
      ownerWebContentsId: 301,
      seq: 1,
      kind: 'completed'
    })
    expect(mgr.getTree('s-retry', 301).roots[0].status).toBe('failed')

    // Sai sessionId bị từ chối
    expectSubagentErrorCode(
      () =>
        mgr.applyRuntimeEvent({
          taskId: 'r-retry',
          sessionId: 's-other',
          ownerWebContentsId: 301,
          seq: 3,
          kind: 'retry'
        }),
      'forbidden_owner'
    )

    // Retry qua method hoặc event xóa sạch lỗi cũ và cho phép hoàn tất
    const retried = mgr.retryTask('r-retry', 301)
    expect(retried.status).toBe('running')
    expect(retried.error).toBeNull()
    expect(mgr.getAbortSignal('r-retry', 301).aborted).toBe(false)

    // Hoàn tất nhiều lần liên tiếp -> tối đa 1 thông báo OS mới
    mgr.applyRuntimeEvent({
      taskId: 'r-retry',
      sessionId: 's-retry',
      ownerWebContentsId: 301,
      seq: 4,
      kind: 'completed',
      costUsd: 0.005
    })
    mgr.applyRuntimeEvent({
      taskId: 'r-retry',
      sessionId: 's-retry',
      ownerWebContentsId: 301,
      seq: 5,
      kind: 'completed'
    })
    mgr.completeTask('r-retry', 301)
    expect(notifications).toHaveLength(2)
    expect(notifications[1]).toMatchObject({ webContentsId: 301, taskId: 'r-retry', status: 'completed' })

    // Cửa sổ đang focus không bắn thông báo OS
    focusedWindow = 404
    mgr.createRootTask({ taskId: 'r-focus', sessionId: 's-focus', ownerWebContentsId: 404, title: 'Đang focus', mode: 'ask' })
    mgr.completeTask('r-focus', 404)
    expect(notifications).toHaveLength(2)

    // Thu hồi quyền đọc .env -> re-check khi dựng @tasks.status
    hideEnv = true
    const mention = mgr.buildTasksStatusMention('s-retry', 301)
    expect(mention.readOnly).toBe(true)
    expect(mention.tree.roots[0].sources_read).toEqual(['src/auth.ts'])
    const text = formatTasksStatusText(mention.tree)
    expect(text).not.toContain('.env')
    expect(text).toContain('src/auth.ts')
  })
})
