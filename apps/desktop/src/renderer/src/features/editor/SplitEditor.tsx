import { useEffect, useMemo, useRef, useState } from 'react'
import type { SemanticTwinBlock, SemanticTwinData } from '@nexgraph/contracts/graph-types'
import { createMirror, type MirrorHandle } from './monaco'
import { Icon } from '../../shared/ui/icons'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { useVimMode } from '../../shared/lib/editorPrefs'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { tr } from '../../i18n/strings'

export type { SemanticTwinBlock, SemanticTwinData }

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
  const vim = useVimMode()
  const [vimNode, setVimNode] = useState<HTMLElement | null>(null)
  const mirror = useRef<MirrorHandle | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const lockedRef = useRef(locked)
  lockedRef.current = locked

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
    void fetcher(projectId, { file })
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
  }, [projectId, file, twin])

  const effectiveTwin = twin !== undefined ? twin : fetchedTwin
  const mode = controlledMode ?? internalMode
  const setMode = (next: 'mirror' | 'twin') => {
    if (controlledMode === undefined) setInternalMode(next)
    onModeChange?.(next)
  }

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
      mirror.current = createMirror(host.current, file, projectId, lockedRef.current)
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
    if (effectiveTwin.deterministic?.blocks) return effectiveTwin.deterministic.blocks
    if (Array.isArray(effectiveTwin.blocks) && effectiveTwin.blocks.length > 0) return effectiveTwin.blocks
    if (Array.isArray(effectiveTwin.twins)) {
      return effectiveTwin.twins.flatMap((t) => t.deterministic?.blocks ?? [])
    }
    return []
  }, [effectiveTwin])

  const activeBlock = useMemo(() => {
    if (syncFrozen || !effectiveTwin || (effectiveTwin.file && effectiveTwin.file !== file)) return null
    if (activeLine != null) {
      const matched = blocks.find(
        (b) => (!b.file || b.file === file) && activeLine >= b.line_start && activeLine <= b.line_end
      )
      if (matched) return matched
    }
    if (pickedBlockId) {
      return blocks.find((b) => b.id === pickedBlockId) ?? null
    }
    return null
  }, [syncFrozen, effectiveTwin, file, blocks, activeLine, pickedBlockId])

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
    onRevealRange?.(block.file ?? file, block.line_start, block.line_end)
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
        onSyncScrollLine(block.file ?? file, block.line_start, block.line_end)
        break
      }
    }
  }

  const hasExplicitUserSelection = Boolean(
    selectedRange && selectedRange.file === file && selectedRange.text.trim().length > 0
  )
  const canSendSelectionToNex = Boolean(
    onSendToNex && hasExplicitUserSelection
  )

  const renderBlockCard = (block: SemanticTwinBlock) => {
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
          <strong>{`${block.index}. ${block.kind}`}</strong>
          <span className="mono muted small">{`L${block.line_start}–L${block.line_end}`}</span>
        </div>
        <div style={{ marginTop: 4 }}>{block.summary}</div>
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
      data-mirror-file={file}
      data-split-mode={mode}
      data-sync-state={syncFrozen ? 'frozen' : 'active'}
    >
      <header className="code-head">
        <span className="editor-path mono" title={file}>
          <FileTypeIcon name={file} size={14} />{' '}
          <span>{mode === 'twin' ? `${file.split('/').pop()} · ${tr('Giải mã')}` : file.split('/').pop()}</span>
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
            title={tr('Đóng khung chia đôi (⌘\\)')}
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
                      if (selectedRange && canSendSelectionToNex) {
                        onSendToNex(selectedRange)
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
                    const entryBlocks = det?.blocks ?? []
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
