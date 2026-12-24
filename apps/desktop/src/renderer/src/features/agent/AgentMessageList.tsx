import { useEffect, useRef, useState, type RefObject } from 'react'
import type { AiSettings, Citation } from '@nexgraph/contracts/graph-types'
import { escapeDisplayIdentifier } from '@nexgraph/contracts/text-sanitize'
import type { PinDiagramRequest } from '@nexgraph/contracts/graph-pages'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import { CitationText } from '../chat/CitationText'
import { AnswerRating } from './AnswerRating'
import { extractMermaidDiagrams, fileReference, NO_CITATIONS, questionBefore, type AgentMsg } from './agentPanelModel'

export interface AgentMessageListProps {
  projectId: string
  projectName: string
  sessionId?: string | null
  cfg: AiSettings | null
  dormant: boolean
  bootstrapping?: boolean
  configured: boolean
  modeLocked: boolean
  msgs: AgentMsg[]
  busy: boolean
  draft: string
  tool: string | null
  openTools: number | string | null
  listRef: RefObject<HTMLDivElement | null>
  onScrollFollow: (follow: boolean) => void
  onPickStarter: (suggestion: string) => void
  onOpenConnect: () => void
  onOpenCode: (file: string, line: number, lineEnd?: number) => void
  onHighlight: (citations: Citation[]) => void
  onToggleTools: (id: number | string) => void
  onPinDiagram?: (req: PinDiagramRequest) => Promise<boolean> | boolean
}

function keyedTools(messageId: number | string, tools: string[]): { key: string; name: string }[] {
  const counts = new Map<string, number>()
  return tools.map((name) => {
    const seq = (counts.get(name) ?? 0) + 1
    counts.set(name, seq)
    return { key: `${messageId}-${name}-${seq}`, name }
  })
}

/** Danh sách tin nhắn của Trợ lý AI: trạng thái chào mừng, câu hỏi/trả lời, trích dẫn, công cụ và luồng chữ đang chảy. */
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
  listRef,
  onScrollFollow,
  onPickStarter,
  onOpenConnect,
  onOpenCode,
  onHighlight,
  onToggleTools,
  onPinDiagram
}: AgentMessageListProps) {
  const [pinningKey, setPinningKey] = useState<string | null>(null)
  const [pinnedKeys, setPinnedKeys] = useState<Set<string>>(() => new Set())
  const [citationWarning, setCitationWarning] = useState<Message | null>(null)
  const citationClickReq = useRef(0)
  const activeContextRef = useRef(`${projectId}\0${sessionId ?? ''}`)
  activeContextRef.current = `${projectId}\0${sessionId ?? ''}`

  useEffect(() => {
    void projectId
    void sessionId
    citationClickReq.current += 1
    setPinnedKeys(new Set())
    setCitationWarning(null)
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
  return (
    <div
      className="msgs"
      ref={listRef}
      onScroll={(event) => {
        const el = event.currentTarget
        onScrollFollow(el.scrollHeight - el.clientHeight - el.scrollTop < 36)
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
      {msgs.map((m, i) => m.role === 'user' ? (
        <div key={`user-${m.id}`} className="me">
          {m.content}
          {m.context && (
            <span className="agent-sent-file mono" title={escapeDisplayIdentifier(fileReference(m.context))}>
              {escapeDisplayIdentifier(fileReference(m.context))}
            </span>
          )}
        </div>
      ) : (
        <div key={`assistant-${m.id}`} className={m.error ? 'ai error' : 'ai'} role={m.error ? 'alert' : undefined}>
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
              onOpen={(file, start, end) => { void handleCitationOpen(m.citations, file, start, end) }}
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
                      onClick={() => { void handlePinDiagram(key, { title: diagram.title, mermaid: diagram.mermaid }) }}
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
          {!m.error && (
            <div className="foot muted">
              {m.citations.length === 0 ? (
                <span>{vi.chat.noCitations}</span>
              ) : (
                <span>{vi.chat.verified(m.citations.filter((c) => c.valid).length, m.citations.length)}</span>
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
              {questionBefore(msgs, i) && (
                <AnswerRating projectId={projectId} question={questionBefore(msgs, i)} answer={m.content} citations={m.citations} />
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
      ))}
      {citationWarning && (
        <div role="alert" className="ai error agent-citation-warning">
          <span className="error-text">{msgText(citationWarning)}</span>
        </div>
      )}
      {busy && draft && (
        <div className="ai">
          <CitationText text={draft} citations={NO_CITATIONS} onOpen={onOpenCode} />
        </div>
      )}
      {busy && (
        <div className="ai agent-thinking muted" role="status">
          <span className="agent-spinner" aria-hidden="true" />
          {tool ? vi.chat.usingTool(tool) : vi.chat.thinking}
        </div>
      )}
    </div>
  )
}
