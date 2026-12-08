import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { allToolNames, getDisabledTools, previewWrite, setDisabledTools, toolsFor } from '../src/main/features/agent/tool-profiles'
import { NEXGRAPH_RULES, NEXGRAPH_SKILL_NAME, skillMarkdown } from '../src/main/features/agent/skill'
import { TOOL_DEFS } from '../src/main/features/agent/tools'

const names = TOOL_DEFS.map((t) => t.function.name)
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ng-tools-h-')))
const proj = join(base, 'p')
mkdirSync(proj)
writeFileSync(join(proj, 'a.txt'), 'line1\nline2\n')
writeFileSync(join(proj, '.env'), 'SECRET=1\n')

afterAll(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('tool-profiles & previewWrite (NexGraph)', () => {
  it('allToolNames liệt kê đủ tool đọc, sửa và 9 tool đồ thị', () => {
    expect(allToolNames()).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write', 'run_process', ...names])
  })

  it('hồ sơ trợ lý: tool bị tắt theo từng dự án không xuất hiện trong toolsFor, tên lạ bị từ chối', () => {
    expect(() => setDisabledTools('p1', ['rm_rf'])).toThrow()
    setDisabledTools('p1', ['run_process', 'grep'])
    try {
      expect(getDisabledTools('p1')).toEqual(['run_process', 'grep'])
      expect(toolsFor('edit', 'p1')).not.toContain('run_process')
      expect(toolsFor('edit', 'p1')).not.toContain('grep')
      expect(toolsFor('edit', 'p1')).toContain('edit')
      expect(toolsFor('ask', 'p1')).not.toContain('edit')
      expect(toolsFor('edit', 'p2')).toContain('run_process')
    } finally {
      setDisabledTools('p1', [])
    }
    expect(getDisabledTools('p1')).toEqual([])
  })

  it('previewWrite dựng bản xem trước write/edit chính xác và chặn tệp bảo vệ/ngoài dự án/dangling symlink', async () => {
    const w = await previewWrite(proj, 'write', { path: 'new.txt', content: 'hello\r\n' })
    expect(w).toMatchObject({ path: 'new.txt', before: '', after: 'hello\n' })

    const e = await previewWrite(proj, 'edit', { path: 'a.txt', edits: [{ oldText: 'line2', newText: 'LINE2' }] })
    expect(e).toMatchObject({ path: 'a.txt', before: 'line1\nline2\n', after: 'line1\nLINE2\n' })

    await expect(previewWrite(proj, 'write', { path: '.env', content: 'x' })).rejects.toMatchObject({ code: 'protected_path' })
    await expect(previewWrite(proj, 'write', { path: '../outside.txt', content: 'x' })).rejects.toMatchObject({ code: 'outside_project' })

    const link = join(proj, 'dangling.txt')
    try {
      symlinkSync(join(base, 'nonexistent-outside.txt'), link)
      await expect(previewWrite(proj, 'write', { path: 'dangling.txt', content: 'pwn' })).rejects.toMatchObject({ code: 'outside_project' })
    } catch (err) {
      if (!(process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM')) throw err
    }
  })

  it('skillMarkdown giữ đúng tên skill và các quy tắc NexGraph cho MCP', () => {
    const md = skillMarkdown()
    expect(md).toContain(NEXGRAPH_SKILL_NAME)
    expect(md).toContain(NEXGRAPH_RULES.slice(0, 40))
  })
})
