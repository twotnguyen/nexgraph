import type { ArchDelta } from '@nexgraph/contracts/m4-review'
import { useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import { breakablePath } from '../../shared/ui/ViewShell'

export interface ArchDeltaRefOption {
  ref: string
  label: string
  kind: 'branch' | 'commit' | 'snapshot'
}

export interface ArchDeltaScopeOption {
  value: string
  label: string
}

export interface ArchDeltaCompareViewProps {
  projectId: string
  delta: ArchDelta | null
  loading?: boolean
  error?: Message | null
  baseRef?: string
  headRef?: string
  scope?: string
  availableRefs?: readonly ArchDeltaRefOption[]
  availableScopes?: readonly ArchDeltaScopeOption[]
  onBaseRefChange?: (ref: string) => void
  onHeadRefChange?: (ref: string) => void
  onScopeChange?: (scope: string) => void
  onCompare?: (opts: { base: string; head: string; scope?: string }) => void
  onOpenBranchComparePicker?: () => void
  onOpenCode?: (file: string, line?: number) => void
  onInspectRefFile?: (file: string, ref: string, side: 'base' | 'head') => void
}

const ARCH_DELTA_CSS = `
.arch-delta-root {
  container-type: inline-size;
  container-name: arch-delta;
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
  color: var(--color-text);
}

.arch-delta-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
}

.arch-delta-controls-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.arch-delta-title {
  margin: 0;
  font-size: 13px;
  font-weight: 650;
  color: var(--color-text);
}

.arch-delta-ref-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) minmax(0, 0.85fr) auto;
  gap: 6px 8px;
  align-items: end;
  min-width: 0;
}

.arch-delta-swap-btn {
  width: fit-content;
  min-width: 34px;
  padding: 0 9px;
  justify-self: center;
}

.arch-delta-submit-btn {
  width: fit-content;
  justify-self: end;
}

.arch-delta-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.arch-delta-field label {
  font-size: 11px;
  font-weight: 600;
  color: var(--color-muted);
}

.arch-delta-input,
.arch-delta-select {
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  color: var(--color-text);
  font-size: 12px;
}

.arch-delta-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 30px;
  padding: 0 11px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  color: var(--color-text);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.arch-delta-btn:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--blue) 50%, var(--color-border));
}

.arch-delta-btn.is-primary {
  border-color: var(--button-primary);
  background: var(--button-primary);
  color: var(--on-primary);
}

.arch-delta-btn.is-primary:hover:not(:disabled) {
  background: var(--button-primary-hover);
}

.arch-delta-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.arch-delta-btn:focus-visible,
.arch-delta-item:focus-visible,
.arch-delta-link:focus-visible {
  outline: 2px solid var(--focus-ring, var(--blue));
  outline-offset: 1px;
}

.arch-delta-sha-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px 8px;
  padding: 6px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel);
  font-size: 12px;
  min-width: 0;
}

.arch-delta-sha-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-surface);
  color: var(--blue);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.arch-delta-alert {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  border-radius: 8px;
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 12.5px;
  line-height: 1.45;
}

.arch-delta-alert.is-warn {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}

.arch-delta-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(112px, 1fr));
  gap: 8px;
  min-width: 0;
}

.arch-delta-kpi {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  background: var(--panel);
  min-width: 0;
}

.arch-delta-kpi strong {
  font-family: var(--font-mono);
  font-size: 15px;
  font-variant-numeric: tabular-nums;
}

.arch-delta-kpi span {
  font-size: 11px;
  color: var(--color-muted);
  line-height: 1.3;
}

.arch-delta-kpi.is-add strong { color: var(--green); }
.arch-delta-kpi.is-del strong { color: var(--color-error-red); }
.arch-delta-kpi.is-mod strong { color: var(--amber); }
.arch-delta-kpi.is-danger strong { color: var(--color-error-red); }

.arch-delta-columns {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr) minmax(0, 1fr);
  gap: 10px;
  align-items: stretch;
  min-width: 0;
}

.arch-delta-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
}

.arch-delta-col-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--color-border);
  min-width: 0;
}

.arch-delta-col-title {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--color-text);
}

.arch-delta-subblock {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.arch-delta-subblock h5 {
  margin: 0;
  font-size: 11.5px;
  font-weight: 650;
  color: var(--color-muted);
}

.arch-delta-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}

.arch-delta-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  color: var(--color-text);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  overflow-wrap: break-word;
}

.arch-delta-item:hover {
  border-color: color-mix(in srgb, var(--blue) 45%, var(--color-border));
}

.arch-delta-item[data-selected='true'] {
  border-color: var(--blue);
  background: var(--accent-soft);
}

.arch-delta-item-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.arch-delta-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}

.arch-delta-badge.is-add {
  border-color: color-mix(in srgb, var(--green) 45%, var(--color-border));
  background: var(--success-soft);
  color: var(--green);
}

.arch-delta-badge.is-del {
  border-color: color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  background: var(--error-soft);
  color: var(--color-error-red);
}

.arch-delta-badge.is-warn {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}

.arch-delta-badge.is-accent {
  border-color: color-mix(in srgb, var(--blue) 45%, var(--color-border));
  background: var(--accent-soft);
  color: var(--blue);
}

.arch-delta-link {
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

.arch-delta-link:hover {
  text-decoration: underline;
}

.arch-delta-table-card {
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  overflow: hidden;
  min-width: 0;
}

.arch-delta-table-head {
  padding: 9px 12px;
  border-bottom: 1px solid var(--color-border);
  background: var(--panel);
  font-size: 12.5px;
  font-weight: 650;
}

.arch-delta-table-wrap {
  width: 100%;
  overflow-x: auto;
}

.arch-delta-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.arch-delta-table th {
  padding: 7px 10px;
  border-bottom: 1px solid var(--color-border);
  background: var(--panel);
  font-size: 11px;
  font-weight: 600;
  color: var(--color-muted);
  text-align: left;
}

.arch-delta-table td {
  padding: 7px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent);
  vertical-align: top;
  min-width: 0;
}

.arch-delta-table tr:last-child td {
  border-bottom: 0;
}

.arch-delta-table tr[data-selected='true'] {
  background: var(--accent-soft);
}

.arch-delta-empty {
  margin: 0;
  padding: 10px;
  border: 1px dashed var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.4;
}

@container arch-delta (max-width: 859px) {
  .arch-delta-ref-grid {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 6px 8px;
  }
  .arch-delta-field-base {
    grid-column: 1;
  }
  .arch-delta-swap-btn {
    grid-column: 2;
    align-self: end;
    width: fit-content;
    justify-self: end;
  }
  .arch-delta-field-head {
    grid-column: 1 / -1;
  }
  .arch-delta-field-scope {
    grid-column: 1;
  }
  .arch-delta-submit-btn {
    grid-column: 2;
    align-self: end;
  }
  .arch-delta-columns {
    grid-template-columns: minmax(0, 1fr);
  }
}
`

const SAFE_CLIENT_REF_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/+\-~^]{1,256}$/

