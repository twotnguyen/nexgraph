import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openAndIndexProject } from './helpers'
import { expectVisibleOrFailFast, openAgentComposer, snapshotAgentAlerts, withNexApp } from './nex-fixture'

/**
 * Kịch bản độc lập: luồng Sửa có duyệt — Từ chối (tệp nguyên vẹn), Duyệt (tệp cập nhật), Hoàn tác checkpoint
 * (khôi phục nguyên bản). Không phụ thuộc kịch bản trích dẫn; mock provider loopback, không secret.
 * Fail-fast chỉ áp dụng cho lỗi khởi động Nex MỚI (alert "Đã từ chối thao tác" của bước a là kỳ vọng, không tính).
 */
test('[E2E-NEX-EDIT] Nex Sửa: duyệt, từ chối và hoàn tác checkpoint', { tag: '@critical' }, async () => {
  await withNexApp('ng-e2e-nex-edit', async ({ session }) => {
    await openAndIndexProject(session)
    const { page, projectDir } = session
    const composer = await openAgentComposer(page)
    // Kích hoạt lazy-start nạp cấu hình (đúng như kịch bản trích dẫn): chỉ bấm vào ô chat mới hiện nhãn model thật.
    await composer.click()
    await expect(composer).toBeEnabled()
    await expect(page.locator('aside.agent-panel')).not.toContainText('Chưa chọn model')
    await expect(page.locator('aside.agent-panel .agent-composer-actions .agent-model, aside.agent-panel .agent-composer-actions .agent-model-select')).toContainText('e2e-model', { timeout: 30_000 })

    const originalService = readFileSync(join(projectDir, 'service.py'), 'utf8')
    const editModeBtn = page.locator('.agent-composer-foot .mode button', { hasText: 'Sửa' })
    await expect(editModeBtn).toBeEnabled()
    await editModeBtn.click()
    const editConfirm = page.getByRole('alertdialog')
    await expect(editConfirm).toBeVisible()
    await editConfirm.getByRole('button', { name: 'Chuyển sang Sửa' }).click()
    await expect(editModeBtn).toHaveAttribute('aria-pressed', 'true')

    // a. Từ chối đề xuất sửa → tệp trên đĩa phải giữ nguyên vẹn.
    await expect(composer).toBeEnabled()
    await composer.fill('E2E_EDIT_SERVICE')
    const baselineFirst = await snapshotAgentAlerts(page)
    await composer.press('Enter')
    const approvalCard = page.locator('aside.agent-panel .approval[data-approval-state="pending"]')
    await expectVisibleOrFailFast(session, approvalCard, 'thẻ duyệt thay đổi service.py', { baseline: baselineFirst })
    await expect(approvalCard).toContainText('service.py')
    await expect(approvalCard.locator('.approval-diff')).toBeVisible()
    await approvalCard.getByRole('button', { name: 'Từ chối' }).click()
    await expect(approvalCard).toBeHidden({ timeout: 30_000 })
    await expect(page.locator('aside.agent-panel .approval[data-approval-state="rejected"]')).toContainText('Đã từ chối', { timeout: 30_000 })
    await expect(page.locator('aside.agent-panel .msgs .ai.error').last()).toBeVisible({ timeout: 30_000 })
    expect(readFileSync(join(projectDir, 'service.py'), 'utf8')).toBe(originalService)

    // b. Gửi lại và bấm Duyệt thay đổi → tệp được cập nhật đúng nội dung.
    await expect(composer).toBeEnabled()
    await composer.fill('E2E_EDIT_SERVICE')
    // Chụp alert (kể cả "Đã từ chối thao tác" còn sót từ bước a) TRƯỚC khi gửi: chỉ lỗi khởi động mới mới fail-fast.
    const baselineSecond = await snapshotAgentAlerts(page)
    await composer.press('Enter')
    await expectVisibleOrFailFast(session, approvalCard, 'thẻ duyệt thay đổi service.py (lần 2)', { baseline: baselineSecond })
    await approvalCard.getByRole('button', { name: 'Duyệt thay đổi' }).click()
    await expect(approvalCard).toBeHidden({ timeout: 30_000 })

    const rollbackBtn = page.locator('.agent-task-status button', { hasText: 'Hoàn tác' })
    await expect(rollbackBtn).toBeVisible({ timeout: 60_000 })
    expect(readFileSync(join(projectDir, 'service.py'), 'utf8')).toContain('# e2e-nex-approved')

    // c. Hoàn tác checkpoint (xem trước theo hunk G039) → khôi phục nguyên bản tệp service.py.
    await rollbackBtn.click()
    const rollbackPreview = page.getByRole('region', { name: 'Xem trước hoàn tác theo hunk' })
    await expect(rollbackPreview).toBeVisible({ timeout: 30_000 })
    await rollbackPreview.getByRole('button', { name: 'Hoàn tác các hunk đã chọn' }).click()
    await expect(page.locator('.agent-workbench-status .agent-notice')).toContainText('Đã hoàn tác 1 hunk', { timeout: 30_000 })
    expect(readFileSync(join(projectDir, 'service.py'), 'utf8')).toBe(originalService)

    await expect(page.locator('.error-boundary')).toHaveCount(0)
  })
})
