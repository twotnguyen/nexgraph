// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadMermaid, mermaidScriptUrls, resetMermaidLoaderForTest, type MermaidApi } from './mermaidLoader'

afterEach(() => {
  resetMermaidLoaderForTest()
  delete (globalThis as unknown as { mermaid?: MermaidApi }).mermaid
  for (const script of document.head.querySelectorAll('script')) script.remove()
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

  it('nạp mermaid từ thẻ script cục bộ và trả về cache ở lần gọi sau', async () => {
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
