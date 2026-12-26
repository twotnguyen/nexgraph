import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentContextItem } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { EditorTab } from '../editor/EditorTab'
import {
  buildNexExcerptPreview,
  isExcerptStale,
  type BufferExcerpt,
  type MultiBufferRequest
} from '../editor/multiBuffer'

const EXCERPT_HEIGHT = 280
const DEFAULT_MAX_MOUNTED = 4

const isAbortError = (err: unknown): boolean =>
  (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError'
  || (typeof err === 'object' && err !== null && 'name' in err && (err as { name?: unknown }).name === 'AbortError')

interface Props {
  projectId: string
  request: MultiBufferRequest
  active?: boolean
  onClose?: () => void
  onDirtyChange?: (file: string, dirty: boolean) => void
  onOpenFile?: (file: string, line: number) => void
  lockedFiles?: ReadonlySet<string>
  /** Phiên bản hiện hành trên đĩa theo đường dẫn tệp (dùng để cảnh báo đoạn stale). */
  currentRevisions?: Readonly<Record<string, string>>
  /** Số lượng Monaco EditorTab tối đa gắn đồng thời trong khung nhìn (ảo hoá). */
  maxMountedEditors?: number
  /** Callback chia sẻ các đoạn đã chọn & xem trước cho Nex. */
  onShareToNex?: (items: AgentContextItem[]) => void
  /** Tải trang đoạn kế tiếp theo ngân sách byte; huỷ tự động qua AbortSignal khi đổi tệp/yêu cầu. */
  fetchExcerptPage?: (offset: number, signal: AbortSignal) => Promise<BufferExcerpt[] | null>
  /** Giới hạn byte cho mỗi trang xem trước gửi Nex. */
  previewByteBudget?: number
}

interface RowProps {
  projectId: string
  excerpt: BufferExcerpt
  active: boolean
  mounted: boolean
  locked: boolean
  stale: boolean
  suppressStatusBar: boolean
  selectedForNex: boolean
  showNexSelector: boolean
  onFocusExcerpt: (id: string) => void
  onOpenFile?: (file: string, line: number) => void
  onClose?: () => void
  onDirtyChange?: (file: string, dirty: boolean) => void
  onToggleNexSelect: (id: string) => void
}

const ExcerptSection = memo(function ExcerptSection({
  projectId,
  excerpt,
  active,
  mounted,
  locked,
  stale,
  suppressStatusBar,
  selectedForNex,
  showNexSelector,
  onFocusExcerpt,
  onOpenFile,
  onClose,
  onDirtyChange,
  onToggleNexSelect
}: RowProps) {
  const location = `${excerpt.file}:${excerpt.startLine}`
  const range = `${location}-${excerpt.endLine}`
  const anchors = excerpt.anchors

  return (
    <section
      aria-label={range}
      className="multi-buffer-excerpt"
      onFocusCapture={() => onFocusExcerpt(excerpt.id)}
      style={{
        position: 'relative',
        flex: `0 0 ${EXCERPT_HEIGHT}px`,
        minHeight: 0,
        borderTop: '1px solid var(--color-border)',
        borderBottom: '1px solid var(--color-border)'
      }}
    >
      <div
        className="multi-buffer-header-bar"
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 1,
          height: 24,
          display: 'flex',
          alignItems: 'center',
          borderBottom: '1px solid var(--color-border)',
          background: 'var(--color-surface)'
        }}
      >
        {showNexSelector && (
          <input
            type="checkbox"
            checked={selectedForNex}
            aria-label={tr('Chọn đoạn {range} gửi Nex', { range })}
            onChange={() => onToggleNexSelect(excerpt.id)}
            style={{ margin: '0 6px' }}
          />
        )}
        <button
          type="button"
          className="multi-buffer-head mono"
          aria-label={location}
          title={range}
          onClick={() => onOpenFile?.(excerpt.file, excerpt.startLine)}
          style={{
            position: 'sticky',
            top: 0,
            zIndex: 1,
            flex: '1 1 auto',
            minWidth: 0,
            height: 24,
            display: 'flex',
            alignItems: 'center',
            padding: '0 8px',
            fontSize: 11,
            textAlign: 'left',
            border: 0,
            background: 'transparent',
            color: 'inherit',
            cursor: 'pointer'
          }}
        >
          {location}{' '}
          <small style={{ marginLeft: 8, opacity: 0.7 }}>
            {excerpt.label ?? tr('dòng {from}–{to}', { from: excerpt.startLine, to: excerpt.endLine })}
          </small>
        </button>
        {stale && (
          <span
            role="status"
            className="multi-buffer-stale"
            style={{ fontSize: 11, padding: '0 6px', color: 'var(--color-warning, #d97706)', whiteSpace: 'nowrap' }}
          >
            {tr('Lệch phiên bản')}
          </span>
        )}
        {anchors && anchors.length > 0 && (
          <div role="group" aria-label={tr('Các neo gốc')} style={{ display: 'flex', gap: 4, paddingRight: 6 }}>
            {anchors.map((anc) => {
              const ancLabel = anc.label ?? `${anc.file}:${anc.startLine}-${anc.endLine}`
              return (
                <button
                  key={anc.id}
                  type="button"
                  className="multi-buffer-anchor mono"
                  aria-label={tr('Mở neo {label}', { label: ancLabel })}
                  onClick={() => onOpenFile?.(anc.file, anc.focusLine)}
                  style={{ fontSize: 10, padding: '1px 5px', border: '1px solid var(--color-border)', borderRadius: 3, background: 'transparent', color: 'inherit', cursor: 'pointer' }}
                >
                  {ancLabel}
                </button>
              )
            })}
          </div>
        )}
      </div>
      <div style={{ position: 'absolute', top: 24, right: 0, bottom: 0, left: 0 }}>
        {mounted ? (
          <EditorTab
            projectId={projectId}
            file={excerpt.file}
            line={excerpt.startLine}
            lineEnd={excerpt.endLine}
            active={active}
            suppressStatusBar={suppressStatusBar}
            locked={locked}
            onClose={() => onClose?.()}
            onDirtyChange={onDirtyChange ?? (() => {})}
          />
        ) : (
          <div
            className="multi-buffer-placeholder muted"
            data-virtualized="true"
            aria-label={tr('Đoạn ngoài khung nhìn: {range}', { range })}
            style={{ padding: 12, fontSize: 11 }}
          >
            {range}
          </div>
        )}
      </div>
    </section>
  )
})

