// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../test-utils'
import { getWorkbenchPanel, type WorkbenchPanelContext } from './workbenchPanels'

describe('workbenchPanels tour panel', () => {
  it('G017 H02: truyền đủ { rebind: true } tới study.listTrails qua onLoadTrails và chuyển tiếp save/resolve/rebind/delete', async () => {
    const user = userEvent.setup()
    const ambiguousTrail = {
      id: 'trail-wb-1',
      project_id: 'p1',
      title: 'Lộ trình workbench',
      steps: [
        {
          step_id: 's1',
          order: 1,
          title: 'Bước 1',
          notes: '',
          file: 'src/a.py',
          node_id: null,
          rebind_status: 'ambiguous' as const,
          candidates: [
            { node_id: 'src/a1.py::fn#function', label: 'fn (a1)', file: 'src/a1.py', kind: 'function', line_start: 4 },
            { node_id: 'src/a2.py::fn#function', label: 'fn (a2)', file: 'src/a2.py', kind: 'function', line_start: 9 }
          ]
        }
      ],
      current_step: 0,
      path: ['s1'],
      notes: '',
      revision: 1,
      updated_at: 1000,
      user_edited_at: 1000,
      needs_resolution: true
    }

    const listTrails = vi.fn(async () => [ambiguousTrail])
    const saveTrail = vi.fn(async (_pid, payload) => ({ ...ambiguousTrail, title: payload.title, revision: 2 }))
    const deleteTrail = vi.fn(async () => {})
    const resolveTrailStep = vi.fn(async (_pid, _tid, _idx, nodeId) => ({
      ...ambiguousTrail,
      steps: [{ ...ambiguousTrail.steps[0], node_id: nodeId, rebind_status: 'bound' as const, candidates: [] }],
      needs_resolution: false
    }))
    const rebindTrail = vi.fn(async () => ambiguousTrail)

    installNexgraph({
      graph: {
        tour: vi.fn(async () => ({
          steps: [
            {
              order: 1,
              kind: 'entry',
              title: 'Điểm vào',
              body: 'Khởi tạo',
              node: {
                id: 'src/a.py::main#function',
                kind: 'function',
                label: 'main',
                qualified_name: 'main',
                language: 'python',
                file: 'src/a.py',
                line_start: 1,
                line_end: 5,
                is_test: false,
                origin: 'ast',
                signature: null,
                community: null
              },
              flow_id: null,
              block_id: null
            }
          ]
        }))
      },
      study: { listTrails, saveTrail, deleteTrail, resolveTrailStep, rebindTrail }
    })

    const panel = getWorkbenchPanel('tour')
    expect(panel).toBeDefined()
    if (!panel) throw new Error('missing tour panel')

    const ctx = {
      projectId: 'p1',
      projectName: 'demo',
      projectPath: '/demo',
      revision: 1,
      dirtyFiles: new Set<string>(),
      findFocus: 0,
      editor: null,
      symbols: [],
      symbolError: null,
      worktreeAvailable: false,
      chatDock: 'right' as const,
      hosted: false,
      openFlow: vi.fn(),
      openArch: vi.fn(),
      openNode: vi.fn(),
      openNodeId: vi.fn(),
      openCode: vi.fn(),
      pickTarget: false,
      previewCode: vi.fn(),
      pinFile: vi.fn(),
      closeFile: vi.fn(),
      renamePath: vi.fn(),
      trashPath: vi.fn(),
      showSubgraph: vi.fn(),
      openDiff: vi.fn(),
      nodeImpact: null,
      impactPending: false,
      changes: null,
      changesLoading: false,
      changesError: null,
      reloadChanges: vi.fn(),
      reloadImpact: vi.fn(),
      clearImpact: vi.fn()
    } as unknown as WorkbenchPanelContext

    render(<div>{panel.render(ctx)}</div>)

    await waitFor(() => expect(listTrails).toHaveBeenCalledWith('p1', { rebind: true }))
    const trailBtn = await screen.findByRole('button', { name: /Lộ trình workbench \(1\) · Cần chọn lại/ })
    await user.click(trailBtn)
    expect(document.querySelector('.tour-rebind-ambiguous')).not.toBeNull()

    await user.click(screen.getByRole('button', { name: 'Gắn lại neo' }))
    expect(rebindTrail).toHaveBeenCalledWith('p1', 'trail-wb-1')

    await user.click(screen.getByRole('button', { name: 'fn (a2) (src/a2.py:9)' }))
    expect(resolveTrailStep).toHaveBeenCalledWith('p1', 'trail-wb-1', 0, 'src/a2.py::fn#function')

    await user.click(screen.getByRole('button', { name: 'Cập nhật hành trình' }))
    expect(saveTrail).toHaveBeenCalledWith('p1', expect.objectContaining({ id: 'trail-wb-1' }))

    await user.click(screen.getByRole('button', { name: 'Xoá hành trình Lộ trình workbench' }))
    expect(deleteTrail).toHaveBeenCalledWith('p1', 'trail-wb-1')
  })
})
