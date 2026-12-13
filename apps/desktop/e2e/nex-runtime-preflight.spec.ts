import { expect, test } from '@playwright/test'
import { coldStartNexRuntime } from './nex-fixture'

/**
 * Cô lập nguyên nhân "Tiến trình Nex thoát trước khi sẵn sàng" (run v1.0.0 49053611974, cả macOS và Windows):
 * chạy trực tiếp runtime Nex ghim sha256 với HOME/XDG cô lập, không UI, không secret, không provider.
 * Đỏ ở đây = lỗi runtime/nền tảng (kèm exit code + loại lỗi, không stderr thô); xanh ở đây mà spec Nex UI đỏ = lỗi
 * cấu hình do app sinh ra (opencode.json/files) hoặc môi trường sidecar trong app.
 */
test('[E2E-NEX-COLDSTART] runtime Nex cold start cô lập trả "server listening"', { tag: '@critical' }, async () => {
  const { elapsedMs, version } = await coldStartNexRuntime()
  test.info().annotations.push({ type: 'nex-cold-start', description: `${version} ${elapsedMs}ms` })
  expect(elapsedMs).toBeLessThan(60_000)
})
