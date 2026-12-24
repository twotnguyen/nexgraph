// @vitest-environment jsdom
import { createElement, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MERMAID_RENDER_LIMITS,
  MERMAID_SECURITY_LEVEL,
  buildMermaidConfig,
  isLocalMermaidScriptUrl,
  loadMermaid,
  mermaidScriptUrls,
  resetMermaidLoaderForTest,
  type MermaidApi
} from './mermaidLoader'
import {
  MermaidBlock,
  formatMermaidError,
  resolveMermaidClickNodeId,
  validateLayoutCache
} from './MermaidBlock'

afterEach(() => {
  cleanup()
  resetMermaidLoaderForTest()
  delete (globalThis as unknown as { mermaid?: MermaidApi }).mermaid
  for (const script of document.head.querySelectorAll('script')) script.remove()
  for (const scratch of document.body.querySelectorAll('.md-mermaid-scratch')) scratch.remove()
})

describe('mermaidLoader', () => {
  it('chọn đúng đường dẫn mermaid-11.min.js cho dev, build chưa đóng gói và app.asar', () => {
    expect(mermaidScriptUrls({ protocol: 'http:', pathname: '/' })).toEqual(['/_graph-pages/mermaid-11.min.js'])
    expect(mermaidScriptUrls({ protocol: 'file:', pathname: '/repo/apps/desktop/out/renderer/index.html' })).toEqual([
      '../../resources/graph-pages/mermaid-11.min.js',
      '../../../graph-pages/mermaid-11.min.js'
    ])
    expect(
      mermaidScriptUrls({ protocol: 'file:', pathname: '/App/Contents/Resources/app.asar/out/renderer/index.html' })
    ).toEqual(['../../../graph-pages/mermaid-11.min.js', '../../resources/graph-pages/mermaid-11.min.js'])
  })

  it('nạp mermaid từ thẻ script cục bộ, giữ invariant bảo mật Wave 1 và chặn tài nguyên ngoài', async () => {
    expect(isLocalMermaidScriptUrl('/_graph-pages/mermaid-11.min.js')).toBe(true)
    expect(isLocalMermaidScriptUrl('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js')).toBe(false)
    expect(isLocalMermaidScriptUrl('//evil.example/mermaid-11.min.js')).toBe(false)

    expect(buildMermaidConfig('dark')).toEqual({
      startOnLoad: false,
      securityLevel: MERMAID_SECURITY_LEVEL,
      suppressErrorRendering: true,
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      maxEdges: MERMAID_RENDER_LIMITS.maxEdges,
      maxTextSize: MERMAID_RENDER_LIMITS.maxSourceLength,
      deterministicIds: false,
      deterministic: false,
      theme: 'dark'
    })

    const fakeApi: MermaidApi = { initialize: vi.fn(), render: vi.fn(async () => ({ svg: '<svg/>' })) }
    const promise = loadMermaid()
    const script = document.head.querySelector('script')
    expect(script).not.toBeNull()
    expect(script?.getAttribute('src')).toBe('/_graph-pages/mermaid-11.min.js')
    ;(globalThis as unknown as { mermaid?: MermaidApi }).mermaid = fakeApi
    script?.dispatchEvent(new Event('load'))
    await expect(promise).resolves.toBe(fakeApi)
    await expect(loadMermaid()).resolves.toBe(fakeApi)
  })
})

