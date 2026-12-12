import { describe, expect, it } from 'vitest'
import type { DbDependencyEdge, DbDependencyTable } from '@nexgraph/contracts/db-types'
import {
  buildDependencyFlow,
  DEP_CYCLE_GAP_X,
  DEP_GUTTER,
  DEP_NODE_H,
  DEP_NODE_W,
  layoutDependency,
  pickDepHandles,
  type DepBox
} from './dependencyLayout'

function t(label: string, rank: number, over: Partial<DbDependencyTable> = {}): DbDependencyTable {
  return {
    id: `db:public.${label}`,
    label,
    schema: 'public',
    full_name: `public.${label}`,
    kind: 'table',
    rank,
    fan_in: 0,
    fan_out: 0,
    in_cycle: false,
    cycle: null,
    self_reference: false,
    ...over
  }
}

function e(from: string, to: string, over: Partial<DbDependencyEdge> = {}): DbDependencyEdge {
  return { id: `dep:db:public.${from}>db:public.${to}`, from: `db:public.${from}`, to: `db:public.${to}`, columns: [`${to}ID`], on_delete: ['NO ACTION'], in_cycle: false, ...over }
}

const id = (label: string) => `db:public.${label}`

describe('bố cục Phụ thuộc và thứ tự', () => {
  it('mỗi hạng một dải, hạng nhỏ ở trên và các dải không chồng nhau', () => {
    const tables = [t('Order', 1), t('User', 0), t('OrderItem', 2)]
    const layout = layoutDependency(tables, [e('Order', 'User'), e('OrderItem', 'Order')])
    expect(layout.bands.map((b) => b.rank)).toEqual([0, 1, 2])
    const ys = layout.bands.map((b) => b.y)
    expect([...ys].sort((a, b) => a - b)).toEqual(ys)
    layout.bands.forEach((band, i) => {
      if (i > 0) expect(band.y).toBeGreaterThanOrEqual(layout.bands[i - 1].y + layout.bands[i - 1].height)
    })
    expect(layout.boxes[id('User')].y).toBeLessThan(layout.boxes[id('Order')].y)
    expect(layout.boxes[id('Order')].y).toBeLessThan(layout.boxes[id('OrderItem')].y)
    expect(layout.height).toBe(layout.bands[2].y + layout.bands[2].height)
  })

  it('mọi bảng nằm trong khung dải của hạng mình, bên phải cột nhãn hạng', () => {
    const layout = layoutDependency([t('A', 0), t('B', 0), t('C', 1)], [e('C', 'A')])
    for (const band of layout.bands) {
      for (const bid of band.ids) {
        const box = layout.boxes[bid]
        expect(box.x).toBeGreaterThanOrEqual(DEP_GUTTER)
        expect(box.x + box.width).toBeLessThanOrEqual(band.x + band.width)
        expect(box.y).toBeGreaterThanOrEqual(band.y)
        expect(box.y + box.height).toBeLessThanOrEqual(band.y + band.height)
      }
    }
  })

  it('hạng 0 xếp theo tên không phân biệt hoa thường', () => {
    const layout = layoutDependency([t('zeta', 0), t('Alpha', 0), t('beta', 0)], [])
    const order = Object.keys(layout.boxes).sort((a, b) => layout.boxes[a].x - layout.boxes[b].x)
    expect(order).toEqual([id('Alpha'), id('beta'), id('zeta')])
  })

  it('bảng con đứng gần bảng cha của nó: xếp theo trung bình vị trí bảng cha, không theo tên', () => {
    // X < Y theo tên, nhưng X trỏ tới C (bên phải) còn Y trỏ tới A (bên trái) nên Y phải đứng trước X.
    const layout = layoutDependency([t('A', 0), t('B', 0), t('C', 0), t('X', 1), t('Y', 1)], [e('X', 'C'), e('Y', 'A')])
    expect(layout.boxes[id('Y')].x).toBeLessThan(layout.boxes[id('X')].x)
  })

  it('dải hẹp được căn giữa theo dải rộng nhất', () => {
    const layout = layoutDependency([t('A', 0), t('B', 0), t('C', 0), t('D', 1)], [e('D', 'B')])
    const wide = layout.bands[0]
    const centerOf = (ids: string[]) => {
      const xs = ids.map((i) => layout.boxes[i])
      return (Math.min(...xs.map((b) => b.x)) + Math.max(...xs.map((b) => b.x + b.width))) / 2
    }
    expect(centerOf(layout.bands[1].ids)).toBeCloseTo(centerOf(wide.ids), 5)
  })

  it('dải quá dài xuống dòng, đọc theo hàng và không chồng nhau', () => {
    const tables = Array.from({ length: 10 }, (_, i) => t(`T${String(i).padStart(2, '0')}`, 0))
    const layout = layoutDependency(tables, [], 4)
    const boxes = tables.map((x) => layout.boxes[x.id])
    expect(new Set(boxes.map((b) => b.y)).size).toBe(3)
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i]
        const b = boxes[j]
        const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
        expect(overlap).toBe(false)
      }
    }
    // Đọc theo hàng: T00..T03 hàng 1, T04..T07 hàng 2, T08..T09 hàng 3.
    expect(layout.boxes[id('T04')].y).toBeGreaterThan(layout.boxes[id('T03')].y)
    expect(layout.boxes[id('T03')].x).toBeGreaterThan(layout.boxes[id('T02')].x)
    expect(layout.bands[0].height).toBeGreaterThanOrEqual(3 * DEP_NODE_H)
  })

  it('lọc bớt bảng thì dải trống biến mất nhưng nhãn hạng vẫn là hạng thật', () => {
    const layout = layoutDependency([t('A', 0), t('Z', 3)], [])
    expect(layout.bands.map((b) => b.rank)).toEqual([0, 3])
  })

  it('không có bảng thì không có dải', () => {
    expect(layoutDependency([], [])).toMatchObject({ boxes: {}, bands: [], width: DEP_GUTTER + 24, height: 0 })
  })

  it('chọn điểm nối theo vị trí', () => {
    const at = (x: number, y: number): DepBox => ({ x, y, width: DEP_NODE_W, height: DEP_NODE_H })
    // Bảng con ở dưới bảng cha: đỉnh con -> đáy cha.
    expect(pickDepHandles(at(0, 200), at(0, 0))).toEqual({ sourceHandle: 'st', targetHandle: 'tb' })
    // Vòng khoá ngoại có thể đặt bảng con ở trên bảng cha: đáy con -> đỉnh cha.
    expect(pickDepHandles(at(0, 0), at(0, 200))).toEqual({ sourceHandle: 'sb', targetHandle: 'tt' })
    // Cùng dòng và kề nhau: nối cạnh bên theo hướng.
    expect(pickDepHandles(at(0, 0), at(DEP_NODE_W + 24, 0))).toEqual({ sourceHandle: 'sr', targetHandle: 'tl' })
    expect(pickDepHandles(at(DEP_NODE_W + 24, 0), at(0, 0))).toEqual({ sourceHandle: 'sl', targetHandle: 'tr' })
    expect(pickDepHandles(at(0, 0), at(DEP_NODE_W + DEP_CYCLE_GAP_X, 0))).toEqual({ sourceHandle: 'sr', targetHandle: 'tl' })
  })

  it('cùng dòng nhưng không kề nhau (vòng từ ba bảng): đi vòng phía trên, không cắt qua bảng ở giữa', () => {
    const at = (x: number): DepBox => ({ x, y: 0, width: DEP_NODE_W, height: DEP_NODE_H })
    const far = 2 * DEP_NODE_W + 2 * 24
    expect(pickDepHandles(at(0), at(far))).toEqual({ sourceHandle: 'st', targetHandle: 'tt' })
    expect(pickDepHandles(at(far), at(0))).toEqual({ sourceHandle: 'st', targetHandle: 'tt' })
  })

  it('hai bảng cùng một vòng đứng kề nhau và cách nhau khe rộng hơn bình thường', () => {
    const cyc = { in_cycle: true, cycle: 0 }
    const tables = [t('A_plain', 0), t('B_x', 0, cyc), t('C_y', 0, cyc), t('D_plain', 0)]
    const { boxes } = layoutDependency(tables, [e('B_x', 'C_y', { in_cycle: true }), e('C_y', 'B_x', { in_cycle: true })])
    const ordered = Object.keys(boxes).sort((p, q) => boxes[p].x - boxes[q].x)
    const gaps = ordered.slice(1).map((key, i) => ({ pair: [ordered[i], key], gap: boxes[key].x - (boxes[ordered[i]].x + DEP_NODE_W) }))
    for (const { pair, gap } of gaps) {
      const sameCycle = pair.includes(id('B_x')) && pair.includes(id('C_y'))
      expect(gap).toBe(sameCycle ? DEP_CYCLE_GAP_X : 24)
    }
    expect(gaps.some(({ gap }) => gap === DEP_CYCLE_GAP_X)).toBe(true)
  })

  it('thành viên của một vòng luôn đứng liền nhau dù thứ tự tên hay vị trí bảng cha xếp chúng xa nhau', () => {
    const cyc = { in_cycle: true, cycle: 0 }
    // M1 (cha ở trái) và M2 (cha ở phải) cùng vòng nhưng có bảng thường N nằm giữa theo trọng tâm cha.
    const tables = [t('P_left', 0), t('P_mid', 0), t('P_right', 0), t('M1', 1, cyc), t('N', 1), t('M2', 1, cyc)]
    const edges = [e('M1', 'P_left'), e('N', 'P_mid'), e('M2', 'P_right'), e('M1', 'M2', { in_cycle: true }), e('M2', 'M1', { in_cycle: true })]
    const { boxes } = layoutDependency(tables, edges)
    const xs = ['M1', 'N', 'M2'].map((l) => [l, boxes[id(l)].x] as const).sort((a, b) => a[1] - b[1]).map(([l]) => l)
    expect(Math.abs(xs.indexOf('M1') - xs.indexOf('M2'))).toBe(1)
  })

  it('bề rộng dải đủ chứa dòng có khe vòng rộng hơn', () => {
    const cyc = { in_cycle: true, cycle: 0 }
    const layout = layoutDependency([t('A', 0, cyc), t('B', 0, cyc), t('C', 0, { in_cycle: true, cycle: 1 }), t('D', 0, { in_cycle: true, cycle: 1 })], [])
    const right = Math.max(...Object.values(layout.boxes).map((b) => b.x + b.width))
    expect(layout.width).toBeGreaterThanOrEqual(right)
    expect(Math.min(...Object.values(layout.boxes).map((b) => b.x))).toBeGreaterThanOrEqual(DEP_GUTTER)
  })

  it('dựng luồng: dải ở dưới cùng, đường dẫn đúng điểm nối, đường chạm bảng đang chọn được tô', () => {
    const tables = [t('User', 0), t('Order', 1), t('Cart', 1)]
    const edges = [e('Order', 'User'), e('Cart', 'User')]
    const layout = layoutDependency(tables, edges)
    const flow = buildDependencyFlow({ tables, edges, layout, selectedId: id('Order') })
    expect(flow.nodes.filter((n) => n.type === 'depBand').map((n) => n.id)).toEqual(['band:0', 'band:1'])
    expect(flow.nodes.filter((n) => n.type === 'depBand').every((n) => (n.zIndex ?? 0) < 10 && n.selectable === false)).toBe(true)
    expect(flow.nodes.filter((n) => n.type === 'depTable')).toHaveLength(3)
    const selected = flow.nodes.find((n) => n.id === id('Order'))
    expect((selected?.data as { selected: boolean }).selected).toBe(true)
    expect(flow.edges).toHaveLength(2)
    expect(flow.edges.every((x) => x.sourceHandle === 'st' && x.targetHandle === 'tb')).toBe(true)
    expect(flow.edges.map((x) => (x.data as { highlighted: boolean }).highlighted)).toEqual([true, false])
  })

  it('bỏ đường có đầu mút không được vẽ (bảng bị ẩn)', () => {
    const tables = [t('User', 0), t('Order', 1)]
    const layout = layoutDependency(tables, [])
    const flow = buildDependencyFlow({ tables, edges: [e('Order', 'User'), e('Ghost', 'User')], layout, selectedId: null })
    expect(flow.edges.map((x) => x.source)).toEqual([id('Order')])
  })
})
