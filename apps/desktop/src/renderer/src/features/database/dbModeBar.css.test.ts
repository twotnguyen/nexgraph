import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { computed, domFrom, parseSheet } from '../../../../../test/css-contract'
import type { StyleRule } from '../../../../../test/css-contract'

/**
 * Hợp đồng CSS của thanh chọn góc nhìn (kế hoạch nâng cấp CSDL, ràng buộc 5). jsdom không tính layout nên test
 * chỉ chặn việc xoá/đè mất đúng các khai báo cần thiết. Dựng DOM đại diện (một tab đang chọn, một tab không chọn)
 * rồi dùng `Element.matches` để chọn rule: kiểu "đang chọn" phải áp lên chính tab chọn mà không áp lên tab còn lại,
 * nên `[aria-selected]` ở con cháu, nháy lệch hay selector chung chung đều bị bắt.
 */
// Checkout trên Windows là CRLF: chuẩn hoá để các đối chứng thay chuỗi nhiều dòng vẫn khớp.
const css = readFileSync(fileURLToPath(new URL('./database.css', import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
const rules: StyleRule[] = parseSheet(css, 'database.css').rules

const doc = domFrom(`
  <div class="db-view">
    <div class="db-modebar"><div class="db-modebar-group"><div class="db-modebar-tabs">
      <button class="db-modebar-tab" role="tab" id="sel" aria-selected="true"><span class="db-deco">A</span></button>
      <button class="db-modebar-tab" role="tab" id="off" aria-selected="false"><span class="db-deco">B</span></button>
    </div></div></div>
  </div>`)
const bar = doc.querySelector('.db-modebar') as Element
const selectedTab = doc.getElementById('sel') as Element
const otherTab = doc.getElementById('off') as Element

/** Thuộc tính thể hiện trạng thái chọn; ít nhất một thuộc tính phải khác giữa tab chọn và tab không chọn. */
const SELECTED_PROPS = ['color', 'font-weight', 'background', 'border-bottom-color']

/** `:focus-visible` không thể mô phỏng bằng matches() → bỏ pseudo rồi khớp phần còn lại với tab. */
const focusRules = (rs: StyleRule[]): StyleRule[] =>
  rs.filter((r) => {
    if (!r.selector.includes(':focus-visible')) return false
    try {
      return selectedTab.matches(r.selector.replace(/:focus-visible/g, ''))
    } catch {
      return false
    }
  })

function checkDbModeBar(rs: StyleRule[]): string[] {
  const errors: string[] = []
  for (const width of [1280, 640]) {
    if (computed(rs, bar, 'flex-wrap', width)?.value !== 'wrap') errors.push(`thanh chế độ không flex-wrap: wrap (${width}px)`)
  }

  const differs = SELECTED_PROPS.some((p) => (computed(rs, selectedTab, p, 1280)?.value ?? '') !== (computed(rs, otherTab, p, 1280)?.value ?? ''))
  if (!rs.some((r) => r.matches(selectedTab) && !r.matches(otherTab) && r.declCount > 0)) {
    errors.push('thiếu rule .db-modebar-tab[aria-selected=true] áp lên chính tab đang chọn và không áp lên tab còn lại')
  } else if (!differs) {
    errors.push('kiểu tab đang chọn (aria-selected) bị đè: không còn khác tab không chọn')
  }

  const focus = focusRules(rs)
  if (focus.length === 0) errors.push('thiếu rule .db-modebar-tab:focus-visible')
  else if (!focus.some((r) => r.declCount > 0 && !/^(none|0)\b/.test(r.value('outline')))) errors.push('rule .db-modebar-tab:focus-visible không còn outline hiển thị')
  return errors
}

describe('CSS thanh chế độ', () => {
  it('thanh chế độ xuống dòng khi cửa sổ hẹp (flex-wrap: wrap) thay vì cắt nhãn', () => {
    expect(checkDbModeBar(rules)).toEqual([])
  })

  it('tab đang chọn có kiểu riêng theo aria-selected (chính tab đó, khác tab không chọn)', () => {
    const selected = rules.filter((r) => r.matches(selectedTab) && !r.matches(otherTab))
    expect(selected.length, 'cần rule .db-modebar-tab[aria-selected=true]').toBeGreaterThan(0)
    expect(selected.some((r) => r.declCount > 0), 'rule chọn phải khai báo kiểu riêng, không phải chỉ hover').toBe(true)
  })

  it('tab có vòng tiêu điểm khi dùng bàn phím', () => {
    expect(focusRules(rules).length, 'cần rule .db-modebar-tab:focus-visible').toBeGreaterThan(0)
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

  it('đối chứng R8: :has(.child[aria-selected]) — thuộc tính của con cháu, không phải tab — phải làm guard đỏ', () => {
    const broken = parseSheet(
      css.replace("button.db-modebar-tab[aria-selected='true']", `button.db-modebar-tab:has(.child[aria-selected="true"])`),
      'database.css',
    ).rules
    expect(checkDbModeBar(broken).some((e) => e.includes('aria-selected'))).toBe(true)
  })

  it('đối chứng R9: rule áp cả tab không chọn (đòi [aria-selected] chung chung) phải làm guard đỏ', () => {
    const broken = parseSheet(css.replace("button.db-modebar-tab[aria-selected='true']", 'button.db-modebar-tab[aria-selected]'), 'database.css').rules
    expect(checkDbModeBar(broken).some((e) => e.includes('aria-selected'))).toBe(true)
  })

  it('đối chứng R10: rule đè sau làm tab chọn giống tab không chọn phải làm guard đỏ', () => {
    const extra = parseSheet(
      '.db-view button.db-modebar-tab { color: inherit !important; font-weight: 400 !important; background: none !important; border-bottom-color: transparent !important }',
    ).rules
    expect(checkDbModeBar([...rules, ...extra]).some((e) => e.includes('aria-selected'))).toBe(true)
  })

  it('đối chứng R11: :focus-visible chuyển sang con cháu hoặc outline:none phải làm guard đỏ', () => {
    const moved = parseSheet(css.replace('button.db-modebar-tab:focus-visible', 'button.db-modebar-tab .db-deco:focus-visible'), 'database.css').rules
    expect(checkDbModeBar(moved).some((e) => e.includes('focus-visible'))).toBe(true)
    const none = parseSheet(css.replace('outline: 2px solid var(--db-focus);\n  outline-offset: -2px;', 'outline: none;'), 'database.css').rules
    expect(checkDbModeBar(none).some((e) => e.includes('focus-visible'))).toBe(true)
  })
})

describe('CSS thanh gọn', () => {
  it('tên nhóm chỉ ẩn khỏi mắt, không bị gỡ bằng display: none', () => {
    const rule = /\.db-view\s+\.db-modebar-group-label\s*\{([^}]*clip-path[^}]*)\}/.exec(css)
    expect(rule, 'cần rule ẩn tên nhóm bằng clip-path').not.toBeNull()
    expect(rule?.[1]).not.toMatch(/display:\s*none/)
  })

  it('nút đang bật dùng màu theme, không dùng màu sáng cố định', () => {
    const rule = /\.db-view\s+button\.db-tool-btn\[aria-pressed='true'\]\s*\{([^}]*)\}/.exec(css)
    expect(rule, 'cần rule cho nút đang bật').not.toBeNull()
    expect(rule?.[1]).not.toMatch(/#[0-9a-f]{3,6}/i)
  })
})

describe('CSS thứ tự chồng lớp', () => {
  const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const zIndexOf = (selector: string): number => {
    // Đọc trên bản đã bỏ chú thích để con số trong lời giải thích không bị tính nhầm là z-index.
    const escaped = selector.replace(/[.[\]]/g, '\\$&')
    const rule = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(cssWithoutComments)
    expect(rule, `cần rule ${selector}`).not.toBeNull()
    const z = /z-index:\s*(\d+)/.exec(rule?.[1] ?? '')
    expect(z, `rule ${selector} cần z-index`).not.toBeNull()
    return Number(z?.[1])
  }

  it('thanh công cụ (chứa menu Xuất) cao hơn Inspector để menu không bị che', () => {
    expect(zIndexOf('.db-view .db-toolbar')).toBeGreaterThan(zIndexOf('.db-view .db-inspector'))
  })

  it('thông báo xuất cao hơn thanh công cụ', () => {
    expect(zIndexOf('.db-view .db-toast')).toBeGreaterThan(zIndexOf('.db-view .db-toolbar'))
  })

  it('menu Xuất cao hơn mọi thứ bên trong thanh công cụ', () => {
    expect(zIndexOf('.db-view .db-export-menu')).toBeGreaterThan(0)
  })
})
