import { useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText } from '../../shared/lib/messages'
import type { CompactionPreviewResult } from '@nexgraph/contracts/agent-types'
import type { PinDiagramRequest } from '@nexgraph/contracts/graph-pages'
import { AgentApprovalCard } from './AgentApprovalCard'
import { AgentComposer } from './AgentComposer'
import { AgentMessageList } from './AgentMessageList'
import { AgentToolbar } from './AgentToolbar'
import { BranchPreviewDialog } from './BranchPreviewDialog'
import { CompactionCard } from './CompactionCard'
import { resetViewSummaryConfirmed, type AgentPanelProps } from './agentPanelModel'
import { ConnectionDialog } from './ConnectionDialog'
import { useAgentController } from './useAgentController'
import { WorkbenchHistory, WorkbenchSettings, WorkbenchStatus, workbenchUsage } from './WorkbenchControls'
import './agent-panel.css'

export function AgentPanel(props: AgentPanelProps) {
  return <ProjectAgentPanel key={props.projectId} {...props} />
}

function ProjectAgentPanel(props: AgentPanelProps) {
  const {
    id,
    projectId,
    projectName = projectId,
    hidden,
    activeFile,
    getEditorContext,
    graphContext,
    onInspect,
    onPreview,
    onClose,
    onConnectOpenCode,
    onOpenCode,
    onOpenSettings,
    dock,
    onToggleDock,
    onDiagramPinned
  } = props
  const c = useAgentController(props)
  const usage = workbenchUsage(c.work)
  const [compactionPreview, setCompactionPreview] = useState<CompactionPreviewResult | null>(null)
  const [compactionLoading, setCompactionLoading] = useState(false)

  const previewCompactionFn = window.nexgraph.agent?.previewCompaction
  const executeCompactionFn = window.nexgraph.agent?.executeCompaction

  const handlePreviewCompaction = previewCompactionFn
    ? () => {
        setCompactionLoading(true)
        void previewCompactionFn(projectId, c.work.sessionId ? { sessionId: c.work.sessionId } : undefined)
          .then((res) => setCompactionPreview(res))
          .catch((err) => c.setError(errorMsg(err)))
          .finally(() => setCompactionLoading(false))
      }
    : undefined

  const handleExecuteCompaction = executeCompactionFn
    ? () => {
        setCompactionLoading(true)
        void executeCompactionFn(projectId, c.work.sessionId ? { sessionId: c.work.sessionId } : undefined)
          .then((res) => setCompactionPreview(res))
          .catch((err) => c.setError(errorMsg(err)))
          .finally(() => setCompactionLoading(false))
      }
    : undefined

  const pinDiagramFn = window.nexgraph.graphPages?.pinDiagram
  const handlePinDiagram = pinDiagramFn
    ? async (req: PinDiagramRequest): Promise<boolean> => {
        try {
          const result = await pinDiagramFn(projectId, req)
          onDiagramPinned?.(result)
          return true
        } catch (err) {
          c.setError(errorMsg(err))
          return false
        }
      }
    : undefined

  return (
    <aside
      id={id}
      className="chat agent-panel"
      data-dock={dock}
      aria-label={vi.chat.title}
      hidden={hidden}
      onPointerDownCapture={c.activate}
      onFocusCapture={c.activate}
      onKeyDownCapture={c.activate}
    >
      <AgentToolbar
        view={c.view}
        sessionTitle={c.sessionTitle}
        cfg={c.cfg}
        busy={c.busy}
        checking={c.checking}
        workLocked={c.workLocked}
        dock={dock}
        onSetView={c.setView}
        onToggleHistory={() => {
          c.setView(c.view === 'history' ? 'chat' : 'history')
          void c.work.refresh().catch(() => {})
        }}
        onNewSession={() => {
          void c.work.create()
          c.setView('chat')
        }}
        onOpenConnect={() => c.setConnect(true)}
        onConnectOpenCode={onConnectOpenCode}
        onToggleDock={onToggleDock}
        onOpenSettings={onOpenSettings}
        onClose={onClose}
      />

      {c.view === 'history' && (
        <WorkbenchHistory work={c.work} busy={c.busy || c.checking} onPicked={() => c.setView('chat')} />
      )}
      {c.view === 'settings' && (
        <div className="agent-settings-view">
          <WorkbenchSettings
            projectId={projectId}
            work={c.work}
            busy={c.busy || c.checking}
            mode={c.mode}
            policyReport={c.policyReport}
            onLoadPolicy={window.nexgraph.agent.toolPolicy ? c.loadToolPolicy : undefined}
            onToggleWorkspaceTrust={window.nexgraph.agent.setWorkspaceTrust ? c.toggleWorkspaceTrust : undefined}
            onSuggest={(suggestion) => {
              c.setText(suggestion)
              c.setView('chat')
              c.inputRef.current?.focus()
            }}
          />
          <CompactionCard
            preview={compactionPreview}
            loading={compactionLoading}
            onPreview={handlePreviewCompaction}
            onConfirmCompact={handleExecuteCompaction}
            onCancel={() => setCompactionPreview(null)}
            onAttachForNex={(preview) => {
              c.setAttachments((current) => {
                if (current.some((item) => item.kind === 'context_compaction')) return current
                return resetViewSummaryConfirmed([
                  ...current,
                  { kind: 'context_compaction', sessionId: preview.sessionId, label: '@context.compaction' }
                ])
              })
              c.setView('chat')
              c.inputRef.current?.focus()
            }}
          />
        </div>
      )}

      <div className="agent-thread" hidden={c.view !== 'chat'}>
        {c.toolsUnavailable && (
          <p className="agent-notice">{tr('Model này không hỗ trợ gọi công cụ. Hãy đổi model để sửa mã và chạy kiểm thử.')}</p>
        )}
        {c.rewindNotice && <p role="status" className="agent-notice">{msgText(c.rewindNotice)}</p>}
        {c.error && <p role="alert" className="error">{msgText(c.error)}</p>}

        <AgentMessageList
          projectId={projectId}
          projectName={projectName}
          sessionId={c.work.sessionId}
          cfg={c.cfg}
          dormant={c.dormant}
          bootstrapping={c.bootstrapping}
          configured={c.configured}
          modeLocked={c.modeLocked}
          msgs={c.msgs}
          busy={c.busy}
          draft={c.draft}
          tool={c.tool}
          openTools={c.openTools}
          activity={c.work.activity}
          listRef={c.messagesRef}
          onScrollFollow={(follow) => { c.followMessages.current = follow }}
          onPickStarter={(suggestion) => {
            c.setText(suggestion)
            c.inputRef.current?.focus()
          }}
          onOpenConnect={() => c.setConnect(true)}
          onOpenCode={onOpenCode}
          onHighlight={(citations) => { void c.highlight(citations) }}
          onToggleTools={(msgId) => c.setOpenTools(c.openTools === msgId ? null : msgId)}
          onPinDiagram={handlePinDiagram}
          onCreateInvestigationQuestion={c.createInvestigationQuestion}
          onMarkClaimStatus={c.markClaimStatus}
        />

        <div className="agent-workbench-status">
          <WorkbenchStatus projectId={projectId} work={c.work} busy={c.busy || c.checking} onInspect={onInspect} onPreview={onPreview} />
          {c.work.sessionId && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
              <button
                type="button"
                className="agent-chip"
                disabled={c.busy || c.checking || c.branchPreviewLoading}
                onClick={() => { void c.openBranchPreview() }}
              >
                {tr('Xem trước rẽ nhánh')}
              </button>
            </div>
          )}
        </div>

        <AgentApprovalCard
          approvals={c.approvals}
          rejectedApprovals={c.rejectedApprovals}
          disabled={c.changingMode}
          onDecide={c.decide}
          onReopen={window.nexgraph.agent.reopenApproval ? c.reopenApproval : undefined}
          onInspect={onInspect}
        />

        <AgentComposer
          projectId={projectId}
          cfg={c.cfg}
          configured={c.configured}
          dormant={c.dormant}
          bootstrapping={c.bootstrapping}
          busy={c.busy}
          checking={c.checking}
          stopping={c.stopping}
          mode={c.mode}
          modeLocked={c.modeLocked}
          composerLocked={c.composerLocked}
          toolsUnavailable={c.toolsUnavailable}
          modeHint={c.modeHint}
          disabledTools={c.disabledTools}
          profiles={c.profiles}
          activeProfile={c.activeProfile}
          availableModels={c.availableModels}
          usage={usage}
          context={c.effectiveContext}
          workPending={c.work.pending}
          workLoading={c.work.loading}
          activeFile={activeFile}
          getEditorContext={getEditorContext}
          graphContext={graphContext}
          text={c.text}
          cursor={c.cursor}
          fileContext={c.fileContext}
          attachments={c.attachments}
          images={c.images}
          stagingImages={c.stagingImages}
          contextPreview={c.contextPreview}
          contextPreviewLoading={c.contextPreviewLoading}
          contextPreviewError={c.contextPreviewError}
          summaryGateLocked={c.summaryGateLocked}
          sessionQueue={c.sessionQueue}
          deliveryItems={c.deliveryItems}
          steerSupported={c.steerSupported}
          editingQueue={c.editingQueue}
          savedOpen={c.savedOpen}
          inputRef={c.inputRef}
          modelSelectRef={c.modelSelectRef}
          onTextChange={(next, pos) => { c.setText(next); c.setCursor(pos) }}
          onCursorChange={c.setCursor}
          onFileContextChange={c.setFileContext}
          onAttachmentsChange={c.setAttachments}
          onRemoveViewEntity={c.removeViewEntity}
          onConfirmViewSummary={c.confirmViewSummary}
          onImagesChange={c.setImages}
          onStagingImagesChange={c.setStagingImages}
          onSavedOpenChange={c.setSavedOpen}
          onError={c.setError}
          onAttachEditor={c.attachEditor}
          onChangeModel={(key) => { void c.changeModel(key) }}
          onPickProfile={(profile, nextMode) => { void c.pickProfile(profile, nextMode) }}
          onSubmit={() => { void c.submit() }}
          onSubmitWithKind={(kind) => { void c.submitWithKind(kind) }}
          onStop={c.stop}
          onExecuteSlash={c.executeSlash}
          onCancelEditQueue={c.cancelEditQueue}
          onRemoveQueued={c.removeQueuedItem}
          onWithdrawQueued={c.withdrawQueuedItem}
          onReorderQueued={c.reorderQueuedItem}
          onReconcileDelivery={c.reconcileDeliveryItem}
          onEditQueued={c.editQueued}
          onSendNow={(item) => { void c.sendNow(item) }}
          onPreview={onPreview}
        />
      </div>

      <BranchPreviewDialog
        open={c.branchPreviewOpen}
        preview={c.branchPreview}
        mode={c.mode}
        loading={c.branchPreviewLoading}
        busy={c.busy || c.checking}
        onChangeForkPolicy={c.changeBranchForkPolicy}
        onConfirmFork={(policy) => { void c.confirmForkBranch(policy) }}
        onConfirmRewind={() => { void c.confirmRewindBranch() }}
        onExplainWithNex={(preview) => {
          c.setAttachments((current) => {
            if (current.some((item) => item.kind === 'branch_preview')) return current
            return resetViewSummaryConfirmed([
              ...current,
              {
                kind: 'branch_preview',
                sessionId: preview.sessionId,
                ...(preview.beforeMessageId ? { beforeMessageId: preview.beforeMessageId } : {}),
                forkPolicy: preview.forkPolicy,
                label: '@session.branch_preview'
              }
            ])
          })
          c.closeBranchPreview()
          c.setView('chat')
          c.inputRef.current?.focus()
        }}
        onClose={c.closeBranchPreview}
      />

      {c.attachedFile?.kind === 'file' && c.attachedFile.dirty && (
        <span className="sr-only">{tr('Ngữ cảnh gồm bản nháp chưa lưu.')}</span>
      )}
      {c.connect && !hidden && (
        <ConnectionDialog
          projectId={projectId}
          initialProvider={c.cfg?.provider === 'google' ? 'gemini' : c.cfg?.provider?.startsWith('openai') ? 'openai' : c.cfg?.provider === 'ollama-local' ? 'local' : c.cfg?.provider ? 'other' : undefined}
          initialMethod={c.cfg?.provider === 'google' ? 'api_key' : undefined}
          onClose={() => c.setConnect(false)}
          onConnected={c.onConnected}
        />
      )}
    </aside>
  )
}
