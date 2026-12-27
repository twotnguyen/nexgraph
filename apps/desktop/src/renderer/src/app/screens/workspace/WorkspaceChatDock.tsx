import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react'
import { createPortal } from 'react-dom'
import type { GraphEdge, GraphNode } from '@nexgraph/contracts/graph-types'
import type { AgentContextItem } from '@nexgraph/contracts/agent-types'
import type { PinDiagramResult } from '@nexgraph/contracts/graph-pages'
import type { AgentInspection } from '../../../features/agent/useAgentWorkbench'
import type { AgentAskRequest } from '../../../features/agent/agentPanelModel'
import type { EditorContextGetter } from '../../../features/editor/EditorTab'
import { AgentPanel } from '../../../features/agent/AgentPanel'
import { ChatDock } from '../../layout/ChatDock'
import { ErrorBoundary } from '../../../shared/ui/ErrorBoundary'
import { vi } from '../../../i18n/strings'
import type { OpenFile } from './types'
import {
  getOrCreateStableChatContainer,
  openPreviewOverlay,
  registerChatPortalContainer,
  registerDockChatSlot,
  setChatPlacement,
  toggleChatPlacement,
  useChatPlacement
} from './useWorkspaceDockAndTasks'
import './WorkspaceChatDock.css'

interface WorkspaceChatDockProps {
  chatId: string
  projectId: string
  projectName: string
  chatDock: 'left' | 'right'
  chatOpen: boolean
  zoomHidden?: boolean
  chatFile?: OpenFile
  activeFile?: string
  editorContexts: MutableRefObject<Map<string, EditorContextGetter>>
  graphContext?: AgentContextItem
  ask: AgentAskRequest | null
  beforePrompt: () => Promise<void>
  onOpenChat?: () => void
  onClose: () => void
  onConnectOpenCode: () => void
  onInspect: (inspection: AgentInspection) => void
  onCloseInspect: (id: string) => void
  onOpenCode: (file: string, line?: number, lineEnd?: number, column?: number) => void
  onHighlight: (nodes: GraphNode[], edges: GraphEdge[], note: string | null) => void
  onOpenSettings: (page?: string) => void
  onToggleDock: () => void
  onDiagramPinned?: (result: PinDiagramResult) => void
  onOpenStudyInvestigation?: () => void
}

/** Khung Trợ lý AI dùng chung một controller duy nhất khi di chuyển giữa thanh bên và vùng giữa (J10). */
export function WorkspaceChatDock({
  chatId,
  projectId,
  projectName,
  chatDock,
  chatOpen,
  zoomHidden = false,
  chatFile,
  activeFile,
  editorContexts,
  graphContext,
  ask,
  beforePrompt,
  onOpenChat,
  onClose,
  onConnectOpenCode,
  onInspect,
  onCloseInspect,
  onOpenCode,
  onHighlight,
  onOpenSettings,
  onToggleDock,
  onDiagramPinned,
  onOpenStudyInvestigation
}: WorkspaceChatDockProps) {
  const placement = useChatPlacement(projectId)
  const dockSlotRef = useRef<HTMLDivElement>(null)
  const [stableContainer, setStableContainer] = useState<HTMLDivElement | null>(() => getOrCreateStableChatContainer(projectId))

  useEffect(() => {
    const container = getOrCreateStableChatContainer(projectId)
    setStableContainer((cur) => (cur === container ? cur : container))
  }, [projectId])

  useLayoutEffect(() => {
    const slotEl = dockSlotRef.current
    if (stableContainer) registerChatPortalContainer(projectId, stableContainer)
    registerDockChatSlot(projectId, slotEl)
    return () => {
      registerDockChatSlot(projectId, null, slotEl)
      if (stableContainer) registerChatPortalContainer(projectId, null, stableContainer)
    }
  }, [projectId, stableContainer])

  // Bảo đảm container luôn được đồng bộ lại với store hiện hành kể cả sau StrictMode/HMR.
  useLayoutEffect(() => {
    void placement
    if (stableContainer) registerChatPortalContainer(projectId, stableContainer)
    registerDockChatSlot(projectId, dockSlotRef.current)
  }, [projectId, stableContainer, placement])

  const handleTogglePlacement = () => {
    if (stableContainer) registerChatPortalContainer(projectId, stableContainer)
    registerDockChatSlot(projectId, dockSlotRef.current)
    const next = toggleChatPlacement(projectId)
    if (next === 'center') onOpenChat?.()
  }

  const handleClose = () => {
    if (placement === 'center') setChatPlacement(projectId, 'dock')
    onClose()
  }

  const panelHidden = placement === 'center' ? !chatOpen : (!chatOpen || zoomHidden)

  const panelContent = (
    <ErrorBoundary name={vi.chat.title} resetKey={projectId} className="chat">
      <AgentPanel
        id={chatId}
        hidden={panelHidden}
        lazy
        projectId={projectId}
        projectName={projectName}
        activeFile={chatFile}
        onClose={handleClose}
        onConnectOpenCode={onConnectOpenCode}
        getEditorContext={() => activeFile ? editorContexts.current.get(activeFile)?.() ?? null : null}
        graphContext={graphContext}
        beforePrompt={beforePrompt}
        onInspect={onInspect}
        onCloseInspect={onCloseInspect}
        onPreview={(req) => { openPreviewOverlay(projectId, req) }}
        ask={ask}
        onOpenCode={onOpenCode}
        onHighlight={onHighlight}
        onOpenSettings={onOpenSettings}
        dock={chatDock}
        placement={placement}
        onTogglePlacement={handleTogglePlacement}
        onToggleDock={onToggleDock}
        onDiagramPinned={onDiagramPinned}
        onOpenStudyInvestigation={onOpenStudyInvestigation}
      />
    </ErrorBoundary>
  )

  return (
    <ChatDock side={chatDock} hidden={!chatOpen || placement === 'center' || zoomHidden}>
      <div ref={dockSlotRef} className="ws-dock-slot">
        {stableContainer ? createPortal(panelContent, stableContainer) : panelContent}
      </div>
    </ChatDock>
  )
}
