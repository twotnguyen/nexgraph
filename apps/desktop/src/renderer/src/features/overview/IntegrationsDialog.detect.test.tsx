// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { DetectedAgent } from '@nexgraph/contracts/runtime-agents'
import { installNexgraph, project } from '../../test-utils'
import { IntegrationsDialog } from './IntegrationsDialog'

const TEN: Partial<Record<DetectedAgent['id'], string>> = {
  claude: 'Claude Code', codex: 'Codex CLI', gemini: 'Gemini CLI', cursor: 'Cursor', opencode: 'OpenCode'
}
const agent = (over: Partial<DetectedAgent> & { id: DetectedAgent['id'] }): DetectedAgent => ({
  ten: TEN[over.id] ?? over.id,
  installed: true, nexgraphConfigured: false, ...over
})

describe('IntegrationsDialog — AI agent đã cài (W4.3)', () => {
  it('hiển thị đủ ba trạng thái và chỉ agent đã cài/chưa nối có nút Nối NexGraph', async () => {
    const detected = [
      agent({ id: 'claude', nexgraphConfigured: true, binaryPath: '/bin/claude' }),
      agent({ id: 'codex', binaryPath: '/bin/codex' }),
      agent({ id: 'cursor', installed: false, ten: 'Cursor' })
    ]
    installNexgraph({
      mcp: { plan: vi.fn(async () => []) },
      integrations: { detectAgents: vi.fn(async () => detected) }
    })
    render(<IntegrationsDialog project={project()} onClose={() => {}} />)
    const claudeRow = await screen.findByRole('listitem', { name: 'Claude Code' })
    const codexRow = screen.getByRole('listitem', { name: 'Codex CLI' })
    const cursorRow = screen.getByRole('listitem', { name: 'Cursor' })
    expect(within(claudeRow).getByText('Đã cài · Đã nối NexGraph')).toBeInTheDocument()
    expect(within(codexRow).getByText('Đã cài · Chưa nối')).toBeInTheDocument()
    expect(within(cursorRow).getByText('Không thấy')).toBeInTheDocument()
    expect(within(claudeRow).queryByRole('button', { name: 'Nối NexGraph' })).toBeNull()
    expect(within(codexRow).getByRole('button', { name: 'Nối NexGraph' })).toBeInTheDocument()
    expect(within(cursorRow).queryByRole('button', { name: 'Nối NexGraph' })).toBeNull()
  })

  it('Nối NexGraph gọi luồng apply sẵn có ở phạm vi dự án rồi dò lại và đổi trạng thái', async () => {
    let configured = false
    const detectAgents = vi.fn(async () => [agent({ id: 'codex', nexgraphConfigured: configured, binaryPath: '/bin/codex' })])
    const apply = vi.fn(async () => { configured = true; return [] })
    installNexgraph({ mcp: { plan: vi.fn(async () => []), apply }, integrations: { detectAgents } })
    render(<IntegrationsDialog project={project({ project_id: 'p1' })} onClose={() => {}} />)
    const row = await screen.findByRole('listitem', { name: 'Codex CLI' })
    await userEvent.click(within(row).getByRole('button', { name: 'Nối NexGraph' }))
    await waitFor(() => expect(apply).toHaveBeenCalledWith('codex', 'p1', { scope: 'project' }))
    expect(detectAgents).toHaveBeenLastCalledWith('p1', { refresh: true })
    await waitFor(() => expect(within(screen.getByRole('listitem', { name: 'Codex CLI' })).getByText('Đã cài · Đã nối NexGraph')).toBeInTheDocument())
  })

  it('nút Dò lại gọi detectAgents với refresh và cập nhật danh sách', async () => {
    const detectAgents = vi.fn()
      .mockResolvedValueOnce([agent({ id: 'cursor', installed: false, ten: 'Cursor' })])
      .mockResolvedValueOnce([agent({ id: 'cursor', installed: true, ten: 'Cursor', binaryPath: '/bin/cursor' })])
    installNexgraph({ mcp: { plan: vi.fn(async () => []) }, integrations: { detectAgents } })
    render(<IntegrationsDialog project={project()} onClose={() => {}} />)
    const row = await screen.findByRole('listitem', { name: 'Cursor' })
    expect(within(row).getByText('Không thấy')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Dò lại' }))
    await waitFor(() => expect(detectAgents).toHaveBeenLastCalledWith('p1', { refresh: true }))
    await waitFor(() => expect(within(screen.getByRole('listitem', { name: 'Cursor' })).getByText('Đã cài · Chưa nối')).toBeInTheDocument())
  })
})
