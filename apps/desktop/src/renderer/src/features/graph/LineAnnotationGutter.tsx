import type { AnchorAnnotation, AnchorRebindStatus } from '@nexgraph/contracts/m3-analysis'
import { type CSSProperties, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatDate } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'

export type AnnotationVisibilityFilter = 'all' | 'private' | 'shared' | 'needs_rebind'

export interface CreateLineAnnotationInput {
  rel_path: string
  line: number
  node_id?: string | null
  body: string
  shared: boolean
  author: 'user' | 'nex_pinned'
}

export interface UpdateLineAnnotationPatch {
  body?: string
  shared?: boolean
  line?: number
  node_id?: string | null
  rebind_status?: AnchorRebindStatus
}

export interface RebindLineAnnotationInput {
  annotationId: string
  targetLine?: number
  targetNodeId?: string | null
}

export interface LineAnnotationBridge {
  memory?: {
    annotationsList?: (
      projectId: string,
      opts?: { relPath?: string; nodeId?: string; includePrivate?: boolean }
    ) => Promise<AnchorAnnotation[]>
    annotationsCreate?: (projectId: string, input: CreateLineAnnotationInput) => Promise<AnchorAnnotation>
    annotationsUpdate?: (
      projectId: string,
      annotationId: string,
      patch: UpdateLineAnnotationPatch
    ) => Promise<AnchorAnnotation>
    annotationsDelete?: (projectId: string, annotationId: string) => Promise<{ deleted: boolean; id: string }>
    annotationsRebind?: (projectId: string, input: RebindLineAnnotationInput) => Promise<AnchorAnnotation>
  }
}

export interface LineAnnotationGutterProps {
  projectId: string
  relPath: string
  line: number
  nodeId?: string | null
  /** Gợi ý nội dung từ Nex để người dùng tự bấm ghim (không tự động ghi). */
  pendingNexDraft?: string | null
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  annotations?: AnchorAnnotation[]
  onLoadAnnotations?: (
    projectId: string,
    opts: { relPath?: string; nodeId?: string; includePrivate?: boolean }
  ) => Promise<AnchorAnnotation[]>
  onCreateAnnotation?: (projectId: string, input: CreateLineAnnotationInput) => Promise<AnchorAnnotation>
  onUpdateAnnotation?: (
    projectId: string,
    annotationId: string,
    patch: UpdateLineAnnotationPatch
  ) => Promise<AnchorAnnotation>
  onDeleteAnnotation?: (projectId: string, annotationId: string) => Promise<void>
  onRebindAnnotation?: (projectId: string, input: RebindLineAnnotationInput) => Promise<AnchorAnnotation>
  onJumpToLine?: (relPath: string, line: number) => void
  /** Callback nhận ngữ cảnh `@` đã lọc; luôn chỉ chứa ghi chú có `shared === true`. */
  onAttachContextAnnotations?: (sharedOnly: AnchorAnnotation[]) => void
}

/**
 * Lọc danh sách ghi chú trước khi đưa vào ngữ cảnh `@` hoặc prompt AI.
 * Bắt buộc: không bao giờ rò rỉ bản `shared: false` (Riêng tư).
 */
export function selectContextAnnotations(annotations: readonly AnchorAnnotation[]): AnchorAnnotation[] {
  return annotations.filter((item) => item.shared === true)
}

function rebindBadgeStyle(status: AnchorRebindStatus): CSSProperties {
  if (status === 'ambiguous') {
    return {
      borderColor: 'color-mix(in srgb, var(--amber) 45%, var(--color-border))',
      background: 'var(--amber-soft)',
      color: 'var(--amber)'
    }
  }
  if (status === 'unbound') {
    return {
      borderColor: 'color-mix(in srgb, var(--color-error-red) 45%, var(--color-border))',
      background: 'var(--error-soft)',
      color: 'var(--color-error-red)'
    }
  }
  return {
    borderColor: 'color-mix(in srgb, var(--green) 45%, var(--color-border))',
    background: 'var(--success-soft)',
    color: 'var(--green)'
  }
}

