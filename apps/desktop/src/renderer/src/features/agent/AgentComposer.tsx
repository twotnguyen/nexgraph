import type { AgentContextItem, AgentContextPreviewResult, AgentMode, AgentSessionUsageDetails, ContextBudgetBreakdown, DeliveryQueueItem, DeliveryQueueKind, ModelInfo, PlaybookSymbolCandidate } from '@nexgraph/contracts/agent-types'
import type { AiSettings } from '@nexgraph/contracts/graph-types'
import { escapeDisplayIdentifier, formatSnippetWithPathAnchor, scrubPromptWhitespace } from '@nexgraph/contracts/text-sanitize'
import { type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { rankFiles } from '../../shared/ui/FileFinder'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { Icon } from '../../shared/ui/icons'
import {
  type AgentPreviewRequest,
  type ComposerDraft,
  connectionLabel,
  contextLabel,
  errorMessage,
  extractDirectiveMentions,
  extractMermaidDiagrams,
  type FileContext,
  fileReference,
  filterSpecialMentions,
  type ImageAttachment,
  type MentionCommandItem,
  type QueuedPrompt,
  readImageFiles,
  resetViewSummaryConfirmed,
  slashCommands,
  specialMentions,
  VIEW_ENTITY_PREVIEW_MAX
} from './agentPanelModel'
import type { AgentProfile } from './agentProfiles'
import { ContextRing } from './ContextRing'
import { completionToken, filterSlashCommands, imageError } from './composer'
import { SavedPrompts } from './SavedPrompts'
import type { AgentWorkbench } from './useAgentWorkbench'

export interface AgentComposerProps {
  projectId: string
  cfg: AiSettings | null
  configured: boolean
  dormant: boolean
  bootstrapping: boolean
  busy: boolean
  checking: boolean
  stopping: boolean
  mode: AgentMode | null
  modeLocked: boolean
  composerLocked: boolean
  toolsUnavailable: boolean
  modeHint: string
  disabledTools: string[]
  profiles: AgentProfile[]
  activeProfile: AgentProfile | null
  availableModels: ModelInfo[]
  usage: string | null
  context: AgentWorkbench['context']
  workPending: boolean
  workLoading: boolean
  activeFile?: FileContext
  getEditorContext?: () => AgentContextItem | null
  graphContext?: AgentContextItem
  text: string
  cursor: number
  fileContext?: FileContext
  attachments: AgentContextItem[]
  images: ImageAttachment[]
  stagingImages: boolean
  contextPreview?: AgentContextPreviewResult | null
  contextPreviewLoading?: boolean
  contextPreviewError?: Message | null
  summaryGateLocked?: boolean
  sessionQueue: QueuedPrompt[]
  deliveryItems?: DeliveryQueueItem[]
  steerSupported?: boolean
  editingQueue: { id: number; draft: ComposerDraft } | null
  savedOpen: boolean
  inputRef: RefObject<HTMLTextAreaElement | null>
  modelSelectRef: RefObject<HTMLSelectElement | null>
  onTextChange: (text: string, cursor: number) => void
  onCursorChange: (cursor: number) => void
  onFileContextChange: (next?: FileContext) => void
  onAttachmentsChange: Dispatch<SetStateAction<AgentContextItem[]>>
  onRemoveViewEntity?: (attachmentIndex: number, entityId: string) => void
  onConfirmViewSummary?: (attachmentIndex: number) => void
  onImagesChange: Dispatch<SetStateAction<ImageAttachment[]>>
  onStagingImagesChange: (staging: boolean) => void
  onSavedOpenChange: (open: boolean) => void
  onError: (error: Message | null) => void
  onAttachEditor: () => void
  onChangeModel: (key: string) => void
  onPickProfile: (profile: AgentProfile | null, mode: AgentMode) => void
  onSubmit: () => void
  onSubmitWithKind?: (kind: DeliveryQueueKind) => void
  onStop: () => void
  onExecuteSlash: (name: string, erase?: boolean) => boolean
  onCancelEditQueue: () => void
  onRemoveQueued: (id: number) => void
  onWithdrawQueued?: (id: number) => void
  onReorderQueued?: (id: number, target: 'up' | 'down' | number) => void
  onReconcileDelivery?: (deliveryId: string, deliveredOnServer: boolean) => void
  onEditQueued: (item: QueuedPrompt) => void
  onSendNow: (item: QueuedPrompt) => void
  onPreview?: (request: AgentPreviewRequest) => void
}

function keyedAttachments(items: AgentContextItem[]): { key: string; item: AgentContextItem; index: number }[] {
  const counts = new Map<string, number>()
  return items.map((item, index) => {
    const base = `${item.kind}:${contextLabel(item)}`
    const seq = (counts.get(base) ?? 0) + 1
    counts.set(base, seq)
    return { key: `${base}#${seq}`, item, index }
  })
}

/** Vùng soạn tin của Trợ lý AI: hàng đợi, gợi ý `/lệnh` và `@tệp`, tệp/ảnh đính kèm, chọn model và chế độ. */
export function AgentComposer({
  projectId,
  cfg,
  configured,
  dormant,
  bootstrapping,
  busy,
  checking,
  stopping,
  mode,
  modeLocked,
  composerLocked,
  toolsUnavailable,
  modeHint,
  disabledTools,
  profiles,
  activeProfile,
  availableModels,
  usage,
  context,
  workPending,
  workLoading,
  activeFile,
  getEditorContext,
  graphContext,
  text,
  cursor,
  fileContext,
  attachments,
  images,
  stagingImages,
  contextPreview,
  contextPreviewLoading = false,
  contextPreviewError = null,
  summaryGateLocked = false,
  sessionQueue,
  deliveryItems = [],
  steerSupported = false,
  editingQueue,
  savedOpen,
  inputRef,
  modelSelectRef,
  onTextChange,
  onCursorChange,
  onFileContextChange,
  onAttachmentsChange,
  onRemoveViewEntity,
  onConfirmViewSummary,
  onImagesChange,
  onStagingImagesChange,
  onSavedOpenChange,
  onError,
  onAttachEditor,
  onChangeModel,
  onPickProfile,
  onSubmit,
  onSubmitWithKind,
  onStop,
  onExecuteSlash,
  onCancelEditQueue,
  onRemoveQueued,
  onWithdrawQueued,
  onReorderQueued,
  onReconcileDelivery,
  onEditQueued,
  onSendNow,
  onPreview
}: AgentComposerProps) {
  const [focused, setFocused] = useState(false)
  const [dismissedCompletion, setDismissedCompletion] = useState('')
  const [completionIndex, setCompletionIndex] = useState(0)
  const [projectFiles, setProjectFiles] = useState<string[] | null>(null)
  const [fileListError, setFileListError] = useState<Message>('')
  const [copiedAnchorKey, setCopiedAnchorKey] = useState<string | null>(null)

  const { playbookSelectedSymbol, playbookSymbolCandidates } = useMemo(() => {
    const candidates: PlaybookSymbolCandidate[] = []
    let selected: PlaybookSymbolCandidate | null = null
    const seen = new Set<string>()
    const addCandidate = (cand: PlaybookSymbolCandidate, preferSelected: boolean) => {
      if (!seen.has(cand.id)) {
        seen.add(cand.id)
        candidates.push(cand)
      }
      if (preferSelected && !selected) selected = cand
    }
    for (const item of attachments) {
      if (item.kind === 'node') {
        addCandidate({ id: item.nodeId, label: item.label ?? item.nodeId, qualifiedName: item.nodeId }, true)
      } else if (item.kind === 'file') {
        const base = item.file.slice(item.file.lastIndexOf('/') + 1)
        addCandidate({ id: item.file, label: base || item.file, file: item.file, line: item.start ?? null }, false)
      }
    }
    if (graphContext?.kind === 'node') {
      addCandidate({ id: graphContext.nodeId, label: graphContext.label ?? graphContext.nodeId, qualifiedName: graphContext.nodeId }, true)
    }
    if (fileContext) {
      const base = fileContext.file.slice(fileContext.file.lastIndexOf('/') + 1)
      addCandidate({ id: fileContext.file, label: base || fileContext.file, file: fileContext.file, line: fileContext.line }, false)
    }
    return { playbookSelectedSymbol: selected, playbookSymbolCandidates: candidates }
  }, [attachments, fileContext, graphContext])

  const searchPlaybookSymbols = useCallback(async (query: string): Promise<PlaybookSymbolCandidate[]> => {
    const searchFn = window.nexgraph.graph?.search
    if (!searchFn) return []
    const hits = await searchFn(projectId, query, { limit: 8 })
    return hits.map((hit) => ({
      id: hit.node.id,
      label: hit.node.label,
      kind: hit.node.kind,
      file: hit.node.file,
      line: hit.node.line_start,
      qualifiedName: hit.node.qualified_name
    }))
  }, [projectId])
  const simulationItems = useMemo<AgentContextItem[]>(() => [
    ...attachments,
    ...(fileContext ? [{
      kind: 'file' as const,
      file: fileContext.file,
      start: fileContext.line,
      end: fileContext.lineEnd ?? fileContext.line
    }] : [])
  ], [attachments, fileContext])
  const simKey = `${projectId}:${context?.tokens ?? ''}:${context?.window ?? ''}:${simulationItems.map(contextLabel).join('|')}`
  const [simState, setSimState] = useState<{ key: string; breakdown: ContextBudgetBreakdown } | null>(null)
  const [simLoading, setSimLoading] = useState(false)
  const [simError, setSimError] = useState<{ key: string; message: Message } | null>(null)
  const [usageState, setUsageState] = useState<{ projectId: string; details: AgentSessionUsageDetails } | null>(null)
  const [usageLoadingPid, setUsageLoadingPid] = useState<string | null>(null)
  const [usageErrorState, setUsageErrorState] = useState<{ projectId: string; message: Message } | null>(null)
  const simulatedBreakdown = simState?.key === simKey ? simState.breakdown : null
  const activeSimError = simError?.key === simKey ? simError.message : null
  const usageDetails = usageState?.projectId === projectId ? usageState.details : null
  const activeUsageError = usageErrorState?.projectId === projectId ? usageErrorState.message : null
  const usageSeq = useRef(0)

  const refreshUsageDetails = useCallback(() => {
    const fn = window.nexgraph.agent?.usageDetails
    if (typeof fn !== 'function') return
    const seq = ++usageSeq.current
    setUsageLoadingPid(projectId)
    setUsageErrorState(null)
    void fn(projectId)
      .then((details) => {
        if (mounted.current && usageSeq.current === seq) {
          setUsageState({ projectId, details })
          setUsageErrorState(null)
        }
      })
      .catch((err) => {
        if (mounted.current && usageSeq.current === seq) {
          setUsageErrorState({ projectId, message: errorMsg(err) })
        }
      })
      .finally(() => {
        if (mounted.current && usageSeq.current === seq) {
          setUsageLoadingPid((cur) => (cur === projectId ? null : cur))
        }
      })
  }, [projectId])
  const simulateSeq = useRef(0)
  const imageInput = useRef<HTMLInputElement>(null)
  const imageSeq = useRef(0)
  const mounted = useRef(true)
  const pendingDirectiveSubmit = useRef<{ expectedText: string; expectedKinds: AgentContextItem['kind'][] } | null>(null)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const handleSubmit = useCallback(() => {
    if (editingQueue) {
      onSubmit()
      return
    }
    const { cleanedText, addedItems } = extractDirectiveMentions(text, attachments)
    if (addedItems.length === 0) {
      onSubmit()
      return
    }
    if (attachments.length + addedItems.length > 12) {
      onError(msg('Mỗi lượt hỗ trợ tối đa 12 mục ngữ cảnh.'))
      return
    }
    pendingDirectiveSubmit.current = {
      expectedText: cleanedText,
      expectedKinds: addedItems.map((item) => item.kind)
    }
    onAttachmentsChange((current) => resetViewSummaryConfirmed([...current, ...addedItems]))
    if (cleanedText !== text) {
      onTextChange(cleanedText, cleanedText.length)
    }
  }, [editingQueue, text, attachments, onSubmit, onError, onAttachmentsChange, onTextChange])

  useEffect(() => {
    const pending = pendingDirectiveSubmit.current
    if (!pending) return
    const hasAll = pending.expectedKinds.every((kind) => attachments.some((item) => item.kind === kind))
    if (text === pending.expectedText && hasAll) {
      pendingDirectiveSubmit.current = null
      onSubmit()
    }
  }, [text, attachments, onSubmit])

  const runSimulation = (excludedIds: string[]) => {
    const seq = ++simulateSeq.current
    const simFn = window.nexgraph.agent.simulateContextBudget
    if (typeof simFn !== 'function') return
    setSimLoading(true)
    setSimError(null)
    const activeBreakdown = simulatedBreakdown ?? context?.breakdown
    void simFn(projectId, {
      items: simulationItems,
      exclude: excludedIds,
      tokenBudget: context?.window ?? null,
      ...(activeBreakdown
        ? {
            measured: {
              instructions: activeBreakdown.layers.find((l) => l.layer === 'instructions')?.measuredTokens,
              history: activeBreakdown.layers.find((l) => l.layer === 'history')?.measuredTokens,
              toolOutputs: activeBreakdown.layers.find((l) => l.layer === 'tool_outputs')?.measuredTokens
            }
          }
        : {})
    })
      .then((bd) => {
        if (mounted.current && simulateSeq.current === seq) {
          setSimState({ key: simKey, breakdown: bd })
          setSimError(null)
        }
      })
      .catch((err) => {
        if (mounted.current && simulateSeq.current === seq) {
          setSimError({ key: simKey, message: errorMsg(err) })
        }
      })
      .finally(() => {
        if (mounted.current && simulateSeq.current === seq) setSimLoading(false)
      })
  }

  useEffect(() => {
    if (!context || context.breakdown || simulatedBreakdown || activeSimError) return
    if (typeof window.nexgraph.agent.simulateContextBudget !== 'function') return
    const seq = ++simulateSeq.current
    setSimLoading(true)
    void window.nexgraph.agent.simulateContextBudget(projectId, {
      items: simulationItems,
      exclude: [],
      tokenBudget: context.window ?? null
    })
      .then((bd) => {
        if (mounted.current && simulateSeq.current === seq) {
          setSimState({ key: simKey, breakdown: bd })
          setSimError(null)
        }
      })
      .catch((err) => {
        if (mounted.current && simulateSeq.current === seq) {
          setSimError({ key: simKey, message: errorMsg(err) })
        }
      })
      .finally(() => {
        if (mounted.current && simulateSeq.current === seq) setSimLoading(false)
      })
  }, [projectId, simKey, context, simulatedBreakdown, activeSimError, simulationItems])

  const token = focused ? completionToken(text, cursor) : null
  const tokenKey = token ? `${token.kind}:${token.start}:${token.query}` : ''
  const completion = token && tokenKey !== dismissedCompletion ? token : null

  useEffect(() => {
    if (completion?.kind !== 'mention' || projectFiles !== null || fileListError) return
    let live = true
    const load = window.nexgraph.fs.files
    if (!load) { setFileListError(msg('Không liệt kê được tệp ở chế độ này.')); return }
    void load(projectId).then(({ files }) => { if (live) setProjectFiles(files) }).catch((e) => { if (live) setFileListError(errorMessage(e)) })
    return () => { live = false }
  }, [completion?.kind, projectFiles, fileListError, projectId])

  const commandRows = completion?.kind === 'command' ? filterSlashCommands(slashCommands(), completion.query) : []
  const specialRows = completion?.kind === 'mention' ? filterSpecialMentions(specialMentions(), completion.query) : []
  const fileRows = completion?.kind === 'mention' ? rankFiles(projectFiles ?? [], completion.query).slice(0, 50).map((row) => row.item) : []
  const mentionRows: ({ type: 'special'; item: MentionCommandItem } | { type: 'file'; file: string })[] = completion?.kind === 'mention'
    ? [...specialRows.map((item) => ({ type: 'special' as const, item })), ...fileRows.map((file) => ({ type: 'file' as const, file }))]
    : []
  const completionCount = completion?.kind === 'command' ? commandRows.length : mentionRows.length
  const selectedCompletion = completionCount ? completionIndex % completionCount : 0

  const acceptCompletion = (index: number) => {
    if (!completion) return
    const next = text.slice(0, completion.start) + text.slice(completion.end)
    if (completion.kind === 'command') {
      const command = commandRows[index]
      if (!command || !onExecuteSlash(command.name, false)) return
    } else {
      const picked = mentionRows[index]
      if (!picked) return
      if (picked.type === 'special') {
        let newItem: AgentContextItem
        if (picked.item.kind === 'study_trail') {
          newItem = { kind: 'study_trail', label: '@study.trail' }
        } else if (picked.item.kind === 'investigation') {
          newItem = { kind: 'investigation', label: '@investigation' }
        } else if (picked.item.kind === 'playbook_preview') {
          newItem = { kind: 'playbook_preview', playbookKind: 'architecture', label: '@playbook.preview:architecture' }
        } else if (picked.item.kind === 'tools_policy') {
          newItem = { kind: 'tools_policy' }
        } else if (picked.item.kind === 'runtime_capabilities') {
          newItem = { kind: 'runtime_capabilities', label: '@runtime.capabilities' }
        } else if (picked.item.kind === 'session_usage') {
          newItem = { kind: 'session_usage', label: '@session.usage' }
        } else if (picked.item.kind === 'context_compaction') {
          newItem = { kind: 'context_compaction', label: '@context.compaction' }
        } else if (picked.item.kind === 'session_delivery') {
          newItem = { kind: 'session_delivery', label: '@session.delivery' }
        } else if (picked.item.kind === 'branch_preview') {
          newItem = { kind: 'branch_preview', label: '@session.branch_preview' }
        } else if (picked.item.kind === 'diagram_plan') {
          const cleanIntent = next.trim() || 'Lập kế hoạch sơ đồ kiến trúc và luồng chính'
          newItem = { kind: 'diagram_plan', intent: cleanIntent, title: '@diagram.plan' }
        } else if (picked.item.kind === 'diagram_review') {
          newItem = { kind: 'diagram_review', title: '@diagram.review' }
        } else if (picked.item.kind === 'export_preview') {
          newItem = { kind: 'export_preview', title: '@export.preview' }
        } else {
          const firstDiagram = extractMermaidDiagrams(next)[0]
          newItem = {
            kind: 'diagram_validate',
            source: firstDiagram ? firstDiagram.mermaid : '',
            title: firstDiagram ? firstDiagram.title : '@diagram.validate'
          }
        }
        const alreadyAttached = attachments.some((item) => item.kind === newItem.kind && contextLabel(item) === contextLabel(newItem))
        if (!alreadyAttached) {
          if (attachments.length >= 12) { onError(msg('Mỗi lượt hỗ trợ tối đa 12 mục ngữ cảnh.')); return }
          onAttachmentsChange((current) => resetViewSummaryConfirmed([...current, newItem]))
        }
      } else {
        const file = picked.file
        if (!attachments.some((item) => item.kind === 'file' && item.file === file)) {
          if (attachments.length >= 12) { onError(msg('Mỗi lượt hỗ trợ tối đa 12 mục ngữ cảnh.')); return }
          onAttachmentsChange((current) => resetViewSummaryConfirmed([...current, { kind: 'file', file }]))
        }
      }
    }
    onTextChange(next, completion.start)
    setDismissedCompletion('')
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(completion.start, completion.start) })
  }

  const insertSaved = (saved: string) => {
    const at = Math.min(cursor, text.length)
    onTextChange(text.slice(0, at) + saved + text.slice(at), at + saved.length)
    setDismissedCompletion('')
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(at + saved.length, at + saved.length) })
  }

  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (completion) {
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && completionCount) {
        event.preventDefault()
        setCompletionIndex((selectedCompletion + (event.key === 'ArrowDown' ? 1 : completionCount - 1)) % completionCount)
        return
      }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setDismissedCompletion(tokenKey); return }
      if ((event.key === 'Enter' || event.key === 'Tab') && completionCount && !event.shiftKey) {
        event.preventDefault(); acceptCompletion(selectedCompletion); return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); handleSubmit() }
  }

  const addImages = async (files: File[]) => {
    if (stagingImages || !files.length) return
    const problems = files.map(imageError).filter((problem): problem is string => !!problem)
    if (problems.length) onError(problems.join(' '))
    const valid = files.filter((file) => !imageError(file))
    if (!valid.length) return
    onStagingImagesChange(true)
    try {
      const added = await readImageFiles(valid, () => ++imageSeq.current)
      if (mounted.current) onImagesChange((current) => [...current, ...added])
    } catch (e) { if (mounted.current) onError(errorMessage(e)) }
    finally { if (mounted.current) onStagingImagesChange(false) }
  }

  const copySnippetWithPath = async (key: string, file: string, start?: number, end?: number, snippetText?: string) => {
    try {
      let body = snippetText
      let sliceStart = start
      let sliceEnd = end
      if (body === undefined && typeof window !== 'undefined' && window.nexgraph?.fs?.read) {
        const loaded = await window.nexgraph.fs.read(projectId, file)
        const lines = loaded.text.split('\n')
        const s = typeof start === 'number' && start >= 1 ? start : 1
        const e = typeof end === 'number' && end >= s ? Math.min(end, lines.length) : lines.length
        sliceStart = s
        sliceEnd = e
        body = lines.slice(s - 1, e).join('\n')
      }
      if (body === undefined) return
      const formatted = formatSnippetWithPathAnchor({ file, start: sliceStart, end: sliceEnd, text: body })
      await navigator.clipboard?.writeText?.(formatted)
      if (mounted.current) {
        setCopiedAnchorKey(key)
        window.setTimeout(() => {
          if (mounted.current) setCopiedAnchorKey((cur) => (cur === key ? null : cur))
        }, 1800)
      }
    } catch (e) {
      if (mounted.current) onError(errorMessage(e))
    }
  }

  const hasPreviewSection = Boolean(
    attachments.some((item) => item.kind === 'view' && Array.isArray(item.entityIds))
    || (contextPreview?.excluded && contextPreview.excluded.length > 0)
    || Boolean(contextPreviewError)
  )

  const uncertainDelivery = deliveryItems.filter((item) => item.status === 'unknown_ack')

  return (
    <div className="compose">
      {uncertainDelivery.length > 0 && (
        <div className="agent-queue agent-delivery-uncertain" role="status" aria-label={tr('Yêu cầu chưa rõ ACK')}>
          {uncertainDelivery.map((item) => (
            <div className="agent-queue-row" key={item.id}>
              <span>{tr('Chưa rõ ACK (không tự gửi lại): {text}', { text: item.text })}</span>
              {onReconcileDelivery && (
                <button
                  type="button"
                  disabled={stopping}
                  onClick={() => onReconcileDelivery(item.id, true)}
                >
                  {tr('Xác nhận đã nhận')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {sessionQueue.length > 0 && (
        <div className="agent-queue" aria-label={tr('Hàng đợi tin nhắn')}>
          {sessionQueue.map((item, idx) => (
            <div className="agent-queue-row" key={item.id}>
              {editingQueue?.id === item.id ? (
                <>
                  <span>{tr('Đang sửa trong ô soạn tin')}</span>
                  <button type="button" disabled={stagingImages} onClick={onSubmit}>{tr('Lưu')}</button>
                  <button type="button" disabled={stagingImages} onClick={onCancelEditQueue}>{tr('Hủy')}</button>
                </>
              ) : (
                <>
                  {item.images[0] && <img src={item.images[0].dataUrl} alt="" />}
                  <span title={item.text}>{item.text.trim() || (item.images.length ? tr('Hình ảnh') : tr('Ngữ cảnh đính kèm'))}</span>
                  {onReorderQueued && idx > 0 && (
                    <button type="button" className="agent-icon-button" aria-label={tr('Đẩy lên trong hàng đợi')} title={tr('Đẩy lên')} disabled={stopping || stagingImages || !!editingQueue} onClick={() => onReorderQueued(item.id, 'up')}>↑</button>
                  )}
                  {onReorderQueued && idx < sessionQueue.length - 1 && (
                    <button type="button" className="agent-icon-button" aria-label={tr('Đẩy xuống trong hàng đợi')} title={tr('Đẩy xuống')} disabled={stopping || stagingImages || !!editingQueue} onClick={() => onReorderQueued(item.id, 'down')}>↓</button>
                  )}
                  {onWithdrawQueued && (
                    <button type="button" className="agent-icon-button" aria-label={tr('Rút tin về ô soạn')} title={tr('Rút về ô soạn')} disabled={stopping || stagingImages || !!editingQueue} onClick={() => onWithdrawQueued(item.id)}>↩</button>
                  )}
                  <button type="button" className="agent-icon-button" aria-label={tr('Gỡ tin khỏi hàng đợi')} title={tr('Gỡ')} disabled={stopping || stagingImages || !!editingQueue} onClick={() => onRemoveQueued(item.id)}><Icon name="trash" size={13} /></button>
                  <button type="button" className="agent-icon-button" aria-label={tr('Sửa tin trong hàng đợi')} title={tr('Sửa')} disabled={stopping || stagingImages} onClick={() => onEditQueued(item)}><Icon name="pencil" size={13} /></button>
                  <button type="button" title={tr('Dừng trợ lý và gửi ngay tin này')} disabled={stopping || stagingImages || !!editingQueue || checking || workPending || workLoading} onClick={() => onSendNow(item)}>{tr('Gửi ngay')}</button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      <div
        className="agent-composer"
        onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() }}
        onDrop={(event) => { if (event.dataTransfer.files.length) { event.preventDefault(); void addImages(Array.from(event.dataTransfer.files)) } }}
      >
        {completion && (
          <div id="agent-completions" className="agent-completions" role="listbox" aria-label={completion.kind === 'command' ? tr('Lệnh') : tr('Tệp trong dự án')}>
            {completion.kind === 'command'
              ? commandRows.map((command, index) => (
                <button type="button" role="option" aria-selected={index === selectedCompletion} id={`agent-completion-${index}`} key={command.name} onMouseDown={(event) => event.preventDefault()} onClick={() => acceptCompletion(index)}>
                  <b>/{command.name}</b>
                  <span>{command.detail}</span>
                </button>
              ))
              : mentionRows.map((row, index) => (
                row.type === 'special' ? (
                  <button type="button" role="option" aria-selected={index === selectedCompletion} id={`agent-completion-${index}`} key={`special:${row.item.name}`} onMouseDown={(event) => event.preventDefault()} onClick={() => acceptCompletion(index)}>
                    <Icon name={row.item.kind === 'tools_policy' ? 'shield' : 'spark'} size={14} />
                    <b>@{row.item.name}</b>
                    <span>{row.item.detail}</span>
                  </button>
                ) : (
                  <button type="button" role="option" aria-selected={index === selectedCompletion} id={`agent-completion-${index}`} key={row.file} onMouseDown={(event) => event.preventDefault()} onClick={() => acceptCompletion(index)}>
                    <FileTypeIcon name={row.file} />
                    <b>{row.file.slice(row.file.lastIndexOf('/') + 1)}</b>
                    <span>{row.file.slice(0, row.file.lastIndexOf('/') + 1)}</span>
                  </button>
                )
              ))}
            {!completionCount && (
              <div className="agent-completion-empty">
                {completion.kind === 'command' ? tr('Không có lệnh khớp') : msgText(fileListError) || (projectFiles ? tr('Không có tệp khớp') : tr('Đang liệt kê tệp…'))}
              </div>
            )}
          </div>
        )}
        {(attachments.length > 0 || fileContext || images.length > 0 || stagingImages) && (
          <div className="agent-attachments">
            {keyedAttachments(attachments).map(({ key, item, index }) => (
              <div className="agent-attachment" key={key}>
                <span className="mono" title={contextLabel(item)}>{item.kind === 'file' ? '@' : ''}{contextLabel(item)}</span>
                {item.kind === 'file' && (
                  <>
                    {onPreview && (
                      <button
                        type="button"
                        className="agent-icon-button"
                        aria-label={tr('Xem trước {name}', { name: contextLabel(item) })}
                        title={tr('Xem trước')}
                        onClick={() => onPreview({
                          kind: 'document',
                          file: item.file,
                          title: contextLabel(item),
                          line: item.start,
                          lineEnd: item.end,
                          text: item.text
                        })}
                      >
                        <Icon name="eye" size={11} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="agent-icon-button"
                      aria-label={copiedAnchorKey === key ? tr('Đã sao chép {name}', { name: contextLabel(item) }) : tr('Sao chép kèm đường dẫn {name}', { name: contextLabel(item) })}
                      title={tr('Sao chép kèm đường dẫn (relative/path:start-end)')}
                      onClick={() => { void copySnippetWithPath(key, item.file, item.start, item.end, item.text) }}
                    >
                      <Icon name={copiedAnchorKey === key ? 'check' : 'export'} size={11} />
                    </button>
                  </>
                )}
                <button type="button" className="agent-icon-button" disabled={checking || stopping} aria-label={tr('Gỡ {name}', { name: contextLabel(item) })} onClick={() => onAttachmentsChange((current) => resetViewSummaryConfirmed(current.filter((_, at) => at !== index)))}>
                  <Icon name="close" size={11} />
                </button>
              </div>
            ))}
            {fileContext && (
              <div className="agent-attachment">
                <span className="mono" title={escapeDisplayIdentifier(fileReference(fileContext))}>{escapeDisplayIdentifier(fileReference(fileContext))}</span>
                {onPreview && (
                  <button
                    type="button"
                    className="agent-icon-button"
                    aria-label={tr('Xem trước {name}', { name: escapeDisplayIdentifier(fileReference(fileContext)) })}
                    title={tr('Xem trước')}
                    onClick={() => onPreview({
                      kind: 'document',
                      file: fileContext.file,
                      title: fileReference(fileContext),
                      line: fileContext.line,
                      lineEnd: fileContext.lineEnd
                    })}
                  >
                    <Icon name="eye" size={11} />
                  </button>
                )}
                <button
                  type="button"
                  className="agent-icon-button"
                  aria-label={copiedAnchorKey === 'active-file-context' ? tr('Đã sao chép đoạn mã') : tr('Sao chép kèm đường dẫn {name}', { name: escapeDisplayIdentifier(fileReference(fileContext)) })}
                  title={tr('Sao chép kèm đường dẫn (relative/path:start-end)')}
                  onClick={() => { void copySnippetWithPath('active-file-context', fileContext.file, fileContext.line, fileContext.lineEnd ?? fileContext.line) }}
                >
                  <Icon name={copiedAnchorKey === 'active-file-context' ? 'check' : 'export'} size={11} />
                </button>
                <button type="button" className="agent-icon-button" disabled={composerLocked} aria-label={vi.chat.removeFile} onClick={() => onFileContextChange(undefined)}>
                  <Icon name="close" size={11} />
                </button>
              </div>
            )}
            {images.map((image) => (
              <div className="agent-image" key={image.id}>
                <img src={image.dataUrl} alt={image.name} />
                {onPreview && (
                  <button
                    type="button"
                    className="agent-icon-button"
                    aria-label={tr('Xem trước ảnh {name}', { name: image.name })}
                    title={tr('Xem trước')}
                    onClick={() => onPreview({
                      kind: 'image',
                      file: image.name,
                      title: image.name,
                      imageUrl: image.objectUrl ?? image.dataUrl
                    })}
                  >
                    <Icon name="eye" size={11} />
                  </button>
                )}
                <button type="button" className="agent-icon-button" aria-label={tr('Gỡ ảnh {name}', { name: image.name })} title={tr('Gỡ ảnh')} onClick={() => onImagesChange((current) => current.filter((item) => item.id !== image.id))}>
                  <Icon name="close" size={11} />
                </button>
              </div>
            ))}
            {stagingImages && <span className="agent-image-loading">{tr('Đang chuẩn bị ảnh…')}</span>}
          </div>
        )}
        {hasPreviewSection && (
          <div className="agent-context-preview" role="region" aria-label={tr('Xem trước ngữ cảnh')}>
            {contextPreviewLoading && <span className="muted small">{tr('Đang kiểm tra ngữ cảnh…')}</span>}
            {contextPreviewError && (
              <p className="agent-context-excluded" role="status">
                {msgText(contextPreviewError)}
              </p>
            )}
            {contextPreview?.excluded && contextPreview.excluded.length > 0 && (
              <p className="agent-context-excluded" role="status">
                {contextPreview.excluded.map((item) => item.reason).join(' · ')}
              </p>
            )}
            {attachments.map((item, idx) => {
              if (item.kind !== 'view' || !Array.isArray(item.entityIds)) return null
              const allowedView = contextPreview?.allowed.find((entry) => entry.kind === 'view' && entry.reference === `view:${item.viewId}`)
              const previewIds = allowedView?.entityIds ?? item.entityIds
              const includedCount = allowedView?.includedCount ?? previewIds.length
              const overLimit = includedCount > VIEW_ENTITY_PREVIEW_MAX
              return (
                <div className="agent-context-view-preview" key={`preview:${item.viewId}:${idx}`}>
                  <div className="agent-context-preview-head">
                    <span>{tr('Xem trước {count} mục đã chọn', { count: includedCount })}</span>
                    {item.summaryConfirmed === true && overLimit && (
                      <span className="agent-summary-confirmed">{tr('Đã xác nhận bản tóm tắt')}</span>
                    )}
                  </div>
                  <ul className="agent-context-entity-list">
                    {previewIds.slice(0, VIEW_ENTITY_PREVIEW_MAX).map((entityId) => {
                      const displayId = escapeDisplayIdentifier(entityId)
                      return (
                        <li key={entityId} className="agent-context-entity-chip">
                          <span className="mono" title={displayId}>{displayId}</span>
                          <button
                            type="button"
                            className="agent-icon-button"
                            disabled={checking || stopping}
                            aria-label={tr('Gỡ mục {name}', { name: displayId })}
                            onClick={() => onRemoveViewEntity?.(idx, entityId)}
                          >
                            <Icon name="close" size={10} />
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                  {overLimit && item.summaryConfirmed !== true && (
                    <div className="agent-summary-gate" role="status">
                      <span>{tr('Đã chọn {count} mục vượt trần 20. Hãy gỡ bớt về ≤ 20 mục hoặc xác nhận gửi bản tóm tắt.', { count: includedCount })}</span>
                      <button
                        type="button"
                        className="agent-summary-confirm-btn"
                        disabled={checking || stopping}
                        onClick={() => onConfirmViewSummary?.(idx)}
                      >
                        {tr('Xác nhận bản tóm tắt')}
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        <textarea
          ref={inputRef}
          value={text}
          aria-label={vi.chat.message}
          placeholder={vi.chat.placeholder}
          rows={3}
          disabled={(modeLocked && !dormant && !bootstrapping) || stopping}
          aria-autocomplete="list"
          aria-expanded={!!completion}
          aria-controls={completion ? 'agent-completions' : undefined}
          aria-activedescendant={completionCount ? `agent-completion-${selectedCompletion}` : undefined}
          onFocus={(event) => { setFocused(true); onCursorChange(event.currentTarget.selectionStart) }}
          onBlur={() => setFocused(false)}
          onSelect={(event) => onCursorChange(event.currentTarget.selectionStart)}
          onChange={(event) => { onTextChange(event.target.value, event.currentTarget.selectionStart); setCompletionIndex(0); setDismissedCompletion('') }}
          onKeyDown={onKey}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData?.items ?? []).filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => !!file)
            if (files.length) { event.preventDefault(); void addImages(files); return }
            const rawPaste = typeof event.clipboardData?.getData === 'function' ? event.clipboardData.getData('text/plain') : ''
            if (rawPaste) {
              const cleaned = scrubPromptWhitespace(rawPaste)
              if (cleaned !== rawPaste) {
                event.preventDefault()
                const el = event.currentTarget
                const selStart = el.selectionStart ?? text.length
                const selEnd = el.selectionEnd ?? selStart
                const next = text.slice(0, selStart) + cleaned + text.slice(selEnd)
                const nextCursor = selStart + cleaned.length
                onTextChange(next, nextCursor)
                setCompletionIndex(0)
                setDismissedCompletion('')
                requestAnimationFrame(() => { el.setSelectionRange(nextCursor, nextCursor) })
              }
            }
          }}
        />
        <div className="agent-composer-actions">
          <input ref={imageInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(event) => { void addImages(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = '' }} />
          <button type="button" className="agent-round" aria-label={tr('Đính kèm ảnh')} title={tr('Đính kèm ảnh')} disabled={composerLocked || stagingImages} onClick={() => imageInput.current?.click()}><Icon name="plus" size={17} /></button>
          <button type="button" className="agent-round" aria-label={vi.chat.attachFile} disabled={composerLocked || !activeFile || (!getEditorContext && fileReference(activeFile) === (fileContext && fileReference(fileContext)))}
            title={activeFile ? `${vi.chat.attachFile}: ${fileReference(activeFile)}` : vi.chat.noActiveFile} onClick={onAttachEditor}><Icon name="folder" size={15} /></button>
          <SavedPrompts
            open={savedOpen}
            onOpenChange={onSavedOpenChange}
            composerText={text}
            onInsert={insertSaved}
            selectedSymbol={playbookSelectedSymbol}
            symbolCandidates={playbookSymbolCandidates}
            onSearchSymbols={searchPlaybookSymbols}
            providerConfigured={configured}
            onPreviewPlaybook={(preview) => {
              if (preview.blocked) return
              const newItem: AgentContextItem = {
                kind: 'playbook_preview',
                playbookKind: preview.kind,
                label: `@playbook.preview:${preview.kind}`,
                ...(preview.symbolQuery ? { symbolQuery: preview.symbolQuery } : {}),
                ...(preview.resolvedSymbols[0]?.id ? { selectedSymbolId: preview.resolvedSymbols[0].id } : {})
              }
              if (!attachments.some((item) => item.kind === 'playbook_preview' && contextLabel(item) === contextLabel(newItem))) {
                if (attachments.length >= 12) {
                  onError(msg('Mỗi lượt hỗ trợ tối đa 12 mục ngữ cảnh.'))
                  return
                }
                onAttachmentsChange((current) => resetViewSummaryConfirmed([...current, newItem]))
              }
            }}
          />
          {graphContext && (
            <button type="button" className="agent-chip" disabled={composerLocked || attachments.some((item) => item.kind === graphContext.kind && contextLabel(item) === contextLabel(graphContext))} title={tr('Đính kèm {name}', { name: contextLabel(graphContext) })} aria-label={tr('Đính kèm đồ thị')} onClick={() => onAttachmentsChange((current) => resetViewSummaryConfirmed([...current, { ...graphContext }]))}>
              <Icon name="graph" size={14} />{tr('Đồ thị')}
            </button>
          )}
          {availableModels.length > 0 ? (
            <select ref={modelSelectRef} className="agent-model-select" aria-label={tr('Mô hình AI')}
              title={availableModels.find((m) => m.provider === cfg?.provider && m.id === cfg?.model)?.label ?? cfg?.model}
              value={configured ? `${cfg?.provider}\n${cfg?.model}` : ''} disabled={busy || modeLocked} onChange={(event) => onChangeModel(event.target.value)}>
              {!configured ? <option value="" disabled>{tr('Chưa chọn model')}</option>
                : !availableModels.some((model) => model.provider === cfg?.provider && model.id === cfg?.model) && <option value={`${cfg?.provider}\n${cfg?.model}`}>{cfg?.model === 'auto' ? tr('Tự động') : cfg?.model}</option>}
              {availableModels.map((model) => <option key={`${model.provider}/${model.id}`} value={`${model.provider}\n${model.id}`}>
                {model.id === 'auto' ? tr('Tự động') : model.label}
                {model.provider === 'opencode' && model.pricing === 'free' ? ` · ${tr('Miễn phí')}` : ''}
              </option>)}
            </select>
          ) : (
            <span className="agent-model" title={configured ? `${connectionLabel(cfg)} · ${cfg?.model}` : undefined}>
              {configured ? (cfg?.model === 'auto' ? tr('Tự động') : cfg?.model) : dormant || bootstrapping ? 'Nex' : tr('Chưa chọn model')}
            </span>
          )}
          {busy && onSubmitWithKind && (text.trim() || attachments.length > 0 || fileContext || images.length > 0) && !editingQueue && (
            <>
              {steerSupported && (
                <button
                  type="button"
                  className="agent-chip"
                  disabled={composerLocked || stagingImages || summaryGateLocked}
                  title={tr('Chèn hướng xử lý vào giữa lượt đang chạy')}
                  onClick={() => onSubmitWithKind('steer')}
                >
                  {tr('Chèn hướng')}
                </button>
              )}
              <button
                type="button"
                className="agent-chip"
                disabled={composerLocked || stagingImages || summaryGateLocked}
                title={tr('Hỏi bên lề mà không đổi mục tiêu lượt hiện tại')}
                onClick={() => onSubmitWithKind('side_question')}
              >
                {tr('Hỏi bên lề')}
              </button>
            </>
          )}
          {busy && !text.trim() && !attachments.length && !fileContext && !images.length && !editingQueue ? (
            <button type="button" className="agent-send" aria-label={vi.chat.stop} title={vi.chat.stop} disabled={stopping} onClick={onStop}><span className="agent-stop-square" /></button>
          ) : (
            <button type="button" className="agent-send" aria-label={editingQueue ? tr('Lưu vào hàng đợi') : busy ? tr('Xếp hàng') : vi.chat.send} title={editingQueue ? tr('Lưu vào hàng đợi') : busy ? tr('Xếp hàng') : vi.chat.send} disabled={(text.trim() !== '/login' && composerLocked) || stagingImages || summaryGateLocked || (!text.trim() && !attachments.length && !fileContext && !images.length)} onClick={handleSubmit}><Icon name="send" size={15} /></button>
          )}
        </div>
      </div>
      <div className="agent-composer-foot">
        <span className="mode" role="group" aria-label={vi.agent.modeTitle} title={mode ? modeHint : undefined}>
          <button type="button" disabled={modeLocked || (busy && disabledTools.length > 0)} aria-pressed={mode === 'ask' && !activeProfile} onClick={() => onPickProfile(null, 'ask')}>{vi.agent.ask}</button>
          <button type="button" disabled={modeLocked || busy} aria-pressed={mode === 'plan' && !activeProfile} onClick={() => onPickProfile(null, 'plan')}>{tr('Kế hoạch')}</button>
          <button type="button" disabled={modeLocked || busy || toolsUnavailable} aria-pressed={mode === 'edit' && !activeProfile} onClick={() => onPickProfile(null, 'edit')}>{vi.agent.edit}</button>
          {profiles.map((profile) => (
            <button key={profile.id} type="button" disabled={modeLocked || busy || (profile.mode === 'edit' && toolsUnavailable)} aria-pressed={activeProfile?.id === profile.id}
              title={tr('Hồ sơ tự tạo: {mode}, tắt {count} tool', { mode: profile.mode === 'edit' ? vi.agent.edit : profile.mode === 'plan' ? tr('Kế hoạch') : vi.agent.ask, count: profile.disabledTools.length })}
              onClick={() => onPickProfile(profile, profile.mode)}>{profile.name}</button>
          ))}
        </span>
        {configured && <span className="agent-connection-label" data-runtime={cfg?.runtime} title={connectionLabel(cfg)}><Icon name="plug" size={11} />{connectionLabel(cfg)}</span>}
        {usage && <span className="agent-usage" title={tr('Token tích lũy của phiên; chi phí ước tính khi nhà cung cấp có bảng giá')}>{usage}</span>}
        <ContextRing
          context={context && (simulatedBreakdown || context.breakdown) ? { ...context, breakdown: simulatedBreakdown ?? context.breakdown } : context}
          usageDetails={usageDetails}
          breakdownLoading={simLoading}
          breakdownError={activeSimError}
          usageLoading={usageLoadingPid === projectId}
          usageError={activeUsageError}
          onRequestUsageDetails={typeof window.nexgraph.agent?.usageDetails === 'function' ? refreshUsageDetails : undefined}
          onRequestBreakdown={() => {
            refreshUsageDetails()
            if (typeof window.nexgraph.agent.simulateContextBudget === 'function') runSimulation([])
          }}
          onAskUsageReview={() => {
            const newItem: AgentContextItem = { kind: 'session_usage', label: '@session.usage' }
            if (!attachments.some((item) => item.kind === 'session_usage')) {
              if (attachments.length >= 12) { onError(msg('Mỗi lượt hỗ trợ tối đa 12 mục ngữ cảnh.')); return }
              onAttachmentsChange((current) => resetViewSummaryConfirmed([...current, newItem]))
            }
          }}
          onSimulateExclude={(excludedIds) => {
            if (excludedIds.length === 0) {
              simulateSeq.current++
              setSimState(null)
              setSimError(null)
              if (context && !context.breakdown) runSimulation([])
              return
            }
            runSimulation(excludedIds)
          }}
        />
      </div>
      {activeSimError && <p role="alert" className="error">{msgText(activeSimError)}</p>}
      {mode && <p className="mode-description">{modeHint}</p>}
    </div>
  )
}
