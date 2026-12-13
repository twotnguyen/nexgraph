import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Hợp đồng CSS cho các sửa lỗi tràn chữ (review PR #45, mục I2/I3).
 * jsdom không tính layout nên không đo được `wordBreak` thật; bằng chứng đo nằm ở
 * ui/F5/checks.md. Test này chặn việc xoá/đè mất đúng các khai báo đã sửa.
 */
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
const css = `${read('../../styles.css')}\n${read('./workspace.css')}`

/** Các rule khai báo `property` với selector khớp `pattern`. */
function declarations(property: string, pattern: RegExp): { selector: string; value: string }[] {
  const out: { selector: string; value: string }[] = []
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = rule[1].replace(/\s+/g, ' ').trim()
    if (!pattern.test(selector)) continue
    const declaration = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(rule[2])
    if (declaration) out.push({ selector, value: declaration[1].trim() })
  }
  return out
}

describe('CSS bảng Báo cáo (I2)', () => {
  it('ô đường dẫn trong bảng Báo cáo không bị .mono bẻ giữa từ', () => {
    // `.mono` đặt word-break: break-all trực tiếp trên td nên thắng giá trị thừa kế từ table.
    const cells = declarations('word-break', /\.report-view\s+td\.mono$/)
    expect(cells, 'cần rule .report-view td.mono đặt word-break: normal').not.toEqual([])
    expect(cells.map((rule) => rule.value)).toEqual(['normal'])
  })
})

describe('CSS thanh thẻ workspace (I3)', () => {
  it('ở ≤1100px thanh thẻ cho xuống dòng thay vì cắt nhãn thẻ cuối', () => {
    const narrow = /@media\s*\(max-width:\s*1100px\)\s*\{[\s\S]*?\.tabs\s*\{[^}]*flex-wrap:\s*wrap/.test(css)
    expect(narrow, 'cần @media (max-width: 1100px) cho .tabs { flex-wrap: wrap }').toBe(true)
  })
})

describe('CSS thẻ Kiến trúc: thanh điều khiển không đè nhau', () => {
  const arch = read('../../features/architecture/archPattern.css')

  it('thanh tầng và thanh năng lực nằm trong dòng chảy, không đặt nổi theo toạ độ cố định', () => {
    const bars = /\.arch-layer-bar,\s*\.capability-lens-bar\s*\{([^}]*)\}/.exec(arch)
    expect(bars, 'cần một rule chung cho .arch-layer-bar và .capability-lens-bar').not.toBeNull()
    expect(bars?.[1]).not.toMatch(/position\s*:\s*(absolute|fixed)/)
  })

  it('chú giải là một hàng riêng dưới sơ đồ', () => {
    const legend = declarations('position', /\.arch-canvas \.legend$/)
    expect(legend.map((rule) => rule.value)).toEqual(['static'])
  })
})