function visibilityBadgeStyle(shared: boolean): CSSProperties {
  if (shared) {
    return {
      borderColor: 'color-mix(in srgb, var(--blue) 45%, var(--color-border))',
      background: 'var(--accent-soft)',
      color: 'var(--blue)'
    }
  }
  return {
    borderColor: 'var(--color-border)',
    background: 'var(--panel)',
    color: 'var(--color-muted)'
  }
}

const chipBaseStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '1px 7px',
  border: '1px solid var(--color-border)',
  borderRadius: 999,
  fontSize: 10.5,
  fontWeight: 600,
  whiteSpace: 'nowrap'
}

const filterBtnStyle = (active: boolean): CSSProperties => ({
  width: 'auto',
  flex: '0 0 auto',
  whiteSpace: 'nowrap',
  padding: '3px 9px',
  borderRadius: 999,
  border: active ? '1px solid var(--blue)' : '1px solid var(--color-border)',
  background: active ? 'var(--accent-soft)' : 'var(--color-surface)',
  color: active ? 'var(--blue)' : 'var(--color-text)',
  fontSize: 11,
  fontWeight: active ? 600 : 500
})

const checkboxLabelStyle: CSSProperties = {
  display: 'inline-flex',
  width: 'auto',
  maxWidth: '100%',
  alignItems: 'flex-start',
  justifyContent: 'flex-start',
  gap: 6,
  whiteSpace: 'normal',
  lineHeight: 1.35,
  fontSize: 11.5,
  color: 'var(--color-text)',
  cursor: 'pointer'
}

const checkboxInputStyle: CSSProperties = {
  width: 'auto',
  flexShrink: 0,
  margin: '2px 0 0'
}

function isValidAnnotationRelPath(relPath: string): boolean {
  const cleaned = relPath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!cleaned || cleaned.startsWith('/')) return false
  return !cleaned.split('/').some((seg) => !seg || seg === '.' || seg === '..')
}

