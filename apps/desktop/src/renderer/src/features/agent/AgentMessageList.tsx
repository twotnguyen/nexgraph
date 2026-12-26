import { Fragment, memo, type ReactNode, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { AgentActivityTimeline, AgentMode, ClaimCitationEvidence, ClaimRole, VerifiedClaim } from '@nexgraph/contracts/agent-types'
import type { AiSettings, Citation } from '@nexgraph/contracts/graph-types'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import type { PinDiagramRequest } from '@nexgraph/contracts/graph-pages'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import { CitationText } from '../chat/CitationText'
import { AnswerRating } from './AnswerRating'
import { sharedAnimationDelayMs, sharedPreviewMedia } from './agentActivity'
import { extractMermaidDiagrams, fileReference, NO_CITATIONS, questionBefore, type AgentMsg } from './agentPanelModel'
import {
  QuestionFormCard,
  type QuestionFormCancelResult,
  type QuestionFormRequest,
  type QuestionFormSkipResult,
  type QuestionFormSubmitResult
} from './QuestionFormCard'
import './AgentMessageList.css'

export const CHAT_WINDOW_SIZE = 40

export type { ClaimRole }
export type MessageClaimCitation = ClaimCitationEvidence
export type MessageClaimVerification = VerifiedClaim
export type AgentMsgItem = AgentMsg

export interface CreateInvestigationQuestionRequest {
  projectId: string
  messageId: number | string
  claimId: string
  claimText: string
  citations: MessageClaimCitation[]
  role: ClaimRole
}

export interface MarkClaimStatusRequest {
  messageId: number | string
  claimId: string
  status: 'incorrect' | 'missing' | ClaimRole
}

export interface AgentMessageListProps {
  projectId: string
  projectName: string
  sessionId?: string | null
  cfg: AiSettings | null
  dormant: boolean
  bootstrapping?: boolean
  configured: boolean
  modeLocked: boolean
  msgs: AgentMsgItem[]
  busy: boolean
  draft: string
  tool: string | null
  openTools: number | string | null
  activity?: AgentActivityTimeline | null
  listRef: RefObject<HTMLDivElement | null>
  onScrollFollow: (follow: boolean) => void
  onPickStarter: (suggestion: string) => void
  onOpenConnect: () => void
  onOpenCode: (file: string, line: number, lineEnd?: number) => void
  onHighlight: (citations: Citation[]) => void
  onToggleTools: (id: number | string) => void
  onPinDiagram?: (req: PinDiagramRequest) => Promise<boolean> | boolean
  onCreateInvestigationQuestion?: (req: CreateInvestigationQuestionRequest) => Promise<boolean> | boolean | undefined
  onMarkClaimStatus?: (req: MarkClaimStatusRequest) => void
  mode?: AgentMode | null
  activeFormRequest?: QuestionFormRequest | null
  formSubmitting?: boolean
  formError?: string | null
  onSubmitForm?: (result: QuestionFormSubmitResult) => void | Promise<void>
  onCancelForm?: (result: QuestionFormCancelResult) => void | Promise<void>
  onSkipForm?: (result: QuestionFormSkipResult) => void | Promise<void>
}

function keyedTools(messageId: number | string, tools: string[]): { key: string; name: string }[] {
  const counts = new Map<string, number>()
  return tools.map((name) => {
    const seq = (counts.get(name) ?? 0) + 1
    counts.set(name, seq)
    return { key: `${messageId}-${name}-${seq}`, name }
  })
}

function statusBadge(status: string): string {
  switch (status) {
    case 'completed': return tr('Hoàn tất')
    case 'interrupted': return tr('Gián đoạn')
    case 'failed': return tr('Lỗi')
    case 'denied': return tr('Từ chối')
    default: return tr('Đang chạy')
  }
}

function claimRoleLabel(role: ClaimRole): string {
  if (role === 'supporting') return tr('Ủng hộ')
  if (role === 'contradicting') return tr('Phản chứng')
  return tr('Chưa rõ')
}

const CITATION_BRACKET_RE = /\[\[[^\]]+\]\]/g