describe('MermaidBlock (G019 · I01)', () => {
  it('test_diagram_invalid_keeps_source: lỗi cú pháp giữ nguồn thô để sửa, hiện 1 dòng line:col rồi vẽ lại bản đúng', async () => {
    const fakeApi: MermaidApi = {
      initialize: vi.fn(),
      render: vi.fn(async (_id: string, text: string) => {
        if (text.includes('A--')) {
          throw new Error('<b>Parse error</b> on line 2, column 4\nExpecting arrow')
        }
        return { svg: '<svg data-testid="valid-svg"><g data-node-id="A">A</g></svg>' }
      })
    }
    ;(globalThis as unknown as { mermaid?: MermaidApi }).mermaid = fakeApi

    function EditorHarness() {
      const [code, setCode] = useState('flowchart TD\n  A--')
      return createElement(MermaidBlock, { code, editable: true, onChange: setCode, allowLightbox: true })
    }

    render(createElement(EditorHarness))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('2:4')
    expect(alert.textContent).not.toContain('\n')
    expect(alert.textContent).not.toContain('<b>')

    const editor = screen.getByLabelText('Mã nguồn sơ đồ Mermaid') as HTMLTextAreaElement
    expect(editor.value).toBe('flowchart TD\n  A--')

    fireEvent.change(editor, { target: { value: 'flowchart TD\n  A --> B' } })
    await waitFor(() => expect(screen.getByTestId('valid-svg')).toBeInTheDocument())
  })

  it('hủy thế hệ render đến muộn: bản cũ xong sau bản mới không được ghi đè bản hiện tại', async () => {
    let resolveFirst!: (val: { svg: string }) => void
    let resolveSecond!: (val: { svg: string }) => void
    let call = 0
    const fakeApi: MermaidApi = {
      initialize: vi.fn(),
      render: vi.fn(() => {
        call++
        if (call === 1) return new Promise<{ svg: string }>((r) => { resolveFirst = r })
        return new Promise<{ svg: string }>((r) => { resolveSecond = r })
      })
    }
    ;(globalThis as unknown as { mermaid?: MermaidApi }).mermaid = fakeApi

    const { rerender, container } = render(createElement(MermaidBlock, { code: 'flowchart TD\n  A --> B' }))
    await waitFor(() => expect(fakeApi.render).toHaveBeenCalledTimes(1))

    rerender(createElement(MermaidBlock, { code: 'flowchart TD\n  C --> D' }))
    await waitFor(() => expect(fakeApi.render).toHaveBeenCalledTimes(2))

    await act(async () => {
      resolveSecond({ svg: '<svg data-ver="2"></svg>' })
    })
    await waitFor(() => expect(container.querySelector('svg')?.getAttribute('data-ver')).toBe('2'))

    await act(async () => {
      resolveFirst({ svg: '<svg data-ver="1"></svg>' })
    })
    expect(container.querySelector('svg')?.getAttribute('data-ver')).toBe('2')
  })

  it('chặn sơ đồ vượt maxEdges/maxSourceLength hoặc chứa tài nguyên ngoài trước khi render', async () => {
    const fakeApi: MermaidApi = { initialize: vi.fn(), render: vi.fn(async () => ({ svg: '<svg/>' })) }
    ;(globalThis as unknown as { mermaid?: MermaidApi }).mermaid = fakeApi

    const external = render(createElement(MermaidBlock, { code: 'flowchart TD\n  A["https://evil.example/x"] --> B' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('không được phép')
    expect(fakeApi.render).not.toHaveBeenCalled()
    external.unmount()

    const tooManyEdges = `flowchart TD\n${Array.from({ length: MERMAID_RENDER_LIMITS.maxEdges + 1 }, (_, i) => `  A${i} --> B${i}`).join('\n')}`
    render(createElement(MermaidBlock, { code: tooManyEdges }))
    expect(await screen.findByRole('alert')).toHaveTextContent('500')
    expect(fakeApi.render).not.toHaveBeenCalled()
  })

  it('chỉ mở phần tử khớp allowlist node_id, không dùng nhãn làm đường dẫn; Escape đóng lightbox và trả focus', async () => {
    const fakeApi: MermaidApi = {
      initialize: vi.fn(),
      render: vi.fn(async () => ({
        svg: [
          '<svg>',
          '<g data-node-id="node_a"><text>src/a.ts</text></g>',
          '<g class="node" id="mermaid-1798083773885-flowchart-node_ts-0"><text>Node TS</text></g>',
          '<g class="node" id="mermaid-1798083773885-flowchart-unlisted_c-1"><text>Node Secret</text></g>',
          '<g data-node-id="unlisted_b"><text>src/secret.ts</text></g>',
          '</svg>'
        ].join('')
      }))
    }
    ;(globalThis as unknown as { mermaid?: MermaidApi }).mermaid = fakeApi

    const onNodeSelect = vi.fn()
    render(
      createElement(MermaidBlock, {
        code: 'flowchart TD\n  node_a --> node_ts --> unlisted_b',
        allowedNodeIds: ['node_a', 'node_ts'],
        onNodeSelect,
        allowLightbox: true
      })
    )

    await waitFor(() => expect(screen.getByText('src/a.ts')).toBeInTheDocument())
    fireEvent.click(screen.getByText('src/a.ts'))
    expect(onNodeSelect).toHaveBeenCalledWith('node_a')

    onNodeSelect.mockClear()
    fireEvent.click(screen.getByText('Node TS'))
    expect(onNodeSelect).toHaveBeenCalledWith('node_ts')

    onNodeSelect.mockClear()
    fireEvent.click(screen.getByText('Node Secret'))
    expect(onNodeSelect).not.toHaveBeenCalled()

    onNodeSelect.mockClear()
    fireEvent.click(screen.getByText('src/secret.ts'))
    expect(onNodeSelect).not.toHaveBeenCalled()

    const zoomBtn = screen.getByRole('button', { name: 'Phóng to sơ đồ' })
    zoomBtn.focus()
    fireEvent.click(zoomBtn)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(zoomBtn)

    expect(formatMermaidError('line 3:8 error\nmore').shortMessage).not.toContain('\n')
    expect(resolveMermaidClickNodeId(null, new Set(['node_a']))).toBeNull()
    expect(validateLayoutCache({ width: 400, height: 300, nodes: [{ id: 'node_a', x: 0, y: 0, width: 80, height: 40 }] }, new Set(['node_a']))).not.toBeNull()
    expect(validateLayoutCache({ width: -10, height: 300, nodes: [] })).toBeNull()
    expect(validateLayoutCache({ width: 400, height: 300, nodes: [{ id: 'node_b', x: 0, y: 0, width: 80, height: 40 }] }, new Set(['node_a']))).toBeNull()
  })
})
