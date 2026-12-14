import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { computed, domFrom, parseSheet } from '../../../../../test/css-contract'
import type { StyleRule } from '../../../../../test/css-contract'

/**
 * Hợp đồng CSS cho các sửa lỗi tràn chữ (review PR #45, mục I2/I3).
 * jsdom không tính layout nên không đo được `wordBreak` thật; bằng chứng đo nằm ở ui/F5/checks.md.
 * Guard dựng DOM đại diện rồi dùng `Element.matches` của jsdom để chọn rule khớp phần tử,
 * xét @media theo viewport và thứ tự nguồn (bản sau / !important thắng). Đây là xấp xỉ có chủ đích,
 * không mô phỏng đầy đủ specificity của CSS cascade.
 */
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
const stylesCss = read('../../styles.css')
const workspaceCss = read('./workspace.css')
const sheets = (styles: string, workspace: string): StyleRule[] => [
  ...parseSheet(styles, 'styles.css').rules,
  ...parseSheet(workspace, 'workspace.css').rules,
]
const rules = sheets(stylesCss, workspaceCss)

const doc = domFrom(`
  <div class="workspace-shell">
    <div class="tabs"><button class="tab active">Thẻ</button></div>
    <div class="report-view"><section><table><tbody><tr><td class="mono">đường/dẫn/rất/dài</td><td>Ô khác</td></tr></tbody></table></section></div>
  </div>`)
const pathCell = doc.querySelector('td.mono') as Element
const tabsBar = doc.querySelector('.tabs') as Element

const NARROW = /max-width\s*:\s*1100px/

function checkLayout(rs: StyleRule[]): string[] {
  const errors: string[] = []
  for (const width of [1280, 1024]) {
    if (computed(rs, pathCell, 'word-break', width)?.value !== 'normal') errors.push(`word-break hiệu lực trên ô đường dẫn td.mono (${width}px) không còn normal`)
  }
  // Hợp đồng cấu trúc tường minh: rule đặt word-break cho td.mono phải còn tồn tại.
  if (!rs.some((r) => r.matches(pathCell) && r.value('word-break') === 'normal')) errors.push('thiếu rule .report-view … td.mono đặt word-break: normal')

  if (!rs.some((r) => r.media !== null && NARROW.test(r.media) && r.matches(tabsBar) && r.value('flex-wrap') !== '')) {
    errors.push('thiếu rule .tabs đặt flex-wrap trong @media max-width:1100px')
  }
  for (const width of [1100, 1024, 800]) {
    if (computed(rs, tabsBar, 'flex-wrap', width)?.value !== 'wrap') errors.push(`flex-wrap hiệu lực của .tabs ở ${width}px không còn wrap`)
  }
  return errors
}

describe('CSS bảng Báo cáo (I2)', () => {
  it('ô đường dẫn trong bảng Báo cáo không bị .mono bẻ giữa từ', () => {
    expect(checkLayout(rules)).toEqual([])
  })

  it('đối chứng R1: rule word-break:break-all chèn SAU rule gốc phải làm guard đỏ', () => {
    const override = parseSheet('.workspace-shell .report-view td.mono { word-break: break-all }').rules
    expect(checkLayout([...rules, ...override]).some((e) => e.includes('word-break'))).toBe(true)
  })

  it('đối chứng R2: đổi tên class td.mono → td.monospace phải làm guard đỏ (không khớp substring)', () => {
    expect(checkLayout(sheets(stylesCss, workspaceCss.replace('td.mono', 'td.monospace'))).some((e) => e.includes('word-break'))).toBe(true)
  })

  it('đối chứng R5: `.report-view td { word-break: break-all !important }` thắng td.mono phải làm guard đỏ', () => {
    const override = parseSheet('.report-view td { word-break: break-all !important }').rules
    expect(checkLayout([...rules, ...override]).some((e) => e.includes('word-break'))).toBe(true)
  })

  it('rule break-all chỉ áp lên ô khác (không phải td.mono) thì guard vẫn xanh', () => {
    const other = parseSheet('.report-view td:not(.mono) { word-break: break-all } .other td { word-break: break-all }').rules
    expect(checkLayout([...rules, ...other])).toEqual([])
  })

  it('không khoá khoảng trắng/thứ tự: biến thể xuống dòng và đổi thứ tự vẫn đạt', () => {
    const variant = [
      '.workspace-shell .report-view',
      '  td.mono { word-break : normal; overflow-wrap: anywhere }',
      '@media(max-width:1100px) {',
      '  .tab { padding: 8px 9px }',
      '  .tabs { flex-wrap : wrap; overflow-x: visible }',
      '}',
    ].join('\n')
    expect(checkLayout(parseSheet(variant).rules)).toEqual([])
  })
})

describe('CSS thanh thẻ workspace (I3)', () => {
  it('ở ≤1100px thanh thẻ cho xuống dòng thay vì cắt nhãn thẻ cuối', () => {
    expect(checkLayout(rules)).toEqual([])
  })

  it('đối chứng R4: .tabs bị ghi đè flex-wrap:nowrap phía sau trong @media 1100 phải làm guard đỏ', () => {
    const override = parseSheet('@media (max-width: 1100px) { .tabs { flex-wrap: nowrap } }').rules
    expect(checkLayout([...rules, ...override]).some((e) => e.includes('flex-wrap'))).toBe(true)
  })

  it('đối chứng R6: `.tabs { flex-wrap: nowrap }` ngoài @media nối SAU sheet thắng ở 1100px phải làm guard đỏ', () => {
    const override = parseSheet('.tabs { flex-wrap: nowrap }').rules
    expect(checkLayout([...rules, ...override]).some((e) => e.includes('flex-wrap'))).toBe(true)
  })

  it('đối chứng R7: @media hẹp hơn (max-width:800px) đè nowrap chỉ làm guard đỏ ở 800px, không ảnh hưởng 1100/1024px', () => {
    const override = parseSheet('@media (max-width: 800px) { .tabs { flex-wrap: nowrap } }').rules
    const errors = checkLayout([...rules, ...override]).filter((e) => e.includes('flex-wrap'))
    expect(errors.some((e) => e.includes('800px'))).toBe(true)
    expect(errors.some((e) => e.includes('1024px') || e.includes('1100px'))).toBe(false)
  })

  it('@media không liên quan (min-width:1200px, print) đè nowrap thì guard vẫn xanh', () => {
    const override = parseSheet('@media (min-width: 1200px) { .tabs { flex-wrap: nowrap } } @media print { .tabs { flex-wrap: nowrap } }').rules
    expect(checkLayout([...rules, ...override])).toEqual([])
  })
})

describe('CSS thẻ Kiến trúc: thanh điều khiển không đè nhau', () => {
  const arch = read('../../features/architecture/archPattern.css')

  it('hàng điều khiển nằm trong dòng chảy, không đặt nổi theo toạ độ cố định', () => {
    const tools = /\.arch-tools\s*\{([^}]*)\}/.exec(arch)
    expect(tools, 'cần rule .arch-tools').not.toBeNull()
    expect(tools?.[1]).not.toMatch(/position\s*:\s*(absolute|fixed)/)
    expect(tools?.[1]).toMatch(/flex-wrap\s*:\s*wrap/)
  })

  it('chú giải là một hàng riêng dưới sơ đồ', () => {
    const positions = rules
      .filter((rule) => /\.arch-canvas \.legend$/.test(rule.selector))
      .map((rule) => rule.value('position'))
      .filter(Boolean)
    expect(positions).toEqual(['static'])
  })
})
