import type { ReportBundleExportFormat, ReportBundleExportResult } from '@nexgraph/contracts/m4-views'
import type { PinnedReportItem, PinnedReportKind } from '@nexgraph/contracts/view-shell'
import { useCallback, useEffect, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatDate, formatNumber, getLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import './pinned-report-bundle.css'

/** Nhãn thẻ workspace cho `view_id` (ví dụ `api` → "API"); id lạ giữ nguyên. */
export function pinnedViewLabel(viewId: string): string {
  const labels = vi.workspace as unknown as Record<string, unknown>
  const label = labels[`${viewId}Tab`]
  return typeof label === 'string' ? label : viewId
}

interface ReportBundleBridge {
  report?: {
    pins?: (projectId: string) => Promise<{ items: PinnedReportItem[] }>
    unpin?: (projectId: string, pinId: number) => Promise<{ deleted: true; id: number }>
    exportBundle?: (
      projectId: string,
      format: ReportBundleExportFormat,
      opts?: { title?: string; lang?: 'vi' | 'en' }
    ) => Promise<ReportBundleExportResult>
  }
}

export interface PinnedReportBundleProps {
  projectId: string
  projectName?: string
  revision?: number
  /** Danh sách mục đã ghim truyền trực tiếp cho unit test hoặc parent đã tải sẵn. */
  items?: readonly PinnedReportItem[]
  /** Bộ nạp tuỳ chọn; mặc định gọi `window.nexgraph.report.pins(projectId)`. */
  loadPins?: (projectId: string) => Promise<{ items: PinnedReportItem[] } | readonly PinnedReportItem[]>
  /** Gỡ ghim một mục; mặc định gọi `window.nexgraph.report.unpin(projectId, pinId)`. */
  onUnpin?: (pinId: number) => void | Promise<void>
  /** Xuất gói báo cáo tổng hợp (`html` | `docx` | `pdf`). */
  onExportBundle?: (
    format: ReportBundleExportFormat,
    items: readonly PinnedReportItem[]
  ) => Promise<ReportBundleExportResult | undefined> | undefined
  /** Mở nhanh tab gốc của mục đã ghim (tuỳ chọn). */
  onOpenView?: (viewId: string) => void
}

const BUNDLE_FORMATS: readonly { format: ReportBundleExportFormat; label: string; ext: string }[] = [
  { format: 'html', label: 'HTML', ext: '.html' },
  { format: 'docx', label: 'Word (DOCX)', ext: '.docx' },
  { format: 'pdf', label: 'PDF', ext: '.pdf' }
]

function kindLabel(kind: PinnedReportKind): string {
  if (kind === 'summary') return tr('Tóm tắt')
  if (kind === 'table') return tr('Bảng số liệu')
  if (kind === 'diagram') return tr('Sơ đồ')
  if (kind === 'metrics') return tr('Chỉ số')
  if (kind === 'evidence') return tr('Bằng chứng')
  return kind
}

function formatPinDate(createdAt: number): string {
  const ms = createdAt > 0 && createdAt < 1_000_000_000_000 ? createdAt * 1000 : createdAt
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return String(createdAt)
  return formatDate(d, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function formatScalar(v: unknown): string | null {
  if (typeof v === 'number') return formatNumber(v)
  if (typeof v === 'string' || typeof v === 'boolean') return String(v)
  return null
}

/** Tóm tắt dữ liệu đã ghim thành các cặp khoá–giá trị dễ đọc (object con được làm phẳng một tầng). */
export function renderDataSummaryEntries(
  data: Record<string, unknown>,
  prefix = '',
  depth = 0,
  entries: { key: string; value: string }[] = []
): { key: string; value: string }[] {
  const push = (key: string, value: string) =>
    entries.push({ key: `${prefix}${key.replace(/_/g, ' ')}`, value })
  for (const [k, v] of Object.entries(data)) {
    if (entries.length >= 12) break
    if (v === null || v === undefined) continue
    const scalar = formatScalar(v)
    if (scalar !== null) {
      push(k, scalar)
    } else if (Array.isArray(v)) {
      push(k, tr('{n} mục', { n: v.length }))
    } else if (typeof v === 'object') {
      const inner = Object.entries(v as Record<string, unknown>)
      const scalars = inner.filter(([, iv]) => formatScalar(iv) !== null)
      if (scalars.length === inner.length && inner.length > 0) {
        // Nhóm số liệu nhỏ: một dòng; nhóm lớn: chỉ nêu vài mục đầu.
        const shown = scalars.slice(0, 6).map(([ik, iv]) => `${ik}: ${formatScalar(iv)}`)
        const more = scalars.length > 6 ? ` · ${tr('+{n} mục', { n: scalars.length - 6 })}` : ''
        push(k, shown.join(' · ') + more)
      } else if (depth < 1) {
        renderDataSummaryEntries(v as Record<string, unknown>, `${prefix}${k.replace(/_/g, ' ')} › `, depth + 1, entries)
      } else {
        push(k, tr('{n} trường', { n: inner.length }))
      }
    }
  }
  return entries
}

/**
 * Gói Báo cáo Tổng hợp từ các góc nhìn đã ghim (`app.db` `bao_cao_ghim`):
 * - Liệt kê các mục đã ghim (kèm xem trước nội dung & chuyển về tab gốc)
 * - Bỏ ghim từng mục (`onUnpin`)
 * - Xuất gói báo cáo tổng hợp **HTML**, **DOCX** và **PDF** (`onExportBundle`).
 */
export function PinnedReportBundle({
  projectId,
  projectName,
  revision = 0,
  items: injectedItems,
  loadPins,
  onUnpin,
  onExportBundle,
  onOpenView
}: PinnedReportBundleProps) {
  const [fetchedItems, setFetchedItems] = useState<PinnedReportItem[]>(
    injectedItems ? [...injectedItems] : []
  )
  const [loading, setLoading] = useState(injectedItems === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [previewId, setPreviewId] = useState<number | null>(null)
  const [unpinningId, setUnpinningId] = useState<number | null>(null)
  const [exportingFormat, setExportingFormat] = useState<ReportBundleExportFormat | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)
  const [actionError, setActionError] = useState<Message | null>(null)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId

  useEffect(() => {
    void projectId
    setPreviewId(null)
    setUnpinningId(null)
    setNotice(null)
    setActionError(null)
  }, [projectId])

  useEffect(() => {
    if (injectedItems !== undefined) {
      setFetchedItems([...injectedItems])
      setLoading(false)
      setError(null)
      return
    }
    void revision
    const bridge =
      typeof window !== 'undefined' ? (window.nexgraph as unknown as ReportBundleBridge | undefined) : undefined
    const loader = loadPins ?? bridge?.report?.pins
    if (!loader) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    void loader(projectId)
      .then((res) => {
        if (!alive) return
        const list = 'items' in res ? res.items : res
        setFetchedItems([...list])
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, revision, injectedItems, loadPins])

  const items = injectedItems !== undefined ? injectedItems : fetchedItems

  const handleUnpin = useCallback(
    async (pinId: number) => {
      const targetProjectId = projectId
      setUnpinningId(pinId)
      setNotice(null)
      setActionError(null)
      try {
        if (onUnpin) {
          await onUnpin(pinId)
        } else {
          const bridge =
            typeof window !== 'undefined'
              ? (window.nexgraph as unknown as ReportBundleBridge | undefined)
              : undefined
          await bridge?.report?.unpin?.(targetProjectId, pinId)
        }
        if (projectIdRef.current !== targetProjectId) return
        if (injectedItems === undefined) {
          setFetchedItems((prev) => prev.filter((item) => item.id !== pinId))
        }
        setPreviewId((cur) => (cur === pinId ? null : cur))
        setNotice(msg('Đã bỏ ghim mục khỏi Báo cáo tổng hợp.'))
      } catch (err: unknown) {
        if (projectIdRef.current !== targetProjectId) return
        setActionError(msg('Không bỏ ghim được: {error}', { error: errorMsg(err) }))
      } finally {
        if (projectIdRef.current === targetProjectId) setUnpinningId(null)
      }
    },
    [injectedItems, onUnpin, projectId]
  )

  const handleExportBundle = useCallback(
    async (format: ReportBundleExportFormat) => {
      const targetProjectId = projectId
      setExportingFormat(format)
      setNotice(null)
      setActionError(null)
      try {
        let result: ReportBundleExportResult | undefined
        if (onExportBundle) {
          result = (await onExportBundle(format, items)) ?? undefined
        } else {
          const bridge =
            typeof window !== 'undefined'
              ? (window.nexgraph as unknown as ReportBundleBridge | undefined)
              : undefined
          result = await bridge?.report?.exportBundle?.(targetProjectId, format, {
            ...(projectName ? { title: projectName } : {}),
            lang: getLocale()
          })
        }
        if (projectIdRef.current !== targetProjectId) return
        if (result?.cancelled) {
          setNotice(msg('Đã huỷ xuất gói báo cáo {format}.', { format: format.toUpperCase() }))
        } else if (result?.path) {
          setNotice(
            msg('Đã xuất gói báo cáo {format}: {path}', {
              format: format.toUpperCase(),
              path: result.path
            })
          )
        } else {
          setNotice(msg('Đã xuất gói báo cáo {format}.', { format: format.toUpperCase() }))
        }
      } catch (err: unknown) {
        if (projectIdRef.current !== targetProjectId) return
        setActionError(msg('Xuất báo cáo thất bại: {error}', { error: errorMsg(err) }))
      } finally {
        if (projectIdRef.current === targetProjectId) setExportingFormat(null)
      }
    },
    [items, onExportBundle, projectId, projectName]
  )

  return (
    <section
      className="pinned-bundle"
      aria-label={tr('Gói báo cáo tổng hợp đã ghim')}
    >
      <header className="pinned-bundle-head">
        <div className="pinned-bundle-title-wrap">
          <div className="pinned-bundle-title-row">
            <Icon name="bookmark" size={16} />
            <h3 className="pinned-bundle-title">{tr('Báo cáo tổng hợp đã ghim')}</h3>
            <span className="pinned-bundle-count">{formatNumber(items.length)}</span>
          </div>
          <p className="pinned-bundle-desc">
            {projectName
              ? tr('Các góc nhìn đã ghim của {name} — xuất trọn bộ ra HTML, DOCX hoặc PDF ngoại tuyến.', {
                  name: projectName
                })
              : tr('Các góc nhìn đã ghim trong dự án — xuất trọn bộ ra HTML, DOCX hoặc PDF ngoại tuyến.')}
          </p>
        </div>

        <div className="pinned-bundle-exports" role="group" aria-label={tr('Xuất gói báo cáo')}>
          {BUNDLE_FORMATS.map(({ format, label }) => {
            const isBusy = exportingFormat === format
            const emptyDisabled = items.length === 0
            return (
              <button
                key={format}
                type="button"
                className="pinned-export-btn"
                disabled={exportingFormat !== null || emptyDisabled}
                title={emptyDisabled ? tr('Ghim ít nhất 1 góc nhìn để xuất báo cáo tổng hợp') : undefined}
                onClick={() => void handleExportBundle(format)}
              >
                <Icon name="export" size={13} />
                <span>{isBusy ? tr('Đang xuất…') : tr('Xuất {fmt}', { fmt: label })}</span>
              </button>
            )
          })}
        </div>
      </header>

      {actionError && (
        <p className="pinned-bundle-notice is-error" role="alert">
          {msgText(actionError)}
        </p>
      )}
      {notice && (
        <p className="pinned-bundle-notice" role="status">
          {msgText(notice)}
        </p>
      )}
      {error && (
        <p className="pinned-bundle-notice is-error" role="alert">
          {msgText(error)}
        </p>
      )}

      {loading ? (
        <p className="pinned-bundle-muted">{tr('Đang tải danh sách mục đã ghim…')}</p>
      ) : items.length === 0 ? (
        <div className="pinned-bundle-empty">
          <p className="pinned-bundle-empty-text">
            {tr('Chưa có góc nhìn nào được ghim vào Báo cáo. Hãy mở một thẻ phân tích (API, C4, Tech stack, Lịch sử Git, Học dự án…) và bấm "Ghim vào Báo cáo".')}
          </p>
        </div>
      ) : (
        <ul className="pinned-bundle-list">
          {items.map((item) => {
            const isPreviewOpen = previewId === item.id
            const summaryEntries = renderDataSummaryEntries(item.data)
            return (
              <li key={item.id} className="pinned-bundle-item">
                <div className="pinned-item-row">
                  <div className="pinned-item-info">
                    <div className="pinned-item-badges">
                      <span className="pinned-view-badge">{pinnedViewLabel(item.view_id)}</span>
                      <span className="pinned-kind-badge">{kindLabel(item.kind)}</span>
                      <span className="pinned-item-date">{formatPinDate(item.created_at)}</span>
                    </div>
                    <strong className="pinned-item-title">{item.title}</strong>
                  </div>

                  <div className="pinned-item-actions">
                    {onOpenView && (
                      <button
                        type="button"
                        className="pinned-action-btn"
                        onClick={() => onOpenView(item.view_id)}
                      >
                        {tr('Mở tab')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="pinned-action-btn"
                      aria-expanded={isPreviewOpen}
                      onClick={() => setPreviewId((cur) => (cur === item.id ? null : item.id))}
                    >
                      {isPreviewOpen ? tr('Ẩn xem trước') : tr('Xem trước')}
                    </button>
                    <button
                      type="button"
                      className="pinned-action-btn is-danger"
                      disabled={unpinningId === item.id}
                      aria-label={tr('Bỏ ghim {title}', { title: item.title })}
                      onClick={() => void handleUnpin(item.id)}
                    >
                      {tr('Bỏ ghim')}
                    </button>
                  </div>
                </div>

                {isPreviewOpen && (
                  <div className="pinned-preview-box" aria-label={tr('Xem trước dữ liệu đã ghim')}>
                    {summaryEntries.length > 0 && (
                      <dl className="pinned-preview-kv">
                        {summaryEntries.map((entry) => (
                          <div key={`${item.id}:kv:${entry.key}`} className="pinned-preview-kv-row">
                            <dt>{entry.key}</dt>
                            <dd>{entry.value}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    <details className="pinned-preview-raw">
                      <summary>{tr('Dữ liệu gốc (JSON)')}</summary>
                      <pre className="pinned-preview-json">{JSON.stringify(item.data, null, 2)}</pre>
                    </details>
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