const DEFAULT_DELTA_MODE_SCOPES: readonly ArchDeltaScopeOption[] = [
  { value: 'folder', label: 'Chế độ: Thư mục (folder)' },
  { value: 'blocks', label: 'Chế độ: Khối kiến trúc (blocks)' },
  { value: 'cluster', label: 'Chế độ: Cụm (cluster)' },
  { value: 'files', label: 'Chế độ: Tệp (files)' },
  { value: 'capability', label: 'Chế độ: Năng lực (capability)' }
]

type ArchDeltaWithComparable = ArchDelta & { comparable?: boolean }

function shortSha(sha: string | null | undefined): string {
  if (!sha) return '—'
  return sha.length > 7 ? sha.slice(0, 7) : sha
}

function sourceLabel(src: string | undefined): string {
  if (src === 'snapshot') return tr('Snapshot đã lưu')
  if (src === 'git_show') return tr('Git tree (chỉ đọc)')
  if (src === 'current') return tr('Đồ thị hiện tại')
  return tr('Chưa có nguồn')
}

function isFailClosedStatus(delta: ArchDelta): boolean {
  const ext = delta as ArchDeltaWithComparable
  return (
    ext.comparable === false ||
    delta.status === 'no_git' ||
    delta.status === 'not_repo' ||
    delta.status === 'invalid_ref' ||
    delta.status === 'missing_snapshot' ||
    delta.status === 'shallow_clone' ||
    delta.status === 'invalid_scope'
  )
}

function failClosedMessage(delta: ArchDelta): string {
  const ext = delta as ArchDeltaWithComparable
  if (delta.partial_reason?.trim()) return delta.partial_reason
  if (delta.status === 'no_git') return tr('Không tìm thấy công cụ Git trên máy — không thể so sánh 2 mốc (fail-closed, không giả định 0 thay đổi).')
  if (delta.status === 'not_repo') return tr('Thư mục dự án không phải kho Git — không thể so sánh 2 mốc (fail-closed, không giả định 0 thay đổi).')
  if (delta.status === 'invalid_ref') return tr('Ref hoặc SHA không hợp lệ hoặc không tồn tại trong kho Git — dừng so sánh an toàn.')
  if (delta.status === 'missing_snapshot') return tr('Thiếu dữ liệu snapshot/commit ở một phía — không thể kết luận 0 thay đổi.')
  if (delta.status === 'shallow_clone') return tr('Kho Git là bản sao nông (shallow clone) nên không đủ lịch sử đối chiếu 2 mốc (fail-closed, không giả định 0 thay đổi).')
  if (delta.status === 'invalid_scope') return tr('Phạm vi đối chiếu không hợp lệ (invalid_scope) — dừng so sánh an toàn để tránh báo nhầm 0 thay đổi.')
  if (ext.comparable === false) return tr('Hai mốc chưa đủ điều kiện đối chiếu đầy đủ — dừng so sánh an toàn để tránh báo nhầm 0 thay đổi.')
  if (delta.status === 'partial') return tr('Chỉ dựng được một phần dữ liệu ở mốc cũ — hãy kiểm tra phạm vi chưa so được.')
  return tr('Không thể hoàn tất đối chiếu 2 mốc.')
}

