// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { LegacyViewFrame } from './LegacyViewFrame'

describe('LegacyViewFrame', () => {
  it('gửi ngữ cảnh view cho Hỏi Nex và ghim tóm tắt vào Báo cáo', async () => {
    const onAskNex = vi.fn()
    const onPinReport = vi.fn().mockResolvedValue({})
    render(
      <LegacyViewFrame viewId="graph" title="Đồ thị tri thức" summary="Tóm tắt đồ thị" projectId="p1"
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
        data: { project_id: 'p1', summary: 'Tóm tắt đồ thị' }
      })
    )
  })

  it('không có handler nào thì không hiện thanh hành động', () => {
    render(
      <LegacyViewFrame viewId="map" title="Bản đồ" summary="x" projectId="p1">
        <div>map</div>
      </LegacyViewFrame>
    )
    expect(screen.queryByRole('button', { name: /Hỏi Nex/ })).toBeNull()
  })
})
