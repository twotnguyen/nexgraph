import { expect, test } from '@playwright/test'
import { launchApp } from './helpers'

/**
 * E2E Chủ đề màu (GUI-08 không lặp Tối Tối / Sáng Sáng), Cài đặt các trang, và Giấy phép Markdown (GUI-07).
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright yêu cầu destructuring ở tham số đầu.
test('[E2E-SETTINGS] Chủ đề màu không lặp nhãn, Cài đặt các mục và Giấy phép mã nguồn mở dựng Markdown chuẩn', { tag: '@observation' }, async ({}) => {
  const session = await launchApp({ projectName: 'ng-e2e-settings' })
  try {
    const { page } = session

    // 1. Mở bảng chọn chủ đề màu từ thanh tiêu đề: kiểm không lặp "Tối Tối" / "Sáng Sáng" (GUI-08).
    const themeToggle = page.locator('button.theme-toggle')
    await expect(themeToggle).toBeVisible()
    await themeToggle.click()
    const themePicker = page.locator('.theme-picker')
    await expect(themePicker).toBeVisible()

    const darkOption = themePicker.locator('[data-theme-id="dark"]')
    const lightOption = themePicker.locator('[data-theme-id="light"]')
    await expect(darkOption).toBeVisible()
    await expect(lightOption).toBeVisible()
    const darkText = (await darkOption.innerText()).replace(/\s+/g, ' ').trim()
    const lightText = (await lightOption.innerText()).replace(/\s+/g, ' ').trim()
    expect(darkText).toBe('NexGraph Tối')
    expect(lightText).toBe('NexGraph Sáng')
    expect(darkText).not.toMatch(/Tối\s*Tối/i)
    expect(lightText).not.toMatch(/Sáng\s*Sáng/i)

    // Chuyển sang NexGraph Sáng rồi quay lại NexGraph Tối.
    await lightOption.click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await expect(themeToggle).toContainText('NexGraph Sáng')

    await themeToggle.click()
    await expect(themePicker).toBeVisible()
    await themePicker.locator('[data-theme-id="dark"]').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(themeToggle).toContainText('NexGraph Tối')

    // 2. Mở Cài đặt từ màn chào mừng và duyệt các mục cài đặt.
    await page.locator('.welcome-row', { hasText: 'Cài đặt' }).click()
    const settingsNav = page.getByRole('navigation', { name: 'Mục cài đặt' })
    await expect(settingsNav).toBeVisible()

    for (const section of ['Giao diện', 'Phím tắt', 'Bảng', 'Tài khoản AI', 'Quyền riêng tư', 'Giới thiệu']) {
      await expect(settingsNav.getByRole('button', { name: section, exact: true })).toBeVisible()
    }
    await settingsNav.getByRole('button', { name: 'Phím tắt', exact: true }).click()
    await expect(page.locator('#settings-keymap')).toBeVisible()
    await settingsNav.getByRole('button', { name: 'Tài khoản AI', exact: true }).click()
    await expect(page.locator('#settings-ai')).toBeVisible()
    await settingsNav.getByRole('button', { name: 'Giới thiệu', exact: true }).click()
    await expect(page.locator('#settings-about')).toBeVisible()

    // 3. Mở màn Giấy phép mã nguồn mở: dựng HTML từ Markdown, không lộ `# ` / `**` / ``` (GUI-07).
    await page.getByRole('button', { name: 'Giấy phép mã nguồn mở' }).click()
    const licensesDoc = page.locator('.licenses-doc')
    await expect(licensesDoc).toBeVisible({ timeout: 30_000 })
    expect(await licensesDoc.locator('.license-markdown p, .license-markdown li').count()).toBeGreaterThan(0)
    expect(await licensesDoc.locator('.license-section h2').count()).toBeGreaterThan(0)
    expect(await licensesDoc.locator('.license-markdown strong').count()).toBeGreaterThan(0)
    await expect(licensesDoc.locator('.license-markdown strong').first()).toBeVisible()
    await expect(licensesDoc.locator('.license-markdown code').first()).toBeVisible()

    // Kiểm văn bản Markdown ngoài khối giấy phép nguyên văn (<pre>) không còn cú pháp thô (#, **bold**, ```).
    const proseRendered = await licensesDoc.evaluate((root) =>
      Array.from(root.querySelectorAll<HTMLElement>('.license-markdown > :not(pre)'))
        .map((el) => el.innerText)
        .join('\n')
    )
    expect(proseRendered.length).toBeGreaterThan(0)
    expect(proseRendered).not.toMatch(/^#{1,4}\s/m)
    expect(proseRendered).not.toMatch(/(?<!\*)\*\*[^\s*][^*\n]*[^\s*]\*\*(?!\*)/)
    expect(proseRendered).not.toContain('```')
    expect(await licensesDoc.innerText()).not.toContain('```')

    // Tìm kiếm trong giấy phép tạo thẻ <mark>.
    const licenseSearch = page.locator('input[aria-label="Tìm trong giấy phép"]')
    await licenseSearch.fill('MIT')
    await expect(licensesDoc.locator('mark').first()).toBeVisible()

    // Quay lại Cài đặt.
    await page.locator('button.licenses-back').click()
    await expect(settingsNav).toBeVisible()
  } finally {
    await session.close()
  }
})
