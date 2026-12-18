// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LegacyViewFrame, legacyMetrics } from './LegacyViewFrame'

describe('LegacyViewFrame', () => {
  it('gửi ngữ cảnh view cho Hỏi Nex và ghim tóm tắt vào Báo cáo', async () => {
    const onAskNex = vi.fn()
    const onPinReport = vi.fn().mockResolvedValue({})
    render(
      <LegacyViewFrame viewId="graph" title="Đồ thị tri thức" summary="Tóm tắt đồ thị" projectId="p1" confidence="EXTRACTED"
        onAskNex={onAskNex} onPinReport={onPinReport}>
        <div>canvas</div>
      </LegacyViewFrame>
    )
    expect(screen.getByText('canvas')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Hỏi Nex/ }))
    expect(onAskNex).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'graph', title: 'Đồ thị tri thức' }))
    fireEvent.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    await waitFor(() =>
      expect(onPinReport).toHaveBeenCalledWith({
        view_id: 'graph',
        title: 'Đồ thị tri thức',
        kind: 'summary',
        data: { project_id: 'p1', summary: 'Tóm tắt đồ thị', metrics: {} }
      })
    )
  })

  it('không có handler nào thì không hiện thanh hành động', () => {
    render(
      <LegacyViewFrame viewId="map" title="Bản đồ" summary="x" projectId="p1" confidence="INFERRED">
        <div>map</div>
      </LegacyViewFrame>
    )
    expect(screen.queryByRole('button', { name: /Hỏi Nex/ })).toBeNull()
  })
})

describe('LegacyViewFrame — dải tóm tắt', () => {
  it('hiện nhãn tin cậy và chỉ số lấy từ hồ sơ dự án', async () => {
    const loadOverview = vi.fn().mockResolvedValue({
      metrics: { files: 282, loc: 11618, functions: 526, routes: 147, tables: 20, screens: 0, tests: 38, health_score: 79, health_grade: 'C' }
    })
    render(
      <LegacyViewFrame viewId="database" title="Cơ sở dữ liệu" summary="Lược đồ" projectId="p1" confidence="EXTRACTED"
        metricKeys={['tables', 'routes', 'health']} loadOverview={loadOverview}>
        <div>db</div>
      </LegacyViewFrame>
    )
    expect(screen.getByText('Chắc chắn')).toBeInTheDocument()
    expect(await screen.findByText('20')).toBeInTheDocument()
    expect(screen.getByText('147')).toBeInTheDocument()
    expect(screen.getByText('79/100 (C)')).toBeInTheDocument()
    expect(loadOverview).toHaveBeenCalledWith('p1')
  })

  it('legacyMetrics bỏ chỉ số thiếu và định dạng số theo vi-VN', () => {
    expect(legacyMetrics(undefined, ['files'])).toEqual([])
    const items = legacyMetrics(
      { files: 1200, loc: 11618, functions: 3, routes: 0, tables: 0, screens: 0, tests: 0 },
      ['loc', 'health']
    )
    expect(items).toEqual([{ id: 'loc', label: 'LOC', value: '11.618' }])
  })
})
