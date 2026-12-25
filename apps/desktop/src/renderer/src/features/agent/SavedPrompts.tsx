import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../../shared/ui/icons'
import { errorMsg } from '../../shared/lib/errorText'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import {
  MAX_NAME,
  READONLY_PLAYBOOKS,
  buildPlaybookPreview,
  deletePrompt,
  inspectPromptSafety,
  savePrompt,
  suggestName,
  useSavedPrompts,
  type PlaybookKind,
  type PlaybookPreviewResult,
  type PlaybookSymbolCandidate
} from './savedPromptsStore'
import { tr } from '../../i18n/strings'

function playbookSearchErrorMessage(err: unknown): Message {
  const rendered = msgText(errorMsg(err)).trim()
  if (!rendered || /(?:[A-Za-z]:\\|\/Users\/|\/home\/|\/tmp\/)/i.test(rendered)) {
    return msg('Không tìm được @symbol từ đồ thị.')
  }
  return msg('Không tìm được @symbol từ đồ thị ({detail}).', { detail: rendered })
}

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Nội dung ô soạn đang gõ: lưu thành tin mới. */
  composerText: string
  onInsert: (text: string) => void
  /** Tuỳ chọn cho G018 J08: thẻ Playbook chỉ đọc có kiểu & phân giải @symbol ngoại tuyến. */
  initialTab?: 'saved' | 'playbooks'
  selectedSymbol?: PlaybookSymbolCandidate | null
  symbolCandidates?: readonly PlaybookSymbolCandidate[]
  onSearchSymbols?: (query: string) => Promise<PlaybookSymbolCandidate[]>
  providerConfigured?: boolean
  onPreviewPlaybook?: (preview: PlaybookPreviewResult) => void
}

