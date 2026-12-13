import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Hợp đồng CSS của thanh chọn góc nhìn (kế hoạch nâng cấp CSDL, ràng buộc 5). jsdom không tính layout nên test
 * chỉ chặn việc xoá/đè mất đúng các khai báo cần thiết, cùng cách làm với `app/screens/layout-css.test.ts`.
 * Chạy ở môi trường node (không dùng pragma jsdom) vì cần `import.meta.url` dạng `file:`.
 */
const css = readFileSync(fileURLToPath(new URL('./database.css', import.meta.url)), 'utf8')

describe('CSS thanh chế độ', () => {
  it('thanh chế độ xuống dòng khi cửa sổ hẹp (flex-wrap: wrap) thay vì cắt nhãn', () => {
    const rule = /\.db-view\s+\.db-modebar\s*\{([^}]*)\}/.exec(css)
    expect(rule, 'cần rule .db-view .db-modebar').not.toBeNull()
    expect(rule?.[1]).toMatch(/flex-wrap:\s*wrap/)
  })

  it('tab đang chọn có kiểu riêng theo aria-selected (không chỉ dựa vào màu hover)', () => {
    expect(css).toMatch(/\.db-modebar-tab\[aria-selected='true'\]/)
  })

  it('tab có vòng tiêu điểm khi dùng bàn phím', () => {
    expect(css).toMatch(/\.db-modebar-tab:focus-visible/)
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
