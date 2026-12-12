import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { changedFiles, composeComment, postOrUpdateComment } from '../../../tools/ci-action/run.mjs'

const RUN_MJS = fileURLToPath(new URL('../../../tools/ci-action/run.mjs', import.meta.url))
const MARKER = '<!-- nexgraph-action -->'

// Windows giữ tay cầm tệp trong kho thêm một nhịp sau khi tiến trình con thoát; thử lại vài lần (như git-repo.test.ts).
const rm = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

describe('tools/ci-action/run.mjs: composeComment', () => {
  it('mở đầu bằng marker và chứa tiêu đề cùng từng mục', () => {
    const body = composeComment({
      title: 'NexGraph PR analysis',
      sections: [
        { heading: 'Changed files', body: '- `src/a.ts`' },
        { heading: 'Impact', body: '- `src/a.ts`: impacted: 2' },
        { heading: 'Trống', body: '  ' },
      ],
    })
    expect(body.startsWith(MARKER)).toBe(true)
    expect(body).toContain('## NexGraph PR analysis')
    expect(body).toContain('### Changed files\n\n- `src/a.ts`')
    expect(body).toContain('### Impact')
    expect(body).not.toContain('### Trống')
  })
})

describe('tools/ci-action/run.mjs: changedFiles validate baseRef', () => {
  it('từ chối chuỗi injection/chọn phương án git, trước khi chạy git', async () => {
    for (const bad of ['a;rm -rf', '-rf', 'a..b', 'a b', '$(rm -rf)', 'a|cat', 'main\nrm', '']) {
      await expect(changedFiles(bad, tmpdir()), bad).rejects.toThrow(/không hợp lệ/)
    }
  })
})

describe('tools/ci-action/run.mjs: postOrUpdateComment (fetch giả lập, không mạng)', () => {
  const jsonRes = (ok: boolean, status: number, data: unknown) => ({
    ok,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  })

  it('comment cũ chứa marker thì PATCH thay vì POST', async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: string }> = []
    const fetchFn = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
      calls.push({ url, method: init.method || 'GET', auth: init.headers?.Authorization, body: init.body })
      if (!init.method) return jsonRes(true, 200, [{ id: 7, body: `${MARKER}\n\n## cũ` }])
      return jsonRes(true, 200, { id: 7 })
    }
    const out = fetchFn as never
    const result = await postOrUpdateComment({
      apiBase: 'https://api.example.test',
      repo: 'o/r',
      prNumber: 3,
      token: 'tok',
      body: `${MARKER}\n\nmới`,
      fetchFn: out,
    })
    expect(result).toEqual({ action: 'updated', id: 7 })
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PATCH'])
    expect(calls[0]?.url).toBe('https://api.example.test/repos/o/r/issues/3/comments?per_page=100')
    expect(calls[0]?.auth).toBe('Bearer tok')
    expect(calls[1]?.url).toBe('https://api.example.test/repos/o/r/issues/comments/7')
    expect(JSON.parse(calls[1]?.body || '{}').body).toContain('mới')
  })

  it('chưa có comment chứa marker thì POST mới', async () => {
    const methods: string[] = []
    const fetchFn = async (_url: string, init: { method?: string } = {}) => {
      methods.push(init.method || 'GET')
      return jsonRes(true, init.method ? 201 : 200, init.method ? { id: 9 } : [{ id: 1, body: 'comment người dùng' }])
    }
    const result = await postOrUpdateComment({
      apiBase: 'https://api.example.test/',
      repo: 'o/r',
      prNumber: 4,
      token: 'tok',
      body: `${MARKER}\n\nđầu tiên`,
      fetchFn: fetchFn as never,
    })
    expect(result).toEqual({ action: 'created', id: 9 })
    expect(methods).toEqual(['GET', 'POST'])
  })
})

describe('tools/ci-action/run.mjs: dry-run thật với shim CLI + git repo tạm', () => {
  it('stdout chứa marker, tên tệp đổi và đầu ra của shim; exit 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nexgraph-ci-action-'))
    try {
      const git = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir },
        })
      git('init', '--initial-branch=main')
      git('config', 'user.email', 'test@example.invalid')
      git('config', 'user.name', 'NexGraph Test')
      mkdirSync(join(dir, 'src'), { recursive: true })
      writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1\n')
      git('add', '.')
      git('commit', '-m', 'init')
      writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 2\n')

      const shim = join(dir, 'fake-nexgraph.mjs')
      writeFileSync(
        shim,
        [
          '#!/usr/bin/env node',
          "const cmd = process.argv[2] || ''",
          "if (cmd === 'diagnose') console.log(JSON.stringify({ status: 'ok', files: 1, nodes: 3, edges: 2, stale: false, import_cycles: 0, orphan_nodes: 0, warnings: [] }))",
          "else if (cmd === 'impact') console.log(JSON.stringify({ impacted: [{ label: 'src/b.ts' }], tests: [], test_gaps: [] }))",
          "else console.log(JSON.stringify({ status: 'ok', files: 1 }))",
          '',
        ].join('\n'),
        'utf8',
      )

      const stdout = execFileSync(process.execPath, [RUN_MJS], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          INPUT_DRY_RUN: 'true',
          INPUT_BASE_REF: 'main',
          INPUT_CLI_DIR: '',
          NEXGRAPH_CLI_BIN: shim,
        },
      })

      expect(stdout.startsWith(MARKER)).toBe(true)
      expect(stdout).toContain('src/a.ts')
      expect(stdout).toContain('files: 1, nodes: 3, edges: 2')
      expect(stdout).toContain('impacted: 1')
      expect(stdout).toContain('src/b.ts')
      expect(stdout).toContain('không áp dụng')
    } finally {
      rm(dir)
    }
  })
})
