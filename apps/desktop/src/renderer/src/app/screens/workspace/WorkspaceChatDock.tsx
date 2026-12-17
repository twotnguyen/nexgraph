import type { MutableRefObject } from 'react'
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
}

/** Khung Trợ lý AI với ranh giới lỗi cô lập riêng. */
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
  onDiagramPinned
}: WorkspaceChatDockProps) {
  return (
    <ChatDock side={chatDock} hidden={!chatOpen}>
      <ErrorBoundary name={vi.chat.title} resetKey={projectId} className="chat">
        <AgentPanel id={chatId} hidden={!chatOpen} lazy projectId={projectId} projectName={projectName}
          activeFile={chatFile} onClose={onClose} onConnectOpenCode={onConnectOpenCode}
          getEditorContext={() => activeFile ? editorContexts.current.get(activeFile)?.() ?? null : null}
          graphContext={graphContext} beforePrompt={beforePrompt} onInspect={onInspect}
          onCloseInspect={onCloseInspect} ask={ask} onOpenCode={onOpenCode}
          onHighlight={onHighlight} onOpenSettings={onOpenSettings}
          dock={chatDock} onToggleDock={onToggleDock} onDiagramPinned={onDiagramPinned} />
      </ErrorBoundary>
    </ChatDock>
  )
}
