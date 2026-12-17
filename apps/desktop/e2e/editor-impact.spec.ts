import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_FIXTURE, launchApp, openAndIndexProject } from './helpers'

/**
 * E2E Editor, tab xem trước (GUI-01), giữ tab qua Tổng quan (GUI-06), Vùng ảnh hưởng
 * và Markdown Preview render Mermaid offline từ gói dùng chung.
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright yêu cầu destructuring ở tham số đầu.
test('[E2E-EDITOR-IMPACT] Editor: không nhân đôi tab Xem trước, đính kèm AI, lưu cập nhật Vùng ảnh hưởng, giữ tab và render Mermaid Markdown', { tag: '@critical' }, async ({}) => {
  const session = await launchApp({
    projectName: 'ng-e2e-editor',
    fixture: {
      ...DEFAULT_FIXTURE,
      'diagram.md': [
        '# Sơ đồ luồng',
        '',
        '```mermaid',
        'graph TD',
        '  Start[Bắt đầu] --> Done[Hoàn tất]',
        '```',
        ''
      ].join('\n')
    }
  })
  try {
    await openAndIndexProject(session)
    const { page, projectDir } = session

    // 1. Mở cây tệp (nếu đang đóng) và bấm 1 lần vào service.py → chỉ 1 thẻ xem trước, KHÔNG tạo thẻ "Xem trước …" trùng.
    if (!(await page.locator('.ws-tools-explorer').isVisible())) {
      await page.locator('.activity-bar button[aria-label="Duyệt tệp"]').click()
    }
    await expect(page.locator('.ws-tools-explorer')).toBeVisible()
    const serviceRow = page.locator('.ws-tools-explorer .tree-row[aria-label="service.py"]')
    const appRow = page.locator('.ws-tools-explorer .tree-row[aria-label="app.py"]')
    const repoRow = page.locator('.ws-tools-explorer .tree-row[aria-label="repo.py"]')
    await expect(serviceRow).toBeVisible()

    await serviceRow.click()
    await expect(page.locator('.tabs .tab-name[title="service.py"]')).toHaveCount(1)
    await expect(page.locator('.tabs .file-tab[data-preview="true"]')).toHaveCount(1)
    // Có 2 tablist `.tabs` (thẻ tính năng + thẻ tệp): chỉ kiểm thanh thẻ tệp đang mở, không dùng `.tabs` mơ hồ (strict mode).
    await expect(page.getByRole('tablist', { name: 'Các thẻ tệp đang mở' })).not.toContainText('Xem trước')

    // 2. Nút AI "Thêm tệp đang mở" phải bật ngay cả khi thẻ đang chọn là thẻ xem trước (GUI-01).
    const attachBtn = page.locator('button[aria-label="Thêm tệp đang mở"]')
    if (!(await attachBtn.isVisible())) {
      await page.locator('header.ws-head button[aria-label="Ẩn/hiện trợ lý AI"]').click()
    }
    await expect(attachBtn).toBeVisible({ timeout: 15_000 })
    await expect(attachBtn).toBeEnabled()

    // 3. Bấm 1 lần tệp khác thay thế đúng 1 khe xem trước; nháy đúp ghim thành thẻ thường.
    await appRow.click()
    await expect(page.locator('.tabs .tab-name[title="app.py"]')).toHaveCount(1)
    await expect(page.locator('.tabs .tab-name[title="service.py"]')).toHaveCount(0)
    await expect(page.locator('.tabs .file-tab[data-preview="true"]')).toHaveCount(1)

    await serviceRow.dblclick()
    const serviceTab = page.locator('.tabs .file-tab', { has: page.locator('.tab-name[title="service.py"]') })
    await expect(serviceTab).toHaveCount(1)
    await expect(serviceTab).not.toHaveAttribute('data-preview', 'true')

    // Mở thêm repo.py xem trước không đóng thẻ thường service.py.
    await repoRow.click()
    await expect(page.locator('.tabs .tab-name[title="service.py"]')).toHaveCount(1)
    await expect(page.locator('.tabs .tab-name[title="repo.py"]')).toHaveCount(1)

    // 4. Chuyển về service.py, sửa trong Monaco và lưu → kiểm đĩa và Vùng ảnh hưởng.
    await page.locator('.tabs .tab-name[title="service.py"]').click()
    const editor = page.locator('.monaco-editor >> visible=true').first()
    await expect(editor).toBeVisible()
    await expect(editor.locator('.view-lines')).toContainText('login_user')
    await editor.click()
    await page.keyboard.type('# e2e-impact-marker')
    await expect(page.getByRole('status').filter({ hasText: 'Chưa lưu' })).toBeVisible()
    await page.keyboard.press('ControlOrMeta+s')
    await expect(page.getByRole('status').filter({ hasText: 'Đã lưu' })).toBeVisible({ timeout: 30_000 })
    expect(readFileSync(join(projectDir, 'service.py'), 'utf8')).toContain('e2e-impact-marker')

    await page.locator('.activity-bar button[aria-label="Vùng ảnh hưởng"]').click()
    const changes = page.locator('.ws-tools-changes')
    await expect(changes).toBeVisible()
    await changes.getByRole('button', { name: 'Làm mới' }).click()
    await expect(changes.getByRole('region', { name: 'Đã thay đổi' })).toContainText('service.py', { timeout: 60_000 })
    await expect(changes.getByRole('region', { name: 'Vùng ảnh hưởng' })).toContainText('main', { timeout: 60_000 })

    // 5. Quay về Tổng quan rồi mở lại Không gian làm việc: thẻ service.py vẫn được giữ (GUI-06).
    await page.locator('button.ws-back').click()
    await expect(page.getByRole('heading', { name: 'Tình trạng đồ thị' })).toBeVisible()
    await page.locator('.view-cards button.card').filter({ has: page.locator('b', { hasText: /^Kiến trúc$/ }) }).click()
    await expect(page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })).toBeVisible()
    await expect(page.locator('.tabs .tab-name[title="service.py"]')).toHaveCount(1)

    // 6. Mở diagram.md trong Markdown Preview: khối ```mermaid phải dựng thành SVG offline (không lỗi CSP/loader).
    if (!(await page.locator('.ws-tools-explorer').isVisible())) {
      await page.locator('.activity-bar button[aria-label="Duyệt tệp"]').click()
    }
    const diagramRow = page.locator('.ws-tools-explorer .tree-row[aria-label="diagram.md"]')
    await expect(diagramRow).toBeVisible()
    await diagramRow.click()
    const mdPreview = page.locator('.markdown-preview >> visible=true').first()
    await expect(mdPreview).toBeVisible()
    await expect(mdPreview.locator('.md-mermaid svg')).toBeVisible({ timeout: 30_000 })
    await expect(mdPreview.locator('.md-mermaid-error')).toHaveCount(0)
  } finally {
    await session.close()
  }
})
