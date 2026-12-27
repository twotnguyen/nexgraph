import { expect, test } from '@playwright/test'
import type { NexGraphApi } from '@nexgraph/contracts/api'
import { launchApp, openAndIndexProject } from './helpers'

/**
 * E2E M0: Công tắc mức chi tiết hiển thị đã gỡ hoàn toàn, thanh thẻ phẳng hỗ trợ ghim/ẩn/kéo thả qua menu `»`
 * và lưu bền cấu hình thẻ trong `app.db` qua reload/mở lại dự án.
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright yêu cầu destructuring ở tham số đầu.
test('[E2E-M0-VIEWSHELL-TABS] Gỡ công tắc mức chi tiết, quản lý thẻ ghim/ẩn/sắp xếp qua menu » và lưu bền qua reload', { tag: '@observation' }, async ({}) => {
  const session = await launchApp({ projectName: 'ng-e2e-m0-tabs' })
  try {
    await openAndIndexProject(session)
    const { page, projectName } = session
    const featureTabs = page.locator('.ws-feature-tabs')

    // 1. Công tắc mức chi tiết hiển thị đã biến mất hoàn toàn; chờ `Sơ đồ` (pages) nạp xong trước khi thao tác.
    await expect(page.getByRole('group', { name: 'Mức chi tiết hiển thị' })).toHaveCount(0)
    await expect(featureTabs.getByRole('tab', { name: 'Sơ đồ', exact: true })).toBeVisible({ timeout: 30_000 })

    // 2. Mở popover quản lý thẻ qua nút `»` (portal ra document.body, không bị cắt).
    const overflowBtn = page.getByRole('button', { name: 'Quản lý thẻ & thẻ ẩn' })
    await expect(overflowBtn).toBeVisible()
    await overflowBtn.click()
    const dialog = page.getByRole('dialog', { name: 'Quản lý thẻ' })
    await expect(dialog).toBeVisible()

    // 3. Ẩn thẻ Bản đồ -> biến mất khỏi thanh thẻ.
    await dialog.getByRole('button', { name: 'Ẩn Bản đồ' }).click()
    await expect(featureTabs.getByRole('tab', { name: 'Bản đồ', exact: true })).toHaveCount(0)

    // 4. Ghim thẻ Graph -> lên đầu thanh thẻ và có dấu hiệu đã ghim.
    await dialog.getByRole('button', { name: 'Ghim Graph' }).click()
    const firstTab = featureTabs.locator('[role="tab"]').first()
    await expect(firstTab).toHaveAttribute('data-tab-id', 'graph')
    await expect(firstTab).toHaveAttribute('data-pinned', 'true')

    // Đóng popover rồi kiểm tra kéo thả sắp xếp lại vị trí thẻ (Báo cáo trước Luồng).
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    const reportTab = featureTabs.getByRole('tab', { name: 'Báo cáo', exact: true })
    const flowsTab = featureTabs.getByRole('tab', { name: 'Luồng', exact: true })
    // Trên màn hình hẹp (vd 1024×768 của CI), cuộn dải thẻ trước để cả `Luồng` và `Báo cáo` đều nằm trong vùng nhìn thấy,
    // tránh `dragTo` tự cuộn ngược giữa `mousedown` và `dragstart` làm trượt mục tiêu kéo.
    await featureTabs.evaluate((list) => {
      const target = list.querySelector<HTMLElement>('[role="tab"][data-tab-id="flows"]')
      if (target) list.scrollLeft = Math.max(0, target.offsetLeft - 24)
    })
    await reportTab.dragTo(flowsTab)

    let orderBeforeReload: (string | null)[] = []
    await expect(async () => {
      orderBeforeReload = await featureTabs.locator('[role="tab"]').evaluateAll(
        (els) => els.map((el) => el.getAttribute('data-tab-id'))
      )
      expect(orderBeforeReload[0]).toBe('graph')
      expect(orderBeforeReload.indexOf('report')).toBeGreaterThan(-1)
      expect(orderBeforeReload.indexOf('flows')).toBeGreaterThan(-1)
      expect(orderBeforeReload.indexOf('report')).toBeLessThan(orderBeforeReload.indexOf('flows'))
      expect(orderBeforeReload).toContain('pages')
    }).toPass({ timeout: 10_000 })

    // Đợi vòng ghi IPC/HTTP `saveTabPrefs` lưu xong vào `app.db` trước khi reload.
    await expect.poll(
      async () => page.evaluate(async (name) => {
        const api = (window as unknown as { nexgraph: NexGraphApi }).nexgraph
        const projects = await api.project.list()
        const target = projects.find((item) => item.name === name)
        if (!target || !api.workspace) return false
        const res = await api.workspace.tabPrefs(target.project_id)
        const graphItem = res.items.find((item) => item.id === 'graph')
        const mapItem = res.items.find((item) => item.id === 'map')
        const reportIdx = res.items.findIndex((item) => item.id === 'report')
        const flowsIdx = res.items.findIndex((item) => item.id === 'flows')
        return Boolean(
          graphItem?.pinned === true &&
          mapItem?.hidden === true &&
          reportIdx >= 0 &&
          flowsIdx >= 0 &&
          reportIdx < flowsIdx
        )
      }, projectName),
      { timeout: 15_000, intervals: [200] }
    ).toBe(true)

    // 5. Reload và mở lại dự án -> cấu hình ghim/ẩn/thứ tự vẫn được giữ từ app.db.
    await page.reload()
    const recent = page.locator('.recent-open', { hasText: projectName })
    await expect(recent).toBeVisible()
    await recent.click()
    await expect(page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })).toBeVisible({ timeout: 30_000 })
    // `Sơ đồ` (pages) hiện lên ngay khi `graphPages:status` trả về sau khi mở lại dự án.
    await expect(featureTabs.getByRole('tab', { name: 'Sơ đồ', exact: true })).toBeVisible({ timeout: 30_000 })

    await expect(async () => {
      const orderAfterReload = await featureTabs.locator('[role="tab"]').evaluateAll(
        (els) => els.map((el) => el.getAttribute('data-tab-id'))
      )
      expect(orderAfterReload).toEqual(orderBeforeReload)
    }).toPass({ timeout: 15_000 })
    await expect(featureTabs.getByRole('tab', { name: 'Bản đồ', exact: true })).toHaveCount(0)
    await expect(featureTabs.locator('[role="tab"]').first()).toHaveAttribute('data-pinned', 'true')

    // 6. Đặt lại mặc định qua menu `»` khôi phục thẻ Bản đồ.
    await page.getByRole('button', { name: 'Quản lý thẻ & thẻ ẩn' }).click()
    await page.getByRole('dialog', { name: 'Quản lý thẻ' }).getByRole('button', { name: 'Đặt lại mặc định' }).click()
    await expect(featureTabs.getByRole('tab', { name: 'Bản đồ', exact: true })).toBeVisible()
  } finally {
    await session.close()
  }
})