/** Một thẻ gồm nhiều đoạn mã: ảo hoá Monaco cho đoạn đang hiển thị, giữ neo gốc và cảnh báo stale theo revision. */
export function MultiBufferView({
  projectId,
  request,
  active = true,
  onClose,
  onDirtyChange,
  onOpenFile,
  lockedFiles,
  currentRevisions,
  maxMountedEditors = DEFAULT_MAX_MOUNTED,
  onShareToNex,
  fetchExcerptPage,
  previewByteBudget
}: Props) {
  const [focusedId, setFocusedId] = useState<string | null>(() => request.excerpts[0]?.id ?? null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [extraExcerpts, setExtraExcerpts] = useState<BufferExcerpt[]>([])
  const [previewOpen, setPreviewOpen] = useState(false)
  const [deselectedIds, setDeselectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [pageOffset, setPageOffset] = useState(0)
  const [loadingPage, setLoadingPage] = useState(false)
  const [loadError, setLoadError] = useState<Message | null>(null)
  const [liveRevisions, setLiveRevisions] = useState<Record<string, string>>({})
  const containerRef = useRef<HTMLDivElement | null>(null)
  const fetchAbortRef = useRef<AbortController | null>(null)
  const pageReqIdRef = useRef(0)

  const excerpts = useMemo(
    () => (extraExcerpts.length > 0 ? [...request.excerpts, ...extraExcerpts] : request.excerpts),
    [request.excerpts, extraExcerpts]
  )
  const primaryFile = request.excerpts[0]?.file ?? ''

  // Đổi tệp chính hoặc đổi request -> huỷ mọi lượt tải trang đang chờ để không rò kết quả cũ.
  useEffect(() => {
    void projectId
    void request.id
    void primaryFile
    fetchAbortRef.current?.abort()
    fetchAbortRef.current = null
    pageReqIdRef.current += 1
    setLoadingPage(false)
    setLoadError(null)
    setExtraExcerpts([])
    setDeselectedIds(new Set())
    setPageOffset(0)
  }, [projectId, request.id, primaryFile])

  useEffect(() => () => {
    fetchAbortRef.current?.abort()
    fetchAbortRef.current = null
  }, [])

  // Theo dõi thay đổi trên đĩa cho các tệp trong request nếu runtime có fs.read + index.onEvent.
  useEffect(() => {
    const onEvent = typeof window !== 'undefined' ? window.nexgraph?.index?.onEvent : undefined
    const fsRead = typeof window !== 'undefined' ? window.nexgraph?.fs?.read : undefined
    if (!onEvent || !fsRead) return
    const files = [...new Set(excerpts.map((e) => e.file))]
    let alive = true
    const off = onEvent((event) => {
      if (event.type !== 'changes_updated' || event.project_id !== projectId) return
      for (const rel of files) {
        void fsRead(projectId, rel).then((res) => {
          if (!alive) return
          setLiveRevisions((prev) => (prev[rel] === res.version ? prev : { ...prev, [rel]: res.version }))
        }).catch((err: unknown) => {
          if (!alive || isAbortError(err)) return
          setLoadError(errorMsg(err))
        })
      }
    })
    return () => { alive = false; off() }
  }, [projectId, excerpts])

  const mergedRevisions = useMemo(
    () => (currentRevisions ? { ...liveRevisions, ...currentRevisions } : liveRevisions),
    [liveRevisions, currentRevisions]
  )

  const statusOwnerId = excerpts.some((excerpt) => excerpt.id === focusedId)
    ? focusedId
    : (excerpts[0]?.id ?? null)

  const mountedSet = useMemo(() => {
    const total = excerpts.length
    const cap = Math.max(1, maxMountedEditors)
    const set = new Set<string>()
    if (total === 0) return set
    if (viewportHeight > 0) {
      const start = Math.max(0, Math.floor(scrollTop / EXCERPT_HEIGHT) - 1)
      const count = Math.ceil(viewportHeight / EXCERPT_HEIGHT) + 2
      const end = Math.min(total - 1, start + Math.max(count, cap) - 1)
      for (let i = start; i <= end; i++) set.add(excerpts[i].id)
    } else {
      for (let i = 0; i < Math.min(total, cap); i++) set.add(excerpts[i].id)
    }
    if (statusOwnerId) set.add(statusOwnerId)
    return set
  }, [excerpts, maxMountedEditors, scrollTop, viewportHeight, statusOwnerId])

  const selectedIds = useMemo(() => {
    const next = new Set<string>()
    for (const item of excerpts) {
      if (!deselectedIds.has(item.id)) next.add(item.id)
    }
    return next
  }, [excerpts, deselectedIds])

  const nexPreview = useMemo(
    () => buildNexExcerptPreview(excerpts, {
      selectedIds,
      byteBudget: previewByteBudget,
      offset: pageOffset,
      currentRevisions: mergedRevisions
    }),
    [excerpts, selectedIds, previewByteBudget, pageOffset, mergedRevisions]
  )

  const handleFocusExcerpt = useCallback((id: string) => setFocusedId(id), [])
  const handleToggleNexSelect = useCallback((id: string) => {
    setDeselectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    setPageOffset(0)
  }, [])

  const effectiveFetchExcerptPage = fetchExcerptPage ?? request.fetchExcerptPage

  const handleFetchNextPage = () => {
    if (!effectiveFetchExcerptPage) {
      if (nexPreview.nextOffset !== null) setPageOffset(nexPreview.nextOffset)
      return
    }
    fetchAbortRef.current?.abort()
    const controller = new AbortController()
    fetchAbortRef.current = controller
    const ticket = ++pageReqIdRef.current
    setLoadingPage(true)
    setLoadError(null)
    void effectiveFetchExcerptPage(excerpts.length, controller.signal)
      .then((more) => {
        if (controller.signal.aborted || ticket !== pageReqIdRef.current) return
        if (more && more.length > 0) setExtraExcerpts((prev) => [...prev, ...more])
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || ticket !== pageReqIdRef.current || isAbortError(err)) return
        setLoadError(errorMsg(err))
      })
      .finally(() => {
        if (ticket === pageReqIdRef.current) setLoadingPage(false)
      })
  }

  return (
    <div
      ref={containerRef}
      className="multi-buffer"
      onScroll={(event) => {
        const el = event.currentTarget
        setScrollTop(el.scrollTop)
        setViewportHeight(el.clientHeight)
      }}
      style={{ position: 'absolute', inset: 0, display: active ? 'flex' : 'none', flexDirection: 'column', overflow: 'auto' }}
    >
      {(onShareToNex || effectiveFetchExcerptPage) && (
        <div className="multi-buffer-toolbar" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', borderBottom: '1px solid var(--color-border)', fontSize: 12 }}>
          <button type="button" aria-pressed={previewOpen} onClick={() => setPreviewOpen((v) => !v)}>
            {tr('Xem trước gửi Nex')}
          </button>
          {effectiveFetchExcerptPage && (
            <button type="button" disabled={loadingPage} onClick={handleFetchNextPage}>
              {loadingPage ? tr('Đang tải trang…') : tr('Tải trang tiếp')}
            </button>
          )}
          {previewOpen && (
            <div role="region" aria-label={tr('Xem trước ngữ cảnh gửi Nex')} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="muted">
                {tr('{count} đoạn · {bytes} byte', { count: nexPreview.items.length, bytes: nexPreview.bytesUsed })}
              </span>
              {nexPreview.staleIds.length > 0 && (
                <span role="status">{tr('{count} đoạn đã lệch phiên bản', { count: nexPreview.staleIds.length })}</span>
              )}
              {nexPreview.hasMore && nexPreview.nextOffset !== null && (() => {
                const next = nexPreview.nextOffset
                return (
                  <button type="button" onClick={() => setPageOffset(next)}>
                    {tr('Trang tiếp')}
                  </button>
                )
              })()}
              {onShareToNex && (
                <button type="button" disabled={nexPreview.contextItems.length === 0} onClick={() => onShareToNex(nexPreview.contextItems)}>
                  {tr('Gửi cho Nex')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {loadError && (
        <p role="alert" className="error" style={{ margin: '4px 8px', fontSize: 12 }}>
          {msgText(loadError)}
        </p>
      )}
      {excerpts.map((excerpt) => (
        <ExcerptSection
          key={excerpt.id}
          projectId={projectId}
          excerpt={excerpt}
          active={active}
          mounted={mountedSet.has(excerpt.id)}
          locked={lockedFiles?.has(excerpt.file) ?? false}
          stale={isExcerptStale(excerpt, mergedRevisions)}
          suppressStatusBar={excerpt.id !== statusOwnerId}
          selectedForNex={selectedIds.has(excerpt.id)}
          showNexSelector={previewOpen}
          onFocusExcerpt={handleFocusExcerpt}
          onOpenFile={onOpenFile}
          onClose={onClose}
          onDirtyChange={onDirtyChange}
          onToggleNexSelect={handleToggleNexSelect}
        />
      ))}
    </div>
  )
}
