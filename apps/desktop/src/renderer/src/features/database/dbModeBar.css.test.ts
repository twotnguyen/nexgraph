import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { compounds, effective, matchesClass, parseSheet } from '../../../../../test/css-contract'
import type { StyleRule } from '../../../../../test/css-contract'

/**
 * Hợp đồng CSS của thanh chọn góc nhìn (kế hoạch nâng cấp CSDL, ràng buộc 5). jsdom không tính layout nên test
 * chỉ chặn việc xoá/đè mất đúng các khai báo cần thiết. Parse bằng CSSOM: nháy lệch bị drop, `[aria-selected]`
 * phải cùng một compound (cùng element) với `.db-modebar-tab`, class phải khớp chính xác (không substring).
 */
const css = readFileSync(fileURLToPath(new URL('./database.css', import.meta.url)), 'utf8')
const rules: StyleRule[] = parseSheet(css, 'database.css').rules

/** Rule có compound `.db-view` và compound `.db-modebar` (thanh chế độ) đứng sau trong cùng selector. */
function isModeBar(rule: StyleRule): boolean {
  const parts = compounds(rule.selector)
  const view = parts.findIndex((c) => matchesClass(c, 'db-view'))
  const bar = parts.findIndex((c) => matchesClass(c, 'db-modebar'))
  return view >= 0 && bar > view
}

/** Compound tab đang chọn: `.db-modebar-tab` + `[aria-selected="true"|'true']` cùng compound (đúng cặp nháy). */
function isSelectedCompound(c: string): boolean {
  return matchesClass(c, 'db-modebar-tab') && /\[aria-selected\s*=\s*(?:"true"|'true')\s*\]/.test(c)
}

/** Compound vòng tiêu điểm bàn phím. */
function isFocusCompound(c: string): boolean {
  return matchesClass(c, 'db-modebar-tab') && /:focus-visible/.test(c)
}

function checkDbModeBar(rs: StyleRule[]): string[] {
  const errors: string[] = []
  const bars = rs.filter(isModeBar)
  if (bars.length === 0) errors.push('thiếu rule .db-view … .db-modebar')
  else if (effective(bars, 'flex-wrap')?.value !== 'wrap') errors.push('thanh chế độ không flex-wrap: wrap')

  const selected = rs.filter((r) => compounds(r.selector).some(isSelectedCompound))
  if (selected.length === 0) errors.push('thiếu rule .db-modebar-tab[aria-selected=true]')
  else if (selected.every((r) => r.declCount === 0)) errors.push('rule tab đang chọn không khai báo kiểu riêng')

  if (!rs.some((r) => compounds(r.selector).some(isFocusCompound))) errors.push('thiếu rule .db-modebar-tab:focus-visible')
  return errors
}

describe('CSS thanh chế độ', () => {
  it('thanh chế độ xuống dòng khi cửa sổ hẹp (flex-wrap: wrap) thay vì cắt nhãn', () => {
    expect(checkDbModeBar(rules)).toEqual([])
  })

  it('tab đang chọn có kiểu riêng theo aria-selected (cùng element, đúng cặp nháy)', () => {
    const selected = rules.filter((r) => compounds(r.selector).some(isSelectedCompound))
    expect(selected.length, 'cần rule .db-modebar-tab[aria-selected=true]').toBeGreaterThan(0)
    expect(selected.some((r) => r.declCount > 0), 'rule chọn phải khai báo kiểu riêng, không phải chỉ hover').toBe(true)
  })

  it('tab có vòng tiêu điểm khi dùng bàn phím', () => {
    expect(rules.some((r) => compounds(r.selector).some(isFocusCompound)), 'cần rule .db-modebar-tab:focus-visible').toBe(true)
  })

  it('không khoá trích dẫn: [aria-selected="true"] nháy kép vẫn đạt', () => {
    const variant = parseSheet(css.replace("[aria-selected='true']", '[aria-selected="true"]'), 'database.css').rules
    expect(checkDbModeBar(variant)).toEqual([])
  })

  it('đối chứng R3a: nháy lệch [aria-selected=\'true"] phải làm guard đỏ', () => {
    const broken = parseSheet(css.replace("[aria-selected='true']", "[aria-selected='true\"]"), 'database.css').rules
    expect(checkDbModeBar(broken).some((e) => e.includes('aria-selected'))).toBe(true)
  })

  it('đối chứng R3b: [aria-selected] trên selector khác (con cháu) phải làm guard đỏ', () => {
    const broken = parseSheet(css.replace("button.db-modebar-tab[aria-selected='true']", "button.db-modebar-tab .db-deco[aria-selected='true']"), 'database.css').rules
    expect(checkDbModeBar(broken).some((e) => e.includes('aria-selected'))).toBe(true)
  })
})
