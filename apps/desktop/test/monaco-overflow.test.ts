// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { mountOverflowWidgets, overflowWidgetsHost } from '../src/renderer/src/features/editor/overflowWidgets'

// BUG-AB: monaco 0.57 không còn CSS định vị `.overflowingContentWidgets`, nên phải cấp
// `overflowWidgetsDomNode` riêng ở 0,0 của container editor để gốc toạ độ widget tràn không phụ
// thuộc bố cục bên ngoài.
describe('khung chứa widget tràn của Monaco', () => {
  it('tạo khung 0×0 ở gốc container, không cắt widget con và mang class monaco-editor', () => {
    const node = overflowWidgetsHost()
    expect(node.className).toContain('monaco-editor')
    expect(node.style.position).toBe('absolute')
    expect(node.style.top).toBe('0px')
    expect(node.style.left).toBe('0px')
    expect(node.style.width).toBe('0px')
    expect(node.style.height).toBe('0px')
    expect(node.style.overflow).toBe('visible')
  })

  it('mỗi editor một khung riêng để gỡ editor không mất widget của editor khác', () => {
    expect(overflowWidgetsHost()).not.toBe(overflowWidgetsHost())
  })

  it('gắn khung vào container và nâng container tĩnh lên relative để khung nằm đúng gốc editor', () => {
    const container = document.createElement('div')
    const host = overflowWidgetsHost()
    const detach = mountOverflowWidgets(container, host)
    expect(host.parentElement).toBe(container)
    expect(container.style.position).toBe('relative')

    detach()
    expect(host.parentElement).toBeNull()
    expect(container.style.position).toBe('')
  })

  it('không đổi position của container đã định vị, và không khôi phục nhầm khi dispose', () => {
    const fixed = document.createElement('div')
    fixed.style.position = 'absolute'
    const host = overflowWidgetsHost()
    const detach = mountOverflowWidgets(fixed, host)
    expect(fixed.style.position).toBe('absolute')
    detach()
    expect(fixed.style.position).toBe('absolute')
  })
})

// Hai lỗi thật đã gặp, CSS không được tái hiện: (1) `transition` toàn cục khi giảm chuyển động làm Monaco đọc
// chiều cao cũ nên hover lệch đúng một chiều cao editor; (2) hiệu ứng trên tổ tiên của editor làm lệch widget.
// Chỉ khoá hai điều này; bố cục và màu sắc không khoá bằng test.
describe('CSS không làm hỏng cây Monaco', () => {
  const read = (path: string): string =>
    readFileSync(resolve(__dirname, '../src/renderer/src', path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

  it('khối reduced-motion miễn trừ cả cây .monaco-editor khỏi transition và animation', () => {
    const rule = /\.monaco-editor,\s*\.monaco-editor\s*\*[^{]*\{([^}]*)\}/.exec(read('styles.css'))
    expect(rule, 'thiếu rule miễn trừ .monaco-editor, .monaco-editor *').not.toBeNull()
    expect(rule?.[1]).toMatch(/transition-duration:\s*0s\s*!important/)
    expect(rule?.[1]).toMatch(/animation-duration:\s*0s\s*!important/)
  })

  it('tab-motion.css không đụng editor hay tổ tiên của nó, và tôn trọng reduced-motion', () => {
    const css = read('styles/tab-motion.css')
    expect(css).not.toMatch(/\.monaco-editor|canvas-wrap/)
    expect(css).not.toMatch(/(^|[{},])\s*\*\s*[,{:]/m)
    expect(css).toMatch(/prefers-reduced-motion\s*:\s*reduce/)
  })
})
