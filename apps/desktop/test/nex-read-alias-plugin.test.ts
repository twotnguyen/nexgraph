import { describe, expect, it } from 'vitest'
import { NEX_READ_ALIAS_PLUGIN, NEX_READ_ALIAS_UNAVAILABLE } from '../src/main/features/agent/nex/read-alias-plugin'

type Tool = { id: string; name: string; options?: Record<string, unknown>; description?: string; input?: unknown; execute?: (...args: unknown[]) => unknown }

/** Registry giả theo API `ctx.tool.transform` của OpenCode 2.4.1: list/get/add/remove. */
function registry(initial: Tool[]) {
  const tools = new Map(initial.map((tool) => [tool.name, tool]))
  return {
    tools,
    list: () => [...tools.values()],
    get: (name: string) => tools.get(name),
    add: (tool: Tool) => { tools.set(tool.name, tool) },
    remove: (name: string) => { tools.delete(name) }
  }
}

/** Nạp đúng chuỗi mã sidecar ghi ra đĩa, gọi setup() với ctx giả và trả hàm transform đã đăng ký. */
async function loadTransform(): Promise<(reg: ReturnType<typeof registry>) => void> {
  const mod = await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(NEX_READ_ALIAS_PLUGIN).toString('base64')}`)
  expect(Object.keys(mod)).toEqual(['default'])
  expect(mod.default.id).toBe('nexgraph-read-alias')
  let transform: ((reg: ReturnType<typeof registry>) => void) | undefined
  await mod.default.setup({ tool: { transform: async (fn: typeof transform) => { transform = fn } } })
  if (!transform) throw new Error('plugin không đăng ký transform')
  return transform
}

const readFile = (): Tool => ({
  id: 'nexgraph_read_file', name: 'nexgraph_read_file', options: { namespace: 'nexgraph', codemode: false },
  description: 'Đọc tệp trong dự án.', input: { type: 'object', properties: { path: { type: 'string' } } },
  execute: () => 'nội dung qua engine'
})

describe('plugin bí danh read của Nex', () => {
  it('thêm read là bí danh của nexgraph_read_file: cùng schema và hàm thực thi, không có namespace', async () => {
    const transform = await loadTransform()
    const source = readFile()
    const reg = registry([source, { id: 'shell', name: 'shell' }])
    transform(reg)
    const alias = reg.get('read')
    expect(alias).toMatchObject({ id: 'read', name: 'read', input: source.input, options: { codemode: false, nexgraphAlias: 'source' } })
    expect(alias?.options).not.toHaveProperty('namespace')
    expect(alias?.execute).toBe(source.execute)
    expect(alias?.description).toContain('nexgraph_read_file')
    expect(reg.get('nexgraph_read_file')).toBe(source)
  })

  it('MCP chưa nạp: thêm read thay thế không đọc gì; lượt sau có MCP thì nâng thành bí danh thật', async () => {
    const transform = await loadTransform()
    const reg = registry([{ id: 'shell', name: 'shell' }])
    transform(reg)
    const stub = reg.get('read')
    expect(stub?.options).toMatchObject({ nexgraphAlias: 'stub' })
    expect(await stub?.execute?.({ path: '.env' })).toEqual({ output: NEX_READ_ALIAS_UNAVAILABLE })
    transform(reg)
    expect(reg.get('read')).toBe(stub)
    const source = readFile()
    reg.add(source)
    transform(reg)
    expect(reg.get('read')?.execute).toBe(source.execute)
  })

  it('thay tool read gốc của OpenCode (đọc thẳng đĩa) nếu nó còn trong registry', async () => {
    const transform = await loadTransform()
    const builtin: Tool = { id: 'read', name: 'read', options: { codemode: false }, execute: () => 'đọc thẳng đĩa' }
    const source = readFile()
    const reg = registry([builtin, source])
    transform(reg)
    expect(reg.get('read')?.execute).toBe(source.execute)
    // Gọi lại không đổi gì.
    const alias = reg.get('read')
    transform(reg)
    expect(reg.get('read')).toBe(alias)
  })
})
