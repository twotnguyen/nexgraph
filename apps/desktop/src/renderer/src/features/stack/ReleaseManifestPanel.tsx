import type {
  ReleaseManifestEntry,
  ReleaseManifestFormat,
  ReleaseManifestPayload
} from '@nexgraph/contracts/m5-extensions'
import { useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'
import { CanvasState } from '../../shared/ui/CanvasState'
import { Icon } from '../../shared/ui/icons'
import { breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'

export interface ReleaseManifestPanelProps {
  projectId: string
  data?: ReleaseManifestPayload | null
  loading?: boolean
  error?: string | Message | null
  selectedPackagePath?: string | null
  inspecting?: boolean
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onRetry?: () => void
  onPickPackage?: () => void | Promise<void>
  onInspectPath?: (relPath: string) => void | Promise<void>
  onClearPackage?: () => void
  onCancelInspect?: () => void
  onAskNex?: (context: ViewAskContext) => void
  /** Đồng bộ ô tìm kiếm khi nhúng vào TechStackView. */
  searchQuery?: string
  hideSearch?: boolean
}

type FormatFilter = 'ALL' | ReleaseManifestFormat
type StatusFilter = 'ALL' | ReleaseManifestEntry['status']

const FORMAT_ORDER: readonly ReleaseManifestFormat[] = [
  'oci',
  'gradle',
  'cargo',
  'python_wheel',
  'package_json',
  'source_map',
  'asar'
]

const FORMAT_LABELS: Record<ReleaseManifestFormat, string> = {
  oci: 'OCI',
  gradle: 'Gradle',
  cargo: 'Cargo',
  python_wheel: 'Python Wheel',
  package_json: 'package.json',
  source_map: 'Source Map',
  asar: 'ASAR'
}

const STATUS_ORDER: readonly ReleaseManifestEntry['status'][] = [
  'mapped',
  'unmapped',
  'declared_only',
  'unreadable',
  'exceeds_limit'
]

const STATUS_META: Record<
  ReleaseManifestEntry['status'],
  { label: string; toneClass: string; hint: string }
> = {
  mapped: {
    label: 'Đã ánh xạ nguồn',
    toneClass: 'is-ok',
    hint: 'Đối chiếu được từ đường dẫn gói/source map tới mã nguồn đã lập chỉ mục.'
  },
  unmapped: {
    label: 'Chưa có source map',
    toneClass: 'is-warn',
    hint: 'Không có source map tĩnh — không kết luận mất tệp mã nguồn.'
  },
  declared_only: {
    label: 'Chỉ khai báo',
    toneClass: 'is-muted',
    hint: 'Chỉ ghi nhận khai báo trong manifest/metadata phát hành.'
  },
  unreadable: {
    label: 'Không đọc được',
    toneClass: 'is-danger',
    hint: 'Định dạng chưa hỗ trợ, bị cắt cụt hoặc bị chặn bởi chính sách đường dẫn.'
  },
  exceeds_limit: {
    label: 'Vượt trần dung lượng',
    toneClass: 'is-danger',
    hint: 'Gói hoặc metadata vượt giới hạn byte/entry/độ sâu an toàn.'
  }
}

const TRAVERSAL_WARNING_RE =
  /(traversal|ngoài phạm vi|vượt phạm vi|outside|symlink|bảo vệ|protected|\.\.)/i

const RELEASE_MANIFEST_CSS = `
.rmp-root {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-text);
  min-width: 0;
}

.rmp-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.rmp-title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.rmp-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 650;
  color: var(--color-text);
}

.rmp-security-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border: 1px solid color-mix(in srgb, var(--green) 45%, var(--color-border));
  border-radius: 999px;
  background: var(--success-soft);
  color: var(--green);
  font-size: 11px;
  font-weight: 650;
  white-space: nowrap;
}

.rmp-rev-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  color: var(--color-muted);
  font-family: var(--font-mono);
  font-size: 11px;
  white-space: nowrap;
}

.rmp-head-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.rmp-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  color: var(--color-text);
  font-size: 11.5px;
  font-weight: 550;
  cursor: pointer;
  white-space: nowrap;
}

.rmp-btn:hover:not(:disabled) {
  border-color: var(--blue);
  color: var(--blue);
}

.rmp-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.rmp-btn.is-danger {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  color: var(--color-error-red);
}

.rmp-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 11px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel);
  font-size: 12px;
  line-height: 1.45;
  min-width: 0;
  overflow-wrap: anywhere;
}

.rmp-banner.is-alert {
  border-color: color-mix(in srgb, var(--color-error-red) 55%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}

.rmp-banner.is-warn {
  border-color: color-mix(in srgb, var(--amber) 50%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}

.rmp-banner.is-info {
  border-color: color-mix(in srgb, var(--blue) 35%, var(--color-border));
  background: var(--accent-soft);
  color: var(--blue);
}

.rmp-banner svg {
  flex: none;
  margin-top: 2px;
}

.rmp-metrics {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
}

.rmp-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel);
  min-width: 0;
}

.rmp-metric-label {
  font-size: 11px;
  color: var(--color-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rmp-metric-val {
  font-family: var(--font-mono);
  font-size: 15px;
  font-weight: 700;
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
}

.rmp-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.rmp-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  min-width: 0;
}

.rmp-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 25px;
  padding: 0 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 550;
  cursor: pointer;
  white-space: nowrap;
}

.rmp-pill:hover {
  border-color: var(--blue);
  color: var(--color-text);
}

.rmp-pill[aria-pressed='true'] {
  border-color: var(--blue);
  background: var(--accent-soft);
  color: var(--blue);
}

.rmp-select,
.rmp-search {
  height: 27px;
  padding: 0 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 12px;
}

.rmp-search {
  min-width: 180px;
  flex: 1 1 200px;
  max-width: 300px;
}

.rmp-inspect-form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border: 1px dashed var(--color-border);
  border-radius: 7px;
  background: var(--panel);
}

.rmp-inspect-input {
  flex: 1 1 220px;
  min-width: 160px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-family: var(--font-mono);
  font-size: 11.5px;
}

.rmp-table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--color-border);
  border-radius: 7px;
}

.rmp-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.rmp-table th {
  padding: 7px 10px;
  border-bottom: 1px solid var(--color-border);
  background: var(--panel);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  text-align: left;
  white-space: nowrap;
}

.rmp-table td {
  padding: 8px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
  vertical-align: top;
  min-width: 0;
}

.rmp-table tr:last-child td {
  border-bottom: 0;
}

.rmp-table tr.is-danger-row {
  background: color-mix(in srgb, var(--color-error-red) 6%, var(--color-surface));
}

.rmp-table tr.is-warn-row {
  background: color-mix(in srgb, var(--amber) 5%, var(--color-surface));
}

.rmp-path {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--color-text);
  overflow-wrap: anywhere;
}

.rmp-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--panel);
  color: var(--color-text);
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 650;
  white-space: nowrap;
}

.rmp-badge.is-ok {
  border-color: color-mix(in srgb, var(--green) 45%, var(--color-border));
  background: var(--success-soft);
  color: var(--green);
}

.rmp-badge.is-warn {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}

.rmp-badge.is-danger {
  border-color: color-mix(in srgb, var(--color-error-red) 50%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}

.rmp-badge.is-muted {
  color: var(--color-muted);
}

.rmp-format-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid color-mix(in srgb, var(--blue) 35%, var(--color-border));
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--blue);
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 650;
  white-space: nowrap;
}

.rmp-sources {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.rmp-link-btn {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--blue);
  font-family: var(--font-mono);
  font-size: 11.5px;
  text-align: left;
  cursor: pointer;
  overflow-wrap: anywhere;
}

.rmp-link-btn:hover {
  text-decoration: underline;
}

.rmp-warning-text {
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--color-error-red);
  overflow-wrap: anywhere;
}

.rmp-muted {
  color: var(--color-muted);
  font-size: 11.5px;
}

@container (max-width: 860px) {
  .rmp-metrics {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

@container (max-width: 560px) {
  .rmp-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 1120px) {
  .rmp-root {
    padding: 10px 12px;
  }

  .rmp-metrics {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .rmp-search {
    max-width: none;
    flex: 1 1 100%;
  }
}
`

function isSafeOpenableSourcePath(filePath: string): boolean {
  if (!filePath || filePath.startsWith('/') || filePath.startsWith('\\') || /^[a-zA-Z]:/.test(filePath)) {
    return false
  }
  const segs = filePath.replace(/\\/g, '/').split('/')
  return !segs.some((s) => s === '..')
}

function isTraversalWarning(entry: ReleaseManifestEntry): boolean {
  if (!entry.warning) return false
  return TRAVERSAL_WARNING_RE.test(entry.warning)
}

function entryKey(entry: ReleaseManifestEntry, seen: Map<string, number>): string {
  const base = `${entry.bundle_path}::${entry.format}::${entry.package_name ?? ''}`
  const count = seen.get(base) ?? 0
  seen.set(base, count + 1)
  return count === 0 ? base : `${base}#${count}`
}

function buildAskNexContext(
  entry: ReleaseManifestEntry | null,
  data: ReleaseManifestPayload | null | undefined
): ViewAskContext {
  if (entry) {
    return {
      viewId: 'stack',
      title: tr('Bản phát hành: {path}', { path: entry.bundle_path }),
      summary:
        entry.status === 'unmapped'
          ? `Trong gói phát hành (${entry.format}), thành phần ${entry.bundle_path} chưa đối chiếu được với mã nguồn (thiếu source map). Thành phần nào chưa đối chiếu được với nguồn và cần kiểm tra gì?`
          : `Trong gói phát hành (${entry.format}), mục ${entry.bundle_path} có trạng thái ${entry.status}${entry.warning ? ` (${entry.warning})` : ''}.`,
      filters: {
        displayMode: 'release',
        format: entry.format,
        status: entry.status
      },
      entityIds: [entry.bundle_path]
    }
  }
  const unmapped = (data?.entries ?? []).filter((e) => e.status === 'unmapped').map((e) => e.bundle_path)
  return {
    viewId: 'stack',
    title: tr('Đối chiếu bản phát hành & mã nguồn'),
    summary:
      unmapped.length > 0
        ? `Phiên bản đối chiếu có ${unmapped.length} thành phần chưa có source map (${unmapped.slice(0, 5).join(', ')}). Thành phần nào chưa đối chiếu được với nguồn?`
        : 'Tóm tắt kết quả đối chiếu manifest build, source map và ASAR với mã nguồn đã lập chỉ mục.',
    filters: { displayMode: 'release' },
    entityIds: unmapped.slice(0, 10)
  }
}

/**
 * Bảng đối chiếu thành phần bản phát hành (G047 E09):
 * - Hỗ trợ OCI, Gradle, Cargo, Python Wheel, package.json, Source Map, ASAR
 * - Luôn chỉ đọc, hiển thị huy hiệu `Đã che sourcesContent`, cảnh báo vượt trần/traversal, banner `role="alert"` khi lỗi
 * - Không gộp hai bundle cùng basename ở thư mục khác nhau (`web/app.js` vs `admin/app.js`)
 * - Responsive 1440×900 & 1024×700 bằng CSS Dark/Light tokens.
 */
export function ReleaseManifestPanel({
  projectId,
  data,
  loading = false,
  error = null,
  selectedPackagePath = null,
  inspecting = false,
  onOpenCode,
  onRetry,
  onPickPackage,
  onInspectPath,
  onClearPackage,
  onCancelInspect,
  onAskNex,
  searchQuery,
  hideSearch = false
}: ReleaseManifestPanelProps) {
  const [formatFilter, setFormatFilter] = useState<FormatFilter>('ALL')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL')
  const [localQuery, setLocalQuery] = useState('')
  const [manualPath, setManualPath] = useState('')
  const [localError, setLocalError] = useState<Message | null>(null)

  const effectiveQuery = (searchQuery ?? localQuery).trim().toLowerCase()
  const entries = data?.entries ?? []

  const counts = useMemo(() => {
    const byFormat: Record<ReleaseManifestFormat, number> = {
      oci: 0,
      gradle: 0,
      cargo: 0,
      python_wheel: 0,
      package_json: 0,
      source_map: 0,
      asar: 0
    }
    const byStatus: Record<ReleaseManifestEntry['status'], number> = {
      mapped: 0,
      unmapped: 0,
      declared_only: 0,
      unreadable: 0,
      exceeds_limit: 0
    }
    let exceedsLimitCount = 0
    let traversalBlockedCount = 0
    for (const item of entries) {
      byFormat[item.format] = (byFormat[item.format] ?? 0) + 1
      byStatus[item.status] = (byStatus[item.status] ?? 0) + 1
      if (item.status === 'exceeds_limit') exceedsLimitCount += 1
      if (isTraversalWarning(item)) traversalBlockedCount += 1
    }
    return {
      byFormat,
      byStatus,
      exceedsLimitCount,
      traversalBlockedCount,
      unmappedTotal: typeof data?.unmapped_count === 'number' ? data.unmapped_count : byStatus.unmapped,
      unreadableTotal:
        typeof data?.unreadable_count === 'number'
          ? data.unreadable_count
          : byStatus.unreadable + byStatus.exceeds_limit
    }
  }, [entries, data?.unmapped_count, data?.unreadable_count])

  const filteredEntries = useMemo(() => {
    return entries.filter((item) => {
      if (formatFilter !== 'ALL' && item.format !== formatFilter) return false
      if (statusFilter !== 'ALL' && item.status !== statusFilter) return false
      if (!effectiveQuery) return true
      const hay = [
        item.bundle_path,
        item.format,
        FORMAT_LABELS[item.format] ?? item.format,
        item.package_name ?? '',
        item.version ?? '',
        item.status,
        item.warning ?? '',
        ...item.source_files
      ]
      return hay.some((v) => v.toLowerCase().includes(effectiveQuery))
    })
  }, [entries, formatFilter, statusFilter, effectiveQuery])

  const resolvedErrorText = useMemo(() => {
    if (localError) return msgText(localError)
    if (!error) return null
    return typeof error === 'string' ? error : msgText(error)
  }, [error, localError])

  const handleInspectSubmit = async () => {
    const trimmed = manualPath.trim()
    if (!trimmed || !onInspectPath) return
    setLocalError(null)
    try {
      await onInspectPath(trimmed)
    } catch (err: unknown) {
      setLocalError(errorMsg(err))
    }
  }

  const handleClear = () => {
    setFormatFilter('ALL')
    setStatusFilter('ALL')
    setLocalQuery('')
    setManualPath('')
    setLocalError(null)
    onClearPackage?.()
  }

  if (loading) {
    return (
      <section className="rmp-root" aria-label={tr('Thành phần bản phát hành')} data-project-id={projectId}>
        <style>{RELEASE_MANIFEST_CSS}</style>
        <CanvasState kind="loading" message={tr('Đang phân tích metadata bản phát hành, source map và ASAR…')} />
      </section>
    )
  }

  const showRedactedBadge = !data || data.redacted_sources_content === true
  const rowKeys = new Map<string, number>()

  return (
    <section
      className="rmp-root"
      aria-label={tr('Thành phần bản phát hành')}
      data-project-id={projectId}
    >
      <style>{RELEASE_MANIFEST_CSS}</style>

      <header className="rmp-head">
        <div className="rmp-title-group">
          <h3 className="rmp-title">{tr('Đối chiếu bản phát hành & Mã nguồn (E09)')}</h3>
          {showRedactedBadge && (
            <span
              className="rmp-security-badge"
              title={tr('Chỉ đọc metadata tĩnh; mọi nội dung sourcesContent đã được che và không xuất ra payload.')}
            >
              <Icon name="shield" size={12} />
              <span>{tr('Đã che sourcesContent')}</span>
            </span>
          )}
          {data?.revision && (
            <span className="rmp-rev-pill" title={tr('Phiên bản mã nguồn đối chiếu')}>
              rev:{data.revision}
            </span>
          )}
          {selectedPackagePath && (
            <span className="rmp-rev-pill" title={selectedPackagePath}>
              {breakablePath(selectedPackagePath)}
            </span>
          )}
        </div>

        <div className="rmp-head-actions">
          {onPickPackage && (
            <button
              type="button"
              className="rmp-btn"
              disabled={inspecting}
              onClick={() => void onPickPackage()}
            >
              <Icon name="folder" size={13} />
              <span>{tr('Chọn gói kiểm tra…')}</span>
            </button>
          )}
          {inspecting && onCancelInspect && (
            <button type="button" className="rmp-btn is-danger" onClick={onCancelInspect}>
              <span>{tr('Hủy đọc gói')}</span>
            </button>
          )}
          {(selectedPackagePath || onClearPackage) && (
            <button type="button" className="rmp-btn" onClick={handleClear}>
              <span>{tr('Bỏ chọn gói')}</span>
            </button>
          )}
          {onAskNex && (
            <button
              type="button"
              className="rmp-btn"
              onClick={() => onAskNex(buildAskNexContext(null, data))}
            >
              <Icon name="chat" size={13} />
              <span>{tr('Hỏi Nex')}</span>
            </button>
          )}
        </div>
      </header>

      {resolvedErrorText && (
        <div className="rmp-banner is-alert" role="alert">
          <Icon name="info" size={15} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 0 }}>
            <span>{resolvedErrorText}</span>
            {onRetry && (
              <div>
                <button type="button" className="rmp-btn" onClick={onRetry}>
                  {tr('Thử lại')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {data?.cancelled && (
        <div className="rmp-banner is-warn" role="status">
          <Icon name="info" size={15} />
          <span>
            {tr(
              'Đã hủy đọc gói phát hành (ASAR/archive) giữa chừng — không để lại tệp tạm hay giải nén vào dự án.'
            )}
          </span>
        </div>
      )}

      {(counts.exceedsLimitCount > 0 || counts.traversalBlockedCount > 0) && (
        <div className="rmp-banner is-warn" role="status">
          <Icon name="shield" size={15} />
          <span>
            {tr(
              'Cảnh báo an toàn tĩnh: phát hiện {limit} mục vượt trần dung lượng và {trav} mục traversal/ngoài phạm vi đã bị chặn.',
              {
                limit: formatNumber(counts.exceedsLimitCount),
                trav: formatNumber(counts.traversalBlockedCount)
              }
            )}
          </span>
        </div>
      )}

      {onInspectPath && (
        <form
          className="rmp-inspect-form"
          onSubmit={(e) => {
            e.preventDefault()
            void handleInspectSubmit()
          }}
        >
          <input
            type="text"
            className="rmp-inspect-input"
            aria-label={tr('Đường dẫn tương đối tới tệp ASAR, wheel hoặc source map')}
            placeholder={tr('Ví dụ: dist/app.asar hoặc dist/pkg.whl hoặc dist/web/app.js.map')}
            value={manualPath}
            onChange={(e) => setManualPath(e.target.value)}
          />
          <button
            type="submit"
            className="rmp-btn"
            disabled={inspecting || !manualPath.trim()}
          >
            {inspecting ? tr('Đang kiểm tra…') : tr('Đọc metadata tĩnh')}
          </button>
        </form>
      )}

      {!data || entries.length === 0 ? (
        <div className="rmp-banner is-info">
          <Icon name="info" size={15} />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <strong>{tr('Chưa có dữ liệu đối chiếu bản phát hành')}</strong>
            <span>
              {tr(
                'Hỗ trợ đọc tĩnh chỉ-đọc các định dạng OCI, Gradle, Cargo, Python Wheel (.whl), package.json, Source Map (gồm inline data: offline) và Electron ASAR. Không thực thi binary hay tải URL ngoài.'
              )}
            </span>
          </div>
        </div>
      ) : (
        <>
          <div className="rmp-metrics" role="list" aria-label={tr('Thống kê bản phát hành')}>
            <div className="rmp-metric" role="listitem">
              <span className="rmp-metric-label">{tr('Tổng thành phần')}</span>
              <span className="rmp-metric-val">{formatNumber(entries.length)}</span>
            </div>
            <div className="rmp-metric" role="listitem">
              <span className="rmp-metric-label">{tr('Đã ánh xạ nguồn')}</span>
              <span className="rmp-metric-val">{formatNumber(counts.byStatus.mapped)}</span>
            </div>
            <div className="rmp-metric" role="listitem">
              <span className="rmp-metric-label">{tr('Chưa có source map')}</span>
              <span className="rmp-metric-val">{formatNumber(counts.unmappedTotal)}</span>
            </div>
            <div className="rmp-metric" role="listitem">
              <span className="rmp-metric-label">{tr('Chỉ khai báo')}</span>
              <span className="rmp-metric-val">{formatNumber(counts.byStatus.declared_only)}</span>
            </div>
            <div className="rmp-metric" role="listitem">
              <span className="rmp-metric-label">{tr('Bị chặn / Vượt trần')}</span>
              <span className="rmp-metric-val">{formatNumber(counts.unreadableTotal)}</span>
            </div>
          </div>

          <div className="rmp-toolbar">
            <div className="rmp-pills" role="group" aria-label={tr('Lọc theo định dạng bản phát hành')}>
              <button
                type="button"
                className="rmp-pill"
                aria-pressed={formatFilter === 'ALL'}
                onClick={() => setFormatFilter('ALL')}
              >
                {tr('Mọi định dạng')} ({formatNumber(entries.length)})
              </button>
              {FORMAT_ORDER.filter((fmt) => counts.byFormat[fmt] > 0).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  className="rmp-pill"
                  aria-pressed={formatFilter === fmt}
                  onClick={() => setFormatFilter((cur) => (cur === fmt ? 'ALL' : fmt))}
                >
                  {FORMAT_LABELS[fmt]} ({formatNumber(counts.byFormat[fmt])})
                </button>
              ))}
            </div>

            <select
              className="rmp-select"
              aria-label={tr('Lọc theo trạng thái đối chiếu')}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
            >
              <option value="ALL">{tr('Mọi trạng thái')}</option>
              {STATUS_ORDER.map((st) => (
                <option key={st} value={st}>
                  {tr(STATUS_META[st].label)} ({formatNumber(counts.byStatus[st])})
                </option>
              ))}
            </select>

            {!hideSearch && (
              <input
                type="search"
                className="rmp-search"
                aria-label={tr('Tìm đường dẫn gói hoặc thành phần nguồn')}
                placeholder={tr('Tìm bundle, package, source…')}
                value={localQuery}
                onChange={(e) => setLocalQuery(e.target.value)}
              />
            )}
          </div>

          {filteredEntries.length === 0 ? (
            <p className="rmp-muted">{tr('Không có thành phần bản phát hành nào khớp bộ lọc hiện tại.')}</p>
          ) : (
            <div className="rmp-table-wrap">
              <table className="rmp-table">
                <thead>
                  <tr>
                    <th>{tr('Đường dẫn gói / Bundle')}</th>
                    <th>{tr('Định dạng')}</th>
                    <th>{tr('Gói & Phiên bản')}</th>
                    <th>{tr('Trạng thái đối chiếu')}</th>
                    <th>{tr('Mã nguồn ánh xạ & Cảnh báo')}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredEntries.map((item) => {
                    const meta = STATUS_META[item.status]
                    const isDanger = item.status === 'exceeds_limit' || item.status === 'unreadable'
                    const isWarn = item.status === 'unmapped'
                    const sourceKeyCounts = new Map<string, number>()
                    return (
                      <tr
                        key={entryKey(item, rowKeys)}
                        className={isDanger ? 'is-danger-row' : isWarn ? 'is-warn-row' : undefined}
                      >
                        <td>
                          <div className="rmp-path">{breakablePath(item.bundle_path)}</div>
                        </td>
                        <td>
                          <span className="rmp-format-pill">{FORMAT_LABELS[item.format] ?? item.format}</span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                            <span>{item.package_name ?? '—'}</span>
                            {item.version && (
                              <code className="rmp-muted" style={{ fontFamily: 'var(--font-mono)' }}>
                                {item.version}
                              </code>
                            )}
                          </div>
                        </td>
                        <td>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                            <span className={`rmp-badge ${meta.toneClass}`} title={tr(meta.hint)}>
                              {tr(meta.label)}
                            </span>
                            {item.status === 'unmapped' && (
                              <span className="rmp-muted">
                                {tr('Chưa đối chiếu — không kết luận mất tệp')}
                              </span>
                            )}
                            {item.status === 'exceeds_limit' && (
                              <span className="rmp-badge is-danger">{tr('Vượt trần định dạng')}</span>
                            )}
                            {isTraversalWarning(item) && (
                              <span className="rmp-badge is-danger">{tr('Chặn traversal / ngoài phạm vi')}</span>
                            )}
                          </div>
                        </td>
                        <td>
                          <div className="rmp-sources">
                            {item.source_files.length === 0 ? (
                              <span className="rmp-muted">—</span>
                            ) : (
                              item.source_files.map((src) => {
                                const prev = sourceKeyCounts.get(src) ?? 0
                                sourceKeyCounts.set(src, prev + 1)
                                const sKey = prev === 0 ? src : `${src}#${prev}`
                                return isSafeOpenableSourcePath(src) ? (
                                  <button
                                    key={sKey}
                                    type="button"
                                    className="rmp-link-btn"
                                    onClick={() => onOpenCode(src, 1)}
                                  >
                                    {breakablePath(src)}
                                  </button>
                                ) : (
                                  <span key={sKey} className="rmp-muted">
                                    {src}
                                  </span>
                                )
                              })
                            )}
                            {item.warning && <div className="rmp-warning-text">{item.warning}</div>}
                            {onAskNex && (item.status === 'unmapped' || isDanger) && (
                              <div>
                                <button
                                  type="button"
                                  className="rmp-btn"
                                  style={{ marginTop: 4 }}
                                  onClick={() => onAskNex(buildAskNexContext(item, data))}
                                >
                                  {tr('Hỏi Nex')}
                                </button>
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  )
}
