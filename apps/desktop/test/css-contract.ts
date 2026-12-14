/// <reference path="./jsdom.d.ts" />
// Hợp đồng CSS cho desktop (TEST-02D fix round 1): wrapper mỏng trên CSSOM jsdom thay cho bộ
// tokenizer tự viết 234 dòng. CSSOM tự parse (nháy cân bằng, cascade trong rule, at-rule lồng,
// @keyframes, custom property, value có dấu ngoặc/nháy) nên guard không dễ vỡ theo khoảng trắng/
// thứ tự/trích dẫn. Phần còn lại chỉ là chọn selector + cascade giữa các rule (R1/R4).
import { JSDOM, VirtualConsole } from 'jsdom'

export interface StyleRule {
  /** selectorText chuẩn hoá của CSSOM (rule lỗi cú pháp đã bị drop). */
  selector: string
  /** conditionText của @media bao ngoài (nếu có); null khi ở mức gốc. */
  media: string | null
  /** Số khai báo trong rule (CSSStyleDeclaration.length). */
  declCount: number
  value(property: string): string
  important(property: string): boolean
  /** Selector có khớp `el` không (Element.matches; selector không hỗ trợ/lỗi → false). */
  matches(el: Element): boolean
  /** @media bao ngoài có áp dụng ở viewport `width`px không (chỉ hiểu min/max-width px; còn lại → false). */
  appliesAt(width: number): boolean
}

/** Đánh giá điều kiện @media chỉ gồm `(min|max-width: Npx)` nối bằng `and`; điều kiện khác coi là không áp dụng. */
function mediaApplies(cond: string | null, width: number): boolean {
  if (cond === null) return true
  const feats = [...cond.matchAll(/\((max|min)-width\s*:\s*(\d+(?:\.\d+)?)px\)/g)]
  const rest = cond.replace(/\((?:max|min)-width\s*:[^)]*\)/g, '').replace(/\band\b/g, '').trim()
  if (feats.length === 0 || rest !== '') return false
  return feats.every(([, kind, px]) => (kind === 'max' ? width <= Number(px) : width >= Number(px)))
}

export interface ParsedSheet {
  /** Mọi STYLE_RULE theo thứ tự nguồn, kể cả rule trong @media. */
  rules: StyleRule[]
  /** conditionText của mọi khối @media (đệ quy). */
  media: string[]
  /** Tên mọi @keyframes. */
  keyframes: string[]
}

interface CssRuleCtor {
  STYLE_RULE: number
  MEDIA_RULE: number
  KEYFRAMES_RULE: number
}

/** Parse css thành sheet CSSOM. Fail rõ nếu css không rỗng mà sheet trống (cú pháp hỏng). */
export function parseSheet(src: string, label = 'css'): ParsedSheet {
  const dom = new JSDOM('<!doctype html><html><head><style></style></head><body></body></html>', {
    virtualConsole: new VirtualConsole(), // bỏ qua cảnh báo "Could not parse CSS stylesheet" — tự phát hiện lỗi bên dưới
  })
  const style = dom.window.document.querySelector('style')
  if (!style) throw new Error('CSSOM: không tạo được <style>')
  style.textContent = src
  const sheet = style.sheet
  if (!sheet) throw new Error(`CSSOM: sheet "${label}" không parse được`)

  const ctor = (dom.window as Window & { CSSRule: CssRuleCtor }).CSSRule
  const rules: StyleRule[] = []
  const media: string[] = []
  const keyframes: string[] = []

  const toStyleRule = (rule: CSSStyleRule, mediaCtx: string | null): StyleRule => ({
    selector: rule.selectorText,
    media: mediaCtx,
    declCount: rule.style.length,
    value: (property) => rule.style.getPropertyValue(property),
    important: (property) => rule.style.getPropertyPriority(property) === 'important',
    matches: (el) => {
      try {
        return el.matches(rule.selectorText)
      } catch {
        return false
      }
    },
    appliesAt: (width) => mediaApplies(mediaCtx, width),
  })

  const walk = (list: CSSRuleList, mediaCtx: string | null): void => {
    for (let i = 0; i < list.length; i++) {
      const rule = list.item(i)
      if (!rule) continue
      if (rule.type === ctor.STYLE_RULE) {
        rules.push(toStyleRule(rule as CSSStyleRule, mediaCtx))
      } else if (rule.type === ctor.MEDIA_RULE) {
        const mr = rule as CSSMediaRule
        media.push(mr.conditionText)
        walk(mr.cssRules, mr.conditionText)
      } else if (rule.type === ctor.KEYFRAMES_RULE) {
        keyframes.push((rule as CSSKeyframesRule).name)
      }
    }
  }
  walk(sheet.cssRules, null)

  if (src.trim() && rules.length === 0 && media.length === 0 && keyframes.length === 0) {
    throw new Error(`CSSOM: sheet "${label}" trống trong khi CSS không rỗng — cú pháp CSS có thể hỏng`)
  }
  return { rules, media, keyframes }
}

/** Giá trị hiệu lực của một thuộc tính qua các rule đã lọc: `!important` thắng, rồi bản sau thắng. */
export function effective(rs: StyleRule[], property: string): { value: string; important: boolean } | null {
  let normal: { value: string; important: boolean } | null = null
  let important: { value: string; important: boolean } | null = null
  for (const rule of rs) {
    const value = rule.value(property)
    if (value === '') continue
    if (rule.important(property)) important = { value, important: true }
    else normal = { value, important: false }
  }
  return important ?? normal
}

/** DOM đại diện (jsdom) để khớp selector thật bằng `Element.matches`, không tự tách chuỗi selector. */
export function domFrom(html: string): Document {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { virtualConsole: new VirtualConsole() })
  return dom.window.document
}

/**
 * Giá trị hiệu lực của `property` trên `el` ở viewport rộng `width`px, theo thứ tự nguồn của `rs`:
 * chỉ tính rule khớp `el` và có @media áp dụng. Chưa tính specificity (bản sau/`!important` thắng).
 */
export function computed(rs: StyleRule[], el: Element, property: string, width: number): { value: string; important: boolean } | null {
  return effective(rs.filter((r) => r.appliesAt(width) && r.matches(el)), property)
}

/** Tách selector thành các compound theo combinator/dấu phẩy, tôn trọng `[…]`, `(…)`, chuỗi. */
export function compounds(selector: string): string[] {
  const parts: string[] = []
  let start = 0
  let paren = 0
  let bracket = 0
  let quote: string | null = null
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (bracket === 0 && paren === 0 && (ch === ',' || ch === '>' || ch === '+' || ch === '~' || /\s/.test(ch))) {
      const part = selector.slice(start, i).trim()
      if (part) parts.push(part)
      start = i + 1
    }
  }
  const last = selector.slice(start).trim()
  if (last) parts.push(last)
  return parts
}
