import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error mjs không có kiểu
import { createFakeLlm } from '../scripts/fake-llm.mjs'

type Server = ReturnType<typeof createFakeLlm>
const servers: Server[] = []

async function startFakeLlm(): Promise<string> {
  const srv = createFakeLlm()
  servers.push(srv)
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${srv.address().port}/v1/chat/completions`
}

afterEach(async () => {
  for (const srv of servers.splice(0)) {
    srv.closeAllConnections?.()
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
})

const NEX_TOOLS = [
  { type: 'function', function: { name: 'nexgraph_list_flows', parameters: { type: 'object', properties: { query: { type: 'string' } } } } },
  { type: 'function', function: { name: 'nexgraph_trace_flow', parameters: { type: 'object', properties: { flow_id: { type: 'integer' } } } } },
  { type: 'function', function: { name: 'nexgraph_get_impact', parameters: { type: 'object', properties: { node_id: { type: 'string' } } } } },
  {
    type: 'function',
    function: {
      name: 'edit',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, oldString: { type: 'string' }, newString: { type: 'string' } },
        required: ['path', 'oldString', 'newString']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'shell',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' } },
        required: ['command']
      }
    }
  }
]

async function ask(url: string, body: object) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  expect(res.status).toBe(200)
  return (await res.json()).choices[0].message
}

const FLOWS_JSON = JSON.stringify({ flows: [{ id: 7, name: 'login()' }] })
const TRACE_JSON = JSON.stringify({
  steps: [
    { node: { id: 'n1', label: 'login()', file: 'app.py', line_start: 8, line_end: 9 } },
    { node: { id: 'n2', label: 'login_user()', file: 'service.py', line_start: 4, line_end: 7 } },
    { node: { id: 'n3', label: 'save_session()', file: 'store.py', line_start: 1, line_end: 3 } }
  ]
})

describe('fake-llm cho Nex (OpenCode 2.4.1)', () => {
  it('tự dò tiền tố nexgraph_* và schema edit { path, oldString, newString } của Nex', async () => {
    const url = await startFakeLlm()
    const m1 = await ask(url, { messages: [{ role: 'user', content: 'NEXGRAPH_DEMO_EDIT' }], tools: NEX_TOOLS })
    expect(m1.tool_calls[0].function.name).toBe('nexgraph_list_flows')

    const m2 = await ask(url, {
      messages: [
        { role: 'user', content: 'NEXGRAPH_DEMO_EDIT' },
        m1,
        { role: 'tool', tool_call_id: m1.tool_calls[0].id, content: FLOWS_JSON }
      ],
      tools: NEX_TOOLS
    })
    expect(m2.tool_calls[0].function.name).toBe('nexgraph_trace_flow')
    expect(JSON.parse(m2.tool_calls[0].function.arguments)).toEqual({ flow_id: 7 })

    const m3 = await ask(url, {
      messages: [
        { role: 'user', content: 'NEXGRAPH_DEMO_EDIT' },
        m1, { role: 'tool', tool_call_id: m1.tool_calls[0].id, content: FLOWS_JSON },
        m2, { role: 'tool', tool_call_id: m2.tool_calls[0].id, content: TRACE_JSON }
      ],
      tools: NEX_TOOLS
    })
    expect(m3.tool_calls[0].function.name).toBe('nexgraph_get_impact')
    expect(JSON.parse(m3.tool_calls[0].function.arguments)).toEqual({ node_id: 'n2' })

    const m4 = await ask(url, {
      messages: [
        { role: 'user', content: 'NEXGRAPH_DEMO_EDIT' },
        m1, { role: 'tool', tool_call_id: m1.tool_calls[0].id, content: FLOWS_JSON },
        m2, { role: 'tool', tool_call_id: m2.tool_calls[0].id, content: TRACE_JSON },
        m3, { role: 'tool', tool_call_id: m3.tool_calls[0].id, content: '{}' }
      ],
      tools: NEX_TOOLS
    })
    expect(m4.tool_calls[0].function.name).toBe('edit')
    expect(JSON.parse(m4.tool_calls[0].function.arguments)).toEqual({
      path: 'service.py',
      oldString: 'return save_session(user)',
      newString: 'return save_session(user)  # NexGraph demo'
    })

    const m5 = await ask(url, {
      messages: [
        { role: 'user', content: 'NEXGRAPH_DEMO_EDIT' },
        m1, { role: 'tool', tool_call_id: m1.tool_calls[0].id, content: FLOWS_JSON },
        m2, { role: 'tool', tool_call_id: m2.tool_calls[0].id, content: TRACE_JSON },
        m3, { role: 'tool', tool_call_id: m3.tool_calls[0].id, content: '{}' },
        m4, { role: 'tool', tool_call_id: m4.tool_calls[0].id, content: 'OK' }
      ],
      tools: NEX_TOOLS
    })
    expect(m5.content).toContain('[[app.py:8-9]]')
    expect(m5.content).toContain('[[service.py:4-7]]')
    expect(m5.content).toContain('[[khong-co.ts:1-2]]')
  })

  it('sinh đúng schema OpenCode 2.4.1 cho các kịch bản smoke write/edit/shell', async () => {
    const url = await startFakeLlm()
    const writeMsg = await ask(url, { messages: [{ role: 'user', content: 'NEXGRAPH_SMOKE_AUTO_WRITE' }], tools: NEX_TOOLS })
    expect(writeMsg.tool_calls[0].function.name).toBe('write')
    expect(JSON.parse(writeMsg.tool_calls[0].function.arguments)).toEqual({
      path: 'auto-created.ts',
      content: 'export const autoCheckpoint = true\n'
    })

    const editMsg = await ask(url, { messages: [{ role: 'user', content: 'NEXGRAPH_SMOKE_EDIT_FILE' }], tools: NEX_TOOLS })
    expect(editMsg.tool_calls[0].function.name).toBe('edit')
    expect(JSON.parse(editMsg.tool_calls[0].function.arguments)).toEqual({
      path: 'smoke.ts',
      oldString: '  return true',
      newString: '  return false'
    })

    const shellMsg = await ask(url, { messages: [{ role: 'user', content: 'NEXGRAPH_SMOKE_PROCESS' }], tools: NEX_TOOLS })
    expect(shellMsg.tool_calls[0].function.name).toBe('shell')
    const shellArgs = JSON.parse(shellMsg.tool_calls[0].function.arguments)
    expect(shellArgs.command).toContain('NEXGRAPH_NEX_PROVIDER_API_KEY')
    expect(shellArgs.command).toContain('OPENCODE_SERVER_PASSWORD')
  })
})