/**
 * Giao diện so sánh kiến trúc 3 cột (`Trước` / `Thay đổi` / `Sau`) cho `G036 G07`.
 * Fail-closed khi thiếu Git / sai ref / thiếu snapshot (tuyệt đối không giả 0 thay đổi),
 * hiển thị bảng rename có căn cứ, cạnh đảo chiều / vòng mới và đồng bộ chọn giữa 3 cột.
 */
export function ArchDeltaCompareView({
  delta,
  loading = false,
  error = null,
  baseRef: controlledBase,
  headRef: controlledHead,
  scope: controlledScope,
  availableRefs = [],
  availableScopes = [],
  onBaseRefChange,
  onHeadRefChange,
  onScopeChange,
  onCompare,
  onOpenBranchComparePicker,
  onOpenCode,
  onInspectRefFile
}: ArchDeltaCompareViewProps) {
  const [internalBase, setInternalBase] = useState(controlledBase ?? 'HEAD~1')
  const [internalHead, setInternalHead] = useState(controlledHead ?? 'HEAD')
  const [internalScope, setInternalScope] = useState(controlledScope ?? '')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [refError, setRefError] = useState<Message | null>(null)

  useEffect(() => {
    if (controlledBase !== undefined) setInternalBase(controlledBase)
  }, [controlledBase])

  useEffect(() => {
    if (controlledHead !== undefined) setInternalHead(controlledHead)
  }, [controlledHead])

  useEffect(() => {
    if (controlledScope !== undefined) setInternalScope(controlledScope)
  }, [controlledScope])

  const isBaseControlled = controlledBase !== undefined && onBaseRefChange !== undefined
  const isHeadControlled = controlledHead !== undefined && onHeadRefChange !== undefined
  const isScopeControlled = controlledScope !== undefined && onScopeChange !== undefined

  const baseVal = isBaseControlled ? controlledBase : internalBase
  const headVal = isHeadControlled ? controlledHead : internalHead
  const scopeVal = isScopeControlled ? controlledScope : internalScope

  const setBase = (next: string) => {
    setRefError(null)
    if (onBaseRefChange) onBaseRefChange(next)
    if (!isBaseControlled) setInternalBase(next)
  }

  const setHead = (next: string) => {
    setRefError(null)
    if (onHeadRefChange) onHeadRefChange(next)
    if (!isHeadControlled) setInternalHead(next)
  }

  const setScope = (next: string) => {
    if (onScopeChange) onScopeChange(next)
    if (!isScopeControlled) setInternalScope(next)
  }

  const handleSubmit = () => {
    const cleanBase = baseVal.trim()
    const cleanHead = headVal.trim()
    if (cleanBase && !SAFE_CLIENT_REF_RE.test(cleanBase)) {
      setRefError(msg('Mốc trước (base) không hợp lệ — không dùng tiền tố "-" hoặc ký tự đặc biệt.'))
      return
    }
    if (cleanHead && !SAFE_CLIENT_REF_RE.test(cleanHead)) {
      setRefError(msg('Mốc sau (head) không hợp lệ — không dùng tiền tố "-" hoặc ký tự đặc biệt.'))
      return
    }
    setRefError(null)
    onCompare?.({
      base: cleanBase,
      head: cleanHead,
      ...(scopeVal.trim() ? { scope: scopeVal.trim() } : {})
    })
  }

  const handleSwap = () => {
    const prevBase = baseVal
    const prevHead = headVal
    setBase(prevHead)
    setHead(prevBase)
  }

  const baseSha = delta?.base_sha ?? delta?.base_commit ?? null
  const headSha = delta?.head_sha ?? delta?.head_commit ?? null
  const failClosed = delta ? isFailClosedStatus(delta) : false
  const isPartial = delta?.status === 'partial' || Boolean(delta?.partial_reason && !failClosed)

  const mergedScopeOptions = useMemo<ArchDeltaScopeOption[]>(() => {
    const out: ArchDeltaScopeOption[] = []
    const seen = new Set<string>()
    for (const modeOpt of DEFAULT_DELTA_MODE_SCOPES) {
      seen.add(modeOpt.value)
      out.push({ value: modeOpt.value, label: tr(modeOpt.label) })
    }
    for (const opt of availableScopes) {
      if (!opt.value || seen.has(opt.value)) continue
      seen.add(opt.value)
      out.push(opt)
    }
    return out
  }, [availableScopes])

  const datalistId = 'arch-delta-ref-options'

  const noStructuralDiff = useMemo(() => {
    if (!delta || failClosed) return false
    return (
      delta.added_blocks.length === 0 &&
      delta.removed_blocks.length === 0 &&
      delta.changed_blocks.length === 0 &&
      delta.added_links.length === 0 &&
      delta.removed_links.length === 0 &&
      delta.changed_links.length === 0 &&
      (delta.renames?.length ?? 0) === 0
    )
  }, [delta, failClosed])

  return (
    <section className="arch-delta-root" aria-label={tr('So sánh kiến trúc 3 cột')}>
      <style>{ARCH_DELTA_CSS}</style>

      <div className="arch-delta-controls">
        <div className="arch-delta-controls-head">
          <h3 className="arch-delta-title">{tr('Đối chiếu kiến trúc giữa 2 mốc (Trước / Thay đổi / Sau)')}</h3>
          {onOpenBranchComparePicker && (
            <button type="button" className="arch-delta-btn" onClick={onOpenBranchComparePicker}>
              <Icon name="branch" size={13} />
              <span>{tr('Chọn 2 mốc từ nhánh / commit')}</span>
            </button>
          )}
        </div>

        <div className="arch-delta-ref-grid">
          <div className="arch-delta-field arch-delta-field-base">
            <label htmlFor="arch-delta-base-input">{tr('Mốc trước (Base ref / SHA)')}</label>
            <input
              id="arch-delta-base-input"
              className="arch-delta-input mono"
              list={availableRefs.length > 0 ? datalistId : undefined}
              placeholder="HEAD~1"
              value={baseVal}
              onChange={(e) => setBase(e.target.value)}
            />
          </div>

          <button
            type="button"
            className="arch-delta-btn arch-delta-swap-btn"
            aria-label={tr('Hoán đổi 2 mốc')}
            title={tr('Hoán đổi base ↔ head')}
            onClick={handleSwap}
          >
            ⇄
          </button>

          <div className="arch-delta-field arch-delta-field-head">
            <label htmlFor="arch-delta-head-input">{tr('Mốc sau (Head ref / SHA)')}</label>
            <input
              id="arch-delta-head-input"
              className="arch-delta-input mono"
              list={availableRefs.length > 0 ? datalistId : undefined}
              placeholder="HEAD"
              value={headVal}
              onChange={(e) => setHead(e.target.value)}
            />
          </div>

          <div className="arch-delta-field arch-delta-field-scope">
            <label htmlFor="arch-delta-scope-select">{tr('Phạm vi (Scope)')}</label>
            <select
              id="arch-delta-scope-select"
              className="arch-delta-select"
              value={scopeVal}
              onChange={(e) => setScope(e.target.value)}
            >
              <option value="">{tr('Toàn dự án')}</option>
              {mergedScopeOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {onCompare && (
            <button
              type="button"
              className="arch-delta-btn is-primary arch-delta-submit-btn"
              disabled={loading}
              onClick={handleSubmit}
            >
              {loading ? tr('Đang so sánh…') : tr('So sánh 2 mốc')}
            </button>
          )}
        </div>

        {availableRefs.length > 0 && (
          <datalist id={datalistId}>
            {availableRefs.map((opt) => (
              <option key={`${opt.kind}:${opt.ref}`} value={opt.ref}>
                {opt.label}
              </option>
            ))}
          </datalist>
        )}

        {refError && (
          <p role="alert" className="arch-delta-alert">
            {msgText(refError)}
          </p>
        )}
      </div>

      {loading && (
        <p role="status" className="arch-delta-empty">
          {tr('Đang đối chiếu kiến trúc giữa hai mốc…')}
        </p>
      )}

      {error && (
        <p role="alert" className="arch-delta-alert">
          {msgText(error)}
        </p>
      )}

      {!loading && !error && delta && (
        <>
          <div className="arch-delta-sha-strip" aria-label={tr('Thông tin hai mốc SHA')}>
            <span>{tr('Mốc đối chiếu')}:</span>
            <span className="arch-delta-sha-pill" title={baseSha ?? undefined}>
              {shortSha(baseSha)}..{shortSha(headSha)}
            </span>
            <span className="arch-delta-badge">
              {tr('Trước')}: {sourceLabel(delta.base_source)}
            </span>
            <span className="arch-delta-badge">
              {tr('Sau')}: {sourceLabel(delta.head_source)}
            </span>
            {delta.scope && (
              <span className="arch-delta-badge is-accent">
                {tr('Phạm vi')}: {delta.scope}
              </span>
            )}
          </div>

          {failClosed ? (
            <div role="alert" className="arch-delta-alert">
              <strong>{tr('Không thể đối chiếu ({status})', { status: delta.status ?? 'error' })}</strong> — {failClosedMessage(delta)}
            </div>
          ) : (
            <>
              {isPartial && (
                <div role="status" className="arch-delta-alert is-warn">
                  <strong>{tr('So sánh một phần')}</strong> — {failClosedMessage(delta)}
                </div>
              )}

              <div className="arch-delta-kpi-grid" aria-label={tr('Tổng hợp biến động kiến trúc')}>
                <div className="arch-delta-kpi is-add">
                  <strong>+{formatNumber(delta.summary.added_blocks)}</strong>
                  <span>{tr('Khối mới')}</span>
                </div>
                <div className="arch-delta-kpi is-del">
                  <strong>-{formatNumber(delta.summary.removed_blocks)}</strong>
                  <span>{tr('Khối mất')}</span>
                </div>
                <div className="arch-delta-kpi is-mod">
                  <strong>~{formatNumber(delta.summary.changed_blocks)}</strong>
                  <span>{tr('Khối thay đổi')}</span>
                </div>
                <div className="arch-delta-kpi is-add">
                  <strong>+{formatNumber(delta.summary.added_links)}</strong>
                  <span>{tr('Cạnh mới')}</span>
                </div>
                <div className="arch-delta-kpi is-del">
                  <strong>-{formatNumber(delta.summary.removed_links)}</strong>
                  <span>{tr('Cạnh mất')}</span>
                </div>
                <div className={`arch-delta-kpi${delta.summary.new_reverse_links > 0 ? ' is-danger' : ''}`}>
                  <strong>{formatNumber(delta.summary.new_reverse_links)}</strong>
                  <span>{tr('Đảo chiều cạnh')}</span>
                </div>
                <div className={`arch-delta-kpi${delta.summary.new_cycle_links > 0 ? ' is-danger' : ''}`}>
                  <strong>{formatNumber(delta.summary.new_cycle_links)}</strong>
                  <span>{tr('Cạnh tạo vòng')}</span>
                </div>
              </div>

              <div className="arch-delta-columns" role="region" aria-label={tr('Ba cột Trước, Thay đổi, Sau')}>
                {/* CỘT 1: TRƯỚC */}
                <section className="arch-delta-col" aria-label={tr('Cột Trước')}>
                  <header className="arch-delta-col-head">
                    <h4 className="arch-delta-col-title">{tr('1. Trước')}</h4>
                    <span className="arch-delta-sha-pill" title={baseSha ?? undefined}>
                      {shortSha(baseSha)}
                    </span>
                  </header>

                  <div className="arch-delta-subblock">
                    <h5>{tr('Khối ở mốc Trước')}</h5>
                    {delta.removed_blocks.length === 0 && delta.changed_blocks.length === 0 ? (
                      <p className="arch-delta-empty">{tr('Không có khối bị xoá hoặc biến đổi từ mốc Trước.')}</p>
                    ) : (
                      <ul className="arch-delta-list">
                        {delta.removed_blocks.map((b) => {
                          const key = `block:${b.id}`
                          return (
                            <li key={`before-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-del">{tr('Đã gỡ')}</span>
                                  <strong>{b.label}</strong>
                                </div>
                                <span className="history-muted">
                                  {tr('{files} tệp · {syms} symbol', {
                                    files: formatNumber(b.size),
                                    syms: formatNumber(b.symbols)
                                  })}
                                </span>
                              </button>
                            </li>
                          )
                        })}
                        {delta.changed_blocks.map((b) => {
                          const key = `block:${b.id}`
                          return (
                            <li key={`before-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-warn">{tr('Trước đổi')}</span>
                                  <strong>{b.label}</strong>
                                </div>
                                <span className="history-muted">
                                  {tr('{files} tệp · {syms} symbol', {
                                    files: formatNumber(b.old_size),
                                    syms: formatNumber(b.old_symbols)
                                  })}
                                </span>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>

                  <div className="arch-delta-subblock">
                    <h5>{tr('Liên kết ở mốc Trước')}</h5>
                    {delta.removed_links.length === 0 && delta.changed_links.length === 0 && delta.new_reverse_links.length === 0 ? (
                      <p className="arch-delta-empty">{tr('Không có liên kết mất đi hoặc đảo chiều.')}</p>
                    ) : (
                      <ul className="arch-delta-list">
                        {delta.new_reverse_links.map((l) => {
                          const key = `rev:${l.from}->${l.to}`
                          return (
                            <li key={`before-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-warn">{tr('Chiều cũ')}</span>
                                  <span className="mono">{l.to} → {l.from}</span>
                                </div>
                              </button>
                            </li>
                          )
                        })}
                        {delta.removed_links.map((l) => {
                          const key = `link:${l.from}->${l.to}`
                          return (
                            <li key={`before-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-del">{tr('Mất cạnh')}</span>
                                  <span className="mono">{l.from} → {l.to}</span>
                                  <span className="history-muted">({formatNumber(l.count)})</span>
                                </div>
                              </button>
                            </li>
                          )
                        })}
                        {delta.changed_links.map((l) => {
                          const key = `link:${l.from}->${l.to}`
                          return (
                            <li key={`before-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="mono">{l.from} → {l.to}</span>
                                  <span className="history-muted">{tr('Trước: {n}', { n: formatNumber(l.old_count) })}</span>
                                </div>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                </section>

                {/* CỘT 2: THAY ĐỔI */}
                <section className="arch-delta-col" aria-label={tr('Cột Thay đổi')}>
                  <header className="arch-delta-col-head">
                    <h4 className="arch-delta-col-title">{tr('2. Thay đổi')}</h4>
                    <span className="arch-delta-badge is-accent">
                      {shortSha(baseSha)} → {shortSha(headSha)}
                    </span>
                  </header>

                  {noStructuralDiff && !isPartial && (
                    <p className="arch-delta-empty">
                      {tr('Hai mốc có cấu trúc khối và cạnh giống nhau trong phạm vi đang chọn.')}
                    </p>
                  )}

                  {delta.new_reverse_links.length > 0 && (
                    <div className="arch-delta-subblock">
                      <h5>{tr('Đảo chiều cạnh ({n})', { n: delta.new_reverse_links.length })}</h5>
                      <ul className="arch-delta-list">
                        {delta.new_reverse_links.map((l) => {
                          const key = `rev:${l.from}->${l.to}`
                          const isFileId = (id: string): boolean => {
                            if (id.startsWith('file:')) return true
                            if (/^(dir|cluster|block|module|package|community):/.test(id)) return false
                            const leaf = id.replace(/\\/g, '/').split('/').pop() ?? id
                            return /\.[A-Za-z0-9]{1,10}$/.test(leaf)
                          }
                          const canOpenBefore = Boolean((onInspectRefFile && baseSha) || (onOpenCode && isFileId(l.to)))
                          const canOpenAfter = Boolean((onInspectRefFile && headSha) || (onOpenCode && isFileId(l.from)))
                          return (
                            <li key={`mid-${key}`}>
                              <div
                                role="button"
                                tabIndex={0}
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault()
                                    setSelectedKey((cur) => (cur === key ? null : key))
                                  }
                                }}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-del">{tr('Đảo chiều')}</span>
                                  <span className="mono">{l.to} → {l.from}</span>
                                  <span>⇒</span>
                                  <span className="mono">{l.from} → {l.to}</span>
                                </div>
                                {(canOpenBefore || canOpenAfter) && (
                                  <div className="arch-delta-item-head">
                                    {canOpenBefore && (
                                      <button
                                        type="button"
                                        className="arch-delta-link"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          const cleanTarget = l.to.replace(/^(file|dir):/, '')
                                          if (onInspectRefFile && baseSha) onInspectRefFile(cleanTarget, baseSha, 'base')
                                          else if (isFileId(l.to)) onOpenCode?.(cleanTarget, 1)
                                        }}
                                      >
                                        {tr('Mở nguồn Trước')}
                                      </button>
                                    )}
                                    {canOpenBefore && canOpenAfter && <span>·</span>}
                                    {canOpenAfter && (
                                      <button
                                        type="button"
                                        className="arch-delta-link"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          const cleanTarget = l.from.replace(/^(file|dir):/, '')
                                          if (onInspectRefFile && headSha) onInspectRefFile(cleanTarget, headSha, 'head')
                                          else if (isFileId(l.from)) onOpenCode?.(cleanTarget, 1)
                                        }}
                                      >
                                        {tr('Mở nguồn Sau')}
                                      </button>
                                    )}
                                  </div>
                                )}
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )}

                  {(delta.new_cycle_links?.length ?? 0) > 0 && (
                    <div className="arch-delta-subblock">
                      <h5>{tr('Cạnh tạo vòng mới ({n})', { n: delta.new_cycle_links?.length ?? 0 })}</h5>
                      <ul className="arch-delta-list">
                        {delta.new_cycle_links?.map((l) => {
                          const key = `link:${l.from}->${l.to}`
                          return (
                            <li key={`cycle-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-del">{tr('Tạo vòng')}</span>
                                  <span className="mono">{l.from} → {l.to}</span>
                                </div>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )}

                  <div className="arch-delta-subblock">
                    <h5>{tr('Cạnh mới / cạnh mất / cạnh đổi')}</h5>
                    {delta.added_links.length === 0 && delta.removed_links.length === 0 && delta.changed_links.length === 0 ? (
                      <p className="arch-delta-empty">{tr('Không có thay đổi liên kết.')}</p>
                    ) : (
                      <ul className="arch-delta-list">
                        {delta.added_links.map((l) => {
                          const key = l.is_reverse ? `rev:${l.from}->${l.to}` : `link:${l.from}->${l.to}`
                          return (
                            <li key={`mid-add-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-add">{tr('Cạnh mới')}</span>
                                  <span className="mono">{l.from} → {l.to}</span>
                                  <span className="history-muted">(+{formatNumber(l.count)})</span>
                                </div>
                              </button>
                            </li>
                          )
                        })}
                        {delta.removed_links.map((l) => {
                          const key = `link:${l.from}->${l.to}`
                          return (
                            <li key={`mid-rem-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-del">{tr('Cạnh mất')}</span>
                                  <span className="mono">{l.from} → {l.to}</span>
                                  <span className="history-muted">(-{formatNumber(l.count)})</span>
                                </div>
                              </button>
                            </li>
                          )
                        })}
                        {delta.changed_links.map((l) => {
                          const key = `link:${l.from}->${l.to}`
                          return (
                            <li key={`mid-chg-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-warn">{l.delta >= 0 ? `+${l.delta}` : l.delta}</span>
                                  <span className="mono">{l.from} → {l.to}</span>
                                  <span className="history-muted">
                                    ({formatNumber(l.old_count)} → {formatNumber(l.new_count)})
                                  </span>
                                </div>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>

                  {delta.symbol_changes && delta.symbol_changes.length > 0 && (
                    <div className="arch-delta-subblock">
                      <h5>{tr('Biến động symbol ({n})', { n: delta.symbol_changes.length })}</h5>
                      <ul className="arch-delta-list">
                        {delta.symbol_changes.slice(0, 20).map((sym) => {
                          const key = `sym:${sym.status}:${sym.label}:${sym.file ?? sym.old_file ?? ''}`
                          return (
                            <li key={key}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => {
                                  setSelectedKey((cur) => (cur === key ? null : key))
                                  if (sym.file && onOpenCode) onOpenCode(sym.file, 1)
                                }}
                              >
                                <div className="arch-delta-item-head">
                                  <span className={`arch-delta-badge ${sym.status === 'added' ? 'is-add' : sym.status === 'removed' ? 'is-del' : 'is-warn'}`}>
                                    {sym.status}
                                  </span>
                                  <strong className="mono">{sym.label}</strong>
                                </div>
                                {(sym.old_file || sym.file) && (
                                  <span className="history-muted mono">
                                    {sym.old_file && sym.file && sym.old_file !== sym.file
                                      ? `${sym.old_file} → ${sym.file}`
                                      : (sym.file ?? sym.old_file)}
                                  </span>
                                )}
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  )}

                  {delta.capability_changes && delta.capability_changes.length > 0 && (
                    <div className="arch-delta-subblock">
                      <h5>{tr('Năng lực kiến trúc ({n})', { n: delta.capability_changes.length })}</h5>
                      <ul className="arch-delta-list">
                        {delta.capability_changes.map((cap) => (
                          <li key={`cap:${cap.status}:${cap.capability}`} className="arch-delta-item">
                            <div className="arch-delta-item-head">
                              <span className={`arch-delta-badge ${cap.status === 'added' ? 'is-add' : cap.status === 'removed' ? 'is-del' : 'is-warn'}`}>
                                {cap.status}
                              </span>
                              <strong>{cap.capability}</strong>
                            </div>
                            {cap.detail && <span className="history-muted">{cap.detail}</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </section>

                {/* CỘT 3: SAU */}
                <section className="arch-delta-col" aria-label={tr('Cột Sau')}>
                  <header className="arch-delta-col-head">
                    <h4 className="arch-delta-col-title">{tr('3. Sau')}</h4>
                    <span className="arch-delta-sha-pill" title={headSha ?? undefined}>
                      {shortSha(headSha)}
                    </span>
                  </header>

                  <div className="arch-delta-subblock">
                    <h5>{tr('Khối ở mốc Sau')}</h5>
                    {delta.added_blocks.length === 0 && delta.changed_blocks.length === 0 ? (
                      <p className="arch-delta-empty">{tr('Không có khối mới hoặc biến đổi ở mốc Sau.')}</p>
                    ) : (
                      <ul className="arch-delta-list">
                        {delta.added_blocks.map((b) => {
                          const key = `block:${b.id}`
                          return (
                            <li key={`after-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-add">{tr('Khối mới')}</span>
                                  <strong>{b.label}</strong>
                                </div>
                                <span className="history-muted">
                                  {tr('{files} tệp · {syms} symbol', {
                                    files: formatNumber(b.size),
                                    syms: formatNumber(b.symbols)
                                  })}
                                </span>
                              </button>
                            </li>
                          )
                        })}
                        {delta.changed_blocks.map((b) => {
                          const key = `block:${b.id}`
                          return (
                            <li key={`after-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="arch-delta-badge is-warn">{tr('Sau đổi')}</span>
                                  <strong>{b.label}</strong>
                                </div>
                                <span className="history-muted">
                                  {tr('{files} tệp · {syms} symbol', {
                                    files: formatNumber(b.new_size),
                                    syms: formatNumber(b.new_symbols)
                                  })}
                                </span>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>

                  <div className="arch-delta-subblock">
                    <h5>{tr('Liên kết ở mốc Sau')}</h5>
                    {delta.added_links.length === 0 && delta.changed_links.length === 0 ? (
                      <p className="arch-delta-empty">{tr('Không có liên kết mới hoặc tăng giảm ở mốc Sau.')}</p>
                    ) : (
                      <ul className="arch-delta-list">
                        {delta.added_links.map((l) => {
                          const key = l.is_reverse ? `rev:${l.from}->${l.to}` : `link:${l.from}->${l.to}`
                          return (
                            <li key={`after-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className={`arch-delta-badge ${l.is_reverse || l.creates_cycle ? 'is-del' : 'is-add'}`}>
                                    {l.is_reverse ? tr('Đảo chiều') : l.creates_cycle ? tr('Tạo vòng') : tr('Cạnh mới')}
                                  </span>
                                  <span className="mono">{l.from} → {l.to}</span>
                                  <span className="history-muted">({formatNumber(l.count)})</span>
                                </div>
                              </button>
                            </li>
                          )
                        })}
                        {delta.changed_links.map((l) => {
                          const key = `link:${l.from}->${l.to}`
                          return (
                            <li key={`after-chg-${key}`}>
                              <button
                                type="button"
                                className="arch-delta-item"
                                data-selected={selectedKey === key}
                                aria-pressed={selectedKey === key}
                                onClick={() => setSelectedKey((cur) => (cur === key ? null : key))}
                              >
                                <div className="arch-delta-item-head">
                                  <span className="mono">{l.from} → {l.to}</span>
                                  <span className="history-muted">{tr('Sau: {n}', { n: formatNumber(l.new_count) })}</span>
                                </div>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                </section>
              </div>

              {delta.renames && delta.renames.length > 0 && (
                <div className="arch-delta-table-card" role="region" aria-label={tr('Bảng đổi tên có căn cứ')}>
                  <div className="arch-delta-table-head">
                    {tr('Bảng đổi tên & di chuyển có căn cứ ({n})', { n: delta.renames.length })}
                  </div>
                  <div className="arch-delta-table-wrap">
                    <table className="arch-delta-table">
                      <thead>
                        <tr>
                          <th>{tr('Trước')}</th>
                          <th>{tr('Sau')}</th>
                          <th>{tr('Độ chắc chắn')}</th>
                          <th>{tr('Căn cứ')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {delta.renames.map((r) => {
                          const rowKey = `rename:${r.old_path}->${r.new_path}`
                          const uniqueKey = `${rowKey}:${r.old_symbol ?? ''}:${r.new_symbol ?? ''}:${r.confidence}`
                          const isAmbiguous = r.confidence === 'ambiguous'
                          return (
                            <tr
                              key={uniqueKey}
                              data-selected={selectedKey === rowKey}
                              onClick={() => setSelectedKey((cur) => (cur === rowKey ? null : rowKey))}
                            >
                              <td>
                                {onInspectRefFile && baseSha ? (
                                  <button
                                    type="button"
                                    className="arch-delta-link"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onInspectRefFile(r.old_path, baseSha, 'base')
                                    }}
                                  >
                                    {breakablePath(r.old_path)}
                                  </button>
                                ) : (
                                  <span className="mono">{breakablePath(r.old_path)}</span>
                                )}
                                {r.old_symbol && <div className="history-muted mono">{r.old_symbol}</div>}
                              </td>
                              <td>
                                {onOpenCode ? (
                                  <button
                                    type="button"
                                    className="arch-delta-link"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onOpenCode(r.new_path, 1)
                                    }}
                                  >
                                    {breakablePath(r.new_path)}
                                  </button>
                                ) : (
                                  <span className="mono">{breakablePath(r.new_path)}</span>
                                )}
                                {r.new_symbol && <div className="history-muted mono">{r.new_symbol}</div>}
                              </td>
                              <td>
                                <span className={`arch-delta-badge ${isAmbiguous ? 'is-warn' : 'is-add'}`}>
                                  {isAmbiguous ? tr('Nhiều ứng viên') : tr('Duy nhất')}
                                </span>
                              </td>
                              <td>
                                <span>{r.evidence ?? tr('Đủ căn cứ ghép từ lịch sử & symbol')}</span>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  )
}
