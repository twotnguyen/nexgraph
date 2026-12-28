import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { SemanticTwinBlock, SemanticTwinData } from '@nexgraph/contracts/graph-types'
import { useActiveEditor } from './activeEditor'
import { createMirror, type MirrorHandle } from './monaco'
import { Icon } from '../../shared/ui/icons'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { useVimMode } from '../../shared/lib/editorPrefs'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { tr } from '../../i18n/strings'
import { setActiveContext, shortcutHint, useCommand, useKeybindings } from '../../shared/lib/commands'
import './editor-tab.css'

export type { SemanticTwinBlock, SemanticTwinData }

const TWIN_KIND_LABELS: Record<string, string> = {
  statement: 'Câu lệnh',
  call: 'Lời gọi',
  early_exit: 'Thoát sớm',
  branch: 'Rẽ nhánh',
  condition: 'Điều kiện',
  loop: 'Vòng lặp',
  return: 'Trả về',
  comment: 'Ghi chú',
  error_handling: 'Xử lý lỗi',
  declaration: 'Khai báo'
}

function twinKindLabel(kind: string): string {
  const mapped = TWIN_KIND_LABELS[kind.trim().toLowerCase()]
  return mapped ? tr(mapped) : kind
}

function dedupeSideEffects(summary: string): string {
  return summary.replace(/(Tác dụng phụ|Side effects):\s*([^.\n]+)(\.?)/gi, (_full, prefix: string, list: string, dot: string) => {
    const seen = new Set<string>()
    const unique: string[] = []
    for (const part of list.split(',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const key = trimmed.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(trimmed)
    }
    if (unique.length === 0) return ''
    return `${prefix}: ${unique.join(', ')}${dot}`
  })
}

const COMMENT_EXEC_VI_RE = /^Thực thi\s+`?\s*((?:\/\/|\/\*|#|<!--|--).*?)`?\s+tại\s+(L\d+(?:[–-]L?\d+)?)\.?$/i
const COMMENT_EXEC_EN_RE = /^Executes?\s+`?\s*((?:\/\/|\/\*|#|<!--|--).*?)`?\s+at\s+(L\d+(?:[–-]L?\d+)?)\.?$/i

function cleanCommentText(raw: string): string {
  return raw
    .replace(/^\/\*\s*/, '')
    .replace(/\s*\*\/$/, '')
    .replace(/^\/\/+\s*/, '')
    .replace(/^#+\s*/, '')
    .replace(/^<!--\s*/, '')
    .replace(/\s*-->$/, '')
    .replace(/^--\s*/, '')
    .trim()
}

function normalizeTwinBlocks(rawBlocks: readonly SemanticTwinBlock[]): Array<SemanticTwinBlock & { displayIndex: number }> {
  const seen = new Set<string>()
  const out: Array<SemanticTwinBlock & { displayIndex: number }> = []
  for (const block of rawBlocks) {
    let kind = block.kind
    let summary = dedupeSideEffects(block.summary)
    const commentMatch = COMMENT_EXEC_VI_RE.exec(summary.trim()) ?? COMMENT_EXEC_EN_RE.exec(summary.trim())
    if (commentMatch) {
      const commentBody = cleanCommentText(commentMatch[1])
      const lineTag = commentMatch[2]
      kind = 'comment'
      summary = commentBody
        ? tr('Ghi chú: {text} ({line}).', { text: commentBody, line: lineTag })
        : tr('Ghi chú mã nguồn ({line}).', { line: lineTag })
    }
    const dedupeKey = [
      block.file ?? '',
      block.line_start,
      block.line_end,
      kind.toLowerCase(),
      summary.trim().toLowerCase(),
      (block.guard_expression ?? '').trim().toLowerCase()
    ].join('|')
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push({ ...block, kind, summary, displayIndex: out.length + 1 })
  }
  return out
}

function renderTwinSummary(summary: string): ReactNode {
  const tokenRe = /`([^`\n]+)`/g
  const nodes: ReactNode[] = []
  let last = 0
  let match: RegExpExecArray | null = tokenRe.exec(summary)
  while (match !== null) {
    if (match.index > last) {
      nodes.push(<Fragment key={`t:${last}`}>{summary.slice(last, match.index)}</Fragment>)
    }
    nodes.push(
      <code
        key={`c:${match.index}`}
        className="mono"
        style={{
          padding: '0 4px',
          borderRadius: 4,
          background: 'color-mix(in srgb, var(--color-text) 8%, transparent)',
          fontSize: '0.92em'
        }}
      >
        {match[1]}
      </code>
    )
    last = match.index + match[0].length
    match = tokenRe.exec(summary)
  }
  if (nodes.length === 0) return summary
  if (last < summary.length) {
    nodes.push(<Fragment key={`t:${last}`}>{summary.slice(last)}</Fragment>)
  }
  return nodes
}

export interface SplitEditorSelection {
  file: string
  lineStart: number
  lineEnd: number
  text: string
}

export interface SplitEditorProps {
  projectId: string
  file: string
  locked?: boolean
  onClose: () => void
  /** Chế độ khung phải: `mirror` (chia đôi editor) hoặc `twin` (Semantic Twin song song). */
  mode?: 'mirror' | 'twin'
  onModeChange?: (mode: 'mirror' | 'twin') => void
  twin?: SemanticTwinData | null
  /** Bộ đệm đang sửa chưa lưu so với đĩa/chỉ mục (`C13`). */
  isDirty?: boolean
  indexedRevision?: string | null
  currentRevision?: string | null
  /** Dòng con trỏ/cuộn hiện tại của khung mã nguồn bên trái. */
  activeLine?: number | null
  /** Vùng chọn tường minh do người dùng chọn trong mã nguồn. */
  selectedRange?: SplitEditorSelection | null
  onRevealRange?: (file: string, lineStart: number, lineEnd: number) => void
  onOpenFile?: (file: string, line: number, column?: number) => void
  onSyncScrollLine?: (file: string, lineStart: number, lineEnd: number) => void
  onSendToNex?: (selection: SplitEditorSelection) => void
}

/**
 * Khung phải khi chia đôi (⌘\): thêm một view trên cùng model của tệp đã mở, hoặc chế độ Semantic Twin (C13).
 * Sửa ở chế độ `mirror` là sửa cùng bộ đệm với thẻ tệp; lưu bằng ⌘S khi tiêu điểm ở khung này.
 */
export function SplitEditor({
  projectId,
  file,
  locked = false,
  onClose,
  mode: controlledMode,
  onModeChange,
  twin,
  isDirty = false,
  indexedRevision,
  currentRevision,
  activeLine = null,
  selectedRange = null,
  onRevealRange,
  onOpenFile,
  onSyncScrollLine,
  onSendToNex
}: SplitEditorProps) {
  const host = useRef<HTMLDivElement>(null)
  const twinScrollRef = useRef<HTMLDivElement>(null)
  const blockRefs = useRef(new Map<string, HTMLButtonElement>())
  const [missing, setMissing] = useState(false)
  const [fetchedTwin, setFetchedTwin] = useState<SemanticTwinData | null>(null)
  const [twinError, setTwinError] = useState<Message | null>(null)
  const [internalMode, setInternalMode] = useState<'mirror' | 'twin'>(twin ? 'twin' : 'mirror')
  const [pickedBlockId, setPickedBlockId] = useState<string | null>(null)
  const activeEditor = useActiveEditor()
  const [trackedEditorState, setTrackedEditorState] = useState<{
    file: string
    line: number | null
    selection: SplitEditorSelection | null
  } | null>(null)
  const vim = useVimMode()
  const [vimNode, setVimNode] = useState<HTMLElement | null>(null)
  const mirror = useRef<MirrorHandle | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const lockedRef = useRef(locked)
  lockedRef.current = locked
  const openFileRef = useRef(onOpenFile)
  openFileRef.current = onOpenFile
  const revealRangeRef = useRef(onRevealRange)
  revealRangeRef.current = onRevealRange

  const mode = controlledMode ?? internalMode
  const setMode = (next: 'mirror' | 'twin') => {
    if (controlledMode === undefined) setInternalMode(next)
    onModeChange?.(next)
  }
  useKeybindings()
  const splitHint = shortcutHint('editor.split_right')

  useEffect(() => {
    setActiveContext({ splitOpen: true })
    return () => { setActiveContext({ splitOpen: false }) }
  }, [])

  useCommand('editor.split_toggle_mode', () => {
    setMode(mode === 'mirror' ? 'twin' : 'mirror')
  })
  useCommand('editor.focus_split_left', () => {
    if (activeEditor?.handle.focus) {
      activeEditor.handle.focus()
      return
    }
    const leftPane = document.querySelector<HTMLElement>('.editor-tab:not(.editor-side)')
    const target = leftPane?.querySelector<HTMLElement>('.monaco-editor textarea, textarea, [tabindex]') ?? leftPane
    target?.focus()
  })
  useCommand('editor.focus_split_right', () => {
    if (mode === 'mirror') {
      if (mirror.current?.focus) {
        mirror.current.focus()
        return
      }
      const target = host.current?.querySelector<HTMLElement>('.monaco-editor textarea, textarea, [tabindex]') ?? host.current
      target?.focus()
      return
    }
    const target = twinScrollRef.current?.querySelector<HTMLElement>('button:not(:disabled), [tabindex]') ?? twinScrollRef.current
    target?.focus()
  })

  // Ở chế độ Giải mã (không ghim twin tĩnh), đồng bộ theo tệp đang active ở khung trái.
  const effectiveFile = mode === 'twin' && twin === undefined && activeEditor?.file ? activeEditor.file : file

  useEffect(() => {
    if (mode !== 'twin' || !activeEditor || activeEditor.file !== effectiveFile) {
      setTrackedEditorState(null)
      return
    }
    const readSelection = (): SplitEditorSelection | null => {
      const sel = activeEditor.handle.getSelection?.()
      return sel && sel.text.trim().length > 0
        ? { file: effectiveFile, lineStart: sel.start, lineEnd: sel.end, text: sel.text }
        : null
    }
    setTrackedEditorState({
      file: effectiveFile,
      line: activeEditor.handle.getPosition?.()?.line ?? null,
      selection: readSelection()
    })
    const offCursor = activeEditor.handle.onCursor?.((line) => {
      setTrackedEditorState((prev) => ({
        file: effectiveFile,
        line,
        selection: prev?.file === effectiveFile ? prev.selection : readSelection()
      }))
    })
    const offSelection = activeEditor.handle.onSelection?.(() => {
      const nextSelection = readSelection()
      setTrackedEditorState((prev) => ({
        file: effectiveFile,
        line: prev?.file === effectiveFile ? prev.line : (activeEditor.handle.getPosition?.()?.line ?? null),
        selection: nextSelection
      }))
    })
    return () => {
      offCursor?.()
      offSelection?.()
    }
  }, [mode, activeEditor, effectiveFile])

  useEffect(() => {
    if (twin !== undefined) {
      setFetchedTwin(null)
      setTwinError(null)
      return
    }
    const fetcher = typeof window !== 'undefined' ? window.nexgraph?.graph?.semanticTwin : undefined
    if (!fetcher) return
    let alive = true
    setFetchedTwin(null)
    setTwinError(null)
    void fetcher(projectId, { file: effectiveFile })
      .then((res) => {
        if (!alive) return
        if (res && (res.deterministic || Array.isArray(res.twins) || Array.isArray(res.blocks))) {
          setFetchedTwin(res)
        }
      })
      .catch((err: unknown) => {
        if (alive) setTwinError(errorMsg(err))
      })
    return () => { alive = false }
  }, [projectId, effectiveFile, twin])

  const effectiveTwin = twin !== undefined ? twin : fetchedTwin
  const effectiveActiveLine = (trackedEditorState?.file === effectiveFile ? trackedEditorState.line : null)
    ?? (effectiveFile === file ? activeLine : null)
  const effectiveSelectedRange = (trackedEditorState?.file === effectiveFile ? trackedEditorState.selection : null)
    ?? (selectedRange && selectedRange.file === effectiveFile ? selectedRange : null)

  useEffect(() => {
    if (mode !== 'mirror') {
      mirror.current?.dispose()
      mirror.current = null
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let tries = 0
    // Thẻ tệp có thể chưa nạp xong model: thử lại vài lần.
    const attach = () => {
      if (!host.current) return
      const openHandler = openFileRef.current || revealRangeRef.current
        ? (target: string, line: number, column?: number) => {
            if (openFileRef.current) openFileRef.current(target, line, column)
            else revealRangeRef.current?.(target, line, line)
          }
        : undefined
      mirror.current = openHandler
        ? createMirror(host.current, file, projectId, lockedRef.current, openHandler)
        : createMirror(host.current, file, projectId, lockedRef.current)
      if (mirror.current) {
        setMissing(false)
        mirror.current.onDisposeModel(() => closeRef.current())
      } else if (++tries < 20) timer = setTimeout(attach, 100)
      else setMissing(true)
    }
    attach()
    return () => {
      clearTimeout(timer)
      mirror.current?.dispose()
      mirror.current = null
    }
  }, [file, projectId, mode])

  useEffect(() => { void missing; if (mode === 'mirror') mirror.current?.setVim(vim ? vimNode : null) }, [vim, vimNode, missing, mode])
  useEffect(() => { void missing; if (mode === 'mirror') mirror.current?.setReadOnly(locked) }, [locked, missing, mode])

  const effectiveIndexedRev = indexedRevision ?? effectiveTwin?.revision ?? null
  const revisionMismatch = Boolean(
    effectiveIndexedRev && currentRevision && effectiveIndexedRev !== currentRevision
  )
  const syncFrozen = Boolean(isDirty || effectiveTwin?.stale || revisionMismatch)

  const twinEntries = useMemo(() => {
    if (!effectiveTwin) return []
    if (Array.isArray(effectiveTwin.twins) && effectiveTwin.twins.length > 0) {
      return effectiveTwin.twins
    }
    if (effectiveTwin.deterministic) {
      return [effectiveTwin]
    }
    return []
  }, [effectiveTwin])

  const blocks = useMemo(() => {
    if (!effectiveTwin) return []
    if (effectiveTwin.deterministic?.blocks) return normalizeTwinBlocks(effectiveTwin.deterministic.blocks)
    if (Array.isArray(effectiveTwin.blocks) && effectiveTwin.blocks.length > 0) return normalizeTwinBlocks(effectiveTwin.blocks)
    if (Array.isArray(effectiveTwin.twins)) {
      return effectiveTwin.twins.flatMap((t) => normalizeTwinBlocks(t.deterministic?.blocks ?? []))
    }
    return []
  }, [effectiveTwin])

  const activeBlock = useMemo(() => {
    if (syncFrozen || !effectiveTwin || (effectiveTwin.file && effectiveTwin.file !== effectiveFile)) return null
    if (effectiveActiveLine != null) {
      const matched = blocks.find(
        (b) => (!b.file || b.file === effectiveFile) && effectiveActiveLine >= b.line_start && effectiveActiveLine <= b.line_end
      )
      if (matched) return matched
    }
    if (pickedBlockId) {
      return blocks.find((b) => b.id === pickedBlockId) ?? null
    }
    return null
  }, [syncFrozen, effectiveTwin, effectiveFile, blocks, effectiveActiveLine, pickedBlockId])

  useEffect(() => {
    if (syncFrozen || mode !== 'twin' || !activeBlock) return
    const node = blockRefs.current.get(activeBlock.id)
    if (typeof node?.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' })
    }
  }, [syncFrozen, mode, activeBlock])

  const handleSelectBlock = (block: SemanticTwinBlock) => {
    if (syncFrozen) return
    setPickedBlockId(block.id)
    onRevealRange?.(block.file ?? effectiveFile, block.line_start, block.line_end)
  }

  const handleTwinScroll = () => {
    if (syncFrozen || !onSyncScrollLine || !twinScrollRef.current) return
    const container = twinScrollRef.current
    const containerTop = container.getBoundingClientRect().top
    for (const block of blocks) {
      const el = blockRefs.current.get(block.id)
      if (!el) continue
      const rect = el.getBoundingClientRect()
      if (rect.bottom >= containerTop) {
        onSyncScrollLine(block.file ?? effectiveFile, block.line_start, block.line_end)
        break
      }
    }
  }

  const hasExplicitUserSelection = Boolean(
    effectiveSelectedRange && effectiveSelectedRange.file === effectiveFile && effectiveSelectedRange.text.trim().length > 0
  )
  const canSendSelectionToNex = Boolean(
    onSendToNex && hasExplicitUserSelection
  )

  const renderBlockCard = (block: SemanticTwinBlock & { displayIndex: number }) => {
    const isActive = !syncFrozen && activeBlock?.id === block.id
    return (
      <button
        key={block.id}
        ref={(el) => {
          if (el) blockRefs.current.set(block.id, el)
          else blockRefs.current.delete(block.id)
        }}
        type="button"
        className={`twin-block-card${isActive ? ' current' : ''}`}
        data-block-id={block.id}
        data-line-start={block.line_start}
        data-line-end={block.line_end}
        data-active={isActive ? 'true' : 'false'}
        aria-current={isActive ? 'step' : undefined}
        disabled={syncFrozen}
        onClick={() => handleSelectBlock(block)}
        style={{
          textAlign: 'left',
          padding: '8px 10px',
          borderRadius: 6,
          border: isActive ? '1px solid var(--accent, #2563eb)' : '1px solid var(--color-border)',
          background: isActive ? 'var(--accent-soft, rgba(37, 99, 235, 0.08))' : 'transparent'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
          <strong>{`${block.displayIndex}. ${twinKindLabel(block.kind)}`}</strong>
          <span className="mono muted small">{`L${block.line_start}–L${block.line_end}`}</span>
        </div>
        <div style={{ marginTop: 4 }}>{renderTwinSummary(block.summary)}</div>
        {block.guard_expression && (
          <div className="muted small" style={{ marginTop: 4 }}>
            {tr('Điều kiện: {expr}', { expr: block.guard_expression })}
          </div>
        )}
      </button>
    )
  }

  return (
    <div
      className="code-viewer editor-tab editor-side"
      data-mirror-file={effectiveFile}
      data-split-mode={mode}
      data-sync-state={syncFrozen ? 'frozen' : 'active'}
    >
      <header className="code-head">
        <span className="editor-path mono" title={effectiveFile}>
          <FileTypeIcon name={effectiveFile} size={14} />{' '}
          <span>{mode === 'twin' ? `${effectiveFile.split('/').pop()} · ${tr('Giải mã')}` : effectiveFile.split('/').pop()}</span>
        </span>
        <span className="ws-editor-actions">
          {effectiveTwin && (
            <div role="tablist" aria-label={tr('Chế độ khung phụ')} style={{ display: 'inline-flex', gap: 4 }}>
              <button
                type="button"
                role="tab"
                className={`btn-action${mode === 'mirror' ? ' current' : ''}`}
                aria-selected={mode === 'mirror'}
                onClick={() => setMode('mirror')}
              >
                {tr('Mã nguồn')}
              </button>
              <button
                type="button"
                role="tab"
                className={`btn-action${mode === 'twin' ? ' current' : ''}`}
                aria-selected={mode === 'twin'}
                onClick={() => setMode('twin')}
              >
                {tr('Giải mã')}
              </button>
            </div>
          )}
          {mode === 'mirror' && vim && <span className="vim-status muted" ref={setVimNode} />}
          <button
            type="button"
            className="ws-icon-button"
            aria-label={tr('Đóng khung chia đôi')}
            title={splitHint ? tr('Đóng khung chia đôi ({key})', { key: splitHint }) : tr('Đóng khung chia đôi')}
            onClick={onClose}
          >
            <Icon name="close" size={15} />
          </button>
        </span>
      </header>
      {twinError && (
        <p role="alert" className="ws-editor-loading error" style={{ margin: '4px 12px' }}>
          {msgText(twinError)}
        </p>
      )}

      {mode === 'mirror' ? (
        <>
          {missing && <p role="alert" className="ws-editor-loading muted">{tr('Không mở được tệp ở khung này.')}</p>}
          <div ref={host} className="editor-host" />
        </>
      ) : (
        <div
          ref={twinScrollRef}
          className="semantic-twin-pane"
          tabIndex={-1}
          onScroll={handleTwinScroll}
          style={{ flex: 1, overflowY: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          {syncFrozen && (
            <p role="status" className="stale-banner" data-testid="twin-sync-frozen">
              {tr('Bộ đệm chưa lưu hoặc lệch phiên bản chỉ mục — tạm dừng đồng bộ tô dòng.')}
            </p>
          )}

          {!effectiveTwin ? (
            <p className="muted">{tr('Chưa có dữ liệu Semantic Twin cho tệp này.')}</p>
          ) : (
            <section aria-label={tr('Mô tả tất định')} data-provenance="deterministic">
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 6 }}>
                <span className="badge small" style={{ fontWeight: 600 }}>
                  {tr('Tất định (AST · Docstring · Caller)')}
                </span>
                {onSendToNex && (
                  <button
                    type="button"
                    className="btn-action"
                    disabled={!canSendSelectionToNex}
                    title={
                      isDirty && !hasExplicitUserSelection
                        ? tr('Không tự đẩy bộ đệm chưa lưu sang Nex khi chưa chọn đoạn mã.')
                        : tr('Gửi đoạn mã đã chọn sang Nex')
                    }
                    onClick={() => {
                      if (effectiveSelectedRange && canSendSelectionToNex) {
                        onSendToNex(effectiveSelectedRange)
                      }
                    }}
                  >
                    {tr('Hỏi Nex về đoạn đã chọn')}
                  </button>
                )}
              </div>

              {isDirty && !hasExplicitUserSelection && onSendToNex && (
                <p className="muted small" data-testid="twin-dirty-no-push" style={{ margin: '0 0 6px' }}>
                  {tr('Nội dung đang sửa chưa lưu chỉ gửi sang Nex khi bạn chủ động chọn đoạn mã.')}
                </p>
              )}

              {twinEntries.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {twinEntries.map((entry, idx) => {
                    const det = entry.deterministic
                    const entryBlocks = normalizeTwinBlocks(det?.blocks ?? [])
                    return (
                      <div key={entry.node_id ?? `${entry.label ?? 'twin'}:${idx}`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {twinEntries.length > 1 && entry.label && (
                          <strong className="mono small">{entry.label}</strong>
                        )}
                        {det?.signature && (
                          <div className="mono small">
                            {det.signature}
                          </div>
                        )}
                        {det?.docstring && (
                          <p className="muted small" style={{ margin: '0 0 2px' }}>
                            {det.docstring}
                          </p>
                        )}
                        {det?.caller_ids && det.caller_ids.length > 0 && (
                          <div className="muted small" style={{ marginBottom: 2 }}>
                            {tr('Caller ({count}): {list}', {
                              count: det.caller_ids.length,
                              list: det.caller_ids.join(', ')
                            })}
                          </div>
                        )}
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          {entryBlocks.map(renderBlockCard)}
                        </div>
                        {entry.ai_summary?.present && entry.ai_summary.text && (
                          <section
                            aria-label={tr('Tóm tắt bổ sung của Nex (tùy chọn)')}
                            data-provenance="nex_optional"
                            style={{
                              marginTop: 4,
                              padding: '8px 10px',
                              borderRadius: 6,
                              border: '1px dashed var(--color-border)'
                            }}
                          >
                            <div className="badge small" style={{ fontWeight: 600, marginBottom: 4 }}>
                              {tr('Tóm tắt của Nex (tùy chọn)')}
                              {entry.ai_summary.model ? ` · ${entry.ai_summary.model}` : ''}
                            </div>
                            <p style={{ margin: 0 }}>{entry.ai_summary.text}</p>
                          </section>
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : blocks.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {blocks.map(renderBlockCard)}
                </div>
              ) : (
                <p className="muted small" style={{ margin: 0 }}>
                  {tr('Chưa có dữ liệu Semantic Twin cho tệp này.')}
                </p>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  )
}
