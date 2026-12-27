// @vitest-environment jsdom
import { StrictMode, createRef, useEffect } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../../test-utils'
import { WorkspaceChatDock } from './WorkspaceChatDock'
import { WorkspaceMainViews } from './WorkspaceMainViews'
import {
  closePreviewOverlay,
  openPreviewOverlay,
  releaseProjectOverlayStore,
  resetWorkspaceOverlayStoreForTest,
  revokePreviewAccess
} from './useWorkspaceDockAndTasks'

vi.mock('../../../features/editor/monaco', () => ({
  languageFor: () => 'typescript',
  createMirror: () => ({ setVim: () => {}, setReadOnly: () => {}, onDisposeModel: () => {}, dispose: () => {} }),
  createEditor: () => ({ getValue: () => '', setValue: () => {}, onChange: () => {}, revealLines: () => {}, dispose: () => {}, setReadOnly: () => {} }),
  createDiffEditor: () => ({ dispose: vi.fn() })
}))

vi.mock('../../../features/project-overview/ProjectOverviewTab', () => ({
  ProjectOverviewTab: () => <div data-testid="mock-overview">Tổng quan</div>,
  buildOverviewCsv: () => '',
  buildOverviewMarkdown: () => '',
  buildOverviewSvg: () => ''
}))

const target = { runtime: 'nex' as const, provider: 'openai', baseUrl: 'https://api.openai.com/v1', accountId: 'account-a' }

beforeEach(() => {
  resetWorkspaceOverlayStoreForTest()
})

afterEach(() => {
  resetWorkspaceOverlayStoreForTest()
  vi.restoreAllMocks()
})

