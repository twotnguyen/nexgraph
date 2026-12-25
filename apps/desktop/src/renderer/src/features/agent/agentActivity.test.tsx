// @vitest-environment jsdom
import { createRef } from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import {
  buildActivityTimeline,
  PreviewMediaRegistry,
  sharedAnimationDelayMs,
  toPublicActivityReport
} from './agentActivity'
import { AgentMessageList, CHAT_WINDOW_SIZE } from './AgentMessageList'
import { TaskInspector } from './TaskInspector'
import type { AgentMsg } from './agentPanelModel'

vi.mock('../editor/monaco', () => ({
  languageFor: () => 'typescript',
  createDiffEditor: () => ({ dispose: vi.fn() })
}))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('G020 J06: reducer dòng thời gian, đồng hồ chung, phân cửa sổ & TaskInspector', () => {
  it('mốc so sánh G020: {toolCalls: 2, complete: 1, interrupted: 1}, khử phát lại và lọc suy luận riêng tư', () => {
    const timeline = buildActivityTimeline(
      'sess-A',
      [
        { sessionId: 'sess-A', turnId: 't1', kind: 'thinking', text: 'SECRET_REASONING' },
        { sessionId: 'sess-A', turnId: 't1', kind: 'text', text: 'HIDDEN_PRIVATE', private: true },
        { eventId: 'ev-1', sessionId: 'sess-A', turnId: 't1', callId: 'c1', kind: 'tool_start', toolName: 'search', timestamp: 10 },
        { eventId: 'ev-1', sessionId: 'sess-A', turnId: 't1', callId: 'c1', kind: 'tool_start', toolName: 'search', timestamp: 12 },
        { eventId: 'ev-2', sessionId: 'sess-A', turnId: 't1', callId: 'c1', kind: 'tool_end', toolName: 'search', isError: false, timestamp: 50 },
        { eventId: 'ev-3', sessionId: 'sess-A', turnId: 't1', kind: 'turn_end', text: 'Tìm thấy 3 nút.', timestamp: 60 },
        { eventId: 'ev-4', sessionId: 'sess-A', turnId: 't2', callId: 'c2', kind: 'tool_start', toolName: 'get_impact', timestamp: 100 },
        { eventId: 'ev-5', sessionId: 'sess-A', turnId: 't2', kind: 'stream_lost', timestamp: 120 },
        // Sự kiện kết thúc đến muộn sau khi đã mất luồng không được biến thành completed
        { eventId: 'ev-6', sessionId: 'sess-A', turnId: 't2', callId: 'c2', kind: 'tool_end', toolName: 'get_impact', isError: false, timestamp: 150 }
      ],
      { finalizeUnclosed: true, now: 200 }
    )

    expect(timeline.stats).toEqual({ toolCalls: 2, complete: 1, interrupted: 1, failed: 0, running: 0 })
    const report = toPublicActivityReport(timeline)
    expect(JSON.stringify(report)).not.toContain('SECRET_REASONING')
    expect(JSON.stringify(report)).not.toContain('HIDDEN_PRIVATE')
    expect(report.turns[1]?.status).toBe('interrupted')
  })

  it('nhóm ở mức lượt khi thiếu callId và gắn cờ giải thích rõ giới hạn', () => {
    const timeline = buildActivityTimeline('sess-A', [
      { eventId: 'a1', sessionId: 'sess-A', turnId: 't1', kind: 'tool_start', toolName: 'read_code', timestamp: 10 },
      { eventId: 'a2', sessionId: 'sess-A', turnId: 't1', kind: 'tool_end', toolName: 'read_code', timestamp: 25 }
    ])
    const report = toPublicActivityReport(timeline)
    expect(report.hasTurnLevelGroupingNote).toBe(true)
    expect(report.turns[0]?.calls[0]?.groupedAtTurnLevel).toBe(true)
  })

  it('đồng hồ animation trả độ trễ âm nhất quán trên cùng chu kỳ và giải phóng blob URL khi cắt/đóng', () => {
    const d1 = sharedAnimationDelayMs(750, 10_000)
    const d2 = sharedAnimationDelayMs(750, 10_750)
    expect(d1).toBe(d2)

    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const media = new PreviewMediaRegistry()
    media.register({ id: 'img-1', url: 'blob:nexgraph/1', file: 'a.png', sessionId: 'sess-A' })
    media.register({ id: 'img-2', url: 'blob:nexgraph/2', file: 'b.png', sessionId: 'sess-B' })
    media.revokeBySession('sess-A')
    expect(revokeSpy).toHaveBeenCalledWith('blob:nexgraph/1')
    expect(revokeSpy).not.toHaveBeenCalledWith('blob:nexgraph/2')
    media.revokeAll()
    expect(revokeSpy).toHaveBeenCalledWith('blob:nexgraph/2')
  })

  it('AgentMessageList phân cửa sổ cho danh sách chat dài và nạp thêm tin cũ khi bấm', async () => {
    installNexgraph()
    const msgs: AgentMsg[] = Array.from({ length: CHAT_WINDOW_SIZE + 15 }, (_, idx) => ({
      id: `m-${idx}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `Tin nhắn số ${idx}`,
      citations: [],
      tools: []
    })) as AgentMsg[]

    render(
      <AgentMessageList
        projectId="p1"
        projectName="demo"
        sessionId="s1"
        cfg={{ baseUrl: 'https://api.example.com', model: 'm1', hasKey: true }}
        dormant={false}
        configured
        modeLocked={false}
        msgs={msgs}
        busy={false}
        draft=""
        tool={null}
        openTools={null}
        listRef={createRef<HTMLDivElement>()}
        onScrollFollow={vi.fn()}
        onPickStarter={vi.fn()}
        onOpenConnect={vi.fn()}
        onOpenCode={vi.fn()}
        onHighlight={vi.fn()}
        onToggleTools={vi.fn()}
      />
    )

    expect(screen.queryByText('Tin nhắn số 0')).not.toBeInTheDocument()
    expect(screen.getByText(`Tin nhắn số ${CHAT_WINDOW_SIZE + 14}`)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Hiển thị thêm 15 tin nhắn cũ hơn' }))
    expect(screen.getByText('Tin nhắn số 0')).toBeInTheDocument()
  })

  it('TaskInspector hỗ trợ đọc thêm đoạn ẩn theo offset và giải phóng blob ảnh khi đóng', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const onReadArtifact = vi.fn(async () => ({
      artifactId: 'art_demo12345678901234',
      projectId: 'p1',
      sessionId: 's1',
      offset: 100,
      length: 12,
      totalBytes: 112,
      text: 'ĐOẠN_GIỮA_OK',
      hasMore: false,
      nextOffset: null,
      expiresAt: Date.now() + 60_000
    }))

    const { unmount, rerender } = render(
      <TaskInspector
        inspection={{
          id: 'ins-1',
          title: 'search',
          text: 'PHẦN_ĐẦU',
          artifactId: 'art_demo12345678901234',
          hiddenBytes: 512,
          nextOffset: 100,
          onReadArtifact
        }}
      />
    )

    expect(screen.getByText('Đã ẩn 512 byte')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Mở đoạn ẩn' }))
    await waitFor(() => expect(onReadArtifact).toHaveBeenCalledWith('art_demo12345678901234', 100))
    expect(screen.getByText(/ĐOẠN_GIỮA_OK/)).toBeInTheDocument()

    rerender(
      <TaskInspector
        inspection={{
          id: 'ins-img',
          title: 'chart.png',
          imageUrl: 'blob:nexgraph/preview-chart'
        }}
      />
    )
    unmount()
    expect(revokeSpy).toHaveBeenCalledWith('blob:nexgraph/preview-chart')
  })
})
