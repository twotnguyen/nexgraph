import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { compounds, effective, matchesClass, parseSheet } from '../../../../../test/css-contract'
import type { StyleRule } from '../../../../../test/css-contract'

/**
 * Hợp đồng CSS cho các sửa lỗi tràn chữ (review PR #45, mục I2/I3).
 * jsdom không tính layout nên không đo được `wordBreak` thật; bằng chứng đo nằm ở ui/F5/checks.md.
 * Parse riêng từng sheet bằng CSSOM; kiểm cascade thật (bản sau / !important thắng) để không bỏ lọt override.
 */
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8')
const stylesCss = read('../../styles.css')
const workspaceCss = read('./workspace.css')
const rules: StyleRule[] = [...parseSheet(stylesCss, 'styles.css').rules, ...parseSheet(workspaceCss, 'workspace.css').rules]

/** Rule có compound `.report-view` và compound `td.mono` (ô đường dẫn) cùng selector, td.mono đứng sau. */
function isReportPathCell(rule: StyleRule): boolean {
  const parts = compounds(rule.selector)
  const view = parts.findIndex((c) => matchesClass(c, 'report-view'))
  const cell = parts.findIndex((c) => /^td\./.test(c) && matchesClass(c, 'mono'))
  return view >= 0 && cell > view
}

/** Rule `.tabs` (chính xác, không phải `.tab`) nằm trong @media max-width:1100px. */
function isNarrowTabs(rule: StyleRule): boolean {
  return rule.media !== null && /max-width\s*:\s*1100px/.test(rule.media) && rule.selector.split(',').some((s) => s.trim() === '.tabs')
}

function checkLayout(rs: StyleRule[]): string[] {
  const errors: string[] = []
  const cells = rs.filter(isReportPathCell)
  if (cells.length === 0) errors.push('thiếu rule .report-view … td.mono đặt word-break: normal')
  else if (effective(cells, 'word-break')?.value !== 'normal') errors.push('word-break hiệu lực trên ô đường dẫn không còn normal')

  const tabs = rs.filter(isNarrowTabs)
  if (tabs.length === 0) errors.push('thiếu rule .tabs trong @media max-width:1100px')
  else if (effective(tabs, 'flex-wrap')?.value !== 'wrap') errors.push('flex-wrap hiệu lực của .tabs ở ≤1100px không còn wrap')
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
    const renamed = parseSheet(workspaceCss.replace('td.mono', 'td.monospace'), 'workspace.css').rules
    expect(checkLayout([...parseSheet(stylesCss, 'styles.css').rules, ...renamed]).some((e) => e.includes('word-break'))).toBe(true)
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
})
