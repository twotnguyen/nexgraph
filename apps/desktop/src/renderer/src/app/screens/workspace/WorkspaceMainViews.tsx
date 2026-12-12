import { useState } from 'react'
import type { ArchPattern, Changes, ExportFormat, ExportScope, GraphEdge, GraphNode } from '@nexgraph/contracts/graph-types'
import type { AgentContextItem, AgentMode } from '@nexgraph/contracts/agent-types'
import type { GraphPagesStatus } from '@nexgraph/contracts/graph-pages'
import type { AgentInspection } from '../../../features/agent/useAgentWorkbench'
import type { EditorContextGetter } from '../../../features/editor/EditorTab'
import type { MultiBufferRequest } from '../../../features/editor/multiBuffer'
import type { HighlightKind } from '../../../features/graph/kindStyle'
import type { CollabState } from '../../../features/collab/collab'
import { FileView } from '../../../features/viewers/FileView'
import { MarkdownPreview } from '../../../features/viewers/MarkdownPreview'
import { MultiBufferView } from '../../../features/viewers/MultiBufferView'
import { SplitEditor } from '../../../features/editor/SplitEditor'
import { GitDiffView } from '../../../features/git/GitDiffView'
import { CollabTab } from '../../../features/collab/CollabUi'
import { TaskInspector } from '../../../features/agent/TaskInspector'
import { ArchitectureCanvas } from '../../../features/architecture/ArchitectureCanvas'
import { UpgradeAdvisorView } from '../../../features/advisor/UpgradeAdvisorView'
import { DatabaseView } from '../../../features/database/DatabaseView'
import { GraphCanvas } from '../../../features/graph/GraphCanvas'
import { GraphPagesView } from '../../../features/pages/GraphPagesView'
import { NodeContextMenu } from '../../../features/graph/NodeContextMenu'
import { NodeInspector } from '../../../features/graph/NodeInspector'
import { ReportView } from '../../../features/report/ReportView'
import { FlowsView } from '../../../features/flows/FlowsView'
import { MapView } from '../../../features/map/MapView'
import { PrsView } from '../../../features/prs/PrsView'
import { msgText, type Message } from '../../../shared/lib/messages'
import { tr } from '../../../i18n/strings'
import { diffKey, isMarkdownFile, type DiffTab, type OpenFile, type Overlay, type Tab } from './types'

interface WorkspaceMainViewsProps {
  projectId: string
  projectName: string
  revision: number
  hidden: boolean
  tab: Tab
  openSeq: number
  pagesStatus: GraphPagesStatus | null
  hasPages: boolean
  archParent?: string
  archPattern?: ArchPattern | null
  archLayerId?: string | null
  flowId?: number
  focus: string | null
  highlights: Record<string, HighlightKind>
  changes?: Changes | null
  overlay: Overlay | null
  notice: Message | null
  selected: GraphNode | null
  menu: { node: GraphNode; x: number; y: number } | null
  files: OpenFile[]
  multiBuffers: MultiBufferRequest[]
  previewFile?: string
  previewSide: string | null
  previewSideShown: boolean
  side: string | null
  sideShown: boolean
  readOnlyFiles: Record<string, boolean>
  lockedFiles: ReadonlySet<string>
  viewerErrors: Record<string, string | null>
  inspections: AgentInspection[]
  collab: CollabState
  diffs: DiffTab[]
  feedback: Message | null
  onOpenProjects?: () => void
  onArchContextChange: (parent: string | undefined) => void
  onArchLayerChange?: (layerId: string | null) => void
  onFlowContextChange: (flowId: number | undefined) => void
  onOpenNode: (node: GraphNode) => void
  onOpenNodeId: (id: string) => void
  onOpenCode: (file: string, line?: number, lineEnd?: number, column?: number) => void
  onOpenArch: (blockId: string) => void
  onSelectView: (view: 'database' | 'upgrades') => void
  onOpenSettings?: (page?: string) => void
  onImpactById: (nodeId: string) => void
  onImpactNode: (node: GraphNode) => void
  onAskNex: (text: string, opts?: { mode?: AgentMode; context?: AgentContextItem }) => void
  onAskGraph: (question: string) => void
  onSelectGraphNode: (node: GraphNode) => void
  onNodeContextMenu: (node: GraphNode, x: number, y: number) => void
  onClearOverlay: () => void
  onClearSelected: () => void
  onBackToRoot: () => void
  onCloseNodeMenu: () => void
  onFindPathFrom: (node: GraphNode) => void
  onOpenExport: (scope: ExportScope, format?: ExportFormat, label?: string) => void
  onCloseFile: (file: string) => void
  onDirtyChange: (file: string, dirty: boolean) => void
  onContextReady: (file: string, get: EditorContextGetter | null) => void
  onSplitFile: (file: string) => void
  onReadOnlyChange: (file: string, readOnly: boolean) => void
  onLoadError: (file: string, error: string | null) => void
  onSavedAs: (from: string, to: string) => void
  onCloseMulti: (request: MultiBufferRequest) => void
  onClosePreview: (file: string) => void
  onClosePreviewSide: () => void
  onCloseSide: () => void
  onCloseDiff: (diff: DiffTab) => void
  onDismissFeedback: () => void
}

