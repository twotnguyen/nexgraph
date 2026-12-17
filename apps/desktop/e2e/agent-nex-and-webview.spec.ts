import { expect, test } from '@playwright/test'
import { launchApp, openAndIndexProject } from './helpers'

/**
 * Kịch bản độc lập (@critical, chặn release): render thật bên trong `<webview>` (`nxpage://`) và chặn
 * mạng ngoài 100% (ràng buộc bảo mật: trang `nxpage://` không gọi CDN ngoài). Phần Trợ lý AI Nex đã tách sang
 * `agent-nex-citations.spec.ts`, `agent-nex-edit-approval.spec.ts` và `nex-runtime-preflight.spec.ts` (@critical).
 * Tên tệp giữ nguyên để không mất lịch sử; nên `git mv` sang `webview-nxpage.spec.ts` khi tiện.
 */
test('[E2E-WEBVIEW] render thật trong <webview> nxpage:// và chặn mạng ngoài', { tag: '@critical' }, async () => {
  const session = await launchApp({ projectName: 'ng-e2e-webview' })
  try {
    await openAndIndexProject(session)
    const { app, page } = session
    const tabs = page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })

    await tabs.getByRole('tab', { name: 'Sơ đồ', exact: true }).click()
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
    await expect(page.locator('.error-boundary')).toHaveCount(0)
  } finally {
    await session.close()
  }
})
