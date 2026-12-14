import { expect, test } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, openAndIndexProject } from './helpers'

/**
 * E2E bảng Git (thay đổi & diff), bảng Terminal (PTY thật) và bảng Gỡ lỗi (GUI-05 + GUI-08).
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright yêu cầu destructuring ở tham số đầu.
test('[E2E-GIT-TERMINAL] Git panel hiện tệp thay đổi, Terminal mở phiên PTY và Debug ATTACH giữ độ rộng tối thiểu', { tag: '@observation' }, async ({}) => {
  const session = await launchApp({ projectName: 'ng-e2e-git-term', initGit: true })
  try {
    // Tạo thay đổi chưa stage trong kho git trước khi lập chỉ mục.
    writeFileSync(
      join(session.projectDir, 'service.py'),
      [
        '"""Nghiệp vụ đăng nhập (đã sửa E2E)."""',
        'from repo import find_user',
        '',
        '',
        'def login_user(body):',
        '    user = find_user(body)',
        '    return user',
        ''
      ].join('\n')
    )

    await openAndIndexProject(session)
    const { page } = session

    // 1. Bảng Git: hiện service.py trong Tệp thay đổi và mở được diff.
    await page.locator('.activity-bar button[aria-label="Git"]').click()
    const gitPanel = page.locator('.git-panel')
    await expect(gitPanel).toBeVisible()
    const changedFileBtn = gitPanel.locator('button.git-file', { hasText: 'service.py' })
    await expect(changedFileBtn).toBeVisible({ timeout: 30_000 })
    await changedFileBtn.click()
    await expect(page.locator('.monaco-diff-editor, .diff-view').first()).toBeVisible({ timeout: 30_000 })

    // 2. Terminal: mở bằng phím tắt `Control+\`` (terminal.toggle), xác nhận tab và vùng xterm hiển thị.
    await page.keyboard.press('Control+Backquote')
    const terminalPanel = page.locator('section.terminal-panel[aria-label="Terminal"]')
    await expect(terminalPanel).toBeVisible({ timeout: 30_000 })
    await expect(terminalPanel.locator('.terminal-tab').first()).toBeVisible()
    await expect(terminalPanel.locator('.xterm').first()).toBeVisible({ timeout: 30_000 })
    await terminalPanel.locator('button[aria-label="Ẩn terminal"]').click()
    await expect(terminalPanel).toBeHidden()

    // 3. Bảng Gỡ lỗi: nhãn tiếng Việt (GUI-08) và ô Địa chỉ rộng >= 80px không bị bóp (GUI-05).
    await page.locator('.activity-bar button[aria-label="Gỡ lỗi"]').click()
    const debugPanel = page.locator('.debug-panel')
    await expect(debugPanel).toBeVisible()
    await expect(debugPanel).toContainText('Gắn vào tiến trình')
    await expect(debugPanel).toContainText('Mô-đun')
    await expect(debugPanel).toContainText('Bảng điều khiển gỡ lỗi')
    await expect(debugPanel).not.toContainText('DEBUG CONSOLE')

    const hostInput = debugPanel.locator('input[aria-label="Địa chỉ"]')
    await expect(hostInput).toBeVisible()
    const box = await hostInput.boundingBox()
    expect(box).not.toBeNull()
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(80)
  } finally {
    await session.close()
  }
})
