import { expect, test } from '@playwright/test'
import { openAndIndexProject } from './helpers'
import { activeNexPidFiles, expectVisibleOrFailFast, openAgentComposer, snapshotAgentAlerts, withNexApp } from './nex-fixture'

/**
 * Kịch bản độc lập: lazy-start Trợ lý AI Nex (không sidecar rỗng, không khóa ô nhập / nháy "Chưa chọn model")
 * và kiểm chứng chip trích dẫn thật (nhảy dòng Monaco) và giả (`.cite.bad`). Mock provider loopback, không secret.
 */
test('[E2E-NEX-CITE] Nex lazy-start, Hỏi và kiểm chứng chip trích dẫn thật/giả', { tag: '@critical' }, async () => {
  await withNexApp('ng-e2e-nex-cite', async ({ session }) => {
    await openAndIndexProject(session)
    const { page, userDataDir } = session

    // Lazy-start: trước khi chạm panel chat, chưa có tiến trình sidecar `opencode` nào chạy rỗng.
    expect(activeNexPidFiles(userDataDir)).toEqual([])
    const composer = await openAgentComposer(page)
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
    await expect(page.locator('aside.agent-panel .agent-composer-actions .agent-model, aside.agent-panel .agent-composer-actions .agent-model-select')).toContainText('e2e-model', { timeout: 30_000 })

    // Từ PR #201, chat gửi ngay không qua hộp thoại consent (auto-grant ở main).
    const baseline = await snapshotAgentAlerts(page)
    await composer.press('Enter')
    await expect(page.getByRole('dialog', { name: 'Gửi dữ liệu tới nhà cung cấp AI' })).toBeHidden()

    const validCite = page.locator('aside.agent-panel .chat-text button.cite:not(.bad)', { hasText: 'service.py:5–7' })
    const badCite = page.locator('aside.agent-panel .chat-text button.cite.bad', { hasText: 'khong-ton-tai.py:1–2' })
    await expectVisibleOrFailFast(session, validCite, 'chip trích dẫn thật service.py:5–7', { baseline })
    await expect(validCite).toBeVisible()
    await expect(validCite).toBeEnabled()
    await expect(badCite).toBeVisible()
    await expect(badCite).toBeDisabled()

    // Bấm chip trích dẫn thật → mở đúng tệp service.py trong Monaco.
    await validCite.click()
    await expect(page.locator('.tabs .tab-name[title="service.py"]')).toHaveCount(1)
    const editor = page.locator('.monaco-editor >> visible=true').first()
    await expect(editor).toBeVisible()
    await expect(editor.locator('.view-lines')).toContainText('login_user')
    await expect(page.locator('.error-boundary')).toHaveCount(0)
  })
})
