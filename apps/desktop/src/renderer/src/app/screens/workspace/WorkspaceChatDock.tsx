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
import { tr, vi } from '../../../i18n/strings'
import type { OpenFile } from './types'
import {
  getOrCreateStableChatContainer,
  openPreviewOverlay,
  registerDockChatSlot,
  releaseProjectOverlayStore,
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
  chatFile?: OpenFile
  activeFile?: string
  editorContexts: MutableRefObject<Map<string, EditorContextGetter>>
  graphContext?: AgentContextItem
  ask: AgentAskRequest | null
  beforePrompt: () => Promise<void>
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
  chatFile,
  activeFile,
  editorContexts,
  graphContext,
  ask,
  beforePrompt,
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
    return () => {
      releaseProjectOverlayStore(projectId)
    }
  }, [projectId])

  useLayoutEffect(() => {
    registerDockChatSlot(projectId, dockSlotRef.current)
    return () => registerDockChatSlot(projectId, null)
  }, [projectId])

  const panelContent = (
    <>
      <div className="ws-chat-placement-bar">
        <button
          type="button"
          className="ws-chat-placement-btn"
          aria-label={placement === 'center' ? tr('Đưa chat về thanh bên') : tr('Mở chat ở vùng giữa')}
          onClick={() => toggleChatPlacement(projectId)}
        >
          {placement === 'center' ? tr('Đưa về thanh bên') : tr('Mở ở vùng giữa')}
        </button>
      </div>
      <ErrorBoundary name={vi.chat.title} resetKey={projectId} className="chat">
        <AgentPanel
          id={chatId}
          hidden={!chatOpen}
          lazy
          projectId={projectId}
          projectName={projectName}
          activeFile={chatFile}
          onClose={onClose}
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
          onToggleDock={onToggleDock}
          onDiagramPinned={onDiagramPinned}
          onOpenStudyInvestigation={onOpenStudyInvestigation}
        />
      </ErrorBoundary>
    </>
  )

  return (
    <ChatDock side={chatDock} hidden={!chatOpen || placement === 'center'}>
      <div ref={dockSlotRef} className="ws-dock-slot">
        {stableContainer ? createPortal(panelContent, stableContainer) : panelContent}
      </div>
    </ChatDock>
  )
}
