import type { SourceAddOptions, SourceItem } from '@nexgraph/contracts/graph-types'
import type { DocContributionItem } from '@nexgraph/contracts/m3-analysis'
import { type CSSProperties, useCallback, useEffect, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { waitJob } from '../../shared/lib/waitJob'

export interface SourceContributionsPayload {
  contributions: DocContributionItem[]
  independent_sources: number
  untrusted_warnings?: string[]
  content_hash?: string | null
}

export interface SourceRemoveImpactTarget {
  node_id: string
  label: string
  kind: string
  surviving_sources?: string[]
}

export interface SourceRemoveImpactPayload {
  source_id: string
  content_hash: string | null
  identical_copies: string[]
  holder_after_removal: string | null
  exclusive_targets: SourceRemoveImpactTarget[]
  shared_targets: Array<SourceRemoveImpactTarget & { surviving_sources: string[] }>
  removed_links_count: number
  independent_sources_before: number
  independent_sources_after: number
  untrusted_warnings?: string[]
}

interface SourcesG030Bridge {
  sources?: {
    contributions?: (projectId: string, sourceName: string) => Promise<SourceContributionsPayload>
    previewRemove?: (projectId: string, sourceName: string) => Promise<SourceRemoveImpactPayload>
  }
}

export interface SourcesPanelProps {
  projectId: string
  loadContributions?: (projectId: string, source: SourceItem) => Promise<SourceContributionsPayload>
  previewRemove?: (projectId: string, source: SourceItem) => Promise<SourceRemoveImpactPayload>
}

const chipStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 7px',
  border: '1px solid var(--color-border)',
  borderRadius: 999,
  background: 'var(--panel)',
  color: 'var(--color-muted)',
  fontSize: 10.5,
  whiteSpace: 'nowrap'
}

function locationKindLabel(kind: string): string {
  if (kind === 'page') return tr('Trang')
  if (kind === 'image') return tr('Hình')
  if (kind === 'table') return tr('Bảng')
  if (kind === 'cell') return tr('Ô')
  if (kind === 'heading') return tr('Mục')
  if (kind === 'chunk') return tr('Đoạn')
  return kind
}

function deriveImpactFromContributions(
  sourceName: string,
  payload: SourceContributionsPayload
): SourceRemoveImpactPayload {
  const exclusiveTargets: SourceRemoveImpactTarget[] = []
  const sharedTargets: Array<SourceRemoveImpactTarget & { surviving_sources: string[] }> = []
  const copies = new Set<string>()
  const contentHash = payload.content_hash ?? payload.contributions[0]?.content_hash ?? null

  for (const c of payload.contributions) {
    const others = (c.shared_with_sources ?? []).filter((name) => name !== sourceName)
    if (c.exclusive || others.length === 0) {
      exclusiveTargets.push({
        node_id: `${c.source_id}:${c.location_label}`,
        label: c.location_label,
        kind: c.location_kind
      })
    } else {
      for (const other of others) copies.add(other)
      sharedTargets.push({
        node_id: `${c.source_id}:${c.location_label}`,
        label: c.location_label,
        kind: c.location_kind,
        surviving_sources: others
      })
    }
  }

  const identicalCopies = [...copies]
  const holderAfter = identicalCopies[0] ?? null
  const before = payload.independent_sources
  const after = sharedTargets.length > 0 || holderAfter ? before : Math.max(0, before - 1)

  return {
    source_id: sourceName,
    content_hash: contentHash,
    identical_copies: identicalCopies,
    holder_after_removal: holderAfter,
    exclusive_targets: exclusiveTargets,
    shared_targets: sharedTargets,
    removed_links_count: exclusiveTargets.length,
    independent_sources_before: before,
    independent_sources_after: after,
    untrusted_warnings: payload.untrusted_warnings
  }
}

