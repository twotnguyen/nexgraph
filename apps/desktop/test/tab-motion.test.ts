// PR #49 (N1): styles/tab-motion.css không được tái hiện BUG-B (#42c) — không transition/animation
// trên tổ tiên của .monaco-editor, và phần chuyển động còn lại phải tắt khi người dùng giảm chuyển động.
// `styles.css` đã miễn trừ cây .monaco-editor; file này phải không tạo lại vấn đề.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compounds, parseSheet } from './css-contract'
import type { ParsedSheet } from './css-contract'

const css = readFileSync(resolve(__dirname, '../src/renderer/src/styles/tab-motion.css'), 'utf8')
const sheet = parseSheet(css, 'tab-motion.css')

/** Mọi selector con (tách theo dấu phẩy + combinator) trong sheet. */
function allSelectors(s: ParsedSheet): string[] {
  return s.rules.flatMap((rule) => compounds(rule.selector))
}

/** Rule vạch trượt `.ws-tabs::after` nằm trong khối @media prefers-reduced-motion: reduce. */
function reducedSlider(s: ParsedSheet) {
  return s.rules.find((r) => r.media !== null && /prefers-reduced-motion\s*:\s*reduce/.test(r.media) && r.selector.includes('.ws-tabs::after'))
}

function checkTabMotion(s: ParsedSheet): string[] {
  const errors: string[] = []
  for (const part of allSelectors(s)) {
    if (part.includes('.monaco-editor')) errors.push(`chạm cây editor: ${part}`)
    if (part === '*') errors.push(`luật toàn cục *: ${part}`)
    if (part.includes('canvas-wrap')) errors.push(`animate container editor: ${part}`)
  }
  if (s.keyframes.includes('tab-panel-in')) errors.push('tái hiện @keyframes tab-panel-in')
  if (!s.media.some((m) => /prefers-reduced-motion\s*:\s*reduce/.test(m))) errors.push('thiếu @media (prefers-reduced-motion: reduce)')
  const slider = reducedSlider(s)
  if (!slider) {
    errors.push('thiếu rule .ws-tabs::after trong khối reduced-motion')
  } else {
    if (slider.value('animation') !== 'none' || !slider.important('animation')) errors.push('vạch trượt còn animation khi reduced-motion')
    if (slider.value('transition') !== 'none' || !slider.important('transition')) errors.push('vạch trượt còn transition khi reduced-motion')
  }
  return errors
}

describe('tab-motion.css: an toàn cho cây Monaco', () => {
  it('không đụng .monaco-editor hay luật toàn cục *', () => {
    for (const part of allSelectors(sheet)) {
      expect(part, `selector ${part} chạm cây editor`).not.toContain('.monaco-editor')
      expect(part, `selector ${part} là luật toàn cục`).not.toBe('*')
    }
  })

  it('không animate tổ tiên của editor: .canvas-wrap > * chứa .code-viewer.editor-tab', () => {
    for (const part of allSelectors(sheet)) {
      expect(part, `selector ${part} animate container của editor`).not.toContain('canvas-wrap')
    }
    expect(sheet.keyframes).not.toContain('tab-panel-in')
  })

  it('phần chuyển động còn lại tắt khi prefers-reduced-motion: reduce (none + !important)', () => {
    const slider = reducedSlider(sheet)
    expect(slider, 'thiếu rule .ws-tabs::after trong khối reduced-motion').toBeDefined()
    expect(slider?.value('animation')).toBe('none')
    expect(slider?.important('animation')).toBe(true)
    expect(slider?.value('transition')).toBe('none')
    expect(slider?.important('transition')).toBe(true)
  })

  it('không khoá khoảng trắng: viết @media(prefers-reduced-motion:reduce) vẫn đạt', () => {
    const variant = parseSheet(css.replace('@media (prefers-reduced-motion: reduce) {', '@media(prefers-reduced-motion:reduce){'), 'tab-motion.css')
    expect(checkTabMotion(variant)).toEqual([])
  })

  it('đối chứng: bỏ !important và thêm @keyframes tab-panel-in phải làm guard đỏ', () => {
    const broken = parseSheet(
      css
        .replace('animation: none !important;', 'animation: none;')
        .replace('transition: none !important;', 'transition: none;')
        .concat('\n@keyframes tab-panel-in { from { opacity: 0 } to { opacity: 1 } }'),
      'tab-motion.css',
    )
    const errors = checkTabMotion(broken)
    expect(errors.filter((e) => e.includes('animation'))).toHaveLength(1)
    expect(errors.filter((e) => e.includes('transition'))).toHaveLength(1)
    expect(errors.filter((e) => e.includes('tab-panel-in'))).toHaveLength(1)
  })
})