function isCitationOnlyClaimText(text: string): boolean {
  if (!CITATION_BRACKET_RE.test(text)) return false
  CITATION_BRACKET_RE.lastIndex = 0
  const stripped = text
    .replace(CITATION_BRACKET_RE, '')
    .replace(/[\s.,;:()\-–—•*`[\]]+/g, '')
    .trim()
  return stripped.length === 0
}

function dedupeClaimCitations(citations: readonly MessageClaimCitation[]): MessageClaimCitation[] {
  const seen = new Set<string>()
  const out: MessageClaimCitation[] = []
  for (const cit of citations) {
    const key = `${cit.file}:${cit.start}:${cit.end}:${cit.raw}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cit)
  }
  return out
}

/**
 * Hợp nhất các nhận định bị tách rời giữa câu mô tả và cụm trích dẫn `[[...]]` đứng ngay sau,
 * đảm bảo mỗi gạch đầu dòng kèm trích dẫn luôn giữ nguyên là 1 nhận định gắn đúng trích dẫn đó.
 */
export function normalizeClaimsForDisplay(
  rawClaims: readonly MessageClaimVerification[],
  messageCitations: readonly Citation[]
): MessageClaimVerification[] {
  const merged: MessageClaimVerification[] = []
  for (const rawClaim of rawClaims) {
    const claim: MessageClaimVerification = {
      ...rawClaim,
      citations: dedupeClaimCitations(rawClaim.citations ?? [])
    }

    // Nếu nhận định chưa có trích dẫn nhưng chính văn bản có chứa trích dẫn từ tin nhắn -> nối lại.
    if (claim.citations.length === 0 && messageCitations.length > 0) {
      const matched = messageCitations.filter((c) => claim.text.includes(c.raw))
      if (matched.length > 0) {
        claim.citations = matched.map((c) => ({
          raw: c.raw,
          file: c.file,
          start: c.start,
          end: c.end,
          anchorValid: c.valid && c.symbolMatched !== false,
          lineExists: c.valid,
          symbolMatched: c.symbolMatched ?? null,
          role: claim.claimRole,
          reason: c.reason
        }))
        claim.anchorValid = claim.citations.some((c) => c.anchorValid)
        claim.lineExists = claim.citations.some((c) => c.lineExists !== false)
      }
    }

    if (isCitationOnlyClaimText(claim.text) && merged.length > 0) {
      const prev = merged[merged.length - 1]
      const combinedCitations = dedupeClaimCitations([...prev.citations, ...claim.citations])
      const nextAnchorValid = combinedCitations.some((c) => c.anchorValid) || prev.anchorValid || claim.anchorValid
      const nextLineExists = combinedCitations.some((c) => c.lineExists !== false) || prev.lineExists || claim.lineExists
      const nextSupported = prev.claimSupported || claim.claimSupported
      const nextRole: ClaimRole = prev.claimRole !== 'unknown' ? prev.claimRole : claim.claimRole
      const staleNoCiteReason = prev.reason && /chưa có trích dẫn/i.test(prev.reason)
      merged[merged.length - 1] = {
        ...prev,
        citations: combinedCitations,
        anchorValid: nextAnchorValid,
        lineExists: nextLineExists,
        claimRole: nextRole,
        claimSupported: nextSupported,
        questionOpen: nextSupported ? false : (prev.questionOpen ?? claim.questionOpen),
        reason: staleNoCiteReason ? (claim.reason ?? undefined) : (prev.reason ?? claim.reason)
      }
      continue
    }

    merged.push(claim)
  }
  return merged
}

