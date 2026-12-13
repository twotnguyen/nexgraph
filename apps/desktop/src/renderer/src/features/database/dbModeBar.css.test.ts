import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseCss, valueOf } from '../../../../../test/css-contract'
import type { Rule } from '../../../../../test/css-contract'

/**
 * Hợp đồng CSS của thanh chọn góc nhìn (kế hoạch nâng cấp CSDL, ràng buộc 5). jsdom không tính layout nên test
 * chỉ chặn việc xoá/đè mất đúng các khai báo cần thiết. Bóc CSS thành rule + khai báo, không khoá trích dẫn của
 * `[aria-selected=…]` hay khoảng trắng/thứ tự rule.
 * Chạy ở môi trường node (không dùng pragma jsdom) vì cần `import.meta.url` dạng `file:`.
 */
const css = readFileSync(fileURLToPath(new URL('./database.css', import.meta.url)), 'utf8')

/** Rule có selector chứa `.db-view` rồi `.db-modebar` (thanh chế độ) trong cùng selector. */
function modeBarRule(rule: Rule): boolean {
  const view = rule.selector.indexOf('.db-view')
  const bar = rule.selector.indexOf('.db-modebar')
  return view >= 0 && bar > view
}

/** Rule tab đang chọn: `.db-modebar-tab` kèm `[aria-selected=…]` mang giá trị `true` (bất kể loại nháy). */
function isSelectedTab(rule: Rule): boolean {
  return rule.selector.includes('.db-modebar-tab') && /\[aria-selected\s*=\s*['"]?true['"]?\s*\]/.test(rule.selector)
}

/** Rule vòng tiêu điểm bàn phím: `.db-modebar-tab` kèm `:focus-visible`. */
function isFocusVisibleTab(rule: Rule): boolean {
  return rule.selector.includes('.db-modebar-tab') && rule.selector.includes(':focus-visible')
}

/** Kiểm cả ba hợp đồng trên css bất kỳ; trả danh sách lỗi (rỗng = đạt). */
function checkDbModeBar(cssText: string): string[] {
  const errors: string[] = []
  const doc = parseCss(cssText)

  const bar = doc.rules.find(modeBarRule)
  if (!bar) errors.push('thiếu rule .db-view .db-modebar')
  else if (valueOf(bar, 'flex-wrap') !== 'wrap') errors.push('thanh chế độ không đặt flex-wrap: wrap')

  if (!doc.rules.some(isSelectedTab)) errors.push('thiếu rule .db-modebar-tab[aria-selected=true]')
  if (!doc.rules.some(isFocusVisibleTab)) errors.push('thiếu rule .db-modebar-tab:focus-visible')
  return errors
}

describe('CSS thanh chế độ', () => {
  it('thanh chế độ xuống dòng khi cửa sổ hẹp (flex-wrap: wrap) thay vì cắt nhãn', () => {
    const doc = parseCss(css)
    const bar = doc.rules.find(modeBarRule)
    expect(bar, 'cần rule .db-view .db-modebar').toBeDefined()
    expect(valueOf(bar, 'flex-wrap')).toBe('wrap')
  })

  it('tab đang chọn có kiểu riêng theo aria-selected (không chỉ dựa vào màu hover)', () => {
    const doc = parseCss(css)
    const selected = doc.rules.find(isSelectedTab)
    expect(selected, 'cần rule .db-modebar-tab[aria-selected=true]').toBeDefined()
    expect(selected?.declarations.length ?? 0, 'rule chọn phải khai báo kiểu riêng, không phải chỉ hover').toBeGreaterThan(0)
  })

  it('tab có vòng tiêu điểm khi dùng bàn phím', () => {
    const doc = parseCss(css)
    expect(doc.rules.find(isFocusVisibleTab), 'cần rule .db-modebar-tab:focus-visible').toBeDefined()
  })

  it('không khoá trích dẫn: [aria-selected="true"] nháy kép vẫn đạt', () => {
    const variant = css.replace("[aria-selected='true']", '[aria-selected="true"]')
    expect(checkDbModeBar(variant)).toEqual([])
  })

  it('đối chứng hỏng thật: xoá ký hiệu aria-selected và :focus-visible thì báo đủ 2 lỗi', () => {
    const broken = css.replace("[aria-selected='true']", '').replace('.db-modebar-tab:focus-visible', '.db-modebar-tab')
    const errors = checkDbModeBar(broken)
    expect(errors.filter((error) => error.includes('aria-selected'))).toHaveLength(1)
    expect(errors.filter((error) => error.includes('focus-visible'))).toHaveLength(1)
  })
})
