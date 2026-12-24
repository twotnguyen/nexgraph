// @vitest-environment jsdom
// P2-06 & G019: preload trang đồ thị (`graph-page.ts`) khoá viền chữ tối vào `#tree-svg` và phơi
// `window.nexgraphPage.openNode` chỉ nhận allowlist `node_id` an toàn.
import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  send: vi.fn(),
  exposed: null as [string, { openNode: (id: string) => boolean }] | null
}))

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: { openNode: (id: string) => boolean }) => {
      h.exposed = [name, api]
    }
  },
  ipcRenderer: { on: vi.fn(), send: h.send },
  webFrame: { executeJavaScript: vi.fn(async () => 'ok') }
}))

import { PAGE_NODE_CHANNEL, THEME_CSS, openDiagramNode } from '../src/preload/graph-page'
import { PINNED_NEX_INLINE_SCRIPT } from '../src/main/features/graph-pages/diagram-validate'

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

describe('G019: window.nexgraphPage.openNode & click SVG allowlist', () => {
  it('phơi nexgraphPage.openNode và chỉ gửi node_id hợp lệ, chặn traversal/URL/prototype', () => {
    expect(h.exposed?.[0]).toBe('nexgraphPage')
    expect(typeof h.exposed?.[1]?.openNode).toBe('function')
    h.send.mockClear()

    expect(openDiagramNode('../secret')).toBe(false)
    expect(openDiagramNode('https://evil.example')).toBe(false)
    expect(openDiagramNode('__proto__')).toBe(false)
    expect(openDiagramNode('constructor')).toBe(false)
    expect(openDiagramNode('')).toBe(false)
    expect(h.send).not.toHaveBeenCalled()

    expect(h.exposed?.[1].openNode('AuthService')).toBe(true)
    expect(h.send).toHaveBeenCalledWith(PAGE_NODE_CHANNEL, expect.objectContaining({
      id: 'AuthService',
      via: 'diagram-node-id'
    }))
  })

  it('PINNED_NEX_INLINE_SCRIPT gắn click [data-node-id] / nodeMap và chỉ gọi openNode với allowlist', async () => {
    document.body.innerHTML = `
      <main class="nx-diagram-card" data-node-ids='["AuthService","OrderApi"]'>
        <pre class="mermaid">
          <svg>
            <g class="node" id="flowchart-AuthService-0"><text>src/secret.ts</text></g>
            <g class="node" id="flowchart-UnlistedNode-1"><text>Unlisted</text></g>
          </svg>
        </pre>
      </main>
    `
    const openNode = vi.fn()
    ;(window as unknown as { nexgraphPage: { openNode: (id: string) => void } }).nexgraphPage = { openNode }
    ;(window as unknown as { mermaid: unknown }).mermaid = {
      initialize: vi.fn(),
      run: vi.fn(async () => {})
    }

    // Thực thi đúng script inline đã khoá SHA-256 CSP
    new Function(PINNED_NEX_INLINE_SCRIPT)()
    await Promise.resolve()

    const allowedNode = document.getElementById('flowchart-AuthService-0')
    const unlistedNode = document.getElementById('flowchart-UnlistedNode-1')
    expect(allowedNode?.getAttribute('data-node-id')).toBe('AuthService')
    expect(unlistedNode?.getAttribute('data-node-id')).toBeNull()

    allowedNode?.querySelector('text')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(openNode).toHaveBeenCalledTimes(1)
    expect(openNode).toHaveBeenCalledWith('AuthService')

    unlistedNode?.querySelector('text')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(openNode).toHaveBeenCalledTimes(1)
  })
})