describe('G020 J10: streaming-safe dock switch & inert preview overlay', () => {
  it('chuyển khung chat giữa dock và vùng giữa khi đang stream giữ một controller, không abort hay nhân đôi listener', async () => {
    const prompt = vi.fn(() => new Promise<void>(() => {}))
    const { api, emitAgent } = installNexgraph({
      ai: { getSettings: vi.fn(async () => ({ ...target, model: 'gpt-5', hasKey: true })), hasConsent: vi.fn(async () => true) },
      agent: { prompt }
    })

    const editorContexts = createRef<Map<string, () => null>>()
    ;(editorContexts as { current: Map<string, () => null> }).current = new Map()

    const mainProps = {
      projectId: 'p1',
      projectName: 'demo',
      revision: 1,
      hidden: false,
      tab: 'overview' as const,
      openSeq: 1,
      pagesStatus: null,
      hasPages: false,
      focus: null,
      highlights: {},
      overlay: null,
      notice: null,
      selected: null,
      menu: null,
      files: [],
      multiBuffers: [],
      previewSide: null,
      previewSideShown: false,
      side: null,
      sideShown: false,
      readOnlyFiles: {},
      lockedFiles: new Set<string>(),
      viewerErrors: {},
      inspections: [],
      collab: { role: null, file: null, peers: 0, share: null, remote: [], error: null },
      diffs: [],
      feedback: null,
      onArchContextChange: vi.fn(),
      onFlowContextChange: vi.fn(),
      onOpenNode: vi.fn(),
      onOpenNodeId: vi.fn(),
      onOpenCode: vi.fn(),
      onOpenArch: vi.fn(),
      onSelectView: vi.fn(),
      onImpactById: vi.fn(),
      onImpactNode: vi.fn(),
      onAskNex: vi.fn(),
      onAskGraph: vi.fn(),
      onSelectGraphNode: vi.fn(),
      onNodeContextMenu: vi.fn(),
      onClearOverlay: vi.fn(),
      onClearSelected: vi.fn(),
      onBackToRoot: vi.fn(),
      onCloseNodeMenu: vi.fn(),
      onFindPathFrom: vi.fn(),
      onOpenExport: vi.fn(),
      onCloseFile: vi.fn(),
      onDirtyChange: vi.fn(),
      onContextReady: vi.fn(),
      onSplitFile: vi.fn(),
      onReadOnlyChange: vi.fn(),
      onLoadError: vi.fn(),
      onSavedAs: vi.fn(),
      onCloseMulti: vi.fn(),
      onClosePreview: vi.fn(),
      onClosePreviewSide: vi.fn(),
      onCloseSide: vi.fn(),
      onCloseDiff: vi.fn(),
      onDismissFeedback: vi.fn()
    }

    const { rerender } = render(
      <>
        <WorkspaceMainViews {...mainProps} />
        <WorkspaceChatDock
          chatId="chat-1"
          projectId="p1"
          projectName="demo"
          chatDock="right"
          chatOpen
          ask={null}
          editorContexts={editorContexts as never}
          beforePrompt={async () => {}}
          onClose={vi.fn()}
          onConnectOpenCode={vi.fn()}
          onInspect={vi.fn()}
          onCloseInspect={vi.fn()}
          onOpenCode={vi.fn()}
          onHighlight={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleDock={vi.fn()}
        />
      </>
    )

    const input = screen.getByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' })
    await waitFor(() => expect(input).toBeEnabled())
    await userEvent.type(input, 'Phân tích luồng đăng nhập{Enter}')
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))

    act(() => emitAgent('p1', { type: 'text', delta: 'Phần 1 ' }))
    expect(screen.getByText('Phần 1')).toBeInTheDocument()

    const listenerCountBefore = (api.agent.onEvent as ReturnType<typeof vi.fn>).mock.calls.length

    // Chuyển khung chat từ dock sang vùng giữa ngay khi đang stream
    await userEvent.click(screen.getByRole('button', { name: 'Mở chat ở vùng giữa' }))
    expect(screen.getByRole('region', { name: 'Khung trò chuyện ở vùng giữa' })).toBeInTheDocument()
    expect(document.querySelector('.ws-center-chat-slot .ws-chat-portal-inner')).not.toBeNull()
    expect(document.querySelector('.ws-dock-slot .ws-chat-portal-inner')).toBeNull()
    expect(api.agent.abort).not.toHaveBeenCalled()
    expect(prompt).toHaveBeenCalledTimes(1)
    expect((api.agent.onEvent as ReturnType<typeof vi.fn>).mock.calls.length).toBe(listenerCountBefore)

    // Đổi bên dock khi đang ở giữa hoặc quay lại dock cũng không làm nhân đôi tin hay huỷ lượt
    rerender(
      <>
        <WorkspaceMainViews {...mainProps} />
        <WorkspaceChatDock
          chatId="chat-1"
          projectId="p1"
          projectName="demo"
          chatDock="left"
          chatOpen
          ask={null}
          editorContexts={editorContexts as never}
          beforePrompt={async () => {}}
          onClose={vi.fn()}
          onConnectOpenCode={vi.fn()}
          onInspect={vi.fn()}
          onCloseInspect={vi.fn()}
          onOpenCode={vi.fn()}
          onHighlight={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleDock={vi.fn()}
        />
      </>
    )

    act(() => emitAgent('p1', { type: 'text', delta: 'và Phần 2' }))
    expect(screen.getAllByText(/Phần 1 và Phần 2/)).toHaveLength(1)
    expect(api.agent.abort).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Đưa chat về thanh bên' }))
    expect(screen.queryByRole('region', { name: 'Khung trò chuyện ở vùng giữa' })).not.toBeInTheDocument()
    expect(api.agent.abort).not.toHaveBeenCalled()
    expect(screen.getByText(/Phần 1 và Phần 2/)).toBeInTheDocument()
  })

  it('mở preview overlay đặt inert lên vùng nền, thu hồi handle và giải phóng blob ảnh khi đóng/thu hồi quyền', async () => {
    installNexgraph()
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const mainProps = {
      projectId: 'p1',
      projectName: 'demo',
      revision: 1,
      hidden: false,
      tab: 'overview' as const,
      openSeq: 1,
      pagesStatus: null,
      hasPages: false,
      focus: null,
      highlights: {},
      overlay: null,
      notice: null,
      selected: null,
      menu: null,
      files: [],
      multiBuffers: [],
      previewSide: null,
      previewSideShown: false,
      side: null,
      sideShown: false,
      readOnlyFiles: {},
      lockedFiles: new Set<string>(),
      viewerErrors: {},
      inspections: [],
      collab: { role: null, file: null, peers: 0, share: null, remote: [], error: null },
      diffs: [],
      feedback: null,
      onArchContextChange: vi.fn(),
      onFlowContextChange: vi.fn(),
      onOpenNode: vi.fn(),
      onOpenNodeId: vi.fn(),
      onOpenCode: vi.fn(),
      onOpenArch: vi.fn(),
      onSelectView: vi.fn(),
      onImpactById: vi.fn(),
      onImpactNode: vi.fn(),
      onAskNex: vi.fn(),
      onAskGraph: vi.fn(),
      onSelectGraphNode: vi.fn(),
      onNodeContextMenu: vi.fn(),
      onClearOverlay: vi.fn(),
      onClearSelected: vi.fn(),
      onBackToRoot: vi.fn(),
      onCloseNodeMenu: vi.fn(),
      onFindPathFrom: vi.fn(),
      onOpenExport: vi.fn(),
      onCloseFile: vi.fn(),
      onDirtyChange: vi.fn(),
      onContextReady: vi.fn(),
      onSplitFile: vi.fn(),
      onReadOnlyChange: vi.fn(),
      onLoadError: vi.fn(),
      onSavedAs: vi.fn(),
      onCloseMulti: vi.fn(),
      onClosePreview: vi.fn(),
      onClosePreviewSide: vi.fn(),
      onCloseSide: vi.fn(),
      onCloseDiff: vi.fn(),
      onDismissFeedback: vi.fn()
    }

    const { container } = render(<WorkspaceMainViews {...mainProps} />)
    const bg = container.querySelector('.ws-main-background') as HTMLElement

    let opened!: ReturnType<typeof openPreviewOverlay>
    act(() => {
      opened = openPreviewOverlay('p1', {
        kind: 'image',
        file: 'assets/arch.png',
        title: 'arch.png',
        imageUrl: 'blob:nexgraph/arch-img'
      })
    })
    expect(opened.ok).toBe(true)
    const handleId = opened.ok ? opened.handleId : ''
    expect(screen.getByRole('dialog', { name: 'arch.png' })).toBeInTheDocument()
    expect(bg.hasAttribute('inert')).toBe(true)
    expect(bg.inert).toBe(true)

    // Đóng qua thu hồi quyền: gỡ inert, giải phóng blob URL, và từ chối mở lại bằng handle cũ hoặc tệp đã thu hồi
    act(() => {
      revokePreviewAccess('p1', { handleId, file: 'assets/arch.png' })
    })
    expect(screen.queryByRole('dialog', { name: 'arch.png' })).not.toBeInTheDocument()
    expect(bg.hasAttribute('inert')).toBe(false)
    expect(revokeSpy).toHaveBeenCalledWith('blob:nexgraph/arch-img')

    expect(openPreviewOverlay('p1', { handleId, kind: 'image', file: 'assets/arch.png', title: 'arch.png' }))
      .toEqual({ ok: false, reason: 'revoked' })

    // Mở tệp code mới, ghim câu trọng tâm và đóng bằng Escape
    act(() => {
      openPreviewOverlay('p1', { kind: 'code', file: 'src/a.ts', title: 'src/a.ts', text: 'const x = 1' })
    })
    expect(screen.getByRole('dialog', { name: 'src/a.ts' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'src/a.ts' })).not.toBeInTheDocument()
    closePreviewOverlay('p1')
  })

  it('StrictMode: giữ stableContainer gắn vào dockSlot sau double-invoke và dọn sạch khi unmount hẳn', async () => {
    installNexgraph()
    const editorContexts = createRef<Map<string, () => null>>()
    ;(editorContexts as { current: Map<string, () => null> }).current = new Map()
    const view = render(
      <StrictMode>
        <WorkspaceChatDock
          chatId="chat-strict"
          projectId="p-strict"
          projectName="demo"
          chatDock="right"
          chatOpen
          ask={null}
          editorContexts={editorContexts as never}
          beforePrompt={async () => {}}
          onClose={vi.fn()}
          onConnectOpenCode={vi.fn()}
          onInspect={vi.fn()}
          onCloseInspect={vi.fn()}
          onOpenCode={vi.fn()}
          onHighlight={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleDock={vi.fn()}
        />
      </StrictMode>
    )
    expect(await screen.findByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' })).toBeInTheDocument()
    expect(document.querySelector('.ws-dock-slot .ws-chat-portal-inner')).not.toBeNull()
    view.unmount()
    expect(document.querySelector('.ws-chat-portal-inner')).toBeNull()
  })

  it('B27-16: StrictMode + releaseProjectOverlayStore + HMR store reset vẫn chuyển .ws-chat-portal-inner sang .ws-center-chat-slot', async () => {
    installNexgraph()
    const editorContexts = createRef<Map<string, () => null>>()
    ;(editorContexts as { current: Map<string, () => null> }).current = new Map()

    function StrictWorkspaceHost() {
      useEffect(() => () => { releaseProjectOverlayStore('p-b27-16') }, [])
      return (
        <>
          <WorkspaceMainViews
            projectId="p-b27-16"
            projectName="demo"
            revision={1}
            hidden={false}
            tab="overview"
            chatOpen
            openSeq={1}
            pagesStatus={null}
            hasPages={false}
            focus={null}
            highlights={{}}
            overlay={null}
            notice={null}
            selected={null}
            menu={null}
            files={[]}
            multiBuffers={[]}
            previewSide={null}
            previewSideShown={false}
            side={null}
            sideShown={false}
            readOnlyFiles={{}}
            lockedFiles={new Set<string>()}
            viewerErrors={{}}
            inspections={[]}
            collab={{ role: null, file: null, peers: 0, share: null, remote: [], error: null }}
            diffs={[]}
            feedback={null}
            onArchContextChange={vi.fn()}
            onFlowContextChange={vi.fn()}
            onOpenNode={vi.fn()}
            onOpenNodeId={vi.fn()}
            onOpenCode={vi.fn()}
            onOpenArch={vi.fn()}
            onSelectView={vi.fn()}
            onImpactById={vi.fn()}
            onImpactNode={vi.fn()}
            onAskNex={vi.fn()}
            onAskGraph={vi.fn()}
            onSelectGraphNode={vi.fn()}
            onNodeContextMenu={vi.fn()}
            onClearOverlay={vi.fn()}
            onClearSelected={vi.fn()}
            onBackToRoot={vi.fn()}
            onCloseNodeMenu={vi.fn()}
            onFindPathFrom={vi.fn()}
            onOpenExport={vi.fn()}
            onCloseFile={vi.fn()}
            onDirtyChange={vi.fn()}
            onContextReady={vi.fn()}
            onSplitFile={vi.fn()}
            onReadOnlyChange={vi.fn()}
            onLoadError={vi.fn()}
            onSavedAs={vi.fn()}
            onCloseMulti={vi.fn()}
            onClosePreview={vi.fn()}
            onClosePreviewSide={vi.fn()}
            onCloseSide={vi.fn()}
            onCloseDiff={vi.fn()}
            onDismissFeedback={vi.fn()}
          />
          <WorkspaceChatDock
            chatId="chat-b27-16"
            projectId="p-b27-16"
            projectName="demo"
            chatDock="right"
            chatOpen
            ask={null}
            editorContexts={editorContexts as never}
            beforePrompt={async () => {}}
            onClose={vi.fn()}
            onConnectOpenCode={vi.fn()}
            onInspect={vi.fn()}
            onCloseInspect={vi.fn()}
            onOpenCode={vi.fn()}
            onHighlight={vi.fn()}
            onOpenSettings={vi.fn()}
            onToggleDock={vi.fn()}
          />
        </>
      )
    }

    const view = render(
      <StrictMode>
        <StrictWorkspaceHost />
      </StrictMode>
    )

    expect(await screen.findByRole('textbox', { name: 'Tin nhắn cho trợ lý AI' })).toBeInTheDocument()
    expect(document.querySelector('.ws-dock-slot .ws-chat-portal-inner')).not.toBeNull()

    // Bấm Mở chat ở vùng giữa -> .ws-chat-portal-inner PHẢI di chuyển sang .ws-center-chat-slot
    await userEvent.click(screen.getByRole('button', { name: 'Mở chat ở vùng giữa' }))
    expect(document.querySelector('.ws-center-chat-slot .ws-chat-portal-inner')).not.toBeNull()
    expect(document.querySelector('.ws-dock-slot .ws-chat-portal-inner')).toBeNull()

    // Đưa về thanh bên -> quay lại .ws-dock-slot
    await userEvent.click(screen.getByRole('button', { name: 'Đưa chat về thanh bên' }))
    expect(document.querySelector('.ws-dock-slot .ws-chat-portal-inner')).not.toBeNull()

    view.unmount()
    expect(document.querySelector('.ws-chat-portal-inner')).toBeNull()
  })

  it('G017 H04: WorkspaceMainViews truyền currentSourceRevision và currentRevision vào StudyView & gradeChallenge', async () => {
    const user = userEvent.setup()
    const studyPayload = {
      project_id: 'p1',
      project_name: 'demo',
      understood_pct: 0,
      stages: [],
      glossary: [],
      source_revision: 'rev-100',
      challenges: [
        {
          id: 'ch-ws-1',
          evidence_kind: 'route' as const,
          title: 'Route check',
          prompt: 'Ai xử lý /checkout?',
          tooltip: 'tooltip',
          aria_label: 'Route check',
          evidence_clue: 'POST /checkout',
          hints: [{ level: 1, text: 'Hint 1' }],
          choices: [{ node_id: 'n-checkout', blind_label: 'Ứng viên A', clue: 'clue' }],
          answer_node_id: 'n-checkout',
          source_revision: 'rev-100',
          has_sufficient_evidence: true
        }
      ]
    }
    let resolveSecondLoad!: (v: typeof studyPayload) => void
    const getStudy = vi.fn()
      .mockResolvedValueOnce(studyPayload)
      .mockImplementationOnce(() => new Promise<typeof studyPayload>((resolve) => { resolveSecondLoad = resolve }))
      .mockResolvedValue(studyPayload)
    const gradeChallenge = vi.fn(async () => ({
      challenge_id: 'ch-ws-1',
      status: 'graded',
      graded: true,
      correct: true,
      reason: null
    }))
    installNexgraph({
      study: {
        get: getStudy,
        gradeChallenge
      }
    })

    const mainProps = {
      projectId: 'p1',
      projectName: 'demo',
      revision: 1,
      hidden: false,
      tab: 'study' as const,
      openSeq: 1,
      pagesStatus: null,
      hasPages: false,
      focus: null,
      highlights: {},
      overlay: null,
      notice: null,
      selected: null,
      menu: null,
      files: [],
      multiBuffers: [],
      previewSide: null,
      previewSideShown: false,
      side: null,
      sideShown: false,
      readOnlyFiles: {},
      lockedFiles: new Set<string>(),
      viewerErrors: {},
      inspections: [],
      collab: { role: null, file: null, peers: 0, share: null, remote: [], error: null },
      diffs: [],
      feedback: null,
      onArchContextChange: vi.fn(),
      onFlowContextChange: vi.fn(),
      onOpenNode: vi.fn(),
      onOpenNodeId: vi.fn(),
      onOpenCode: vi.fn(),
      onOpenArch: vi.fn(),
      onSelectView: vi.fn(),
      onImpactById: vi.fn(),
      onImpactNode: vi.fn(),
      onAskNex: vi.fn(),
      onAskGraph: vi.fn(),
      onSelectGraphNode: vi.fn(),
      onNodeContextMenu: vi.fn(),
      onClearOverlay: vi.fn(),
      onClearSelected: vi.fn(),
      onBackToRoot: vi.fn(),
      onCloseNodeMenu: vi.fn(),
      onFindPathFrom: vi.fn(),
      onOpenExport: vi.fn(),
      onCloseFile: vi.fn(),
      onDirtyChange: vi.fn(),
      onContextReady: vi.fn(),
      onSplitFile: vi.fn(),
      onReadOnlyChange: vi.fn(),
      onLoadError: vi.fn(),
      onSavedAs: vi.fn(),
      onCloseMulti: vi.fn(),
      onClosePreview: vi.fn(),
      onClosePreviewSide: vi.fn(),
      onCloseSide: vi.fn(),
      onCloseDiff: vi.fn(),
      onDismissFeedback: vi.fn()
    }

    const view = render(<WorkspaceMainViews {...mainProps} />)
    await user.click(await screen.findByRole('radio', { name: 'Ứng viên A' }))
    await user.click(screen.getByRole('button', { name: 'Kiểm tra đáp án' }))
    expect(gradeChallenge).toHaveBeenCalledWith('p1', 'ch-ws-1', 'n-checkout', {
      currentRevision: 'rev-100',
      lang: 'vi'
    })

    // Khi revision thay đổi và backend trả challenge còn source_revision cũ -> tạm ngừng tự chấm
    view.rerender(<WorkspaceMainViews {...mainProps} revision={2} />)
    await act(async () => {
      resolveSecondLoad({ ...studyPayload, source_revision: 'rev-100' })
    })
    expect(await screen.findByRole('button', { name: 'Kiểm tra đáp án' })).toBeEnabled()

    // Nếu challenge trong response giữ source_revision cũ ('rev-100') trong khi dữ liệu mới có source_revision mới ('rev-200')
    view.rerender(<WorkspaceMainViews {...mainProps} revision={3} />)
    // Chưa load xong thì đang loading; kiểm tra không crash khi chuyển revision
    expect(getStudy).toHaveBeenCalledTimes(3)
  })
})
