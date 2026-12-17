import { expect, test } from '@playwright/test'
import { launchApp, openAndIndexProject } from './helpers'

/**
 * E2E các góc nhìn đồ thị (Kiến trúc, Graph, Sơ đồ nxpage://, Luồng, Bản đồ WebGL, Báo cáo)
 * và Tìm trong đồ thị kèm ký tự đặc biệt `"` / `*`.
 */
// biome-ignore lint/correctness/noEmptyPattern: Playwright yêu cầu destructuring ở tham số đầu.
test('[E2E-VIEWS-SEARCH] Các thẻ xem đồ thị (Kiến trúc, Graph, Sơ đồ, Luồng, Bản đồ, Báo cáo) và tìm kiếm ký tự đặc biệt', { tag: '@observation' }, async ({}) => {
  const session = await launchApp({ projectName: 'ng-e2e-views' })
  try {
    await openAndIndexProject(session)
    const { page } = session
    const tabs = page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })

    // 1. Sơ đồ (`nxpage://`): không chứa "Chọn qua showInfo" (GUI-08), có ghi chú phạm vi nút (GUI-07).
    await tabs.getByRole('tab', { name: 'Sơ đồ', exact: true }).click()
    await expect(tabs.getByRole('tab', { name: 'Sơ đồ', exact: true })).toHaveAttribute('aria-selected', 'true')
    const webview = page.locator('webview.graph-pages-frame')
    await expect(webview).toBeVisible()
    await expect(webview).toHaveAttribute('src', /^nxpage:\/\//)
    await expect(page.locator('.graph-pages-scope-note')).toBeVisible()
    await expect(page.locator('body')).not.toContainText('Chọn qua showInfo')

    // Chuyển sang trang con Luồng gọi nếu được sinh cho fixture.
    const callflowBtn = page.locator('.graph-pages-modes button[role="tab"]', { hasText: 'Luồng gọi' })
    if ((await callflowBtn.count()) > 0) {
      await callflowBtn.click()
      await expect(callflowBtn).toHaveAttribute('aria-selected', 'true')
      await expect(page.locator('webview.graph-pages-frame')).toHaveAttribute('src', /^nxpage:\/\//)
    }

    // 2. Kiến trúc: canvas vẽ node + nhãn tiếng Việt cho bộ điều khiển sơ đồ (GUI-08).
    await tabs.getByRole('tab', { name: 'Kiến trúc', exact: true }).click()
    const archNodes = page.locator('.arch-canvas .react-flow__node')
    await expect(archNodes.first()).toBeVisible()
    await expect(page.locator('.arch-canvas .react-flow__controls')).toHaveAttribute('aria-label', 'Điều khiển sơ đồ')

    // 3. Graph: vẽ node, bấm node mở Inspector không lỗi (GUI-03), nhãn loại tiếng Việt (GUI-08).
    await tabs.getByRole('tab', { name: 'Graph', exact: true }).click()
    const graphNodes = page.locator('.graph-canvas .react-flow__node')
    await expect(graphNodes.first()).toBeVisible()
    await expect(page.locator('.graph-canvas .react-flow__controls')).toHaveAttribute('aria-label', 'Điều khiển sơ đồ')
    await graphNodes.first().click()
    const inspector = page.locator('aside.inspector:not(.is-empty)')
    await expect(inspector).toBeVisible()
    await expect(inspector.locator('.inspector-kind-pill')).not.toHaveText(/^(function|file|method|class)$/i)

    // 4. Luồng: danh sách luồng từ main().
    await tabs.getByRole('tab', { name: 'Luồng', exact: true }).click()
    await expect(page.locator('.flows-view')).toBeVisible()
    const flowCard = page.locator('.flow-card').first()
    await expect(flowCard).toBeVisible({ timeout: 60_000 })
    await expect(flowCard.locator('.flow-card-title')).toContainText('main')

    // 5. Bản đồ WebGL: điều khiển camera nổi (+ / − / Vừa màn hình) khi WebGL sẵn sàng (GUI-02).
    await tabs.getByRole('tab', { name: 'Bản đồ', exact: true }).click()
    await expect(page.locator('.map-view')).toBeVisible()
    const mapControls = page.locator('.map-controls')
    const mapFallback = page.locator('.map-view .canvas-state[data-state="error"]')
    await expect(mapControls.or(mapFallback)).toBeVisible({ timeout: 30_000 })
    if (await mapControls.isVisible()) {
      await expect(mapControls.getByRole('button', { name: 'Phóng to' })).toBeVisible()
      await expect(mapControls.getByRole('button', { name: 'Thu nhỏ' })).toBeVisible()
      await expect(mapControls.getByRole('button', { name: 'Vừa màn hình' })).toBeVisible()
      await mapControls.getByRole('button', { name: 'Phóng to' }).click()
      await mapControls.getByRole('button', { name: 'Vừa màn hình' }).click()
    }

    // 6. Báo cáo: có ghi chú phạm vi nút và không lộ dấu backtick thô (GUI-07).
    await tabs.getByRole('tab', { name: 'Báo cáo', exact: true }).click()
    await expect(page.locator('.report-view')).toBeVisible()
    await expect(page.locator('.report-scope-note')).toBeVisible()
    const reportText = await page.locator('.report-view').innerText()
    expect(reportText).not.toContain('`')

    // 7. Tìm trong đồ thị: tìm symbol bình thường + ký tự đặc biệt `"` và `*` không làm vỡ UI.
    await page.locator('.activity-bar button[aria-label="Tìm trong đồ thị"]').click()
    const searchInput = page.locator('input[aria-label="Tìm trong đồ thị"]')
    await expect(searchInput).toBeVisible()
    await searchInput.fill('login_user')
    const firstHit = page.locator('.ws-tools-search .search-results li button').first()
    await expect(firstHit).toBeVisible({ timeout: 60_000 })
    await expect(firstHit).toContainText('login_user')
    await expect(firstHit).toContainText('Hàm')

    for (const special of ['"', '*', '"login*']) {
      await searchInput.fill(special)
      await page.waitForTimeout(300)
      await expect(searchInput).toBeVisible()
      await expect(page.locator('.error-boundary')).toHaveCount(0)
    }

    // Khôi phục tìm kiếm bình thường ngay sau truy vấn ký tự đặc biệt.
    await searchInput.fill('find_user')
    await expect(page.locator('.ws-tools-search .search-results li button').first()).toContainText('find_user', {
      timeout: 60_000
    })
  } finally {
    await session.close()
  }
})
