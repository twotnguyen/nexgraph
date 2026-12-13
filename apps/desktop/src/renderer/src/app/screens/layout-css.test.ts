import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { findAtRule, parseCss, splitSelectorList, valueOf } from '../../../../../test/css-contract'
import type { Rule } from '../../../../../test/css-contract'

/**
 * Hợp đồng CSS cho các sửa lỗi tràn chữ (review PR #45, mục I2/I3).
 * jsdom không tính layout nên không đo được `wordBreak` thật; bằng chứng đo nằm ở ui/F5/checks.md.
 * Test bóc CSS thành rule + khai báo rồi kiểm hợp đồng hành vi — không khoá trích dẫn/khoảng trắng/thứ tự rule.
 */
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
const css = `${read('../../styles.css')}\n${read('./workspace.css')}`

/** Rule có selector chứa `.report-view` rồi hợp chất `td.mono` (ô đường dẫn) cùng một selector. */
function reportPathCell(rule: Rule): boolean {
  const view = rule.selector.indexOf('.report-view')
  const cell = rule.selector.indexOf('td.mono')
  return view >= 0 && cell > view
}

/** Kiểm cả hai hợp đồng trên css bất kỳ; trả danh sách lỗi (rỗng = đạt). */
function checkLayout(cssText: string): string[] {
  const errors: string[] = []
  const doc = parseCss(cssText)

  const cell = doc.rules.find(reportPathCell)
  if (!cell) {
    errors.push('thiếu rule .report-view … td.mono đặt word-break: normal')
  } else if (valueOf(cell, 'word-break') !== 'normal') {
    errors.push(`rule "${cell.selector}" không đặt word-break: normal`)
  }

  const media = findAtRule(doc, 'media', /max-width\s*:\s*1100px/)
  if (!media) {
    errors.push('thiếu @media (max-width: 1100px)')
  } else {
    const tabs = media.rules.find((rule) => splitSelectorList(rule.selector).includes('.tabs'))
    if (!tabs) {
      errors.push('thiếu rule .tabs trong @media 1100px')
    } else if (valueOf(tabs, 'flex-wrap') !== 'wrap') {
      errors.push('rule .tabs trong @media 1100px không đặt flex-wrap: wrap')
    }
  }
  return errors
}

describe('CSS bảng Báo cáo (I2)', () => {
  it('ô đường dẫn trong bảng Báo cáo không bị .mono bẻ giữa từ', () => {
    const doc = parseCss(css)
    const cell = doc.rules.find(reportPathCell)
    expect(cell, 'cần rule .report-view … td.mono đặt word-break: normal').toBeDefined()
    expect(valueOf(cell, 'word-break')).toBe('normal')
  })

  it('không khoá trích dẫn/khoảng trắng: biến thể viết khác vẫn đạt', () => {
    const variant = [
      '.report-view table.report-nodes { word-break: normal }',
      '.workspace-shell .report-view',
      '  td.mono { word-break : normal; overflow-wrap: anywhere }',
      '@media(max-width:1100px) {',
      '  .tab { padding: 8px 9px }',
      '  .tabs { flex-wrap : wrap; overflow-x: visible }',
      '}',
    ].join('\n')
    expect(checkLayout(variant)).toEqual([])
  })

  it('đối chứng hỏng thật: xoá word-break: normal ở ô đường dẫn thì báo lỗi', () => {
    const broken = css.replace('td.mono { word-break: normal; }', 'td.mono { }')
    expect(checkLayout(broken).some((error) => error.includes('word-break'))).toBe(true)
  })
})

describe('CSS thanh thẻ workspace (I3)', () => {
  it('ở ≤1100px thanh thẻ cho xuống dòng thay vì cắt nhãn thẻ cuối', () => {
    const doc = parseCss(css)
    const media = findAtRule(doc, 'media', /max-width\s*:\s*1100px/)
    expect(media, 'cần @media (max-width: 1100px)').toBeDefined()
    const tabs = media?.rules.find((rule) => splitSelectorList(rule.selector).includes('.tabs'))
    expect(tabs, 'cần rule .tabs trong @media 1100px').toBeDefined()
    expect(valueOf(tabs, 'flex-wrap')).toBe('wrap')
  })

  it('đối chứng hỏng thật: bỏ flex-wrap: wrap ở .tabs trong @media 1100px thì báo lỗi', () => {
    const broken = css.replace(/(\.tabs\s*\{[^}]*)flex-wrap\s*:\s*wrap;?\s*/, '$1')
    expect(checkLayout(broken).some((error) => error.includes('flex-wrap'))).toBe(true)
  })
})
