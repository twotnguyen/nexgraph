import { expect, test } from '@playwright/test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import http, { type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { launchApp, openAndIndexProject } from './helpers'

type ChatMessage = {
  role?: string
  content?: string | Array<{ text?: string }> | null
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
}

type ToolDef = {
  function?: {
    name?: string
    parameters?: { properties?: Record<string, unknown> }
  }
}

const msgText = (m: ChatMessage | undefined): string =>
  typeof m?.content === 'string' ? m.content : (m?.content ?? []).map((part) => part.text ?? '').join('')

function findTool(advertised: ToolDef[] | undefined, baseName: string): ToolDef | null {
  if (!Array.isArray(advertised)) return null
  return advertised.find((item) => item.function?.name === baseName)
    ?? advertised.find((item) => item.function?.name === `nexgraph_${baseName}`)
    ?? advertised.find((item) => typeof item.function?.name === 'string' && item.function.name.endsWith(`_${baseName}`))
    ?? null
}

function buildEditCall(advertised: ToolDef[] | undefined, filePath: string, oldText: string, newText: string, suffix: string): ChatMessage {
  const def = findTool(advertised, 'edit')
  const name = def?.function?.name ?? 'edit'
  const props = def?.function?.parameters?.properties ?? {}
  if ('oldString' in props || 'newString' in props) {
    const pathKey = 'filePath' in props ? 'filePath' : 'path'
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call_edit${suffix}`, type: 'function', function: { name, arguments: JSON.stringify({ [pathKey]: filePath, oldString: oldText, newString: newText }) } }]
    }
  }
  if ('old_string' in props || 'new_string' in props) {
    const pathKey = 'file_path' in props ? 'file_path' : 'path'
    return {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: `call_edit${suffix}`, type: 'function', function: { name, arguments: JSON.stringify({ [pathKey]: filePath, old_string: oldText, new_string: newText }) } }]
    }
  }
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: `call_edit${suffix}`, type: 'function', function: { name, arguments: JSON.stringify({ path: filePath, oldString: oldText, newString: newText }) } }]
  }
}

/** Máy chủ OpenAI-compatible siêu nhẹ trên loopback cho E2E Nex (100% deterministic, không gọi mạng ngoài). */
async function startLoopbackLlm(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      if (!req.url?.endsWith('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      const payload = JSON.parse(raw || '{}') as { messages?: ChatMessage[]; tools?: ToolDef[]; stream?: boolean }
      const messages = payload.messages ?? []
      let lastUserIdx = -1
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role === 'user') { lastUserIdx = i; break }
      }
      const question = msgText(messages[lastUserIdx]).trim()
      const toolResults = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool') : []

      let replyMsg: ChatMessage
      if (question.includes('E2E_ASK_CITATIONS')) {
        replyMsg = {
          role: 'assistant',
          content: 'Hàm đăng nhập nằm tại [[service.py:5-7]] và điểm vào [[app.py:5-6]]. Kiểm tra tệp không có thật [[khong-ton-tai.py:1-2]].'
        }
      } else if (question.includes('E2E_EDIT_SERVICE')) {
        replyMsg = toolResults.length === 0
          ? buildEditCall(payload.tools, 'service.py', '    return user', '    return user  # e2e-nex-approved', `_${lastUserIdx}`)
          : { role: 'assistant', content: 'Đã cập nhật [[service.py:5-7]].' }
      } else {
        replyMsg = { role: 'assistant', content: 'pong' }
      }

      if (!payload.stream) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: replyMsg }] }))
        return
      }
      const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
        `data: ${JSON.stringify({ id: 'e2e', object: 'chat.completion.chunk', created: 1, model: 'e2e-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const toolCalls = replyMsg.tool_calls?.map((tc, index) => ({ index, ...tc }))
      res.write(chunk({ role: 'assistant', content: replyMsg.content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }))
      res.write(chunk({}, toolCalls ? 'tool_calls' : 'stop'))
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: async () => {
      if (!server.listening) return
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeAllConnections()
      await closed
    }
  }
}

function activeNexPidFiles(userDataDir: string): string[] {
  const dir = join(userDataDir, 'nex', 'pids')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => /^\d+\.json$/.test(name))
}

/**
 * E2E đầu-cuối trên Electron thật cho:
 * 1) Render thực sự bên trong `<webview>` (`nxpage://`) & chặn mạng ngoài 100%;
 * 2) Lazy-start Trợ lý AI Nex không khởi chạy sidecar rỗng, không khóa ô nhập / không nháy "Chưa chọn model";
 * 3) Luồng Hỏi + ConsentDialog + kiểm chứng chip trích dẫn thật (nhảy dòng Monaco) và chip giả (`.cite.bad`);
 * 4) Luồng Sửa có duyệt + diff + Từ chối (tệp nguyên vẹn) + Duyệt (tệp cập nhật) + Hoàn tác checkpoint (khôi phục nguyên bản).
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright yêu cầu destructuring ở tham số đầu.
test('Trợ lý AI Nex (lazy-start, Hỏi/trích dẫn, Sửa có duyệt/từ chối/hoàn tác) và render thật trong <webview> nxpage://', async ({}) => {
  const llm = await startLoopbackLlm()
  const session = await launchApp({
    projectName: 'ng-e2e-nex-webview',
    env: { NEXGRAPH_ALLOW_HTTP_PROVIDER: '1' },
    userDataPrefs: {
      aiMigrated: true,
      aiCustomProviders: [{ id: 'e2e-nex', label: 'E2E Loopback', baseUrl: llm.baseUrl, model: 'e2e-model' }],
      aiSelectedModel: { provider: 'e2e-nex', id: 'e2e-model' },
      nexSelectedModel: { provider: 'e2e-nex', id: 'e2e-model' }
    }
  })

  try {
    await openAndIndexProject(session)
    const { app, page, projectDir, userDataDir } = session
    const tabs = page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })

    // 1. Kiểm tra render thật bên trong guest <webview> (`nxpage://`) & chặn mạng ngoài.
    await expect(tabs.getByRole('tab', { name: 'Sơ đồ', exact: true })).toHaveAttribute('aria-selected', 'true')
    const webview = page.locator('webview.graph-pages-frame')
    await expect(webview).toBeVisible()
    await expect(webview).toHaveAttribute('src', /^nxpage:\/\//)

    const inspectGuestWebview = (urlPart = '') => app.evaluate(async ({ webContents }, part) => {
      const guest = webContents.getAllWebContents().find((wc) =>
        !wc.isDestroyed() && wc.getType() === 'webview' && wc.getURL().startsWith('nxpage://') && (!part || wc.getURL().includes(part))
      )
      if (!guest || guest.isLoading()) {
        return {
          ready: false, url: guest?.getURL() ?? '', rendered: false,
          localLibScripts: [] as string[], externalUrls: [] as string[], externalBlocked: false
        }
      }
      const info = await guest.executeJavaScript(`(async () => {
        const graphics = Array.from(document.querySelectorAll('canvas, svg'))
        const rendered = graphics.some((el) => {
          const rect = el.getBoundingClientRect()
          return rect.width > 20 && rect.height > 20
        })
        const scriptSrcs = Array.from(document.scripts).map((s) => s.src).filter(Boolean)
        const linkHrefs = Array.from(document.querySelectorAll('link[href]')).map((el) => el.href).filter(Boolean)
        const perfUrls = performance.getEntriesByType('resource').map((entry) => entry.name)
        const allUrls = [...scriptSrcs, ...linkHrefs, ...perfUrls]
        const localLibScripts = scriptSrcs.filter((url) => url.startsWith('nxpage://') && url.includes('/_libs/'))
        const externalUrls = allUrls.filter((url) => /^https?:/i.test(url))
        let externalBlocked = false
        try {
          await fetch('https://example.com/nexgraph-offline-probe')
        } catch {
          externalBlocked = true
        }
        return { rendered, localLibScripts, externalUrls, externalBlocked }
      })()`, true) as { rendered: boolean; localLibScripts: string[]; externalUrls: string[]; externalBlocked: boolean }
      return { ready: true, url: guest.getURL(), ...info }
    }, urlPart)

    await expect.poll(async () => (await inspectGuestWebview('graph.html')).rendered, { timeout: 30_000, intervals: [300] }).toBe(true)
    const guestState = await inspectGuestWebview('graph.html')
    expect(guestState.url).toMatch(/^nxpage:\/\//)
    expect(guestState.localLibScripts.length).toBeGreaterThan(0)
    expect(guestState.externalUrls).toEqual([])
    expect(guestState.externalBlocked).toBe(true)

    const callflowBtn = page.locator('.graph-pages-modes button[role="tab"]', { hasText: 'Luồng gọi' })
    if ((await callflowBtn.count()) > 0) {
      await callflowBtn.click()
      await expect(callflowBtn).toHaveAttribute('aria-selected', 'true')
      await expect(page.locator('webview.graph-pages-frame')).toHaveAttribute('src', /callflow/i)
      await expect.poll(
        async () => inspectGuestWebview('callflow'),
        { timeout: 30_000, intervals: [300] }
      ).toMatchObject({ ready: true, rendered: true })
      const callflowState = await inspectGuestWebview('callflow')
      expect(callflowState.localLibScripts.length).toBeGreaterThan(0)
      expect(callflowState.externalUrls).toEqual([])
      expect(callflowState.externalBlocked).toBe(true)
    }

    // 2. Lazy-start Nex: trước khi chạm panel chat, chưa có tiến trình sidecar `opencode` nào chạy rỗng.
    expect(activeNexPidFiles(userDataDir)).toEqual([])
    const composer = page.locator('aside.agent-panel textarea[aria-label="Tin nhắn cho trợ lý AI"]')
    if (!(await composer.isVisible())) {
      await page.locator('header.ws-head button[aria-label="Ẩn/hiện trợ lý AI"]').click()
    }
    await expect(composer).toBeVisible()
    await expect(composer).toBeEnabled()
    await expect(page.locator('aside.agent-panel')).not.toContainText('Chưa chọn model')
    expect(activeNexPidFiles(userDataDir)).toEqual([])

    // Bấm vào ô chat kích hoạt lazy-start: ô nhập không bị khóa và không nháy "Chưa chọn model".
    await composer.click()
    await expect(composer).toBeEnabled()
    await expect(page.locator('aside.agent-panel')).not.toContainText('Chưa chọn model')
    await composer.fill('E2E_ASK_CITATIONS')
    await expect(composer).toHaveValue('E2E_ASK_CITATIONS')
    await expect(page.locator('aside.agent-panel')).not.toContainText('Chưa chọn model')

    // Chờ model hiển thị sẵn sàng (`e2e-model`).
    await expect(page.locator('aside.agent-panel .agent-composer-actions .agent-model, aside.agent-panel .agent-composer-actions .agent-model-select')).toContainText('e2e-model', { timeout: 30_000 })

    // 3. Luồng Hỏi + ConsentDialog + kiểm chứng trích dẫn thật & giả.
    await composer.press('Enter')
    const consentDialog = page.getByRole('dialog', { name: 'Gửi dữ liệu tới nhà cung cấp AI' })
    await expect(consentDialog).toBeVisible({ timeout: 30_000 })
    await consentDialog.getByRole('button', { name: 'Đồng ý và gửi' }).click()
    await expect(consentDialog).toBeHidden()

    const validCite = page.locator('aside.agent-panel button.cite:not(.bad)', { hasText: 'service.py:5–7' })
    const badCite = page.locator('aside.agent-panel button.cite.bad', { hasText: 'khong-ton-tai.py:1–2' })
    await expect(validCite).toBeVisible({ timeout: 60_000 })
    await expect(validCite).toBeEnabled()
    await expect(badCite).toBeVisible()
    await expect(badCite).toBeDisabled()

    // Bấm chip trích dẫn thật → mở đúng tệp service.py trong Monaco.
    await validCite.click()
    await expect(page.locator('.tabs .tab-name[title="service.py"]')).toHaveCount(1)
    const editor = page.locator('.monaco-editor >> visible=true').first()
    await expect(editor).toBeVisible()
    await expect(editor.locator('.view-lines')).toContainText('login_user')

    // 4. Luồng Sửa có duyệt + Từ chối (tệp nguyên vẹn) + Duyệt (tệp đổi) + Hoàn tác checkpoint (khôi phục nguyên bản).
    const originalService = readFileSync(join(projectDir, 'service.py'), 'utf8')
    const editModeBtn = page.locator('.agent-composer-foot .mode button', { hasText: 'Sửa' })
    await expect(editModeBtn).toBeEnabled()
    await editModeBtn.click()
    const editConfirm = page.getByRole('alertdialog')
    await expect(editConfirm).toBeVisible()
    await editConfirm.getByRole('button', { name: 'Chuyển sang Sửa' }).click()
    await expect(editModeBtn).toHaveAttribute('aria-pressed', 'true')

    // 4a. Thử Từ chối đề xuất sửa → tệp trên đĩa phải giữ nguyên vẹn.
    await expect(composer).toBeEnabled()
    await composer.fill('E2E_EDIT_SERVICE')
    await composer.press('Enter')
    const approvalCard = page.locator('aside.agent-panel .approval')
    await expect(approvalCard).toBeVisible({ timeout: 60_000 })
    await expect(approvalCard).toContainText('service.py')
    await expect(approvalCard.locator('.approval-diff')).toBeVisible()
    await approvalCard.getByRole('button', { name: 'Từ chối' }).click()
    await expect(approvalCard).toBeHidden({ timeout: 30_000 })
    await expect(page.locator('aside.agent-panel .msgs .ai.error').last()).toBeVisible({ timeout: 30_000 })
    expect(readFileSync(join(projectDir, 'service.py'), 'utf8')).toBe(originalService)

    // 4b. Gửi lại và bấm Duyệt thay đổi → tệp được cập nhật đúng nội dung.
    await expect(composer).toBeEnabled()
    await composer.fill('E2E_EDIT_SERVICE')
    await composer.press('Enter')
    await expect(approvalCard).toBeVisible({ timeout: 60_000 })
    await approvalCard.getByRole('button', { name: 'Duyệt thay đổi' }).click()
    await expect(approvalCard).toBeHidden({ timeout: 30_000 })

    const rollbackBtn = page.locator('.agent-task-status button', { hasText: 'Hoàn tác' })
    await expect(rollbackBtn).toBeVisible({ timeout: 60_000 })
    expect(readFileSync(join(projectDir, 'service.py'), 'utf8')).toContain('# e2e-nex-approved')

    // 4c. Bấm Hoàn tác checkpoint → khôi phục nguyên bản tệp service.py.
    await rollbackBtn.click()
    const rollbackConfirm = page.getByRole('alertdialog')
    await expect(rollbackConfirm).toBeVisible()
    await rollbackConfirm.getByRole('button', { name: 'Hoàn tác' }).click()
    await expect(page.locator('.agent-workbench-status .agent-notice')).toContainText('Đã khôi phục 1 tệp', { timeout: 30_000 })
    expect(readFileSync(join(projectDir, 'service.py'), 'utf8')).toBe(originalService)

    await expect(page.locator('.error-boundary')).toHaveCount(0)
  } finally {
    await session.close()
    await llm.close()
  }
})