function renderCleanClaimText(rawText: string): ReactNode {
  const withoutCitations = rawText
    .replace(CITATION_BRACKET_RE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()

  const text = withoutCitations || rawText.trim()
  const nodes: ReactNode[] = []
  const tokenRe = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|\*[^*\n]+\*)/g
  let last = 0
  let keyIdx = 0
  for (let m = tokenRe.exec(text); m !== null; m = tokenRe.exec(text)) {
    if (m.index > last) {
      nodes.push(<Fragment key={keyIdx++}>{text.slice(last, m.index)}</Fragment>)
    }
    const token = m[0]
    if ((token.startsWith('**') && token.endsWith('**')) || (token.startsWith('__') && token.endsWith('__'))) {
      nodes.push(<strong key={keyIdx++}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={keyIdx++}
          className="mono"
          style={{
            padding: '0 4px',
            borderRadius: 4,
            background: 'color-mix(in srgb, var(--color-text) 8%, transparent)',
            fontSize: '0.92em',
            overflowWrap: 'anywhere',
            wordBreak: 'break-word'
          }}
        >
          {token.slice(1, -1)}
        </code>
      )
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={keyIdx++}>{token.slice(1, -1)}</em>)
    } else {
      nodes.push(<Fragment key={keyIdx++}>{token}</Fragment>)
    }
    last = m.index + token.length
  }
  if (last < text.length) {
    nodes.push(<Fragment key={keyIdx++}>{text.slice(last)}</Fragment>)
  }
  return nodes.length > 0 ? nodes : text
}

function buildFallbackClaims(content: string, citations: readonly Citation[]): MessageClaimVerification[] {
  const withoutFences = content.replace(/```[\s\S]*?```/g, '\n')
  const logicalLines: string[] = []
  for (const rawLine of withoutFences.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || /^#{1,6}\s+/.test(trimmed)) continue
    if (isCitationOnlyClaimText(trimmed) && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] = `${logicalLines[logicalLines.length - 1]} ${trimmed}`
      continue
    }
    logicalLines.push(trimmed)
  }
  const claims: MessageClaimVerification[] = []
  let seq = 0
  for (const rawLine of logicalLines) {
    const cleaned = rawLine.replace(/^(?:[-*+]|\d+[.)])\s+/, '').trim()
    if (!cleaned) continue
    const linked = citations.filter((c) => cleaned.includes(c.raw))
    if (linked.length === 0) continue
    seq += 1
    const anchorValid = linked.some((c) => c.valid && c.symbolMatched !== false)
    claims.push({
      claimId: `claim-${seq}`,
      text: cleaned,
      anchorValid,
      lineExists: linked.some((c) => c.valid),
      // Neo hợp lệ chỉ xác minh vị trí, không tự kết luận đã chứng minh nhận định.
      claimRole: 'unknown',
      claimSupported: false,
      questionOpen: true,
      citations: linked.map((c) => ({
        raw: c.raw,
        file: c.file,
        start: c.start,
        end: c.end,
        anchorValid: c.valid && c.symbolMatched !== false,
        lineExists: c.valid,
        symbolMatched: c.symbolMatched ?? null,
        role: 'unknown',
        reason: c.reason
      }))
    })
  }
  return claims
}

interface MessageRowProps {
  m: AgentMsgItem
  question: string
  projectId: string
  openTools: number | string | null
  pinningKey: string | null
  pinnedKeys: ReadonlySet<string>
  onOpenConnect: () => void
  onCitationOpen: (citations: Citation[], file: string, start: number, end: number) => void
  onPinDiagram?: (key: string, req: PinDiagramRequest) => void
  onHighlight: (citations: Citation[]) => void
  onToggleTools: (id: number | string) => void
  onCreateInvestigationQuestion?: (req: CreateInvestigationQuestionRequest) => Promise<boolean> | boolean | undefined
  onMarkClaimStatus?: (req: MarkClaimStatusRequest) => void
}