/** Danh sách nguồn tải từ URL của dự án (W6 + G030 H10): thêm, xem đóng góp đồ thị, mô phỏng tác động gỡ nguồn và xoá. */
export function SourcesPanel({ projectId, loadContributions, previewRemove }: SourcesPanelProps) {
  const [items, setItems] = useState<SourceItem[] | null>(null)
  const [url, setUrl] = useState('')
  const [author, setAuthor] = useState('')
  const [contributor, setContributor] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Message | null>(null)

  const [selectedSource, setSelectedSource] = useState<SourceItem | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<Message | null>(null)
  const [contributionsData, setContributionsData] = useState<SourceContributionsPayload | null>(null)
  const [impactData, setImpactData] = useState<SourceRemoveImpactPayload | null>(null)
  const listReqRef = useRef(0)
  const inspectReqRef = useRef(0)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId

  const load = useCallback(async () => {
    const req = ++listReqRef.current
    try {
      const list = await window.nexgraph.sources.list(projectId)
      if (req !== listReqRef.current || projectIdRef.current !== projectId) return
      setItems(list)
    } catch (e) {
      if (req !== listReqRef.current || projectIdRef.current !== projectId) return
      setError(errorMsg(e))
    }
  }, [projectId])
  useEffect(() => {
    setItems(null)
    setError(null)
    void load()
    return () => {
      listReqRef.current++
    }
  }, [load])

  useEffect(() => {
    void projectId
    inspectReqRef.current++
    setSelectedSource(null)
    setPreviewLoading(false)
    setContributionsData(null)
    setImpactData(null)
    setPreviewError(null)
    return () => {
      inspectReqRef.current++
    }
  }, [projectId])

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await action()
      await load()
    } catch (e) {
      setError(msg('Không tải được: {error}', { error: errorMsg(e) }))
    } finally {
      setBusy(false)
    }
  }

  const add = () =>
    run(async () => {
      const opts: SourceAddOptions = {}
      if (author.trim()) opts.author = author.trim()
      if (contributor.trim()) opts.contributor = contributor.trim()
      const { jobId } =
        Object.keys(opts).length > 0
          ? await window.nexgraph.sources.add(projectId, url.trim(), opts)
          : await window.nexgraph.sources.add(projectId, url.trim())
      await waitJob(jobId)
      setUrl('')
      setAuthor('')
      setContributor('')
    })

  const openInspection = async (source: SourceItem) => {
    if (selectedSource?.name === source.name && (contributionsData || impactData || previewLoading)) {
      inspectReqRef.current++
      setSelectedSource(null)
      setPreviewLoading(false)
      setContributionsData(null)
      setImpactData(null)
      setPreviewError(null)
      return
    }
    const req = ++inspectReqRef.current
    const targetProjectId = projectId
    setSelectedSource(source)
    setPreviewLoading(true)
    setPreviewError(null)
    setContributionsData(null)
    setImpactData(null)

    const bridge =
      typeof window !== 'undefined' ? (window.nexgraph as unknown as SourcesG030Bridge | undefined) : undefined
    const bridgeContrib = bridge?.sources?.contributions
    const bridgePreviewRemove = bridge?.sources?.previewRemove
    const contribLoader =
      loadContributions ??
      (bridgeContrib ? (pid: string, s: SourceItem) => bridgeContrib(pid, s.name) : undefined)
    const impactLoader =
      previewRemove ??
      (bridgePreviewRemove ? (pid: string, s: SourceItem) => bridgePreviewRemove(pid, s.name) : undefined)

    try {
      if (!contribLoader && !impactLoader) {
        if (req === inspectReqRef.current && projectIdRef.current === targetProjectId) {
          setPreviewError(msg('Chưa kết nối kênh xem đóng góp nguồn của engine.'))
        }
        return
      }
      const [contribRes, impactRes] = await Promise.all([
        contribLoader ? contribLoader(targetProjectId, source) : Promise.resolve(null),
        impactLoader ? impactLoader(targetProjectId, source) : Promise.resolve(null)
      ])
      if (req !== inspectReqRef.current || projectIdRef.current !== targetProjectId) return
      setContributionsData(contribRes)
      if (impactRes) {
        setImpactData(impactRes)
      } else if (contribRes) {
        setImpactData(deriveImpactFromContributions(source.name, contribRes))
      }
    } catch (err) {
      if (req !== inspectReqRef.current || projectIdRef.current !== targetProjectId) return
      setPreviewError(errorMsg(err))
    } finally {
      if (req === inspectReqRef.current && projectIdRef.current === targetProjectId) {
        setPreviewLoading(false)
      }
    }
  }

  const removeSourceAndClosePreview = (sourceName: string) =>
    run(async () => {
      await window.nexgraph.sources.remove(projectId, sourceName)
      if (selectedSource?.name === sourceName) {
        setSelectedSource(null)
        setContributionsData(null)
        setImpactData(null)
      }
    })

  const warnings = [
    ...(contributionsData?.untrusted_warnings ?? []),
    ...(impactData?.untrusted_warnings ?? [])
  ].filter((w, idx, arr) => w && arr.indexOf(w) === idx)

  return (
    <section className="workbench-panel" aria-labelledby="sources-heading" aria-busy={busy || items === null}>
      <header className="panel-title">
        <h2 id="sources-heading">{vi.sources.title}</h2>
      </header>
      <p className="muted">{vi.sources.hint}</p>
      <form
        className="sources-add-form"
        onSubmit={(e) => {
          e.preventDefault()
          void add()
        }}
      >
        <div className="row">
          <input
            aria-label={vi.sources.urlLabel}
            type="url"
            value={url}
            placeholder="https://"
            disabled={busy}
            onChange={(e) => setUrl(e.target.value)}
          />
          <button type="submit" className="primary" disabled={busy || !url.trim()}>
            {busy ? vi.sources.adding : vi.sources.add}
          </button>
        </div>
        <div className="row sources-meta-row">
          <input
            aria-label={tr('Tác giả (tuỳ chọn)')}
            type="text"
            value={author}
            placeholder={tr('Tác giả (tuỳ chọn)')}
            disabled={busy}
            onChange={(e) => setAuthor(e.target.value)}
          />
          <input
            aria-label={tr('Người đóng góp (tuỳ chọn)')}
            type="text"
            value={contributor}
            placeholder={tr('Người đóng góp (tuỳ chọn)')}
            disabled={busy}
            onChange={(e) => setContributor(e.target.value)}
          />
        </div>
      </form>
      {error && (
        <p role="alert" className="inline-message error">
          {msgText(error)}
        </p>
      )}
      {items?.length === 0 && <p className="muted">{vi.sources.empty}</p>}
      {items && items.length > 0 && (
        <ul className="recent">
          {items.map((s) => {
            const isSelected = selectedSource?.name === s.name
            return (
              <li key={s.name} className="row">
                <span className="recent-identity">
                  <b className="mono">{s.name}</b>
                  {s.url && (
                    <span className="muted mono" title={s.url}>
                      {s.url}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className="link"
                  aria-label={tr('Xem đóng góp {name}', { name: s.name })}
                  aria-expanded={isSelected}
                  disabled={busy}
                  style={{ width: 'auto', flex: 'none', fontSize: 11.5, padding: '4px 8px' }}
                  onClick={() => void openInspection(s)}
                >
                  {isSelected ? tr('Ẩn xem trước') : tr('Xem đóng góp')}
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={vi.sources.remove(s.name)}
                  title={vi.sources.remove(s.name)}
                  disabled={busy}
                  onClick={() => void removeSourceAndClosePreview(s.name)}
                >
                  ×
                </button>
              </li>
            )
          })}
        </ul>
      )}

      {selectedSource && (
        <section
          role="region"
          aria-label={tr('Xem trước đóng góp và tác động gỡ nguồn {name}', { name: selectedSource.name })}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            marginTop: 10,
            padding: 12,
            border: '1px solid var(--color-border)',
            borderRadius: 8,
            background: 'var(--color-surface)'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <strong style={{ fontSize: 13 }}>
              {tr('Đóng góp & mô phỏng gỡ nguồn: {name}', { name: selectedSource.name })}
            </strong>
            <button
              type="button"
              className="link"
              style={{ padding: '2px 6px', fontSize: 11.5 }}
              onClick={() => {
                setSelectedSource(null)
                setContributionsData(null)
                setImpactData(null)
                setPreviewError(null)
              }}
            >
              {tr('Đóng')}
            </button>
          </div>

          {previewLoading && (
            <p role="status" className="muted" style={{ margin: 0, fontSize: 12 }}>
              {tr('Đang phân tích đóng góp và mô phỏng tác động gỡ nguồn…')}
            </p>
          )}

          {previewError && (
            <p role="alert" className="error" style={{ margin: 0, fontSize: 12 }}>
              {msgText(previewError)}
            </p>
          )}

          {warnings.length > 0 && (
            <div
              role="status"
              style={{
                padding: '6px 8px',
                border: '1px solid color-mix(in srgb, var(--amber) 45%, var(--color-border))',
                borderRadius: 6,
                background: 'var(--amber-soft)',
                color: 'var(--amber)',
                fontSize: 11.5
              }}
            >
              {warnings.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
          )}

          {contributionsData && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <span style={chipStyle}>
                  {tr('{n} mục đóng góp', { n: contributionsData.contributions.length })}
                </span>
                <span style={chipStyle}>
                  {tr('{n} nguồn độc lập', { n: contributionsData.independent_sources })}
                </span>
                {(impactData?.content_hash || contributionsData.content_hash) && (
                  <span
                    style={chipStyle}
                    className="mono"
                    title={impactData?.content_hash ?? contributionsData.content_hash ?? undefined}
                  >
                    hash: {(impactData?.content_hash ?? contributionsData.content_hash ?? '').slice(0, 12)}
                  </span>
                )}
              </div>

              {contributionsData.contributions.length === 0 ? (
                <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                  {tr('Nguồn này chưa có mục đóng góp nào được lập chỉ mục vào đồ thị.')}
                </p>
              ) : (
                <ul
                  style={{
                    listStyle: 'none',
                    margin: 0,
                    padding: 0,
                    display: 'grid',
                    gap: 5
                  }}
                >
                  {contributionsData.contributions.map((item, idx) => (
                    <li
                      key={`${item.source_id}:${item.location_label}:${idx}`}
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: 6,
                        padding: '5px 8px',
                        border: '1px solid var(--color-border)',
                        borderRadius: 6,
                        background: 'var(--panel)',
                        fontSize: 12
                      }}
                    >
                      <span style={chipStyle}>{locationKindLabel(item.location_kind)}</span>
                      <span className="mono">{item.location_label}</span>
                      {item.exclusive ? (
                        <span
                          style={{
                            ...chipStyle,
                            borderColor: 'color-mix(in srgb, var(--color-error-red) 40%, var(--color-border))',
                            background: 'var(--error-soft)',
                            color: 'var(--color-error-red)'
                          }}
                        >
                          {tr('Độc quyền')}
                        </span>
                      ) : (
                        <span
                          style={{
                            ...chipStyle,
                            borderColor: 'color-mix(in srgb, var(--green) 40%, var(--color-border))',
                            background: 'var(--success-soft)',
                            color: 'var(--green)'
                          }}
                        >
                          {tr('Dùng chung: {sources}', {
                            sources: (item.shared_with_sources ?? []).join(', ')
                          })}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {impactData && (
            <div
              role="region"
              aria-label={tr('Mô phỏng tác động khi gỡ nguồn')}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                padding: 8,
                border: '1px solid var(--color-border)',
                borderRadius: 6,
                background: 'var(--panel)'
              }}
            >
              <strong style={{ fontSize: 12 }}>
                {tr('Mô phỏng tác động nếu gỡ {name}', { name: selectedSource.name })}
              </strong>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <span style={chipStyle}>
                  {tr('Liên kết bị xoá: {n}', { n: impactData.removed_links_count })}
                </span>
                <span style={chipStyle}>
                  {tr('Nguồn độc lập: {before} → {after}', {
                    before: impactData.independent_sources_before,
                    after: impactData.independent_sources_after
                  })}
                </span>
              </div>

              {impactData.holder_after_removal && (
                <p
                  role="status"
                  style={{
                    margin: 0,
                    padding: '5px 8px',
                    borderRadius: 6,
                    background: 'var(--success-soft)',
                    color: 'var(--green)',
                    fontSize: 12,
                    fontWeight: 600
                  }}
                >
                  {tr('Giữ nguyên holder {holder} (trùng content hash)', {
                    holder: impactData.holder_after_removal
                  })}
                </p>
              )}

              {impactData.identical_copies.length > 0 && (
                <div style={{ fontSize: 11.5 }} className="muted">
                  {tr('Bản sao trùng hash: {copies}', {
                    copies: impactData.identical_copies.join(', ')
                  })}
                </div>
              )}

              {impactData.exclusive_targets.length > 0 && (
                <div style={{ fontSize: 11.5 }}>
                  <strong>{tr('Mục bị gỡ ({n}):', { n: impactData.exclusive_targets.length })}</strong>{' '}
                  <span className="mono">
                    {impactData.exclusive_targets.map((t) => t.label).join(', ')}
                  </span>
                </div>
              )}

              {impactData.shared_targets.length > 0 && (
                <div style={{ fontSize: 11.5 }}>
                  <strong>{tr('Mục được giữ lại ({n}):', { n: impactData.shared_targets.length })}</strong>{' '}
                  <span className="mono">
                    {impactData.shared_targets
                      .map((t) => `${t.label} (${t.surviving_sources.join(', ')})`)
                      .join('; ')}
                  </span>
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                <button
                  type="button"
                  className="danger"
                  disabled={busy}
                  style={{ fontSize: 11.5, padding: '4px 10px' }}
                  onClick={() => void removeSourceAndClosePreview(selectedSource.name)}
                >
                  {tr('Xác nhận gỡ {name}', { name: selectedSource.name })}
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </section>
  )
}