/** Nút và hộp "Tin nhắn đã lưu" & Playbook chỉ đọc của ô soạn. Hộp bật lên neo theo `.agent-composer`. */
export function SavedPrompts({
  open,
  onOpenChange,
  composerText,
  onInsert,
  initialTab = 'saved',
  selectedSymbol = null,
  symbolCandidates = [],
  onSearchSymbols,
  providerConfigured = true,
  onPreviewPlaybook
}: Props) {
  const prompts = useSavedPrompts()
  const [name, setName] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [tab, setTab] = useState<'saved' | 'playbooks'>(initialTab)
  const [selectedKind, setSelectedKind] = useState<PlaybookKind>('architecture')
  const [symbolQuery, setSymbolQuery] = useState('')
  const [remoteCandidates, setRemoteCandidates] = useState<PlaybookSymbolCandidate[]>([])
  const [preview, setPreview] = useState<PlaybookPreviewResult | null>(null)
  const [playbookWarnings, setPlaybookWarnings] = useState<string[]>([])
  const [playbookSearchError, setPlaybookSearchError] = useState<Message | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const searchSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const composerSafety = useMemo(() => inspectPromptSafety(composerText), [composerText])

  const mergedCandidates = useMemo(() => {
    const byId = new Map<string, PlaybookSymbolCandidate>()
    for (const cand of symbolCandidates) byId.set(cand.id, cand)
    for (const cand of remoteCandidates) {
      if (!byId.has(cand.id)) byId.set(cand.id, cand)
    }
    return [...byId.values()]
  }, [remoteCandidates, symbolCandidates])

  // Mỗi lần mở: tên quay về gợi ý theo nội dung hiện tại, xóa lỗi cũ, đưa focus vào hộp.
  useEffect(() => {
    setName(null)
    setError('')
    setPlaybookWarnings([])
    setPlaybookSearchError(null)
    setTab(initialTab)
    if (open) root.current?.querySelector<HTMLElement>('.agent-saved-form input, .agent-saved-pick')?.focus()
  }, [open, initialTab])

  useEffect(() => {
    const trimmed = symbolQuery.trim().replace(/^@/, '')
    if (!open || tab !== 'playbooks' || !trimmed || !onSearchSymbols) {
      searchSeqRef.current += 1
      setRemoteCandidates([])
      setPlaybookSearchError(null)
      return
    }
    const seq = ++searchSeqRef.current
    let active = true
    setPlaybookSearchError(null)
    void onSearchSymbols(trimmed)
      .then((hits) => {
        if (!active || searchSeqRef.current !== seq) return
        setRemoteCandidates(hits)
        setPlaybookSearchError(null)
      })
      .catch((err: unknown) => {
        if (!active || searchSeqRef.current !== seq) return
        setRemoteCandidates([])
        setPlaybookSearchError(playbookSearchErrorMessage(err))
      })
    return () => {
      active = false
    }
  }, [open, tab, symbolQuery, onSearchSymbols])

  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) onOpenChange(false) }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      onOpenChange(false)
      root.current?.querySelector<HTMLElement>('.agent-saved-toggle')?.focus()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [open, onOpenChange])

  const submit = () => {
    const failure = savePrompt(name ?? suggestName(composerText), composerText)
    setError(failure ?? '')
    if (!failure) setName(null)
  }

  const resolveWithSearch = async (kind: PlaybookKind): Promise<{ preview: PlaybookPreviewResult; searchFailed: boolean }> => {
    let next = buildPlaybookPreview(kind, {
      selectedSymbol,
      candidates: mergedCandidates,
      symbolQuery,
      customInput: composerText
    })
    const trimmed = symbolQuery.trim().replace(/^@/, '')
    let searchFailed = false
    if (next.unresolvedTokens.length > 0 && trimmed && onSearchSymbols) {
      const seq = ++searchSeqRef.current
      if (mountedRef.current) setPlaybookSearchError(null)
      try {
        const fetched = await onSearchSymbols(trimmed)
        if (mountedRef.current && searchSeqRef.current === seq) {
          setRemoteCandidates(fetched)
          setPlaybookSearchError(null)
          const byId = new Map<string, PlaybookSymbolCandidate>()
          for (const cand of symbolCandidates) byId.set(cand.id, cand)
          for (const cand of fetched) {
            if (!byId.has(cand.id)) byId.set(cand.id, cand)
          }
          next = buildPlaybookPreview(kind, {
            selectedSymbol,
            candidates: [...byId.values()],
            symbolQuery,
            customInput: composerText
          })
        }
      } catch (err: unknown) {
        if (mountedRef.current && searchSeqRef.current === seq) {
          searchFailed = true
          setRemoteCandidates([])
          setPlaybookSearchError(playbookSearchErrorMessage(err))
        }
      }
    }
    return { preview: next, searchFailed }
  }

  const runPreview = async (kind: PlaybookKind) => {
    const { preview: next, searchFailed } = await resolveWithSearch(kind)
    setSelectedKind(kind)
    setPreview(next)
    setPlaybookWarnings(next.warnings)
    if (!searchFailed && !next.blocked) {
      onPreviewPlaybook?.(next)
    }
  }

  const insertPlaybook = async (kind: PlaybookKind) => {
    const { preview: next, searchFailed } = await resolveWithSearch(kind)
    if (searchFailed) {
      setPreview(next)
      setPlaybookWarnings(next.warnings)
      return
    }
    if (next.blocked) {
      setPreview(next)
      setPlaybookWarnings(next.warnings)
      return
    }
    if (next.unresolvedTokens.length > 0) {
      setPreview(next)
      setPlaybookWarnings(['Phải phân giải @symbol từ vùng chọn hoặc đồ thị trước khi gửi.'])
      return
    }
    setPlaybookWarnings([])
    onInsert(next.promptText)
    onOpenChange(false)
  }

  return (
    <div className="agent-saved-wrap" ref={root}>
      <button
        type="button"
        className="agent-round agent-saved-toggle"
        aria-label={tr('Tin nhắn đã lưu')}
        title={tr('Tin nhắn đã lưu')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => onOpenChange(!open)}
      >
        <Icon name="bookmark" size={15} />
      </button>
      {open && (
        <div className="agent-saved" role="dialog" aria-label={tr('Tin nhắn đã lưu')}>
          <div role="tablist" aria-label={tr('Tin nhắn và Playbook')} style={{ display: 'flex', gap: 4 }}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'saved'}
              className="agent-icon-button"
              style={{ width: 'auto', padding: '3px 8px', fontSize: 12 }}
              onClick={() => setTab('saved')}
            >
              {tr('Tin đã lưu')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'playbooks'}
              className="agent-icon-button"
              style={{ width: 'auto', padding: '3px 8px', fontSize: 12 }}
              onClick={() => setTab('playbooks')}
            >
              {tr('Playbook chỉ đọc')} ({READONLY_PLAYBOOKS.length})
            </button>
          </div>

          {!composerSafety.safe && (
            <p role="alert" className="agent-saved-error">
              {composerSafety.reasons.map((reason) => tr(reason)).join(' ')}
            </p>
          )}

          {tab === 'saved' ? (
            <>
              {composerText.trim() ? (
                <form className="agent-saved-form" onSubmit={(event) => { event.preventDefault(); submit() }}>
                  <input
                    value={name ?? suggestName(composerText)}
                    maxLength={MAX_NAME}
                    aria-label={tr('Tên tin nhắn')}
                    placeholder={tr('Tên tin nhắn')}
                    onChange={(event) => setName(event.target.value)}
                  />
                  <button type="submit">{tr('Lưu ô soạn')}</button>
                </form>
              ) : (
                <p className="agent-saved-hint">{tr('Soạn tin trong ô chat rồi mở lại đây để lưu.')}</p>
              )}
              {error && <p role="alert" className="agent-saved-error">{tr(error)}</p>}
              {prompts.length === 0 ? (
                <div className="agent-completion-empty">{tr('Chưa có tin nhắn đã lưu.')}</div>
              ) : (
                <ul className="agent-saved-list">
                  {prompts.map((prompt) => (
                    <li key={prompt.id} className="agent-saved-row">
                      <button
                        type="button"
                        className="agent-saved-pick"
                        title={prompt.text}
                        onClick={() => { onInsert(prompt.text); onOpenChange(false) }}
                      >
                        <b>{prompt.name}</b>
                        <span>{prompt.text.replace(/\s+/g, ' ').trim()}</span>
                      </button>
                      <button
                        type="button"
                        className="agent-icon-button"
                        aria-label={tr('Xóa tin đã lưu {name}', { name: prompt.name })}
                        title={tr('Xóa')}
                        onClick={() => deletePrompt(prompt.id)}
                      >
                        <Icon name="trash" size={13} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <div style={{ display: 'grid', gap: 6 }}>
              {!providerConfigured && (
                <p className="agent-saved-hint">
                  {tr('Chưa cấu hình AI provider — vẫn đọc được checklist và mở nguồn bằng tay (0 gọi model).')}
                </p>
              )}
              <div className="agent-saved-form">
                <input
                  value={symbolQuery}
                  aria-label={tr('Phân giải @symbol')}
                  placeholder={selectedSymbol ? `@symbol: ${selectedSymbol.label}` : tr('Nhập tên @symbol từ đồ thị…')}
                  onChange={(event) => {
                    setSymbolQuery(event.target.value)
                    setPlaybookSearchError(null)
                  }}
                />
              </div>
              {playbookSearchError && (
                <p role="alert" className="agent-saved-error">
                  {msgText(playbookSearchError)}
                </p>
              )}
              {playbookWarnings.length > 0 && (
                <p role="alert" className="agent-saved-error">
                  {playbookWarnings.map((warning) => tr(warning)).join(' ')}
                </p>
              )}
              <ul className="agent-saved-list" aria-label={tr('Danh sách playbook chỉ đọc')}>
                {READONLY_PLAYBOOKS.map((pb) => (
                  <li
                    key={pb.id}
                    className="agent-saved-row"
                    style={{
                      display: 'grid',
                      gap: 4,
                      padding: 6,
                      border: selectedKind === pb.id ? '1px solid var(--blue)' : '1px solid var(--color-border)',
                      borderRadius: 7
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <strong>{tr(pb.title)}</strong>
                      <span className="mono" style={{ fontSize: 10 }}>{tr('Chỉ đọc · Hỏi')}</span>
                    </div>
                    <p className="agent-saved-hint" style={{ padding: 0 }}>{tr(pb.summary)}</p>
                    <div style={{ fontSize: 11 }}>
                      <div>
                        <strong>{tr('Đầu vào')}:</strong>{' '}
                        {pb.inputs.map((inp) => tr(inp.label)).join('; ')}
                      </div>
                      <div>
                        <strong>{tr('Bước đọc')}:</strong>{' '}
                        {pb.readingSteps.map((st) => `${st.order}. ${st.tool}`).join(' → ')}
                      </div>
                      <div>
                        <strong>{tr('Đích bằng chứng')}:</strong>{' '}
                        <code>{pb.expectedTargets.join(', ')}</code>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="agent-icon-button"
                        style={{ width: 'auto', padding: '2px 8px', fontSize: 11 }}
                        onClick={() => { void runPreview(pb.id) }}
                      >
                        {tr('Xem trước')}
                      </button>
                      <button
                        type="button"
                        className="agent-icon-button"
                        style={{ width: 'auto', padding: '2px 8px', fontSize: 11 }}
                        onClick={() => { void insertPlaybook(pb.id) }}
                      >
                        {tr('Chèn mẫu')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
              {preview && (
                <section aria-label={tr('Xem trước @playbook.preview')} style={{ display: 'grid', gap: 4, padding: 6, border: '1px dashed var(--color-border)', borderRadius: 7, fontSize: 11 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                    <strong>@playbook.preview · {tr(preview.title)}</strong>
                    <span className="mono">{tr('0 gọi model · Không tự sang Sửa')}</span>
                  </div>
                  <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 11 }}>{preview.checklistMarkdown}</pre>
                  <div>
                    <strong>{tr('Nội dung dự kiến')}:</strong>{' '}
                    <span>{preview.promptText}</span>
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
