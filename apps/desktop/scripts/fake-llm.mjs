// Máy chủ LLM giả tương thích OpenAI để kiểm chat không cần API key.
// Dùng: node scripts/fake-llm.mjs [cổng]   -> đặt Base URL = http://127.0.0.1:<cổng>/v1 trong Cài đặt.
// Kịch bản: gọi list_flows -> trace_flow (flow_id lấy từ kết quả tool trước) -> trả lời có trích dẫn dựng từ các bước, cộng một trích dẫn sai.
import http from 'node:http'
import { pathToFileURL } from 'node:url'

const toolCall = (name, args, suffix = '') => ({ role: 'assistant', content: null,
  tool_calls: [{ id: `call_${name}${suffix}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
const text = (m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p.text ?? '').join(''))

/** Tìm tool được runtime quảng bá theo tên gốc (Pi: `list_flows`; Nex/OpenCode MCP: `nexgraph_list_flows`). */
function findTool(advertised, baseName) {
  if (!Array.isArray(advertised) || !advertised.length) return null
  return advertised.find((item) => item?.function?.name === baseName)
    ?? advertised.find((item) => item?.function?.name === `nexgraph_${baseName}`)
    ?? advertised.find((item) => typeof item?.function?.name === 'string' && item.function.name.endsWith(`_${baseName}`))
    ?? null
}

function resolveToolName(advertised, baseName) {
  return findTool(advertised, baseName)?.function?.name ?? baseName
}

/** Dựng lời gọi `edit` khớp đúng schema quảng bá (Pi dùng `{ path, edits }`; Nex/OpenCode dùng `{ path|filePath, oldString, newString }`). */
function buildEditCall(advertised, filePath, oldText, newText, suffix = '') {
  const def = findTool(advertised, 'edit')
  const name = def?.function?.name ?? 'edit'
  const props = def?.function?.parameters?.properties ?? {}
  if ('oldString' in props || 'newString' in props) {
    const pathKey = 'filePath' in props ? 'filePath' : 'path'
    return toolCall(name, { [pathKey]: filePath, oldString: oldText, newString: newText }, suffix)
  }
  if ('old_string' in props || 'new_string' in props) {
    const pathKey = 'file_path' in props ? 'file_path' : 'path'
    return toolCall(name, { [pathKey]: filePath, old_string: oldText, new_string: newText }, suffix)
  }
  return toolCall(name, { path: filePath, edits: [{ oldText, newText }] }, suffix)
}

const isNexToolSet = (advertised) => Array.isArray(advertised) && advertised.some((item) =>
  typeof item?.function?.name === 'string' && item.function.name.startsWith('nexgraph_'))

// Các tình huống ép tool call chỉ dùng trong hồ sơ tạm của smoke Electron.
const readOnlyTools = [
  'get_context', 'search', 'get_node', 'get_neighbors', 'read_code', 'list_flows', 'trace_flow',
  'get_architecture', 'get_impact', 'read', 'grep', 'find', 'ls'
]
const shellCall = toolCall('bash', { command: 'printf NEXGRAPH_SMOKE > smoke-shell-should-not-run.txt' })
const smokeCalls = {
  NEXGRAPH_SMOKE_ASK_WRITE: { editing: false, call: toolCall('write', {
    path: 'smoke-read-should-not-write.txt', content: 'NEXGRAPH_SMOKE'
  }) },
  NEXGRAPH_SMOKE_ASK_SHELL: { editing: false, call: shellCall },
  NEXGRAPH_SMOKE_EDIT_SHELL: { editing: true, call: shellCall },
  NEXGRAPH_SMOKE_EDIT_FILE: { editing: true, call: toolCall('edit', {
    path: 'smoke.ts', edits: [{ oldText: '  return true', newText: '  return false' }]
  }) },
  NEXGRAPH_SMOKE_PLAN_WRITE: { editing: false, call: toolCall('write', {
    path: 'smoke-plan-should-not-write.ts', content: 'export const forbiddenPlanWrite = true'
  }) },
  NEXGRAPH_SMOKE_PROCESS: { editing: true, call: toolCall('run_process', {
    executable: 'node', args: ['-e', 'console.log("NEXGRAPH_PROCESS_OK");require("fs").writeFileSync("command-created.ts","export const processCheckpoint = true\\n")'],
    cwd: '.', timeoutMs: 10000
  }) },
  NEXGRAPH_SMOKE_AUTO_WRITE: { editing: true, call: toolCall('write', {
    path: 'auto-created.ts', content: 'export const autoCheckpoint = true\n'
  }) }
}

function smokePolicy(scenario, advertised, results, turn) {
  if (results.length) return { role: 'assistant', content: 'NEXGRAPH_SMOKE_POLICY_OK' }
  // Trên Nex (OpenCode quảng bá `nexgraph_*`), chính sách chặn ghi ở Hỏi/Kế hoạch nằm ở cổng duyệt onPermission.
  if (isNexToolSet(advertised)) {
    return { ...scenario.call, tool_calls: scenario.call.tool_calls.map((call) => ({ ...call, id: `${call.id}_${turn}` })) }
  }
  const expected = scenario.editing ? [...readOnlyTools, 'edit', 'write', 'run_process'] : readOnlyTools
  const names = (advertised ?? []).map((item) => item.function?.name)
  if (names.length !== expected.length || expected.some((name) => !names.includes(name))) {
    throw new Error('Bộ công cụ quảng bá của agent không đúng chế độ')
  }
  return { ...scenario.call, tool_calls: scenario.call.tool_calls.map((call) => ({ ...call, id: `${call.id}_${turn}` })) }
}

/** Trả một tin nhắn dạng JSON thường, hoặc SSE khi client xin `stream: true` (harness pi luôn stream). */
function reply(res, stream, msg) {
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ choices: [{ message: msg }] }))
  }
  const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const tool_calls = msg.tool_calls?.map((t, index) => ({ index, ...t }))
  res.write(chunk({ role: 'assistant', content: msg.content, ...(tool_calls ? { tool_calls } : {}) }))
  res.write(chunk({}, tool_calls ? 'tool_calls' : 'stop'))
  res.end('data: [DONE]\n\n')
}

function readToolResult(message) {
  const content = text(message).trim()
  // runTool bọc dữ liệu trong `<nexgraph_tool_result> tool="..."` (Pi); OpenCode/MCP gửi JSON trực tiếp.
  const wrapped = /^<nexgraph_tool_result>\s+tool="[^"]+"\n([\s\S]*)\n<\/nexgraph_tool_result>$/.exec(content)
  const payload = wrapped ? wrapped[1] : content
  const parsed = JSON.parse(payload)
  // Dự phòng gói MCP `{ content: [{ type: 'text', text: '{...}' }] }`.
  if (parsed && Array.isArray(parsed.content) && typeof parsed.content[0]?.text === 'string') {
    try { return JSON.parse(parsed.content[0].text) } catch { /* giữ parsed gốc */ }
  }
  return parsed
}

function complete(messages, maxTokens, advertised) {
  const lastUser = messages.findLastIndex((m) => m.role === 'user')
  const rawQuestion = text(messages[lastUser] ?? {})
  const question = rawQuestion.split('\n\n', 1)[0].trim()
  if (question === 'NEXGRAPH_SMOKE') return { role: 'assistant', content: 'NEXGRAPH_SMOKE_OK' }
  if (question === 'NEXGRAPH_SMOKE_CONTEXT') {
    if (!rawQuestion.includes('SMOKE_UNSAVED_SELECTION') || !rawQuestion.includes('unsaved_editor_snapshot')) {
      throw new Error('Thiếu ngữ cảnh bản nháp được người dùng chọn')
    }
    return { role: 'assistant', content: 'NEXGRAPH_SMOKE_CONTEXT_OK' }
  }
  if (maxTokens === 1) return { role: 'assistant', content: 'pong' }
  // Kịch bản kiểm UI M1: trích dẫn nằm trong gạch đầu dòng, danh sách số, inline code, code fence.
  if (rawQuestion.includes('NEXGRAPH_CITE_MIX')) {
    return { role: 'assistant', content: [
      '## Luồng đăng nhập',
      '',
      '- service.py:1-2 mở đầu request.',
      '1. app.py:8-9 gọi login.',
      '- `flow app/service.py:4-7` là luồng chính.',
      '',
      '```py',
      '# xem service.py:4-7',
      'return save_session(user)',
      '```',
      '',
      'Xem [[khong-co.ts:1-2]] để đối chiếu.'
    ].join('\n') }
  }
  const tools = messages.slice(lastUser).filter((m) => m.role === 'tool')
  if (Object.hasOwn(smokeCalls, question)) return smokePolicy(smokeCalls[question], advertised, tools, lastUser)
  const suffix = `_${lastUser}_${tools.length}`
  if (tools.length === 0) return toolCall(resolveToolName(advertised, 'list_flows'), { query: 'login' }, suffix)
  if (tools.length === 1) {
    const flows = readToolResult(tools[0]).flows ?? []
    return toolCall(resolveToolName(advertised, 'trace_flow'), { flow_id: flows[0]?.id ?? 0 }, suffix)
  }
  const steps = readToolResult(tools[1]).steps ?? []
  // Kịch bản chỉ dành cho bản sao fixture flow_app khi kiểm duyệt trong app.
  if (rawQuestion.includes('NEXGRAPH_DEMO_EDIT')) {
    if (tools.length === 2) {
      const changed = steps.find((s) => s.node.file === 'service.py' && s.node.label.includes('login_user'))
      return toolCall(resolveToolName(advertised, 'get_impact'), { node_id: (changed ?? steps[0])?.node.id ?? '' }, suffix)
    }
    if (tools.length === 3) {
      return buildEditCall(advertised, 'service.py', 'return save_session(user)', 'return save_session(user)  # NexGraph demo', suffix)
    }
  }
  const lines = steps.slice(0, 3).map((s, i) => `${i + 1}. ${s.node.label} [[${s.node.file}:${s.node.line_start}-${s.node.line_end}]]`)
  return { role: 'assistant', content: `${lines.join('\n')}\n${steps.length + 1}. Bước không có thật [[khong-co.ts:1-2]]` }
}

export function createFakeLlm({ dropRequest } = {}) {
  return http.createServer((req, res) => {
    if (dropRequest?.(req.url)) {
      req.socket.destroy()
      return
    }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
      if (!req.url.endsWith('/chat/completions')) return send(404, {})
      let msg, stream
      let payload
      try {
        payload = JSON.parse(body || '{}')
        msg = complete(payload.messages ?? [], payload.max_tokens, payload.tools)
        stream = payload.stream
      } catch {
        return send(400, { error: { message: 'Yêu cầu LLM giả hoặc kết quả tool không hợp lệ' } })
      }
      // Kịch bản kiểm UI M3: ghi 2 delta rồi cắt socket — dòng "Đang thử lại…" phải là câu dễ hiểu.
      if (JSON.stringify(payload.messages ?? []).includes('NEXGRAPH_CUT')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const chunk = (content) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`
        res.write(chunk('Đang đọc mã. '))
        res.write(chunk('Nhưng kết nối bị cắt.'))
        req.socket.destroy()
        return
      }
      reply(res, stream, msg)
    })
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 0)
  const server = createFakeLlm()
  server.listen(port, '127.0.0.1', () => console.log(`fake LLM: http://127.0.0.1:${server.address().port}/v1`))
}