/** Nội dung thẻ vùng giữa (đồ thị, kiến trúc, bản đồ, luồng, báo cáo, PR, editor tệp, xem trước, diff, multibuffer và toast phản hồi). */
export function WorkspaceMainViews(p: WorkspaceMainViewsProps) {
  const [graphEdges, setGraphEdges] = useState<GraphEdge[]>([])
  return (
    <>
      {p.tab === 'pages' && p.pagesStatus && p.hasPages && (
        <GraphPagesView projectId={p.projectId} status={p.pagesStatus} revision={p.revision}
          onOpenCode={(file, line) => p.onOpenCode(file, line)}
          onImpact={p.onImpactById}
          onAsk={p.onAskNex} />
      )}
      {p.tab === 'arch' && (
        <ArchitectureCanvas key={`${p.archParent ?? 'root'}:${p.openSeq}`} projectId={p.projectId} revision={p.revision}
          changes={p.changes}
          initialParent={p.archParent} onParentChange={p.onArchContextChange} onOpenNode={p.onOpenNodeId}
          onOpenCode={p.onOpenCode} onOpenProjects={p.onOpenProjects}
          pattern={p.archPattern} initialLayerId={p.archLayerId} onLayerChange={p.onArchLayerChange} />
      )}
      {p.tab === 'map' && <MapView projectId={p.projectId} revision={p.revision} changes={p.changes} onOpenNode={p.onOpenNodeId} onOpenCode={p.onOpenCode} onOpenArch={p.onOpenArch} />}
      {p.tab === 'flows' && (
        <FlowsView projectId={p.projectId} revision={p.revision} initialFlowId={p.flowId} openRequest={p.openSeq}
          onSelectedFlowChange={p.onFlowContextChange} onOpenCode={p.onOpenCode} onOpenNode={p.onOpenNodeId} />
      )}
      {p.tab === 'database' && (
        <DatabaseView projectId={p.projectId} revision={p.revision} onOpenCode={p.onOpenCode} onOpenNode={p.onOpenNodeId} />
      )}
      {p.tab === 'graph' && (
        <>
          <GraphCanvas projectId={p.projectId} revision={p.revision} startNodeId=".#repository" focusNodeId={p.focus} highlights={p.highlights}
            onSelect={p.onSelectGraphNode}
            onNodeContextMenu={p.onNodeContextMenu}
            overlay={p.overlay} onClearOverlay={p.onClearOverlay}
            onPaneClick={p.onClearSelected}
            onBackToRoot={p.onBackToRoot}
            onOpenCode={(file, line, lineEnd) => p.onOpenCode(file, line, lineEnd)}
            onEdgesLoaded={setGraphEdges}
            insetRight={p.selected ? 312 : 0} />
          {p.notice && <p role="status" className="path-notice">{msgText(p.notice)}</p>}
          {p.selected && <NodeInspector node={p.selected} onOpenCode={p.onOpenCode} projectId={p.projectId} edges={graphEdges} onOpenNode={p.onOpenNode} onClose={p.onClearSelected} />}
          {p.menu && (
            <NodeContextMenu node={p.menu.node} x={p.menu.x} y={p.menu.y} onClose={p.onCloseNodeMenu}
              onFindPath={p.onFindPathFrom}
              onImpact={p.onImpactNode}
              onExport={(n) => p.onOpenExport({ kind: 'node', value: n.id })} />
          )}
        </>
      )}
      {p.tab === 'prs' && <PrsView projectId={p.projectId} onOpenNode={p.onOpenNodeId} />}
      {p.tab === 'report' && (
        <ReportView projectId={p.projectId} revision={p.revision} onOpenNode={p.onOpenNodeId} onOpenCode={p.onOpenCode} onAsk={p.onAskGraph}
          onExportMarkdown={() => p.onOpenExport({ kind: 'all' }, 'markdown')}
          onExportCommunity={(id, label) => p.onOpenExport({ kind: 'community', value: id }, 'html', label)}
          onOpenUpgrades={() => p.onSelectView('upgrades')} />
      )}
      {p.tab === 'upgrades' && (
        <UpgradeAdvisorView
          projectId={p.projectId}
          projectName={p.projectName}
          revision={p.revision}
          onOpenCode={(file, line) => p.onOpenCode(file, line)}
          onOpenNode={p.onOpenNodeId}
          onOpenDatabase={() => p.onSelectView('database')}
          onOpenSettings={p.onOpenSettings ? () => p.onOpenSettings?.('ai') : undefined}
          onAskNex={p.onAskNex}
        />
      )}
      {p.files.map((f) => (
        <FileView key={f.file} projectId={p.projectId} file={f.file} line={f.line} column={f.column} lineEnd={f.lineEnd} revealRequest={f.seq}
          active={!p.hidden && (p.tab === `file:${f.file}` || (p.tab === `preview:${f.file}` && !isMarkdownFile(f.file)))}
          locked={p.lockedFiles.has(f.file)}
          onClose={() => p.onCloseFile(f.file)} onDirtyChange={p.onDirtyChange} onContextReady={p.onContextReady}
          onSplit={() => p.onSplitFile(f.file)}
          onOpenFile={(file, line, column) => p.onOpenCode(file, line, undefined, column)}
          onReadOnlyChange={p.onReadOnlyChange}
          onLoadError={p.onLoadError}
          onSavedAs={p.onSavedAs} />
      ))}
      {p.multiBuffers.map((request) => (
        <MultiBufferView key={request.id} projectId={p.projectId} request={request}
          active={!p.hidden && p.tab === `multi:${request.id}`} onClose={() => p.onCloseMulti(request)} onDirtyChange={p.onDirtyChange}
          lockedFiles={p.lockedFiles} onOpenFile={(file, line) => p.onOpenCode(file, line)} />
      ))}
      {p.previewFile && isMarkdownFile(p.previewFile) && (() => {
        const previewPath = p.previewFile
        return (
          <MarkdownPreview key={previewPath} projectId={p.projectId} file={previewPath} active={!p.hidden}
            loadError={p.viewerErrors[previewPath]} readOnly={p.readOnlyFiles[previewPath] !== false}
            onClose={() => p.onClosePreview(previewPath)} onOpenFile={p.onOpenCode} />
        )
      })()}
      {p.previewSideShown && p.previewSide && isMarkdownFile(p.previewSide) && (
        <MarkdownPreview key={`side:${p.previewSide}`} projectId={p.projectId} file={p.previewSide} active={!p.hidden}
          loadError={p.viewerErrors[p.previewSide]} readOnly={p.readOnlyFiles[p.previewSide] !== false}
          side onClose={p.onClosePreviewSide} onOpenFile={p.onOpenCode} />
      )}
      {p.sideShown && !p.previewSideShown && p.side && (
        <SplitEditor key={p.side} projectId={p.projectId} file={p.side} locked={p.lockedFiles.has(p.side)} onClose={p.onCloseSide} />
      )}
      {p.inspections.filter((inspection) => p.tab === `task:${inspection.id}`).map((inspection) => (
        <TaskInspector key={inspection.id} inspection={inspection} />
      ))}
      {p.tab === 'collab' && p.collab.role === 'guest' && p.collab.file && <CollabTab key={p.collab.file} file={p.collab.file} />}
      {p.diffs.filter((d) => p.tab === diffKey(d)).map((d) => (
        <GitDiffView key={diffKey(d)} projectId={p.projectId} file={d.file} staged={d.staged} rev={d.rev} from={d.from}
          onClose={() => p.onCloseDiff(d)} onOpenFile={() => p.onOpenCode(d.file)} />
      ))}
      {p.feedback && (
        <div className="ws-feedback">
          <span role="alert">{msgText(p.feedback)}</span>
          <button type="button" className="ws-icon-button" aria-label={tr('Đóng thông báo')} onClick={p.onDismissFeedback}>×</button>
        </div>
      )}
    </>
  )
}
