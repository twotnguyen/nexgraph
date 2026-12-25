import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, AgentTask, HunkRollbackResult } from '@nexgraph/contracts/agent-types'
import type { EngineApi } from '../src/main/platform/engine/api'
import { CheckpointStore } from '../src/main/features/agent/checkpoints'
import { buildHunkRollbackPreview, executeHunkRollback } from '../src/main/features/agent/hunk-rollback'
import { NexSession, type NexSessionClient } from '../src/main/features/agent/nex/session'
import { AgentService, type PiSession } from '../src/main/features/agent/session'
import { gitApplyHunk, gitHunks } from '../src/main/features/git/hunks'
import { gitDiffSides } from '../src/main/features/git/repo'

const TARGET = {
  runtime: 'nex' as const,
  provider: 'acme',
  baseUrl: 'https://ai.example.test/v1'
}

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function sha256Bytes(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function setupServiceFixture(opts: {
  files: Record<string, Buffer | string>
  dirtyFiles?: () => string[]
}) {
  const base = makeTemp('ng-k06-')
  const root = join(base, 'proj')
  mkdirSync(root, { recursive: true })
  for (const [rel, content] of Object.entries(opts.files)) {
    const abs = join(root, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }

  const events: Array<{ pid: string; e: AgentEvent }> = []
  let listener: ((event: { type: string; data?: Record<string, unknown> }) => void) | null = null
  const client: NexSessionClient = {
    async createSession() { return { id: 'oc_k06' } },
    async prompt() {},
    async interrupt() {},
    async setModel() {},
    async replyPermission() {},
    subscribe(fn) { listener = fn; return () => { listener = null } }
  }
  const refresh = vi.fn(async () => ({}))
  const fakeModel = {
    provider: 'acme',
    id: 'm1',
    name: 'm1',
    baseUrl: TARGET.baseUrl,
    input: ['text'] as ('text' | 'image')[],
    contextWindow: 128_000,
    maxTokens: 4096
  }

  const svc = new AgentService({
    api: { refresh, aiSourceExcludes: async () => [] } as unknown as EngineApi,
    dataDir: join(base, 'data'),
    accounts: async () => ({
      modelRuntime: { getModel: () => fakeModel } as never,
      getSelectedModel: () => fakeModel,
      hasConsent: async () => true
    }),
    rootOf: async () => root,
    editorState: () => (opts.dirtyFiles?.() ?? []).map((file) => ({ file, dirty: true })),
    emit: (pid, e) => events.push({ pid, e }),
    createSession: async (spec) => new NexSession({
      root: spec.cwd,
      client,
      model: spec.model,
      gate: spec.gate,
      isEdit: () => (spec.getMode?.() ?? 'edit') === 'edit',
      getCheckpoints: () => spec.getTask?.()?.checkpoints ?? null,
      assertEditable: spec.assertEditable,
      onCheckpoint: spec.onCheckpoint,
      onTurn: spec.beforeModelTurn
    }) as unknown as PiSession
  })

  const emit = (event: { type: string; data?: Record<string, unknown> }) => listener?.(event)
  const of = (type: AgentEvent['type']) => events.filter((x) => x.pid === 'p1' && x.e.type === type).map((x) => x.e)
  return { base, root, svc, refresh, emit, of }
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

async function runSingleEditTask(
  ctx: ReturnType<typeof setupServiceFixture>,
  edits: Array<{ file: string; diff: string; diskAfter: Buffer | string }>
): Promise<AgentTask> {
  ctx.svc.setMode('p1', 'edit')
  const running = ctx.svc.prompt('p1', 'tái cấu trúc', TARGET)
  await vi.waitFor(() => expect(ctx.of('session')).toHaveLength(1))
  await tick()

  for (let i = 0; i < edits.length; i++) {
    const ed = edits[i]
    const callId = `c_${i}`
    const permId = `perm_${i}`
    ctx.emit({ type: 'session.tool.input.started', data: { sessionID: 'oc_k06', id: callId, name: 'edit' } })
    ctx.emit({
      type: 'permission.asked',
      data: {
        sessionID: 'oc_k06',
        id: permId,
        action: 'edit',
        resources: [ed.file],
        metadata: { filepath: ed.file, diff: ed.diff }
      }
    })
    await vi.waitFor(() => expect(ctx.of('approval')).toHaveLength(i + 1))
    const req = (ctx.of('approval')[i] as Extract<AgentEvent, { type: 'approval' }>).request
    ctx.svc.approve('p1', req.id, true)
    await tick()
    writeFileSync(join(ctx.root, ed.file), ed.diskAfter)
    ctx.emit({ type: 'session.tool.success', data: { sessionID: 'oc_k06', id: callId, content: [] } })
    await tick()
  }

  ctx.emit({ type: 'session.text.delta', data: { sessionID: 'oc_k06', delta: 'Hoàn tất.' } })
  ctx.emit({ type: 'session.execution.succeeded', data: { sessionID: 'oc_k06' } })
  await running
  return (ctx.of('task').at(-1) as Extract<AgentEvent, { type: 'task' }>).task
}

describe('G039 (K06): Hoàn tác từng hunk, LineCache, bảo toàn sửa xen kẽ & EOL/BOM', () => {
  it('test_rollback_preserves_user_edit: giữ 100% byte sửa xen kẽ xung đột ở B, giữ nguyên C và giữ CRLF + BOM ở A', async () => {
    const aBefore = Buffer.from('\uFEFFexport function pay() {\r\n  return 1\r\n}\r\n', 'utf8')
    const aAfter = Buffer.from('\uFEFFexport function payV2() {\r\n  return 1\r\n}\r\n', 'utf8')
    const bBefore = "import { pay } from './A'\npay()\n"
    const bAfter = "import { payV2 } from './A'\npayV2()\n"
    const cOriginal = '// Sửa thủ công của người dùng ngoài vùng đề nghị\nexport const keepMe = true\n'

    const ctx = setupServiceFixture({
      files: { 'A.ts': aBefore, 'B.ts': bBefore, 'C.ts': cOriginal }
    })

    try {
      const task = await runSingleEditTask(ctx, [
        {
          file: 'A.ts',
          diff: '--- A.ts\n+++ A.ts\n@@ -1,3 +1,3 @@\n-export function pay() {\n+export function payV2() {\n   return 1\n }\n',
          diskAfter: aAfter
        },
        {
          file: 'B.ts',
          diff: "--- B.ts\n+++ B.ts\n@@ -1,2 +1,2 @@\n-import { pay } from './A'\n-pay()\n+import { payV2 } from './A'\n+payV2()\n",
          diskAfter: bAfter
        }
      ])

      const cHashBefore = sha256Bytes(join(ctx.root, 'C.ts'))
      // Người dùng sửa xen kẽ đè trực tiếp lên vùng hunk của B.ts
      const bUserEdited = "import { payV2 } from './A'\npayV2() // user edit here\n"
      writeFileSync(join(ctx.root, 'B.ts'), bUserEdited)
      const bUserHash = sha256Bytes(join(ctx.root, 'B.ts'))

      const result = await ctx.svc.rollbackWithApproval('p1', task.id, true)
      expect(result.eol_preserved).toBe(true)
      expect(result.restored_files).toEqual(['A.ts'])
      expect(result.conflicted_hunks).toHaveLength(1)
      expect(result.conflicted_hunks[0]).toMatchObject({
        path: 'B.ts',
        reason: 'interleaved_user_edit',
        user_file_preserved: true
      })

      // Hash của B.ts phải bằng đúng bản người dùng (0 byte ghi đè); C.ts giữ nguyên; A.ts khôi phục đúng CRLF + BOM
      expect(sha256Bytes(join(ctx.root, 'B.ts'))).toBe(bUserHash)
      expect(sha256Bytes(join(ctx.root, 'C.ts'))).toBe(cHashBefore)
      const aDisk = readFileSync(join(ctx.root, 'A.ts'))
      expect(aDisk.equals(aBefore)).toBe(true)
      expect(aDisk.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true)
      expect(aDisk.toString('utf8')).toContain('\r\n')
      expect(ctx.refresh).toHaveBeenCalledTimes(2)
    } finally {
      await ctx.svc.closeAll()
    }
  })

  it('LineCache khớp hunk dịch chuyển dòng: người dùng sửa xen kẽ ngoài vùng hunk ở B được giữ nguyên 100% byte', async () => {
    const linesBefore = Array.from({ length: 24 }, (_, i) => `const l${i + 1} = ${i + 1}`).join('\n') + '\n'
    const linesAfter = linesBefore.replace('const l20 = 20', 'const l20 = 200')
    const ctx = setupServiceFixture({ files: { 'B.ts': linesBefore } })

    try {
      const task = await runSingleEditTask(ctx, [
        {
          file: 'B.ts',
          diff: '--- B.ts\n+++ B.ts\n@@ -18,5 +18,5 @@\n const l18 = 18\n const l19 = 19\n-const l20 = 20\n+const l20 = 200\n const l21 = 21\n const l22 = 22\n',
          diskAfter: linesAfter
        }
      ])

      // Người dùng chèn thêm 3 dòng ở đầu tệp (ngoài hunk ở dòng 20) -> hunk bị đẩy xuống dòng 23
      const userInsert = '// user header 1\n// user header 2\n// user header 3\n'
      writeFileSync(join(ctx.root, 'B.ts'), userInsert + linesAfter)

      const result = await ctx.svc.rollbackWithApproval('p1', task.id, true)
      expect(result.conflicted_hunks).toEqual([])
      expect(result.applied_hunks).toHaveLength(1)
      expect(result.restored_files).toEqual(['B.ts'])
      // Hoàn tác đúng dòng 20 về 20, giữ nguyên 100% 3 dòng người dùng đã chèn
      expect(readFileSync(join(ctx.root, 'B.ts'), 'utf8')).toBe(userInsert + linesBefore)
    } finally {
      await ctx.svc.closeAll()
    }
  })

  it('chọn lọc từng hunk (hunkIds) và chặn tách rời nhóm phụ thuộc (dependent_hunk_unselected)', async () => {
    const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
    const after = base.replace('line 2\n', 'edit 2\n').replace('line 18\n', 'edit 18\n')
    const ctx = setupServiceFixture({ files: { 'multi.ts': base, 'other.ts': 'export const o = 1\n' } })

    try {
      const task = await runSingleEditTask(ctx, [
        {
          file: 'multi.ts',
          diff: '--- multi.ts\n+++ multi.ts\n@@ -1,3 +1,3 @@\n line 1\n-line 2\n+edit 2\n line 3\n@@ -17,3 +17,3 @@\n line 17\n-line 18\n+edit 18\n line 19\n',
          diskAfter: after
        },
        {
          file: 'other.ts',
          diff: '--- other.ts\n+++ other.ts\n@@ -1,1 +1,1 @@\n-export const o = 1\n+export const o = 2\n',
          diskAfter: 'export const o = 2\n'
        }
      ])

      const preview = await ctx.svc.previewHunkRollback('p1', task.id)
      const multiHunks = preview.hunks.filter((h) => h.path === 'multi.ts')
      const otherHunk = preview.hunks.find((h) => h.path === 'other.ts')!
      expect(multiHunks).toHaveLength(2)

      // 1. Nhóm phụ thuộc [multiHunks[0], otherHunk]: chọn thiếu otherHunk phải bị chặn với 0 byte ghi
      const blocked = await ctx.svc.rollbackWithApproval('p1', task.id, true, {
        hunkIds: [multiHunks[0].hunk_id],
        requiredGroups: [{ group_id: 'rename-ab', hunk_ids: [multiHunks[0].hunk_id, otherHunk.hunk_id], reason: 'Đổi tên A và B cùng lúc' }]
      })
      expect(blocked.applied_hunks).toEqual([])
      expect(blocked.conflicted_hunks.some((c) => c.reason === 'dependent_hunk_unselected')).toBe(true)
      expect(readFileSync(join(ctx.root, 'multi.ts'), 'utf8')).toBe(after)

      // 2. Chọn độc lập riêng hunk đầu tiên của multi.ts -> chỉ hoàn tác dòng 2, giữ nguyên dòng 18 và other.ts
      const partial = await ctx.svc.rollbackWithApproval('p1', task.id, true, {
        hunkIds: [multiHunks[0].hunk_id]
      })
      expect(partial.applied_hunks).toEqual([multiHunks[0].hunk_id])
      expect(partial.untouched_files_verified).toContain('other.ts')
      expect(readFileSync(join(ctx.root, 'multi.ts'), 'utf8')).toBe(base.replace('line 18\n', 'edit 18\n'))
      expect(readFileSync(join(ctx.root, 'other.ts'), 'utf8')).toBe('export const o = 2\n')

      // Checkpoint của multi.ts vẫn ở state='applied' cho hunk còn lại -> hoàn tác tiếp hunk thứ 2 thành công
      const previewAfter = await ctx.svc.previewHunkRollback('p1', task.id)
      const remainingMulti = previewAfter.hunks.find((h) => h.path === 'multi.ts')!
      expect(remainingMulti).toBeDefined()
      const restRes = await ctx.svc.rollbackWithApproval('p1', task.id, true, {
        hunkIds: [remainingMulti.hunk_id]
      })
      expect(restRes.applied_hunks).toEqual([remainingMulti.hunk_id])
      expect(readFileSync(join(ctx.root, 'multi.ts'), 'utf8')).toBe(base)
    } finally {
      await ctx.svc.closeAll()
    }
  })

  it('code-review-graph #1222: lỗi ghi giữa chừng trên đa tệp trả files_not_restored, hoàn tác nguyên tử và giữ preserved_preview: true', async () => {
    const ctx = setupServiceFixture({
      files: { 'A.ts': 'export const a = 1\n', 'B.ts': 'export const b = 1\n' }
    })

    try {
      const task = await runSingleEditTask(ctx, [
        {
          file: 'A.ts',
          diff: '--- A.ts\n+++ A.ts\n@@ -1,1 +1,1 @@\n-export const a = 1\n+export const a = 2\n',
          diskAfter: 'export const a = 2\n'
        },
        {
          file: 'B.ts',
          diff: '--- B.ts\n+++ B.ts\n@@ -1,1 +1,1 @@\n-export const b = 1\n+export const b = 2\n',
          diskAfter: 'export const b = 2\n'
        }
      ])

      const result: HunkRollbackResult = await ctx.svc.rollbackWithApproval('p1', task.id, true, {
        writeHooks: {
          beforeWrite: (relPath) => {
            if (relPath === 'B.ts') throw new Error('EACCES: simulated mid-write failure on B.ts')
          }
        }
      })

      expect(result.atomic_aborted).toBe(true)
      expect(result.applied_hunks).toEqual([])
      expect(result.restored_files).toEqual([])
      expect(result.preserved_preview).toBe(true)
      expect(result.files_not_restored).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'B.ts', reason: expect.stringContaining('simulated mid-write failure') }),
          expect.objectContaining({ path: 'A.ts' })
        ])
      )
      // Hoàn tác nguyên tử đã trả A.ts về trạng thái trước rollback ('export const a = 2\n')
      expect(readFileSync(join(ctx.root, 'A.ts'), 'utf8')).toBe('export const a = 2\n')
      expect(readFileSync(join(ctx.root, 'B.ts'), 'utf8')).toBe('export const b = 2\n')

      // Session vẫn giữ nguyên preview để người dùng kiểm soát & @approval.preview đọc được
      const preserved = ctx.svc.getPreservedRollbackPreview('p1', task.id)
      expect(preserved).not.toBeNull()
      expect(preserved?.preserved_preview).toBe(true)
      expect(preserved?.hunks.length).toBe(2)

      const mention = ctx.svc.previewApprovalForContext('p1', undefined, 'Kiểm tra lỗi ghi B.ts', { taskId: task.id })
      expect(mention).toContain('@approval.preview')
      expect(mention).toContain('A.ts')
      expect(mention).toContain('B.ts')
    } finally {
      await ctx.svc.closeAll()
    }
  })

  it('chặn rollback ở chế độ Hỏi/Kế hoạch hoặc khi chưa duyệt, và chặn tệp bảo vệ / symlink / bản nháp chưa lưu', async () => {
    let dirty: string[] = []
    const ctx = setupServiceFixture({
      files: { 'A.ts': 'export const a = 1\n' },
      dirtyFiles: () => dirty
    })
    const outside = makeTemp('ng-k06-out-')
    writeFileSync(join(outside, 'secret.txt'), 'outside\n')

    try {
      const task = await runSingleEditTask(ctx, [
        {
          file: 'A.ts',
          diff: '--- A.ts\n+++ A.ts\n@@ -1,1 +1,1 @@\n-export const a = 1\n+export const a = 2\n',
          diskAfter: 'export const a = 2\n'
        }
      ])
      const beforeHash = sha256Bytes(join(ctx.root, 'A.ts'))

      // Chế độ ask & plan đều bị chặn cứng
      ctx.svc.setMode('p1', 'ask')
      await expect(ctx.svc.rollbackWithApproval('p1', task.id, true)).rejects.toMatchObject({ code: 'forbidden' })
      await expect(ctx.svc.rollback('p1', task.id)).rejects.toMatchObject({ code: 'forbidden' })

      ctx.svc.setMode('p1', 'plan')
      await expect(ctx.svc.rollbackWithApproval('p1', task.id, true)).rejects.toMatchObject({ code: 'forbidden' })
      await expect(ctx.svc.rollback('p1', task.id)).rejects.toMatchObject({ code: 'forbidden' })

      // Chế độ edit nhưng chưa duyệt (approved = false) bị chặn
      ctx.svc.setMode('p1', 'edit')
      await expect(ctx.svc.rollbackWithApproval('p1', task.id, false)).rejects.toMatchObject({ code: 'forbidden' })
      expect(sha256Bytes(join(ctx.root, 'A.ts'))).toBe(beforeHash)

      // Bản nháp chưa lưu trong editor -> giữ nguyên tệp và báo xung đột
      dirty = ['A.ts']
      const dirtyRes = await ctx.svc.rollbackWithApproval('p1', task.id, true)
      expect(dirtyRes.applied_hunks).toEqual([])
      expect(dirtyRes.conflicted_hunks).toHaveLength(1)
      expect(sha256Bytes(join(ctx.root, 'A.ts'))).toBe(beforeHash)
      dirty = []

      // Tráo symlink ra ngoài hoặc đường dẫn bảo vệ bị chặn ở hunk-rollback.ts
      const linkDir = join(ctx.root, 'linkDir')
      symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      const storage = makeTemp('ng-k06-cp-')
      const store = new CheckpointStore(ctx.root, storage, '00000000-0000-4000-8000-000000000099')
      await store.recordExternalWrite({
        path: '.env',
        before: { text: 'A=1\n', eol: '\n', bom: false, mtimeMs: 1, version: 'v1', readOnly: false },
        after: { text: 'A=2\n', eol: '\n', bom: false, mtimeMs: 2, version: 'v2', readOnly: false }
      })
      const envPreview = buildHunkRollbackPreview(store, { sessionId: 's1' })
      expect(envPreview.preview.can_apply).toBe(false)
      expect(envPreview.preview.conflicts[0].reason).toBe('protected_path')

      const symStore = new CheckpointStore(ctx.root, storage, '00000000-0000-4000-8000-000000000098')
      await symStore.recordExternalWrite({
        path: 'linkDir/secret.txt',
        before: { text: 'outside\n', eol: '\n', bom: false, mtimeMs: 1, version: 'v1', readOnly: false },
        after: { text: 'pwned\n', eol: '\n', bom: false, mtimeMs: 2, version: 'v2', readOnly: false }
      })
      const symRes = await executeHunkRollback(symStore, { mode: 'edit', approved: true, sessionId: 's1' })
      expect(symRes.applied_hunks).toEqual([])
      expect(['symlink_blocked', 'outside_project']).toContain(symRes.conflicted_hunks[0].reason)
      expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('outside\n')
    } finally {
      await ctx.svc.closeAll()
    }
  })
})

