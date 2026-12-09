import type { MutableRefObject } from 'react'
import type { GraphEdge, GraphNode } from '@nexgraph/contracts/graph-types'
import type { AgentContextItem } from '@nexgraph/contracts/agent-types'
import type { AgentInspection } from '../../../features/agent/useAgentWorkbench'
import type { EditorContextGetter } from '../../../features/editor/EditorTab'
import { AgentPanel } from '../../../features/agent/AgentPanel'
import { ChatDock } from '../../layout/ChatDock'
import { ErrorBoundary } from '../../../shared/ui/ErrorBoundary'
import { tr, vi } from '../../../i18n/strings'
import type { OpenFile } from './types'

interface WorkspaceChatDockProps {
  chatId: string
  projectId: string
  projectName: string
  chatDock: 'left' | 'right'
  chatOpen: boolean
  chatWidth: number
  chatFile?: OpenFile
  activeFile?: string
  editorContexts: MutableRefObject<Map<string, EditorContextGetter>>
  resize: MutableRefObject<{ x: number; width: number } | null>
  graphContext?: AgentContextItem
  ask: { text: string; nonce: number } | null
  beforePrompt: () => Promise<void>
  onClose: () => void
  onConnectOpenCode: () => void
  onInspect: (inspection: AgentInspection) => void
  onCloseInspect: (id: string) => void
  onOpenCode: (file: string, line?: number, lineEnd?: number, column?: number) => void
  onHighlight: (nodes: GraphNode[], edges: GraphEdge[], note: string | null) => void
  onOpenSettings: (page?: string) => void
  onToggleDock: () => void
  onSaveChatWidth: (width: number) => void
}

/** Khung Trợ lý AI kèm thanh kéo độ rộng và ranh giới lỗi cô lập riêng. */
export function WorkspaceChatDock({
  chatId,
  projectId,
  projectName,
  chatDock,
  chatOpen,
  chatWidth,
  chatFile,
  activeFile,
  editorContexts,
  resize,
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
  onSaveChatWidth
}: WorkspaceChatDockProps) {
  // Kéo thanh chia: khung trái rộng ra khi kéo sang phải, khung phải rộng ra khi kéo sang trái.
  const grow = chatDock === 'left' ? 1 : -1

  return (
    <ChatDock side={chatDock} hidden={!chatOpen}>
      <ErrorBoundary name={vi.chat.title} resetKey={projectId} className="chat">
        <AgentPanel id={chatId} hidden={!chatOpen} lazy projectId={projectId} projectName={projectName}
          activeFile={chatFile} onClose={onClose} onConnectOpenCode={onConnectOpenCode}
          getEditorContext={() => activeFile ? editorContexts.current.get(activeFile)?.() ?? null : null}
          graphContext={graphContext} beforePrompt={beforePrompt} onInspect={onInspect}
          onCloseInspect={onCloseInspect} ask={ask} onOpenCode={onOpenCode}
          onHighlight={onHighlight} onOpenSettings={onOpenSettings}
          dock={chatDock} onToggleDock={onToggleDock} />
      </ErrorBoundary>
      {chatOpen && (
        <div className="agent-resize-handle" role="separator" aria-label={tr('Độ rộng trợ lý AI')} aria-orientation="vertical"
          tabIndex={0} aria-valuemin={300} aria-valuemax={640} aria-valuenow={chatWidth}
          onPointerDown={(event) => { resize.current = { x: event.clientX, width: chatWidth }; event.currentTarget.setPointerCapture(event.pointerId) }}
          onPointerMove={(event) => { if (resize.current) onSaveChatWidth(resize.current.width + grow * (event.clientX - resize.current.x)) }}
          onPointerUp={() => { resize.current = null }} onPointerCancel={() => { resize.current = null }}
          onKeyDown={(event) => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); onSaveChatWidth(chatWidth + grow * (event.key === 'ArrowRight' ? 20 : -20)) } }} />
      )}
    </ChatDock>
  )
}
