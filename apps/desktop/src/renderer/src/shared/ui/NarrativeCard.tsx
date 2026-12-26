import { useEffect, useRef, useState } from 'react'
import type { NarrativeCitation, NarrativeResult, NarrativeSection } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { useLocale } from '../lib/locale'
import { errorMsg } from '../lib/errorText'
import { msgText, type Message } from '../lib/messages'

export type { NarrativeTarget } from '@nexgraph/contracts/graph-types'
import type { NarrativeTarget } from '@nexgraph/contracts/graph-types'

export type NarrativeCitationItem = NarrativeCitation
export type NarrativeSectionItem = NarrativeSection
export type NarrativePayload = NarrativeResult

interface Props {
  projectId: string
  target: NarrativeTarget
  title: string
  triggerLabel: string
  /** Mặc định tắt hoàn toàn: không gọi LLM cho đến khi người dùng bấm nút kích hoạt. */
  onOpenNode?: (nodeId: string) => void
  onOpenCode?: (file: string, line: number, lineEnd?: number) => void
  onLabelsLoaded?: (labels: Record<string, string>) => void
  compact?: boolean
}

const citationDisplay = (c: NarrativeCitationItem): string => {
  if (c.label) return c.label
  if (c.file) return c.line != null ? `${c.file}:${c.line}` : c.file
  if (c.node_id) return c.node_id.split('::').pop()?.split('#')[0] ?? c.node_id
  return c.raw ?? '?'
}

function CitationChips({
  citations,
  onOpenNode,
  onOpenCode
}: {
  citations: readonly NarrativeCitationItem[]
  onOpenNode?: (nodeId: string) => void
  onOpenCode?: (file: string, line: number, lineEnd?: number) => void
}) {
  if (citations.length === 0) return null
  return (
    <div className="narrative-citations" role="group" aria-label={tr('Trích dẫn kiểm chứng')}>
      {citations.map((c, idx) => {
        const label = citationDisplay(c)
        if (!c.verified) {
          return (
            <span
              key={`unv:${idx}:${label}`}
              className="narrative-citation is-unverified mono"
              title={tr('Trích dẫn chưa xác minh trong đồ thị — đã vô hiệu hoá')}
              aria-label={tr('Trích dẫn chưa xác minh: {label}', { label })}
            >
              <s>{label}</s>
            </span>
          )
        }
        const canClick = Boolean((c.file && onOpenCode) || (c.node_id && onOpenNode))
        return (
          <button
            key={`ver:${idx}:${label}`}
            type="button"
            className="narrative-citation is-verified mono"
            disabled={!canClick}
            title={c.file ? `${c.file}${c.line ? `:${c.line}` : ''}` : c.node_id ?? label}
            onClick={() => {
              if (c.file && onOpenCode) onOpenCode(c.file, c.line ?? 1, c.end_line ?? undefined)
              else if (c.node_id && onOpenNode) onOpenNode(c.node_id)
            }}
          >
            {label}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Thẻ tường thuật AI tuỳ chọn có kiểm chứng trích dẫn (W3.6).
 * Mặc định tắt (0 gọi LLM khi chưa bấm). Trích dẫn không khớp SQLite bị gạch bỏ và không bao giờ tô đồ thị.
 */
export function NarrativeCard({
  projectId,
  target,
  title,
  triggerLabel,
  onOpenNode,
  onOpenCode,
  onLabelsLoaded,
  compact = false
}: Props) {
  const locale = useLocale()
  const [data, setData] = useState<NarrativePayload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const reqSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    void projectId
    void target
    reqSeqRef.current += 1
    setData(null)
    setError(null)
    setLoading(false)
  }, [projectId, target])

  const run = async (noCache = false) => {
    const narrative = window.nexgraph?.semantic?.narrative
    if (typeof narrative !== 'function' || loading) return
    const seq = ++reqSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const res = await narrative(projectId, target, { lang: locale, noCache })
      if (!mountedRef.current || reqSeqRef.current !== seq) return
      setData(res)
      if (res.labels && onLabelsLoaded) onLabelsLoaded(res.labels)
    } catch (err: unknown) {
      if (!mountedRef.current || reqSeqRef.current !== seq) return
      setError(errorMsg(err))
    } finally {
      if (mountedRef.current && reqSeqRef.current === seq) setLoading(false)
    }
  }

  return (
    <section className={`narrative-card${compact ? ' is-compact' : ''}`} aria-label={title}>
      <header className="narrative-head">
        <strong>{title}</strong>
        <div className="narrative-actions">
          {!data ? (
            <button type="button" className="narrative-trigger" disabled={loading} onClick={() => void run(false)}>
              {loading ? tr('Đang tạo giải thích…') : triggerLabel}
            </button>
          ) : (
            <>
              <button type="button" className="link small" disabled={loading} onClick={() => void run(true)}>
                {loading ? tr('Đang làm mới…') : tr('Làm mới AI')}
              </button>
              <button type="button" className="link small" onClick={() => setData(null)}>
                {tr('Ẩn')}
              </button>
            </>
          )}
        </div>
      </header>
      {error && <p role="alert" className="error small">{msgText(error)}</p>}
      {data && (
        <div className="narrative-body">
          <div className="narrative-meta muted small">
            <span className="narrative-evidence-badge">
              {tr('Bằng chứng: {verified}/{total} trích dẫn đã xác minh', {
                verified: data.evidence_ratio.verified,
                total: data.evidence_ratio.total
              })}
            </span>
            {data.cached && <span>{tr('Đã lưu đệm')}</span>}
            {data.commit_sha && <span className="mono">{data.commit_sha.slice(0, 7)}</span>}
          </div>
          {data.text && <p className="narrative-text">{data.text}</p>}
          {data.sections && data.sections.length > 0 && (
            <div className="narrative-sections">
              {data.sections.map((sec, idx) => (
                <article key={`${idx}:${sec.title}`} className="narrative-section">
                  <h5>{sec.title}</h5>
                  <p>{sec.body}</p>
                  {sec.citations && sec.citations.length > 0 && (
                    <CitationChips citations={sec.citations} onOpenNode={onOpenNode} onOpenCode={onOpenCode} />
                  )}
                </article>
              ))}
            </div>
          )}
          {data.citations.length > 0 && (
            <CitationChips citations={data.citations} onOpenNode={onOpenNode} onOpenCode={onOpenCode} />
          )}
        </div>
      )}
    </section>
  )
}