const WINDOWS_SLOW_GIT = process.platform === 'win32' ? { timeout: 15_000 } : {}

describe('Git diff/hunk edge cases: unstaged, deleted & binary checkout filter', () => {
  function initRepo() {
    const repo = makeTemp('ng-git-edge-')
    const sh = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
    sh('init', '-q', '-b', 'main')
    sh('config', 'core.autocrlf', 'false')
    sh('config', 'core.eol', 'lf')
    sh('config', 'user.email', 'test@example.com')
    sh('config', 'user.name', 'Tester')
    return { repo, sh }
  }

  it('xử lý sạch diff unstaged và tệp bị xóa (staged & unstaged) trong gitDiffSides và gitHunks', WINDOWS_SLOW_GIT, async () => {
    const { repo, sh } = initRepo()
    writeFileSync(join(repo, 'keep.txt'), 'line 1\nline 2\n')
    writeFileSync(join(repo, 'gone.txt'), 'hello\nworld\n')
    sh('add', '.')
    sh('commit', '-q', '-m', 'init')

    // 1. Unstaged modify
    writeFileSync(join(repo, 'keep.txt'), 'line 1\nline 2 edited\n')
    expect(await gitDiffSides(repo, 'keep.txt', false)).toEqual({
      before: 'line 1\nline 2\n',
      after: 'line 1\nline 2 edited\n'
    })
    expect(await gitHunks(repo, 'keep.txt', false)).toHaveLength(1)

    // 2. Unstaged deletion
    unlinkSync(join(repo, 'gone.txt'))
    expect(await gitDiffSides(repo, 'gone.txt', false)).toEqual({
      before: 'hello\nworld\n',
      after: '',
      deleted: true
    })
    const delHunks = await gitHunks(repo, 'gone.txt', false)
    expect(delHunks).toHaveLength(1)
    await gitApplyHunk(repo, 'gone.txt', false, delHunks[0].id)

    // 3. Staged deletion
    expect(await gitDiffSides(repo, 'gone.txt', true)).toEqual({
      before: 'hello\nworld\n',
      after: '',
      deleted: true
    })
    const stagedDelHunks = await gitHunks(repo, 'gone.txt', true)
    expect(stagedDelHunks).toHaveLength(1)
    await gitApplyHunk(repo, 'gone.txt', true, stagedDelHunks[0].id)
    expect(await gitHunks(repo, 'gone.txt', true)).toEqual([])
  })

  it('tệp nhị phân có checkout/clean/smudge filter: không chạy filter và không đọc nhị phân như UTF-8 sai lệch', WINDOWS_SLOW_GIT, async () => {
    const { repo, sh } = initRepo()
    const marker = join(repo, 'filter-executed.marker')
    const binaryV1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe])
    const binaryV2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xaa, 0xbb])
    writeFileSync(join(repo, 'asset.bin'), binaryV1)
    sh('add', 'asset.bin')
    sh('commit', '-q', '-m', 'add bin')

    // Gắn checkout/clean/smudge filter sau khi commit để kiểm tra diff/hunks không kích hoạt filter
    const filterCmd = process.platform === 'win32'
      ? `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')"`
      : `touch '${marker}'`
    writeFileSync(join(repo, '.gitattributes'), '*.bin filter=evil\n')
    sh('config', 'filter.evil.clean', filterCmd)
    sh('config', 'filter.evil.smudge', filterCmd)
    sh('config', 'filter.evil.process', filterCmd)

    writeFileSync(join(repo, 'asset.bin'), binaryV2)
    writeFileSync(join(repo, 'untracked.bin'), Buffer.from([0x00, 0xff, 0x01, 0x02]))

    const binSides = await gitDiffSides(repo, 'asset.bin', false)
    expect(binSides).toEqual({ before: '', after: '', binary: true })
    expect(binSides.before).not.toContain('\uFFFD')
    expect(binSides.after).not.toContain('\uFFFD')
    expect(await gitHunks(repo, 'asset.bin', false)).toEqual([])
    expect(await gitHunks(repo, 'untracked.bin', false)).toEqual([])
    expect(existsSync(marker)).toBe(false)

    // Bảo vệ tệp nhạy cảm trong gitDiffSides / gitHunks
    writeFileSync(join(repo, '.env'), 'SECRET=123\n')
    await expect(gitDiffSides(repo, '.env', false)).rejects.toMatchObject({ code: 'protected_path' })
    await expect(gitHunks(repo, '.env', false)).rejects.toMatchObject({ code: 'protected_path' })
  })
})