const MessageRow = memo(function MessageRow({
  m,
  question,
  projectId,
  openTools,
  pinningKey,
  pinnedKeys,
  onOpenConnect,
  onCitationOpen,
  onPinDiagram,
  onHighlight,
  onToggleTools,
  onCreateInvestigationQuestion,
  onMarkClaimStatus
}: MessageRowProps) {
  const hasInitialExplicitClaims = m.role === 'assistant' && Array.isArray(m.claims) && m.claims.length > 0
  const [claimsOpen, setClaimsOpen] = useState(hasInitialExplicitClaims)
  const hadExplicitClaimsRef = useRef(hasInitialExplicitClaims)
  useEffect(() => {
    const hasNow = m.role === 'assistant' && Array.isArray(m.claims) && m.claims.length > 0
    if (hasNow && !hadExplicitClaimsRef.current) {
      hadExplicitClaimsRef.current = true
      setClaimsOpen(true)
    }
  }, [m])
  const [claimMarkings, setClaimMarkings] = useState<Record<string, 'incorrect' | 'missing' | ClaimRole>>({})
  const [sentQuestionClaims, setSentQuestionClaims] = useState<Record<string, true>>({})

  if (m.role === 'user') {
    return (
      <div className="me">
        {m.content}
        {m.context && (
          <span className="agent-sent-file mono" title={escapeDisplayIdentifier(fileReference(m.context))}>
            {escapeDisplayIdentifier(fileReference(m.context))}
          </span>
        )}
      </div>
    )
  }

  const explicitClaims = Array.isArray(m.claims) && m.claims.length > 0
    ? normalizeClaimsForDisplay(m.claims, m.citations)
    : null
  const fallbackClaims = !m.error && !explicitClaims && m.citations.length > 0
    ? buildFallbackClaims(m.content, m.citations)
    : []
  const availableClaims = explicitClaims ?? fallbackClaims
  const claimsList = claimsOpen ? availableClaims : []
  const hasClaimsToInspect = availableClaims.length > 0

  const handleMark = (claimId: string, status: 'incorrect' | 'missing' | ClaimRole) => {
    setClaimMarkings((cur) => ({ ...cur, [claimId]: status }))
    onMarkClaimStatus?.({ messageId: m.id, claimId, status })
  }

  return (
    <div className={m.error ? 'ai error' : 'ai'} role={m.error ? 'alert' : undefined}>
      {/* Tin lỗi là chữ thuần: không markdown/trích dẫn, để câu lỗi đọc được một mạch (A1 F5). */}
      {m.error ? (
        <>
          <span className="error-text">{m.content}</span>
          {m.code === 'ai_rate_limited' && (
            <button type="button" className="link" onClick={onOpenConnect}>
              {tr('Đăng nhập Console miễn phí')}
            </button>
          )}
        </>
      ) : (
        <CitationText
          text={m.content}
          citations={m.citations}
          onOpen={(file, start, end) => { onCitationOpen(m.citations, file, start, end) }}
        />
      )}
      {!m.error && onPinDiagram && (() => {
        const diagrams = extractMermaidDiagrams(m.content)
        if (diagrams.length === 0) return null
        return (
          <div className="agent-mermaid-pins">
            {diagrams.map((diagram) => {
              const key = `${m.id}:${diagram.index}`
              const isPinning = pinningKey === key
              const isPinned = pinnedKeys.has(key)
              const label = diagrams.length === 1
                ? tr('Ghim vào Sơ đồ')
                : `${tr('Ghim vào Sơ đồ')}: ${diagram.title}`
              return (
                <button
                  key={key}
                  type="button"
                  className={`agent-pin-diagram-btn${isPinned ? ' is-pinned' : ''}`}
                  disabled={isPinning}
                  onClick={() => { onPinDiagram(key, { title: diagram.title, mermaid: diagram.mermaid }) }}
                >
                  <Icon name="pages" size={13} />
                  <span>
                    {isPinning
                      ? tr('Đang ghim…')
                      : isPinned
                        ? tr('Đã ghim vào Sơ đồ')
                        : label}
                  </span>
                </button>
              )
            })}
          </div>
        )
      })()}
      {!m.error && claimsList.length > 0 && (
        <section
          className="agent-claim-drawer"
          aria-label={tr('Ngăn kiểm chứng nhận định')}
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr)',
            gap: 6,
            marginTop: 8,
            padding: '8px 10px',
            border: '1px solid var(--color-border)',
            borderRadius: 8,
            fontSize: 12,
            width: '100%',
            minWidth: 0,
            maxWidth: '100%',
            boxSizing: 'border-box',
            overflowX: 'hidden'
          }}
        >
          <div className="agent-claim-drawer-head" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, minWidth: 0, maxWidth: '100%' }}>
            <strong style={{ minWidth: 0, overflowWrap: 'break-word' }}>{tr('Kiểm từng nhận định')} ({claimsList.length})</strong>
            <button type="button" className="link" style={{ flexShrink: 0, whiteSpace: 'nowrap' }} onClick={() => setClaimsOpen(false)}>
              {tr('Thu gọn')}
            </button>
          </div>
          <ul style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6, margin: 0, padding: 0, listStyle: 'none', minWidth: 0, maxWidth: '100%' }}>
            {claimsList.map((claim, claimIndex) => {
              const marking = claimMarkings[claim.claimId]
              const effectiveRole: ClaimRole =
                marking === 'supporting' || marking === 'contradicting' || marking === 'unknown'
                  ? marking
                  : claim.claimRole
              const effectiveSupported = marking === 'incorrect' || marking === 'missing'
                ? false
                : claim.claimSupported && effectiveRole === 'supporting'
              return (
                <li
                  key={claim.claimId}
                  data-claim-id={claim.claimId}
                  className="agent-claim-item"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(0, 1fr)',
                    gap: 4,
                    padding: '6px 8px',
                    border: '1px solid var(--color-border)',
                    borderRadius: 6,
                    minWidth: 0,
                    maxWidth: '100%',
                    boxSizing: 'border-box',
                    overflow: 'hidden'
                  }}
                >
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 6px', alignItems: 'center', minWidth: 0, maxWidth: '100%' }}>
                    <span className="mono" style={{ fontSize: 10.5, opacity: 0.75 }}>#{claimIndex + 1}</span>
                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        padding: '1px 6px',
                        borderRadius: 999,
                        border: '1px solid var(--color-border)'
                      }}
                    >
                      {claim.anchorValid ? tr('Vị trí hợp lệ') : tr('Vị trí chưa xác minh')}
                    </span>
                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        padding: '1px 6px',
                        borderRadius: 999,
                        border: '1px solid var(--color-border)'
                      }}
                    >
                      {claimRoleLabel(effectiveRole)}
                    </span>
                    {(!effectiveSupported || claim.questionOpen) && (
                      <span style={{ fontSize: 10.5, color: 'var(--amber)', overflowWrap: 'break-word' }}>
                        {tr('Chưa đủ chứng cứ · Câu hỏi mở')}
                      </span>
                    )}
                    {marking === 'incorrect' && (
                      <span style={{ fontSize: 10.5, color: 'var(--color-error-red)' }}>{tr('Đã đánh dấu sai')}</span>
                    )}
                    {marking === 'missing' && (
                      <span style={{ fontSize: 10.5, color: 'var(--amber)' }}>{tr('Đã đánh dấu thiếu')}</span>
                    )}
                  </div>
                  <div className="agent-claim-text" style={{ lineHeight: 1.5, minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                    {renderCleanClaimText(claim.text)}
                  </div>
                  {claim.reason && (
                    <div className="muted" style={{ fontSize: 11, minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                      {claim.reason}
                    </div>
                  )}
                  {claim.citations.length > 0 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, minWidth: 0, maxWidth: '100%' }}>
                      {claim.citations.map((cit) => (
                        <button
                          key={`${claim.claimId}:${cit.raw}:${cit.file}:${cit.start}:${cit.end}`}
                          type="button"
                          className={cit.anchorValid ? 'cite' : 'cite bad'}
                          style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                          disabled={!cit.anchorValid}
                          onClick={() => onCitationOpen(m.citations, cit.file, cit.start, cit.end)}
                        >
                          {escapeDisplayIdentifier(`${cit.file}:${cit.start}${cit.end > cit.start ? `–${cit.end}` : ''}`)}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="agent-claim-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px', alignItems: 'center', minWidth: 0, maxWidth: '100%' }}>
                    <button
                      type="button"
                      className="link"
                      onClick={() => handleMark(claim.claimId, 'incorrect')}
                    >
                      {tr('Đánh dấu sai')}
                    </button>
                    <button
                      type="button"
                      className="link"
                      onClick={() => handleMark(claim.claimId, 'missing')}
                    >
                      {tr('Đánh dấu thiếu')}
                    </button>
                    <button
                      type="button"
                      className="link"
                      onClick={() => {
                        if (!onCreateInvestigationQuestion) return
                        void (async () => {
                          try {
                            const created = await onCreateInvestigationQuestion({
                              projectId,
                              messageId: m.id,
                              claimId: claim.claimId,
                              claimText: claim.text,
                              citations: claim.citations,
                              role: effectiveRole
                            })
                            if (created === true) {
                              setSentQuestionClaims((cur) => ({ ...cur, [claim.claimId]: true }))
                            }
                          } catch {
                            // Giữ nguyên nút khi lưu câu hỏi điều tra thất bại.
                          }
                        })()
                      }}
                    >
                      {sentQuestionClaims[claim.claimId] ? tr('Đã tạo câu hỏi điều tra') : tr('Tạo câu hỏi điều tra')}
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      )}
      {!m.error && (
        <div className="foot muted">
          {m.citations.length === 0 ? (
            <span>{vi.chat.noCitations}</span>
          ) : (
            <span>{vi.chat.verified(m.citations.filter((c) => c.valid).length, m.citations.length)}</span>
          )}
          {hasClaimsToInspect && (
            <button type="button" className="link" onClick={() => setClaimsOpen((cur) => !cur)}>
              {claimsOpen ? tr('Ẩn kiểm chứng') : tr('Kiểm từng nhận định')}
            </button>
          )}
          {m.citations.some((c) => c.valid) && (
            <button type="button" className="link" onClick={() => onHighlight(m.citations)}>
              {vi.chat.highlight}
            </button>
          )}
          {m.tools.length > 0 && (
            <button type="button" className="link" onClick={() => onToggleTools(m.id)}>
              {vi.chat.tools(m.tools.length)}
            </button>
          )}
          {question && (
            <AnswerRating projectId={projectId} question={question} answer={m.content} citations={m.citations} />
          )}
        </div>
      )}
      {openTools === m.id && (
        <ul className="tool-list mono">
          {keyedTools(m.id, m.tools).map((item) => (
            <li key={item.key}>{item.name}</li>
          ))}
        </ul>
      )}
    </div>
  )
})

/** Danh sách tin nhắn của Trợ lý AI: phân cửa sổ danh sách dài, đồng hồ animation chung, trích dẫn và dòng hoạt động công khai. */
export function AgentMessageList({
  projectId,
  projectName,
  sessionId,
  cfg,
  dormant,
  bootstrapping = false,
  configured,
  modeLocked,
  msgs,
  busy,
  draft,
  tool,
  openTools,
  activity,
  listRef,
  onScrollFollow,
  onPickStarter,
  onOpenConnect,
  onOpenCode,
  onHighlight,
  onToggleTools,
  onPinDiagram,
  onCreateInvestigationQuestion,
  onMarkClaimStatus,
  mode,
  activeFormRequest,
  formSubmitting,
  formError,
  onSubmitForm,
  onCancelForm,
  onSkipForm
}: AgentMessageListProps) {
  const [pinningKey, setPinningKey] = useState<string | null>(null)
  const [pinnedKeys, setPinnedKeys] = useState<Set<string>>(() => new Set())
  const [citationWarning, setCitationWarning] = useState<Message | null>(null)
  const [windowCount, setWindowCount] = useState(CHAT_WINDOW_SIZE)
  const [activityDetail, setActivityDetail] = useState<'compact' | 'detailed'>('compact')
  const [toolFilter, setToolFilter] = useState('')
  const citationClickReq = useRef(0)
  const activeContextRef = useRef(`${projectId}\0${sessionId ?? ''}`)
  activeContextRef.current = `${projectId}\0${sessionId ?? ''}`

  useEffect(() => {
    void projectId
    void sessionId
    citationClickReq.current += 1
    setPinnedKeys(new Set())
    setCitationWarning(null)
    setWindowCount(CHAT_WINDOW_SIZE)
    return () => {
      sharedPreviewMedia.revokeBySession(sessionId)
    }
  }, [projectId, sessionId])

  const handleCitationOpen = async (citations: Citation[], file: string, start: number, end: number) => {
    const verifyFn = typeof window !== 'undefined' ? window.nexgraph?.agent?.verifyCitationClick : undefined
    if (!projectId || typeof verifyFn !== 'function') {
      setCitationWarning(null)
      onOpenCode(file, start, end)
      return
    }
    const reqId = ++citationClickReq.current
    const expectedContext = activeContextRef.current
    const matched = citations.find((c) => c.valid && c.file === file && c.start === start && c.end === end)
    try {
      const res = await verifyFn(projectId, {
        file,
        start,
        end,
        snippet_hash: matched?.snippet_hash ?? null
      })
      if (reqId !== citationClickReq.current || activeContextRef.current !== expectedContext) return
      if (!res.ok) {
        setCitationWarning(res.message)
        return
      }
      setCitationWarning(null)
      onOpenCode(file, start, end)
    } catch (err) {
      if (reqId !== citationClickReq.current || activeContextRef.current !== expectedContext) return
      setCitationWarning(errorMsg(err))
    }
  }

  const handlePinDiagram = async (key: string, req: PinDiagramRequest) => {
    if (!onPinDiagram || pinningKey === key) return
    setPinningKey(key)
    try {
      const ok = await onPinDiagram(req)
      if (ok !== false) {
        setPinnedKeys((cur) => new Set(cur).add(key))
      }
    } catch {
      // Không đánh dấu đã ghim nếu ghim thất bại
    } finally {
      setPinningKey((cur) => (cur === key ? null : cur))
    }
  }

  const hiddenEarlierCount = Math.max(0, msgs.length - windowCount)
  const visibleMsgs = useMemo(
    () => (hiddenEarlierCount > 0 ? msgs.slice(hiddenEarlierCount) : msgs),
    [msgs, hiddenEarlierCount]
  )
  const spinDelay = useMemo(() => (busy ? sharedAnimationDelayMs(750) : '0ms'), [busy])
  const shimmerDelay = useMemo(() => (busy ? sharedAnimationDelayMs(1200) : '0ms'), [busy])
  const needle = toolFilter.trim().toLowerCase()
  const latestTurn = activity?.turns.at(-1)
  const filteredCalls = latestTurn
    ? latestTurn.calls.filter((call) => !needle || call.toolName.toLowerCase().includes(needle))
    : []

  return (
    <div
      className="msgs"
      ref={listRef}
      style={{ contain: 'layout style' }}
      onScroll={(event) => {
        const el = event.currentTarget
        onScrollFollow(el.scrollHeight - el.clientHeight - el.scrollTop < 36)
        if (el.scrollTop < 48 && hiddenEarlierCount > 0) {
          setWindowCount((cur) => cur + CHAT_WINDOW_SIZE)
        }
      }}
    >
      {(cfg || dormant || bootstrapping) && msgs.length === 0 && !busy && (
        <div className="agent-welcome">
          {configured || dormant || (bootstrapping && !cfg) ? (
            <>
              <span className="agent-folder-chip" title={projectName}>
                <Icon name="folder" size={13} />
                {projectName}
              </span>
              <h3>{vi.chat.startTitle}</h3>
              <div className="agent-starters">
                {vi.chat.starters.map((suggestion) => (
                  <button key={suggestion} type="button" disabled={modeLocked} onClick={() => onPickStarter(suggestion)}>
                    <Icon name="spark" size={14} />
                    {suggestion}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <>
              <span className="agent-welcome-icon">
                <Icon name="spark" size={22} />
              </span>
              <h3>{vi.chat.setupTitle}</h3>
              <p className="muted">{vi.chat.setupDescription}</p>
              <button type="button" className="primary" onClick={onOpenConnect}>
                {tr('Kết nối AI')}
              </button>
            </>
          )}
        </div>
      )}
      {hiddenEarlierCount > 0 && (
        <div className="agent-msgs-window-bar">
          <button
            type="button"
            className="agent-msgs-load-older"
            onClick={() => setWindowCount((cur) => cur + CHAT_WINDOW_SIZE)}
          >
            {tr('Hiển thị thêm {count} tin nhắn cũ hơn', { count: Math.min(CHAT_WINDOW_SIZE, hiddenEarlierCount) })}
          </button>
        </div>
      )}
      {visibleMsgs.map((m, idx) => {
        const absoluteIdx = hiddenEarlierCount + idx
        return (
          <MessageRow
            key={`${m.role}-${m.id}`}
            m={m}
            question={m.role === 'assistant' ? questionBefore(msgs, absoluteIdx) : ''}
            projectId={projectId}
            openTools={openTools}
            pinningKey={pinningKey}
            pinnedKeys={pinnedKeys}
            onOpenConnect={onOpenConnect}
            onCitationOpen={(citations, file, start, end) => { void handleCitationOpen(citations, file, start, end) }}
            onPinDiagram={onPinDiagram ? (key, req) => { void handlePinDiagram(key, req) } : undefined}
            onHighlight={onHighlight}
            onToggleTools={onToggleTools}
            onCreateInvestigationQuestion={onCreateInvestigationQuestion}
            onMarkClaimStatus={onMarkClaimStatus}
          />
        )
      })}
      {activity && activity.turns.length > 0 && latestTurn && latestTurn.calls.length > 0 && (
        <section className="agent-activity-strip" aria-label={tr('Hoạt động lượt gần nhất')}>
          <div className="agent-activity-head">
            <span>
              {tr('{total} lượt gọi ({done} xong, {interrupted} gián đoạn)', {
                total: activity.stats.toolCalls,
                done: activity.stats.complete,
                interrupted: activity.stats.interrupted
              })}
            </span>
            <div className="agent-activity-controls">
              <input
                type="search"
                aria-label={tr('Lọc tool')}
                placeholder={tr('Lọc tool…')}
                value={toolFilter}
                onChange={(e) => setToolFilter(e.target.value)}
              />
              <button
                type="button"
                className="link"
                onClick={() => setActivityDetail((cur) => (cur === 'compact' ? 'detailed' : 'compact'))}
              >
                {activityDetail === 'compact' ? tr('Chi tiết') : tr('Gọn')}
              </button>
            </div>
          </div>
          {activityDetail === 'detailed' && (
            <ul className="agent-activity-calls">
              {filteredCalls.map((call) => (
                <li key={call.callId} className="agent-activity-call" data-status={call.status}>
                  <strong className="mono">{call.toolName}</strong>
                  <span className="muted">{statusBadge(call.status)}</span>
                  {call.durationMs !== undefined && <small className="muted">{(call.durationMs / 1000).toFixed(1)}s</small>}
                  {call.groupedAtTurnLevel && <small className="muted">{tr('Nhóm theo lượt')}</small>}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {citationWarning && (
        <div role="alert" className="ai error agent-citation-warning">
          <span className="error-text">{msgText(citationWarning)}</span>
        </div>
      )}
      {activeFormRequest && onSubmitForm && onCancelForm && (
        <QuestionFormCard
          request={activeFormRequest}
          mode={mode ?? undefined}
          submitting={formSubmitting}
          error={formError}
          onSubmit={onSubmitForm}
          onCancel={onCancelForm}
          onSkip={onSkipForm}
        />
      )}
      {busy && draft && (
        <div className="ai">
          <CitationText text={draft} citations={NO_CITATIONS} onOpen={onOpenCode} />
        </div>
      )}
      {busy && (
        <div className="ai agent-thinking muted" role="status">
          <span className="agent-spinner" aria-hidden="true" style={{ animationDelay: spinDelay }} />
          <span>{tool ? vi.chat.usingTool(tool) : vi.chat.thinking}</span>
          <span className="agent-shimmer" aria-hidden="true" style={{ animationDelay: shimmerDelay }} />
        </div>
      )}
    </div>
  )
}
