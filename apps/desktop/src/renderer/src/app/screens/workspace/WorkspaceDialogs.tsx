import type { ExportFormat, ExportScope, IndexOptions, ProjectSummary } from '@nexgraph/contracts/graph-types'
import type { LspDocumentSymbol, TaskDefinition } from '@nexgraph/contracts/api'
import type { ActiveEditor } from '../../../features/editor/activeEditor'
import { EditorTools } from '../../../features/editor/EditorTools'
import { ExportDialog } from '../../../features/export/ExportDialog'
import { IndexOptionsDialog } from '../../../features/overview/IndexOptionsDialog'
import { IntegrationsDialog } from '../../../features/overview/IntegrationsDialog'
import { FileFinder } from '../../../shared/ui/FileFinder'
import { TaskPicker, type RecentTask } from '../../../features/terminal/TaskPicker'
import { WorktreePicker } from '../../../features/git/WorktreePicker'
import { JoinDialog } from '../../../features/collab/CollabUi'
import type { Message } from '../../../shared/lib/messages'

interface WorkspaceDialogsProps {
  project: ProjectSummary
  hidden: boolean
  activeEditor: ActiveEditor | null
  symbols: LspDocumentSymbol[]
  symbolsError: Message | null
  exportScope: ExportScope | null
  exportScopeLabel: string | null
  exportFormat: ExportFormat
  connectOpenCode: boolean
  integrationsOpen?: boolean
  indexOptionsOpen?: boolean
  finder: boolean
  recentFiles: string[]
  taskPicker: boolean
  taskHistory: RecentTask[]
  worktrees: boolean
  openWorktree?: (path: string) => void
  joining: boolean
  onOpenCode: (file: string, line?: number, lineEnd?: number, column?: number) => void
  onOpenNodeId?: (nodeId: string) => void
  onOpenDiagnostics: () => void
  onError: (message: Message | null) => void
  onCloseExport: () => void
  onCloseConnectOpenCode: () => void
  onCloseIntegrations?: () => void
  onCloseIndexOptions?: () => void
  onSubmitIndexOptions?: (opts: IndexOptions) => void
  onCloseFinder: () => void
  onRunTask: (task: TaskDefinition, oneshot: boolean) => void
  onCloseTaskPicker: () => void
  onCloseWorktrees: () => void
  onCloseJoining: () => void
  onJoinedCollab: () => void
}

/** Các hộp thoại, bảng chọn và công cụ editor đi kèm Không gian làm việc. */
export function WorkspaceDialogs({
  project,
  hidden,
  activeEditor,
  symbols,
  symbolsError,
  exportScope,
  exportScopeLabel,
  exportFormat,
  connectOpenCode,
  integrationsOpen = false,
  indexOptionsOpen = false,
  finder,
  recentFiles,
  taskPicker,
  taskHistory,
  worktrees,
  openWorktree,
  joining,
  onOpenCode,
  onOpenNodeId,
  onOpenDiagnostics,
  onError,
  onCloseExport,
  onCloseConnectOpenCode,
  onCloseIntegrations,
  onCloseIndexOptions,
  onSubmitIndexOptions,
  onCloseFinder,
  onRunTask,
  onCloseTaskPicker,
  onCloseWorktrees,
  onCloseJoining,
  onJoinedCollab
}: WorkspaceDialogsProps) {
  return (
    <>
      {exportScope && (
        <ExportDialog
          projectId={project.project_id}
          projectName={project.name}
          scope={exportScope}
          scopeLabel={exportScopeLabel ?? undefined}
          initialFormat={exportFormat}
          onJumpToIssue={(issue) => {
            onCloseExport()
            if (issue.file) {
              onOpenCode(issue.file, issue.line ?? 1)
            } else if (issue.node_id) {
              onOpenNodeId?.(issue.node_id)
            }
          }}
          onClose={onCloseExport}
        />
      )}
      {!hidden && (
        <EditorTools projectId={project.project_id} editor={activeEditor} symbols={symbols} symbolsError={symbolsError}
          onOpen={(file, line, column) => onOpenCode(file, line, undefined, column)} onDiagnostics={onOpenDiagnostics} onError={onError} />
      )}
      {connectOpenCode && <IntegrationsDialog project={project} initialAgent="opencode" onClose={onCloseConnectOpenCode} />}
      {integrationsOpen && onCloseIntegrations && <IntegrationsDialog project={project} onClose={onCloseIntegrations} />}
      {indexOptionsOpen && onCloseIndexOptions && onSubmitIndexOptions && (
        <IndexOptionsDialog projectId={project.project_id} onClose={onCloseIndexOptions} onSubmit={onSubmitIndexOptions} />
      )}
      {finder && <FileFinder projectId={project.project_id} projectName={project.name} recent={recentFiles} onOpen={(path) => onOpenCode(path)} onClose={onCloseFinder} />}
      {taskPicker && <TaskPicker projectId={project.project_id} history={taskHistory} onPick={onRunTask} onOpenFile={(path) => onOpenCode(path)} onClose={onCloseTaskPicker} />}
      {worktrees && openWorktree && <WorktreePicker projectId={project.project_id} onOpen={openWorktree} onClose={onCloseWorktrees} />}
      {joining && <JoinDialog onClose={onCloseJoining} onJoined={onJoinedCollab} />}
    </>
  )
}
