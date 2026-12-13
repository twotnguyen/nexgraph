// PR #49 (N1): styles/tab-motion.css không được tái hiện BUG-B (#42c) — không transition/animation
// trên tổ tiên của .monaco-editor, và phần chuyển động còn lại phải tắt khi người dùng giảm chuyển động.
// `styles.css` đã miễn trừ cây .monaco-editor; file này phải không tạo lại vấn đề.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { collectRules, findAtRule, parseCss, splitSelectorList, valueOf } from './css-contract'

const css = readFileSync(resolve(__dirname, '../src/renderer/src/styles/tab-motion.css'), 'utf8')

/** Mọi selector của css (kể cả trong at-rule) đã tách theo dấu phẩy. */
function selectorsOf(cssText: string): string[] {
  return collectRules(parseCss(cssText)).flatMap((rule) => splitSelectorList(rule.selector))
}

/** Kiểm hợp đồng an toàn Monaco + reduced-motion trên css bất kỳ; trả danh sách lỗi (rỗng = đạt). */
function checkTabMotion(cssText: string): string[] {
  const errors: string[] = []
  const doc = parseCss(cssText)

  for (const selector of selectorsOf(cssText)) {
    if (selector.includes('.monaco-editor')) errors.push(`selector "${selector}" chạm cây editor`)
    if (selector === '*') errors.push(`selector "${selector}" là luật toàn cục`)
    if (selector.includes('canvas-wrap')) errors.push(`selector "${selector}" animate container của editor`)
  }
  if (findAtRule(doc, 'keyframes', /(^|\s)tab-panel-in(\s|$)/)) errors.push('tái hiện @keyframes tab-panel-in (BUG-B)')

  const reduced = findAtRule(doc, 'media', /prefers-reduced-motion\s*:\s*reduce/)
  if (!reduced) {
    errors.push('thiếu @media (prefers-reduced-motion: reduce)')
  } else {
    const slider = reduced.rules.find((rule) => rule.selector.includes('.ws-tabs::after'))
    if (!slider) {
      errors.push('thiếu rule .ws-tabs::after trong khối reduced-motion')
    } else {
      const animation = valueOf(slider, 'animation')
      const transition = valueOf(slider, 'transition')
      if (!animation?.includes('none') || !animation.includes('!important')) {
        errors.push('vạch trượt còn animation khi prefers-reduced-motion')
      }
      if (!transition?.includes('none') || !transition.includes('!important')) {
        errors.push('vạch trượt còn transition khi prefers-reduced-motion')
      }
    }
  }
  return errors
}

describe('tab-motion.css: an toàn cho cây Monaco', () => {
  it('không đụng .monaco-editor hay luật toàn cục *', () => {
    for (const selector of selectorsOf(css)) {
      expect(selector, `selector ${selector} chạm cây editor`).not.toContain('.monaco-editor')
      expect(selector, `selector ${selector} là luật toàn cục`).not.toBe('*')
    }
  })

  it('không animate tổ tiên của editor: .canvas-wrap > * chứa .code-viewer.editor-tab', () => {
    for (const selector of selectorsOf(css)) {
      expect(selector, `selector ${selector} animate container của editor`).not.toContain('canvas-wrap')
    }
    expect(findAtRule(parseCss(css), 'keyframes', /(^|\s)tab-panel-in(\s|$)/)).toBeUndefined()
  })

  it('phần chuyển động còn lại tắt khi prefers-reduced-motion: reduce', () => {
    const doc = parseCss(css)
    const reduced = findAtRule(doc, 'media', /prefers-reduced-motion\s*:\s*reduce/)
    expect(reduced, 'thiếu khối prefers-reduced-motion').toBeDefined()
    const slider = reduced?.rules.find((rule) => rule.selector.includes('.ws-tabs::after'))
    expect(slider, 'thiếu rule .ws-tabs::after trong khối reduced-motion').toBeDefined()
    expect(valueOf(slider, 'animation')).toContain('none')
    expect(valueOf(slider, 'animation')).toContain('!important')
    expect(valueOf(slider, 'transition')).toContain('none')
    expect(valueOf(slider, 'transition')).toContain('!important')
  })

  it('không khoá khoảng trắng: viết `@media(prefers-reduced-motion:reduce)` vẫn đạt', () => {
    const variant = css.replace('@media (prefers-reduced-motion: reduce) {', '@media(prefers-reduced-motion:reduce){')
    expect(checkTabMotion(variant)).toEqual([])
  })

  it('đối chứng hỏng thật: bỏ !important và thêm @keyframes tab-panel-in thì báo lỗi', () => {
    const broken = css
      .replace('animation: none !important;', 'animation: none;')
      .replace('transition: none !important;', 'transition: none;')
      .concat('\n@keyframes tab-panel-in { from { opacity: 0 } to { opacity: 1 } }')
    const errors = checkTabMotion(broken)
    expect(errors.filter((error) => error.includes('animation'))).toHaveLength(1)
    expect(errors.filter((error) => error.includes('transition'))).toHaveLength(1)
    expect(errors.filter((error) => error.includes('tab-panel-in'))).toHaveLength(1)
  })
})
