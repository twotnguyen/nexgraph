import { useEffect, useMemo } from 'react'
import type { ArchEvidence } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'
import { msgText, type Message } from '../../shared/lib/messages'

interface Props {
  items: ArchEvidence[]
  loading: boolean
  error: Message | null
  title?: string
  onOpenNode: (nodeId: string) => void
  /** Khi có: bấm mục mở mã tại tệp:dòng, còn nút "Xem nút" mở nút ở thẻ Graph. */
  onOpenCode?: (file: string, line: number) => void
  onClose: () => void
}

/** "lib/a.dart::A.run#method" -> "A.run"; "lib/a.dart#file" -> "a.dart". */
export function shortName(id: string): string {
  const base = id.split('#')[0]
  if (base === '__(graphify-external)') return tr('Thư viện ngoài')
  return base.includes('::') ? (base.split('::').pop() as string) : (base.split('/').pop() as string)
}

/** Ẩn dòng IMPORTS cấp tệp thừa khi cùng file:dòng đã có cạnh IMPORTS tới symbol cụ thể của tệp đích. */
export function visibleEvidence(items: ArchEvidence[]): ArchEvidence[] {
  const symbolImports = new Set<string>()
  for (const it of items) {
    if (it.edge.type === 'IMPORTS' && !it.edge.target.endsWith('#file') && it.target_file) {
      symbolImports.add(`${it.file}\0${it.line}\0${it.target_file}`)
    }
  }
  return items.filter((it) => !(
    it.edge.type === 'IMPORTS'
    && it.edge.target.endsWith('#file')
    && it.target_file
    && symbolImports.has(`${it.file}\0${it.line}\0${it.target_file}`)
  ))
}

const confidenceTitle = (level: ArchEvidence['edge']['confidence'], score?: number): string => {
  const pct = typeof score === 'number' && Number.isFinite(score) ? ` (${Math.round(score * 100)}%)` : ''
  if (level === 'EXTRACTED') return `${tr('Trích xuất trực tiếp từ AST')}${pct}`
  if (level === 'INFERRED') return `${tr('Suy luận từ phân giải kiểu hoặc ngữ nghĩa')}${pct}`
  return `${tr('Mơ hồ — có thể nhiều đích khớp')}${pct}`
}

const confidenceBadgeText = (level: ArchEvidence['edge']['confidence'], score?: number): string => {
  if (level !== 'EXTRACTED' && typeof score === 'number' && Number.isFinite(score)) {
    return `${level} ${Math.round(score * 100)}%`
  }
  return level
}

export function EvidencePopover({ items, loading, error, title, onOpenNode, onOpenCode, onClose }: Props) {
  useLocale()
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const shown = useMemo(() => visibleEvidence(items), [items])

  return (
    <div role="dialog" aria-label={vi.arch.evidence} className="evidence-popover">
      <header>
        <b>{title ?? vi.arch.evidence}</b>
        <button type="button" aria-label={vi.arch.close} onClick={onClose}>×</button>
      </header>
      {loading && <p className="muted">{vi.arch.loading}</p>}
      {error && <p role="alert" className="error">{msgText(error)}</p>}
      {!loading && !error && shown.length === 0 && <p className="muted">{vi.arch.noEvidence}</p>}
      {!loading && shown.length > 0 && (
        <ul>
          {shown.map((it) => {
            const srcLabel = it.source_label ?? shortName(it.edge.source)
            const dstLabel = it.target_label ?? shortName(it.edge.target)
            return (
              <li key={`${it.edge.id}`}>
                <button type="button" onClick={() => (onOpenCode ? onOpenCode(it.file, it.line) : onOpenNode(it.edge.source))}>
                  <span className="mono">{`${it.file}:${it.line}`}</span>
                  <span className="kind">{it.edge.type}</span>
                  {it.edge.confidence && (
                    <span
                      className={`confidence-badge is-${it.edge.confidence.toLowerCase()}`}
                      title={confidenceTitle(it.edge.confidence, it.edge.confidence_score)}
                    >
                      {confidenceBadgeText(it.edge.confidence, it.edge.confidence_score)}
                    </span>
                  )}
                  <span className="evidence-pair">{`${srcLabel} → ${dstLabel}`}</span>
                </button>
                {it.edge.rationale && <p className="muted small evidence-rationale">{it.edge.rationale}</p>}
                {onOpenCode && (
                  <button type="button" className="link" onClick={() => onOpenNode(it.edge.source)}>{vi.code.viewNode}</button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
