// @vitest-environment jsdom
// P2-06: preload trang đồ thị (`graph-page.ts`) khoá viền chữ tối vào `#tree-svg` (không làm lem
// nhãn cạnh SVG Mermaid) và đặt màu tương phản cao cho `.edgeLabel`/`.labelBkg` ở giao diện tối.
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcRenderer: { on: vi.fn(), send: vi.fn() },
  webFrame: { executeJavaScript: vi.fn(async () => 'ok') }
}))

import { THEME_CSS } from '../src/preload/graph-page'

describe('preload graph-page THEME_CSS (P2-06)', () => {
  it('khoá quy tắc stroke 3px nền tối vào #tree-svg, không áp toàn cục lên text SVG Mermaid', () => {
    expect(THEME_CSS).not.toMatch(/html\.nx-dark\s+text\s*\{/)
    expect(THEME_CSS).not.toMatch(/html\.nx-dark\s+\.node\s+text/)
    expect(THEME_CSS).toContain('html.nx-dark #tree-svg .node text, html.nx-dark #tree-svg text')
  })

  it('đặt nhãn cạnh Mermaid giao diện tối chữ sáng #e5e7eb không viền đen trên nền #1e293b', () => {
    expect(THEME_CSS).toMatch(/html\.nx-dark\s+\.mermaid\s+svg\s+\.edgeLabel\s+rect[\s\S]*fill:#1e293b\s*!important/)
    expect(THEME_CSS).toMatch(/html\.nx-dark\s+\.mermaid\s+svg\s+\.edgeLabel\s+text[\s\S]*fill:#e5e7eb\s*!important[\s\S]*stroke:none\s*!important/)
    expect(THEME_CSS).toMatch(/html\.nx-dark\s+\.mermaid\s+svg\s+\.edgeLabel\s+\.labelBkg[\s\S]*background-color:#1e293b\s*!important[\s\S]*color:#e5e7eb\s*!important/)
  })
})
