// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { DbCrudMatrix, DbUsageRef } from '@nexgraph/contracts/db-types'
import { stageSvg, visibleRect } from './capture'
import { fileName } from './crudView'
import { flowMethod } from './flowView'
import { flowSummary } from './flowFixtures'
import { wrapLabel } from './sequenceLayout'
import { groupUsageByFunction } from './usageGroups'

describe('hàm thuần của góc nhìn hành vi', () => {
  it('flowMethod chỉ đọc method của luồng HTTP', () => {
    expect(flowMethod(flowSummary(1, 'a', [], { detail: 'POST /sign-up' }))).toBe('POST')
    expect(flowMethod(flowSummary(2, 'b', [], { kind: 'cli', detail: 'POST /sign-up' }))).toBeNull()
    expect(flowMethod(flowSummary(3, 'c', []))).toBeNull()
  })

  it('wrapLabel giữ tối đa hai dòng', () => {
    expect(wrapLabel('short', 12)).toEqual(['short'])
    const lines = wrapLabel('a-very-long-lifeline-name-that-keeps-going-and-going', 14)
    expect(lines).toHaveLength(2)
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(14)
  })

  it('fileName lấy phần cuối của đường dẫn', () => {
    expect(fileName('src/orders/orders.service.ts')).toBe('orders.service.ts')
    expect(fileName('schema.sql')).toBe('schema.sql')
  })

  it('visibleRect cắt theo cửa sổ và trả null khi không còn gì nhìn thấy', () => {
    const viewport = { width: 800, height: 600 }
    expect(visibleRect({ left: -20, top: 50.6, right: 900, bottom: 700 }, viewport)).toEqual({ x: 0, y: 50, width: 800, height: 550 })
    expect(visibleRect({ left: 900, top: 0, right: 1000, bottom: 100 }, viewport)).toBeNull()
  })

  it('stageSvg dựng trọn sơ đồ lớn hơn cửa sổ, báo đúng độ thu nhỏ và dọn sạch sau khi chụp', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('class', 'db-dfd-svg')
    svg.setAttribute('viewBox', '0 0 768 1568')
    svg.setAttribute('style', 'min-width: 600px')
    const stage = stageSvg(svg, { width: 1000, height: 800 }, false)
    expect(stage?.rect).toEqual({ x: 0, y: 0, width: 400, height: 800 })
    expect(stage?.scale).toBe(2)
    const copy = document.querySelector<SVGSVGElement>('.db-capture-stage svg.db-dfd-svg')
    expect(copy?.style.width).toBe('384px')
    expect(copy?.style.height).toBe('784px')
    expect(svg.getAttribute('style')).toBe('min-width: 600px')
    stage?.remove()
    expect(document.querySelector('.db-capture-stage')).toBeNull()
  })

  it('stageSvg không phóng sơ đồ nhỏ và bỏ qua SVG không có viewBox', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    expect(stageSvg(svg, { width: 1000, height: 800 }, false)).toBeNull()
    svg.setAttribute('viewBox', '0 0 300 200')
    const stage = stageSvg(svg, { width: 1000, height: 800 }, false)
    expect(stage).toMatchObject({ rect: { x: 0, y: 0, width: 332, height: 232 }, scale: 1 })
    stage?.remove()
  })

  it('groupUsageByFunction gộp nhiều dòng của một hàm và lấy thao tác từ ma trận theo hàm', () => {
    const ref = (node: string, line: number) => ({ node_id: node, label: node, file: 'src/a.ts', line }) as unknown as DbUsageRef
    const matrix = {
      status: 'ready',
      group: 'function',
      rows: [{ id: 'fn:save', cells: { t: { ops: ['C', 'U'] } } }]
    } as unknown as DbCrudMatrix
    const out = groupUsageByFunction([ref('fn:list', 4)], [ref('fn:save', 9), ref('fn:save', 21)], 't', matrix)
    expect(out).toHaveLength(2)
    const save = out.find((f) => f.nodeId === 'fn:save')
    expect(save?.lines).toHaveLength(2)
    expect(save?.ops).toEqual(['C', 'U'])
    expect(out.find((f) => f.nodeId === 'fn:list')?.ops).toEqual(['R'])
  })
})