function formatShortWhen(ts: number): string {
  const ms = ts > 0 && ts < 1_000_000_000_000 ? ts * 1000 : ts
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  return formatDate(d, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function rebindStatusText(status: AnchorRebindStatus): string {
  if (status === 'ambiguous') return tr('Nhiều ứng viên')
  if (status === 'unbound') return tr('Chưa gắn')
  return tr('Đã neo')
}

/**
 * Lề ghi chú cạnh dòng mã (G030 H06):
 * - Tạo / sửa / xoá ghi chú gắn neo theo `(rel_path, line, node_id)`.
 * - Mặc định nghiêm ngặt `shared: false` (`Riêng tư (chỉ bạn xem)`); không bao giờ tự nâng lên `Chia sẻ`.
 * - Hiển thị trạng thái gắn lại neo (`bound` / `ambiguous` / `unbound`) và yêu cầu người dùng tự chọn ứng viên.
 */
export function LineAnnotationGutter({
  projectId,
  relPath,
  line,
  nodeId = null,
  pendingNexDraft = null,
  annotations: injectedAnnotations,
  onLoadAnnotations,
  onCreateAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onRebindAnnotation,
  onJumpToLine,
  onAttachContextAnnotations
}: LineAnnotationGutterProps) {
  const [fetched, setFetched] = useState<AnchorAnnotation[]>(injectedAnnotations ?? [])
  const [loading, setLoading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [statusNote, setStatusNote] = useState<Message | null>(null)

  const [filter, setFilter] = useState<AnnotationVisibilityFilter>('all')
  const [draftBody, setDraftBody] = useState('')
  // Mặc định luôn là false (Riêng tư — chỉ bạn xem), tuyệt đối không tự chuyển sang Chia sẻ.
  const [draftShared, setDraftShared] = useState(false)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editBody, setEditBody] = useState('')
  const [editShared, setEditShared] = useState(false)
  const refreshSeqRef = useRef(0)
  const scopeRef = useRef({ projectId, relPath })
  scopeRef.current = { projectId, relPath }
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      refreshSeqRef.current += 1
    }
  }, [])

  const bridge =
    typeof window !== 'undefined' ? (window.nexgraph as unknown as LineAnnotationBridge | undefined) : undefined

  const refresh = useCallback(async () => {
    if (injectedAnnotations !== undefined) {
      setFetched(injectedAnnotations)
      return
    }
    const loader = onLoadAnnotations ?? bridge?.memory?.annotationsList
    if (!loader) return
    if (!onLoadAnnotations && !isValidAnnotationRelPath(relPath)) {
      setFetched([])
      setError(null)
      return
    }
    const seq = ++refreshSeqRef.current
    const expectedProjectId = projectId
    const expectedRelPath = relPath
    setLoading(true)
    setError(null)
    try {
      const list = await loader(expectedProjectId, { relPath: expectedRelPath, includePrivate: true })
      if (
        !mountedRef.current ||
        seq !== refreshSeqRef.current ||
        scopeRef.current.projectId !== expectedProjectId ||
        scopeRef.current.relPath !== expectedRelPath
      ) {
        return
      }
      setFetched(Array.isArray(list) ? list : [])
    } catch (err) {
      if (
        !mountedRef.current ||
        seq !== refreshSeqRef.current ||
        scopeRef.current.projectId !== expectedProjectId ||
        scopeRef.current.relPath !== expectedRelPath
      ) {
        return
      }
      setError(errorMsg(err))
    } finally {
      if (
        mountedRef.current &&
        seq === refreshSeqRef.current &&
        scopeRef.current.projectId === expectedProjectId &&
        scopeRef.current.relPath === expectedRelPath
      ) {
        setLoading(false)
      }
    }
  }, [injectedAnnotations, onLoadAnnotations, bridge, projectId, relPath])

  const prevScopeRef = useRef({ projectId, relPath })

  useEffect(() => {
    if (prevScopeRef.current.projectId === projectId && prevScopeRef.current.relPath === relPath) return
    prevScopeRef.current = { projectId, relPath }
    refreshSeqRef.current += 1
    setDraftBody('')
    setDraftShared(false)
    setEditingId(null)
    setError(null)
    setStatusNote(null)
    if (injectedAnnotations === undefined) setFetched([])
  }, [projectId, relPath, injectedAnnotations])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const items = injectedAnnotations !== undefined ? injectedAnnotations : fetched

  const counts = useMemo(() => {
    let priv = 0
    let shared = 0
    let needsRebind = 0
    for (const item of items) {
      if (item.shared) shared += 1
      else priv += 1
      if (item.rebind_status !== 'bound') needsRebind += 1
    }
    return { all: items.length, private: priv, shared, needs_rebind: needsRebind }
  }, [items])

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (filter === 'private') return !item.shared
      if (filter === 'shared') return item.shared === true
      if (filter === 'needs_rebind') return item.rebind_status !== 'bound'
      return true
    })
  }, [items, filter])

  const createNote = async (bodyText: string, sharedFlag: boolean, author: 'user' | 'nex_pinned') => {
    const trimmed = bodyText.trim()
    if (!trimmed) return
    const creator = onCreateAnnotation ?? bridge?.memory?.annotationsCreate
    if (!creator) {
      setError(msg('Kênh tạo ghi chú cạnh dòng chưa được kết nối.'))
      return
    }
    setSubmitting(true)
    setError(null)
    setStatusNote(null)
    try {
      const created = await creator(projectId, {
        rel_path: relPath,
        line,
        node_id: nodeId ?? null,
        body: trimmed,
        shared: sharedFlag === true,
        author
      })
      if (injectedAnnotations === undefined) {
        setFetched((prev) => [created, ...prev.filter((a) => a.id !== created.id)])
      }
      setDraftBody('')
      // Reset lại về mặc định Riêng tư sau khi tạo.
      setDraftShared(false)
      setStatusNote(
        created.shared
          ? msg('Đã lưu ghi chú dòng {line} (Chia sẻ).', { line: created.line })
          : msg('Đã lưu ghi chú dòng {line} (Riêng tư — chỉ bạn xem).', { line: created.line })
      )
    } catch (err) {
      setError(errorMsg(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleCreateSubmit = (e: FormEvent) => {
    e.preventDefault()
    void createNote(draftBody, draftShared, 'user')
  }

  const startEdit = (item: AnchorAnnotation) => {
    setEditingId(item.id)
    setEditBody(item.body)
    // Giữ nguyên trạng thái riêng tư/chia sẻ hiện có của ghi chú, tuyệt đối không tự bật Chia sẻ.
    setEditShared(item.shared === true)
    setError(null)
    setStatusNote(null)
  }

  const saveEdit = async (item: AnchorAnnotation) => {
    const trimmed = editBody.trim()
    if (!trimmed) return
    const updater = onUpdateAnnotation ?? bridge?.memory?.annotationsUpdate
    if (!updater) {
      setError(msg('Kênh cập nhật ghi chú chưa được kết nối.'))
      return
    }
    setBusyId(item.id)
    setError(null)
    setStatusNote(null)
    try {
      const updated = await updater(projectId, item.id, {
        body: trimmed,
        shared: editShared === true
      })
      if (injectedAnnotations === undefined) {
        setFetched((prev) => prev.map((a) => (a.id === item.id ? updated : a)))
      }
      setEditingId(null)
      setStatusNote(msg('Đã cập nhật ghi chú dòng {line}.', { line: updated.line }))
    } catch (err) {
      setError(errorMsg(err))
    } finally {
      setBusyId(null)
    }
  }

  const toggleShare = async (item: AnchorAnnotation) => {
    const updater = onUpdateAnnotation ?? bridge?.memory?.annotationsUpdate
    if (!updater) {
      setError(msg('Kênh cập nhật ghi chú chưa được kết nối.'))
      return
    }
    setBusyId(item.id)
    setError(null)
    setStatusNote(null)
    try {
      const nextShared = !item.shared
      const updated = await updater(projectId, item.id, { shared: nextShared })
      if (injectedAnnotations === undefined) {
        setFetched((prev) => prev.map((a) => (a.id === item.id ? updated : a)))
      }
      setStatusNote(
        updated.shared
          ? msg('Đã chuyển ghi chú sang Chia sẻ (Nex có thể đọc).')
          : msg('Đã chuyển ghi chú về Riêng tư (chỉ bạn xem).')
      )
    } catch (err) {
      setError(errorMsg(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async (item: AnchorAnnotation) => {
    const deleter = onDeleteAnnotation ?? bridge?.memory?.annotationsDelete
    if (!deleter) {
      setError(msg('Kênh xoá ghi chú chưa được kết nối.'))
      return
    }
    setBusyId(item.id)
    setError(null)
    setStatusNote(null)
    try {
      await deleter(projectId, item.id)
      if (injectedAnnotations === undefined) {
        setFetched((prev) => prev.filter((a) => a.id !== item.id))
      }
      if (editingId === item.id) setEditingId(null)
      setStatusNote(msg('Đã xoá ghi chú dòng {line}.', { line: item.line }))
    } catch (err) {
      setError(errorMsg(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleRebind = async (item: AnchorAnnotation, targetLine: number, targetNodeId?: string | null) => {
    const rebinder = onRebindAnnotation ?? bridge?.memory?.annotationsRebind
    if (!rebinder) {
      setError(msg('Kênh gắn lại neo ghi chú chưa được kết nối.'))
      return
    }
    setBusyId(item.id)
    setError(null)
    setStatusNote(null)
    try {
      const updated = await rebinder(projectId, {
        annotationId: item.id,
        targetLine,
        targetNodeId: targetNodeId ?? null
      })
      if (injectedAnnotations === undefined) {
        setFetched((prev) => prev.map((a) => (a.id === item.id ? updated : a)))
      }
      setStatusNote(msg('Đã gắn lại ghi chú vào dòng {line}.', { line: updated.line }))
    } catch (err) {
      setError(errorMsg(err))
    } finally {
      setBusyId(null)
    }
  }

  const shareableCount = counts.shared

  return (
    <section
      className="line-annotation-gutter"
      aria-label={tr('Ghi chú cạnh dòng mã')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: 10,
        border: '1px solid var(--color-border)',
        borderRadius: 8,
        background: 'var(--color-surface)'
      }}
    >
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
          <strong style={{ fontSize: 13 }}>{tr('Ghi chú dòng')}</strong>
          <span className="mono muted" style={{ fontSize: 11.5, overflowWrap: 'anywhere' }}>
            {relPath}:{line}
          </span>
        </div>
        {onAttachContextAnnotations && (
          <button
            type="button"
            disabled={shareableCount === 0}
            title={tr('Chỉ đính kèm các ghi chú Chia sẻ vào ngữ cảnh @')}
            style={{ width: 'auto', whiteSpace: 'nowrap', fontSize: 11, padding: '3px 8px' }}
            onClick={() => onAttachContextAnnotations(selectContextAnnotations(items))}
          >
            {tr('Gắn vào @ ({count})', { count: shareableCount })}
          </button>
        )}
      </header>

      <div
        role="group"
        aria-label={tr('Lọc ghi chú theo quyền và trạng thái neo')}
        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}
      >
        <button
          type="button"
          aria-pressed={filter === 'all'}
          style={filterBtnStyle(filter === 'all')}
          onClick={() => setFilter('all')}
        >
          {tr('Tất cả ({n})', { n: counts.all })}
        </button>
        <button
          type="button"
          aria-pressed={filter === 'private'}
          style={filterBtnStyle(filter === 'private')}
          onClick={() => setFilter('private')}
        >
          {tr('Riêng tư ({n})', { n: counts.private })}
        </button>
        <button
          type="button"
          aria-pressed={filter === 'shared'}
          style={filterBtnStyle(filter === 'shared')}
          onClick={() => setFilter('shared')}
        >
          {tr('Chia sẻ ({n})', { n: counts.shared })}
        </button>
        <button
          type="button"
          aria-pressed={filter === 'needs_rebind'}
          style={filterBtnStyle(filter === 'needs_rebind')}
          onClick={() => setFilter('needs_rebind')}
        >
          {tr('Cần gắn lại ({n})', { n: counts.needs_rebind })}
        </button>
      </div>

      {pendingNexDraft?.trim() && (
        <div
          role="region"
          aria-label={tr('Đề xuất ghi chú từ Nex')}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: 8,
            border: '1px dashed var(--blue)',
            borderRadius: 6,
            background: 'var(--accent-soft)'
          }}
        >
          <div style={{ fontSize: 11.5, fontWeight: 600 }}>
            {tr('Đề xuất ghim từ Nex (mặc định Riêng tư — bạn tự xác nhận ghi)')}
          </div>
          <p style={{ margin: 0, fontSize: 12 }}>{pendingNexDraft}</p>
          <div>
            <button
              type="button"
              disabled={submitting}
              style={{ width: 'auto', whiteSpace: 'nowrap', fontSize: 11.5, padding: '4px 10px' }}
              onClick={() => void createNote(pendingNexDraft, false, 'nex_pinned')}
            >
              {tr('Ghim đề xuất vào dòng {line}', { line })}
            </button>
          </div>
        </div>
      )}

      <form
        onSubmit={handleCreateSubmit}
        style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
      >
        <textarea
          aria-label={tr('Nội dung ghi chú dòng')}
          placeholder={tr('Thêm ghi chú cho dòng {line} (mặc định riêng tư)…', { line })}
          rows={2}
          maxLength={8000}
          value={draftBody}
          disabled={submitting}
          onChange={(e) => setDraftBody(e.target.value)}
        />
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8
          }}
        >
          <label style={checkboxLabelStyle}>
            <input
              type="checkbox"
              style={checkboxInputStyle}
              aria-label={tr('Chia sẻ ghi chú này với Nex (@ context)')}
              checked={draftShared}
              disabled={submitting}
              onChange={(e) => setDraftShared(e.target.checked)}
            />
            <span>
              {tr('Chia sẻ với Nex (@ context)')}{' '}
              <span className="muted">
                {draftShared ? tr('(Đang bật)') : tr('(Mặc định: Riêng tư)')}
              </span>
            </span>
          </label>
          <button
            type="submit"
            className="primary"
            disabled={submitting || !draftBody.trim()}
            style={{ width: 'auto', whiteSpace: 'nowrap' }}
          >
            {submitting ? tr('Đang lưu…') : tr('Lưu ghi chú dòng')}
          </button>
        </div>
      </form>

      {error && (
        <p role="alert" className="error" style={{ margin: 0, fontSize: 12 }}>
          {msgText(error)}
        </p>
      )}
      {statusNote && (
        <p role="status" className="muted" style={{ margin: 0, fontSize: 11.5 }}>
          {msgText(statusNote)}
        </p>
      )}
      {loading && (
        <p role="status" className="muted" style={{ margin: 0, fontSize: 12 }}>
          {tr('Đang tải ghi chú dòng…')}
        </p>
      )}

      {!loading && filteredItems.length === 0 ? (
        <p className="muted" style={{ margin: 0, fontSize: 12 }}>
          {tr('Chưa có ghi chú nào phù hợp bộ lọc.')}
        </p>
      ) : (
        <ul
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 8
          }}
        >
          {filteredItems.map((item) => {
            const isEditing = editingId === item.id
            const isBusy = busyId === item.id
            const candidates = item.candidates ?? []
            return (
              <li
                key={item.id}
                data-annotation-id={item.id}
                data-rebind-status={item.rebind_status}
                data-shared={String(item.shared)}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  padding: '8px 10px',
                  border: '1px solid var(--color-border)',
                  borderRadius: 7,
                  background: 'var(--panel)'
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: 6
                  }}
                >
                  <button
                    type="button"
                    className="link mono"
                    style={{ width: 'auto', padding: 0, fontSize: 11.5 }}
                    onClick={() => onJumpToLine?.(item.rel_path, item.line)}
                  >
                    {tr('Dòng {line}', { line: item.line })}
                  </button>
                  <span style={{ ...chipBaseStyle, ...visibilityBadgeStyle(item.shared) }}>
                    {item.shared ? tr('Chia sẻ') : tr('Riêng tư (chỉ bạn xem)')}
                  </span>
                  <span style={{ ...chipBaseStyle, ...rebindBadgeStyle(item.rebind_status) }}>
                    {rebindStatusText(item.rebind_status)}
                  </span>
                  <span style={chipBaseStyle}>
                    {item.author === 'nex_pinned' ? tr('Ghim từ Nex') : tr('Người tạo: Bạn')}
                  </span>
                  {item.updated_at > 0 && (
                    <span className="muted" style={{ marginLeft: 'auto', fontSize: 10.5 }}>
                      {formatShortWhen(item.updated_at)}
                    </span>
                  )}
                </div>

                {isEditing ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <textarea
                      aria-label={tr('Sửa nội dung ghi chú #{id}', { id: item.id })}
                      rows={2}
                      maxLength={8000}
                      value={editBody}
                      disabled={isBusy}
                      onChange={(e) => setEditBody(e.target.value)}
                    />
                    <label style={checkboxLabelStyle}>
                      <input
                        type="checkbox"
                        style={checkboxInputStyle}
                        aria-label={tr('Chia sẻ ghi chú #{id}', { id: item.id })}
                        checked={editShared}
                        disabled={isBusy}
                        onChange={(e) => setEditShared(e.target.checked)}
                      />
                      <span>
                        {editShared ? tr('Chia sẻ (Nex có thể đọc)') : tr('Riêng tư (chỉ bạn xem)')}
                      </span>
                    </label>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="primary"
                        disabled={isBusy || !editBody.trim()}
                        style={{ width: 'auto', fontSize: 11.5, padding: '4px 10px' }}
                        onClick={() => void saveEdit(item)}
                      >
                        {tr('Lưu thay đổi')}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        style={{ width: 'auto', fontSize: 11.5, padding: '4px 10px' }}
                        onClick={() => setEditingId(null)}
                      >
                        {tr('Huỷ')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <p style={{ margin: 0, fontSize: 12.5, whiteSpace: 'pre-wrap' }}>{item.body}</p>
                )}

                {item.rebind_status === 'ambiguous' && (
                  <div
                    role="region"
                    aria-label={tr('Ứng viên gắn lại neo')}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      padding: 6,
                      border: '1px solid color-mix(in srgb, var(--amber) 40%, var(--color-border))',
                      borderRadius: 6,
                      background: 'var(--color-surface)'
                    }}
                  >
                    <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--amber)' }}>
                      {tr('Phát hiện nhiều đoạn khớp sau khi mã dịch chuyển — hãy chọn vị trí gắn lại:')}
                    </span>
                    {candidates.length > 0 ? (
                      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>
                        {candidates.map((cand, idx) => (
                          <li
                            key={`${item.id}:cand:${cand.line}:${idx}`}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 6,
                              fontSize: 11.5
                            }}
                          >
                            <span className="mono" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {tr('Dòng {line}', { line: cand.line })}
                              {cand.preview ? ` · ${cand.preview}` : ''}
                            </span>
                            <button
                              type="button"
                              disabled={isBusy}
                              style={{ width: 'auto', whiteSpace: 'nowrap', fontSize: 11, padding: '2px 8px', flexShrink: 0 }}
                              onClick={() => void handleRebind(item, cand.line, cand.node_id ?? null)}
                            >
                              {tr('Chọn neo này')}
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        style={{ width: 'auto', whiteSpace: 'nowrap', fontSize: 11, padding: '2px 8px', alignSelf: 'flex-start' }}
                        onClick={() => void handleRebind(item, line, nodeId ?? null)}
                      >
                        {tr('Gắn vào dòng {line}', { line })}
                      </button>
                    )}
                  </div>
                )}

                {item.rebind_status === 'unbound' && (
                  <div
                    role="region"
                    aria-label={tr('Ghi chú chưa gắn được neo')}
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      padding: 6,
                      border: '1px solid color-mix(in srgb, var(--color-error-red) 35%, var(--color-border))',
                      borderRadius: 6,
                      background: 'var(--color-surface)'
                    }}
                  >
                    <span style={{ fontSize: 11, color: 'var(--color-error-red)' }}>
                      {tr('Không tìm thấy vị trí cũ sau rebuild — giữ nguyên trạng thái chưa gắn.')}
                    </span>
                    <button
                      type="button"
                      disabled={isBusy}
                      style={{ width: 'auto', whiteSpace: 'nowrap', fontSize: 11, padding: '2px 8px' }}
                      onClick={() => void handleRebind(item, line, nodeId ?? null)}
                    >
                      {tr('Gắn vào dòng {line}', { line })}
                    </button>
                  </div>
                )}

                {!isEditing && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <button
                      type="button"
                      className="link"
                      disabled={isBusy}
                      style={{ width: 'auto', padding: 0, fontSize: 11.5 }}
                      onClick={() => startEdit(item)}
                    >
                      {tr('Sửa')}
                    </button>
                    <button
                      type="button"
                      className="link"
                      disabled={isBusy}
                      style={{ width: 'auto', padding: 0, fontSize: 11.5 }}
                      onClick={() => void toggleShare(item)}
                    >
                      {item.shared ? tr('Chuyển về Riêng tư') : tr('Chia sẻ với Nex')}
                    </button>
                    <button
                      type="button"
                      className="link"
                      disabled={isBusy}
                      style={{ width: 'auto', padding: 0, fontSize: 11.5, color: 'var(--color-error-red)' }}
                      onClick={() => void handleDelete(item)}
                    >
                      {tr('Xoá')}
                    </button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
