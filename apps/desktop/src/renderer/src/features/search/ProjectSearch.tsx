import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { TextSearchQuery, TextSearchResult } from '@nexgraph/contracts/api'
import type { AstSearchResult } from '@nexgraph/contracts/graph-types'
import { eventToStroke, useCommand } from '../../shared/lib/commands'
import { registerActiveLocalShortcuts, type LocalShortcutMeta } from '../../shared/lib/viewShortcuts'
import { useDebounced } from '../../shared/lib/useDebounced'
import { tr } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { Icon } from '../../shared/ui/icons'
import { confirmAction } from '../../shared/ui/ConfirmDialog'
import './project-search.css'

interface Props {
  projectId: string
  onOpen: (file: string, line: number) => void
  /** Tệp đang sửa dở trong editor: không thay để tránh ghi đè. */
  dirtyFiles: ReadonlySet<string>
  /** Tăng mỗi lần ⌘⇧F để đưa tiêu điểm về ô tìm. */
  focusRequest?: number
}


const PROJECT_SEARCH_LOCAL_SHORTCUTS: readonly LocalShortcutMeta[] = [
  { key: 'mod+alt+enter', title: 'Thay thế tất cả trong kết quả tìm', category: 'Tìm kiếm', scope: 'ProjectSearch' },
  { key: 'mod+alt+shift+t', title: 'Bật/tắt chế độ mẫu AST', category: 'Tìm kiếm', scope: 'ProjectSearch' }
]

/** Tìm và thay trong cả dự án kiểu project search của Wu: ô tìm có nút Aa / từ nguyên / regex, ô thay, lọc tệp, kết quả nhóm theo tệp. */
export function ProjectSearch({ projectId, onOpen, dirtyFiles, focusRequest }: Props) {
  const [query, setQuery] = useState<TextSearchQuery>({ query: '' })
  const [replacement, setReplacement] = useState('')
  const [showReplace, setShowReplace] = useState(false)
  const [showFilters, setShowFilters] = useState(false)
  const [result, setResult] = useState<TextSearchResult | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Message | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [runs, setRuns] = useState(0)
  const [astMode, setAstMode] = useState(false)
  const [astPattern, setAstPattern] = useState('')
  const [astResult, setAstResult] = useState<AstSearchResult | null>(null)
  const [astError, setAstError] = useState<Message | null>(null)
  const [astBusy, setAstBusy] = useState(false)
  const astSeq = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  const replaceInputRef = useRef<HTMLInputElement>(null)
  const [replaceFocusSeq, setReplaceFocusSeq] = useState(0)
  const debounced = useDebounced(query, 250)
  const api = window.nexgraph.fs

  useEffect(() => {
    void projectId
    astSeq.current += 1
    setResult(null)
    setError(null)
    setStatus(null)
    setCollapsed(new Set())
    setAstResult(null)
    setAstError(null)
    setAstBusy(false)
  }, [projectId])

  useEffect(() => { void focusRequest; input.current?.focus(); input.current?.select() }, [focusRequest])
  useEffect(() => {
    const onOpenReplace = () => {
      setAstMode(false)
      setShowReplace(true)
      setReplaceFocusSeq((n) => n + 1)
    }
    window.addEventListener('nexgraph:open-project-replace', onOpenReplace)
    return () => window.removeEventListener('nexgraph:open-project-replace', onOpenReplace)
  }, [])
  useEffect(() => {
    if (replaceFocusSeq === 0 || astMode || !showReplace) return
    replaceInputRef.current?.focus()
    replaceInputRef.current?.select()
  }, [replaceFocusSeq, astMode, showReplace])
  useEffect(() => registerActiveLocalShortcuts(PROJECT_SEARCH_LOCAL_SHORTCUTS), [])

  useEffect(() => {
    void runs
    if (astMode) { setBusy(false); return }
    if (!debounced.query || !api.searchText) { setResult(null); setError(null); setBusy(false); return }
    let live = true
    setBusy(true)
    api.searchText(projectId, debounced)
      .then((r) => { if (live) { setResult(r); setError(null) } })
      .catch((e: unknown) => { if (live) { setResult(null); setError(errorMsg(e)) } })
      .finally(() => { if (live) setBusy(false) })
    return () => { live = false }
  }, [projectId, debounced, runs, api, astMode])

  const total = useMemo(() => result?.files.reduce((n, f) => n + f.matches.length, 0) ?? 0, [result])
  const set = (patch: Partial<TextSearchQuery>) => { setStatus(null); setQuery((q) => ({ ...q, ...patch })) }
  const flip = (key: 'caseSensitive' | 'wholeWord' | 'regex') => set({ [key]: !query[key] })
  const refresh = () => setRuns((n) => n + 1)
  const clear = () => {
    setQuery({ query: '' })
    setReplacement('')
    setResult(null)
    setError(null)
    setStatus(null)
    setBusy(false)
    setCollapsed(new Set())
  }
  const runAstSearch = async () => {
    const pattern = astPattern.trim()
    const astSearch = window.nexgraph.graph?.astSearch
    if (!pattern || !astSearch) return
    const seq = ++astSeq.current
    setAstBusy(true)
    setAstError(null)
    try {
      const r = await astSearch(projectId, pattern, { limit: 200 })
      if (astSeq.current === seq) setAstResult(r)
    } catch (e) {
      if (astSeq.current === seq) { setAstResult(null); setAstError(errorMsg(e)) }
    } finally {
      if (astSeq.current === seq) setAstBusy(false)
    }
  }
  const clearAst = () => {
    astSeq.current += 1
    setAstPattern('')
    setAstResult(null)
    setAstError(null)
    setAstBusy(false)
  }
  const openAstMatch = (file: string, line: number) => {
    onOpen(file, line)
    window.nexgraph.graph?.locate(projectId, file, line)?.catch(() => {})
  }
  const collapseAll = () => {
    const files = result?.files.map((f) => f.file) ?? []
    setCollapsed(files.length > 0 && files.every((file) => collapsed.has(file)) ? new Set() : new Set(files))
  }
  const openInEditor = () => {
    const first = result?.files.find((f) => f.matches.length)
    if (first) onOpen(first.file, first.matches[0].line)
  }
  useCommand('search.toggle_case', () => flip('caseSensitive'))
  useCommand('search.toggle_whole_word', () => flip('wholeWord'))
  useCommand('search.toggle_regex', () => flip('regex'))
  useCommand('search.toggle_replace', () => setShowReplace((v) => !v))
  useCommand('search.toggle_filters', () => setShowFilters((v) => !v))
  useCommand('search.refresh', refresh, !!debounced.query)
  useCommand('search.clear', clear)
  useCommand('search.collapse_all', collapseAll, !!result?.files.length)
  useCommand('search.open_in_editor', openInEditor, !!result?.files.length)
  const toggle = (key: 'caseSensitive' | 'wholeWord' | 'regex', label: string, text: string) => (
    <button type="button" className="ps-toggle" aria-label={label} title={label} aria-pressed={!!query[key]} onClick={() => flip(key)}>{text}</button>
  )

  const replace = async (files: string[], count: number, held = 0) => {
    if (!api.replaceText || !files.length || !(await confirmAction({ message: tr('Thay {count} chỗ trong {files} tệp bằng “{text}”?', { count, files: files.length, text: replacement }), confirmLabel: tr('Thay tất cả'), danger: true }))) return
    try {
      const done = await api.replaceText(projectId, debounced, replacement, files)
      const skipped = done.skipped.length + held
      const skippedText = skipped ? tr('; bỏ qua {count} tệp đang sửa hoặc vừa đổi', { count: skipped }) : ''
      setStatus(msg('Đã thay {count} chỗ trong {files} tệp{skipped}.', { count: done.replacements, files: done.files, skipped: skippedText }))
      setRuns((n) => n + 1)
    } catch (e) {
      setError(errorMsg(e))
    }
  }
  const replaceAll = async () => {
    if (!result) return
    const cleanFiles = result.files.filter((f) => !dirtyFiles.has(f.file))
    const files = cleanFiles.map((f) => f.file)
    if (!files.length) {
      setStatus(msg('Tất cả tệp khớp đang có thay đổi chưa lưu — hãy lưu trước khi thay thế.'))
      return
    }
    const cleanCount = cleanFiles.reduce((n, f) => n + f.matches.length, 0)
    await replace(files, cleanCount, result.files.length - files.length)
  }
  const replaceInFile = async (file: string, count: number) => {
    if (!result || dirtyFiles.has(file)) return
    await replace([file], count)
  }
  const replaceSingleMatch = async (file: string, match: { line: number; column: number; length: number }) => {
    if (!result || dirtyFiles.has(file)) return
    if (!api.read || !api.write) {
      // Dự phòng khi môi trường không có fs.read/write (VD: mock chỉ cung cấp replaceText).
      const fileEntry = result.files.find((f) => f.file === file)
      await replaceInFile(file, fileEntry?.matches.length ?? 1)
      return
    }
    try {
      const disk = await api.read(projectId, file)
      if (disk.readOnly) {
        setError(msg('Tệp chỉ đọc nên không thể thay thế.'))
        return
      }
      const lines = disk.text.replace(/\r\n?/g, '\n').split('\n')
      const targetLine = lines[match.line - 1]
      if (targetLine === undefined) {
        setError(msg('Tệp đã thay đổi. Hãy làm mới tìm kiếm rồi thử lại.'))
        return
      }
      const startCol = match.column - 1
      const matchedSlice = targetLine.slice(startCol, startCol + match.length)
      let insertText = replacement
      if (debounced.regex) {
        const source = debounced.query
        const single = new RegExp(debounced.wholeWord ? `\\b(?:${source})\\b` : source, `${debounced.caseSensitive ? '' : 'i'}mu`)
        insertText = matchedSlice.replace(single, replacement)
      }
      lines[match.line - 1] = targetLine.slice(0, startCol) + insertText + targetLine.slice(startCol + match.length)
      await api.write(projectId, file, lines.join('\n'), { eol: disk.eol, bom: disk.bom, expectedVersion: disk.version })
      setStatus(msg('Đã thay 1 chỗ trong {file}.', { file }))
      setRuns((n) => n + 1)
    } catch (e) {
      setError(errorMsg(e))
    }
  }
  const allCollapsed = !!result?.files.length && result.files.every((f) => collapsed.has(f.file))
  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const stroke = eventToStroke(event.nativeEvent)
    if (!stroke) return
    if (stroke === 'mod+alt+enter') {
      if (!astMode && total > 0 && !busy) {
        event.preventDefault()
        event.stopPropagation()
        void replaceAll()
      }
      return
    }
    if (stroke === 'mod+alt+shift+t') {
      event.preventDefault()
      event.stopPropagation()
      setAstMode((v) => !v)
    }
  }
  const astSummary = msgText(astError) || (astBusy ? tr('Đang tìm…') : astResult ? (astResult.matches.length ? tr('{count} kết quả{more}', { count: astResult.matches.length, more: astResult.truncated ? ` — ${tr('còn nữa')}` : '' }) : tr('Không có kết quả')) : '')
  const summary = astMode ? astSummary : msgText(error) || msgText(status) || (busy ? tr('Đang tìm…') : result ? (total ? tr('{count} kết quả trong {files} tệp{truncated}', { count: total, files: result.files.length, truncated: result.truncated ? ` — ${tr('Đạt giới hạn')}` : '' }) : tr('Không có kết quả')) : '')

  return (
    <div className="project-search" onKeyDown={onPanelKeyDown}>
      <div className="ps-row">
        {!astMode && (
          <button type="button" className="ps-toggle ps-expand" aria-label={showReplace ? tr('Ẩn ô thay') : tr('Hiện ô thay')} aria-expanded={showReplace} onClick={() => setShowReplace((v) => !v)}>
            <Icon name="chevron" size={12} />
          </button>
        )}
        <div className="ps-field">
          {astMode ? (
            <input ref={input} type="text" aria-label={tr('Mẫu AST')} placeholder={tr('Mẫu AST…')} value={astPattern} onChange={(e) => { setAstPattern(e.target.value); setAstError(null) }} onKeyDown={(e) => { if (e.key === 'Enter') void runAstSearch() }} />
          ) : (
            <input ref={input} type="text" aria-label={tr('Tìm trong tệp')} placeholder={tr('Tìm trong tệp…')} value={query.query} onChange={(e) => set({ query: e.target.value })} />
          )}
        </div>
      </div>
      <div className={`ps-mode-bar${!astMode ? ' ps-indent' : ''}`}>
        {!astMode && toggle('caseSensitive', tr('Phân biệt hoa thường'), 'Aa')}
        {!astMode && toggle('wholeWord', tr('Khớp nguyên từ'), 'ab')}
        {!astMode && toggle('regex', tr('Biểu thức chính quy'), '.*')}
        <button type="button" className="ps-toggle" aria-label={tr('Mẫu AST')} title={tr('Mẫu AST')} aria-pressed={astMode} onClick={() => setAstMode((v) => !v)}>{tr('Mẫu AST')}</button>
        {astMode && (
          <button type="button" className="ps-toggle ps-ast-run" aria-label={tr('Tìm')} title={tr('Tìm')} disabled={!astPattern.trim() || astBusy} onClick={() => void runAstSearch()}>{tr('Tìm')}</button>
        )}
      </div>
      {!astMode && showReplace && (
        <div className="ps-row ps-indent">
          <div className="ps-field">
            <input ref={replaceInputRef} aria-label={tr('Thay bằng')} placeholder={tr('Thay bằng…')} value={replacement} onChange={(e) => setReplacement(e.target.value)} />
            <button type="button" className="ps-toggle" aria-label={tr('Thay tất cả')} title={tr('Thay tất cả')} disabled={!total || busy} onClick={() => void replaceAll()}>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 7h12m-3-3 3 3-3 3M20 17H8m3-3-3 3 3 3" />
              </svg>
            </button>
          </div>
        </div>
      )}
      {!astMode && showFilters && (
        <div className="ps-filters ps-indent">
          <input aria-label={tr('Chỉ trong tệp')} placeholder={tr('Chỉ trong: src/**, *.ts')} value={query.include ?? ''} onChange={(e) => set({ include: e.target.value })} />
          <input aria-label={tr('Bỏ qua tệp')} placeholder={tr('Bỏ qua: **/*.test.ts')} value={query.exclude ?? ''} onChange={(e) => set({ exclude: e.target.value })} />
        </div>
      )}
      <div className="ps-summary">
        <span className="muted ps-summary-text" role="status">
          {(astMode ? astBusy : busy) && <span className="canvas-spinner ps-spinner" aria-hidden="true" />}
          {summary}
        </span>
        <div className="ps-summary-actions">
          <button type="button" className="ps-toggle" aria-label={tr('Làm mới')} title={tr('Làm mới')} disabled={astMode ? !astPattern.trim() || astBusy : !debounced.query} onClick={astMode ? () => void runAstSearch() : refresh}><Icon name="refresh" size={12} /></button>
          <button type="button" className="ps-toggle" aria-label={tr('Xóa tìm kiếm')} title={tr('Xóa tìm kiếm')} onClick={astMode ? clearAst : clear}><Icon name="close" size={12} /></button>
          <button type="button" className="ps-toggle" aria-label={allCollapsed ? tr('Mở rộng tất cả') : tr('Thu gọn tất cả')} title={allCollapsed ? tr('Mở rộng tất cả') : tr('Thu gọn tất cả')} aria-pressed={allCollapsed} disabled={astMode || !result?.files.length} onClick={collapseAll}><Icon name="chevron" size={12} /></button>
          <button type="button" className="ps-toggle" aria-label={tr('Mở trong editor')} title={tr('Mở trong editor')} disabled={astMode || !result?.files.length} onClick={openInEditor}><Icon name="export" size={12} /></button>
          {!astMode && (
            <button type="button" className="ps-toggle" aria-label={tr('Lọc tệp')} title={tr('Lọc tệp')} aria-pressed={showFilters} onClick={() => setShowFilters((v) => !v)}><Icon name="more" size={12} /></button>
          )}
        </div>
      </div>

      {!astMode && result && (
        <ul className="ps-results" aria-label={tr('Kết quả tìm')}>
          {result.files.map(({ file, matches }) => {
            const normFile = file.replace(/\\/g, '/')
            const cut = normFile.lastIndexOf('/') + 1
            const open = !collapsed.has(file)
            return (
              <li key={file}>
                <div className="ps-file-row">
                  <button type="button" className="ps-file" aria-expanded={open} title={file}
                    onClick={() => setCollapsed((cur) => { const next = new Set(cur); if (open) next.add(file); else next.delete(file); return next })}>
                    <Icon name="chevron" size={12} />
                    <FileTypeIcon name={file} size={14} />
                    <span className="ps-name">{normFile.slice(cut)}</span>
                    <span className="ps-dir muted">{normFile.slice(0, cut)}</span>
                    <span className="ps-count">{matches.length}</span>
                  </button>
                  {showReplace && (
                    <button
                      type="button"
                      className="ps-replace ps-file-replace"
                      aria-label={tr('Thay trong tệp này')}
                      title={tr('Thay tất cả trong tệp này')}
                      disabled={dirtyFiles.has(file) || !api.replaceText}
                      onClick={() => void replaceInFile(file, matches.length)}
                    >
                      <Icon name="pencil" size={12} />
                    </button>
                  )}
                </div>
                {open && (
                  <ul>
                    {matches.map((m) => {
                      const at = m.column - 1 - m.previewStart
                      const text = m.preview
                      const before = text.slice(0, at)
                      const after = text.slice(at + m.length)
                      const contextStart = Math.max(0, before.length - 24)
                      const start = contextStart > 0 && /[\uDC00-\uDFFF]/.test(before[contextStart]) && /[\uD800-\uDBFF]/.test(before[contextStart - 1])
                        ? contextStart - 1 : contextStart
                      const contextEnd = Math.min(after.length, 160)
                      const end = contextEnd > 0 && contextEnd < after.length && /[\uD800-\uDBFF]/.test(after[contextEnd - 1]) && /[\uDC00-\uDFFF]/.test(after[contextEnd])
                        ? contextEnd + 1 : contextEnd
                      // shortcut: a preview ending at the API's 200-unit limit may not be cropped; upgrade when the API exposes the line end.
                      const croppedEnd = text.length - at === 200 || at + m.length > text.length
                      return (
                        <li key={`${m.line}:${m.column}`} className="ps-hit">
                          <button type="button" className="ps-match" onClick={() => onOpen(file, m.line)} title={tr('Dòng {line}', { line: m.line })}>
                            <span className="ps-line muted">{m.line}</span>
                            <span className="ps-preview">
                              <span className="ps-context-before">{m.previewStart > 0 || start > 0 ? '…' : ''}{before.slice(start)}</span>
                              <mark>{text.slice(at, at + m.length)}</mark>
                              <span className="ps-context-after">{after.slice(0, end)}{croppedEnd || end < after.length ? '…' : ''}</span>
                            </span>
                          </button>
                          {showReplace && (
                            <button
                              type="button"
                              className="ps-replace"
                              aria-label={tr('Thay chỗ khớp này')}
                              title={tr('Thay chỗ khớp này')}
                              disabled={dirtyFiles.has(file) || (!api.write && !api.replaceText)}
                              onClick={() => void replaceSingleMatch(file, m)}
                            >
                              <Icon name="pencil" size={12} />
                            </button>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {astMode && astResult && !!astResult.matches.length && (
        <ul className="ps-results" aria-label={tr('Kết quả tìm')}>
          {astResult.matches.map((m, i) => {
            const normFile = m.file.replace(/\\/g, '/')
            const cut = normFile.lastIndexOf('/') + 1
            const dir = cut > 0 ? normFile.slice(0, cut) : ''
            const base = cut > 0 ? normFile.slice(cut) : normFile
            return (
              <li key={`${m.file}:${m.line}:${m.column}:${i}`}>
                <button type="button" className="ps-match ps-ast-match" title={`${m.file}:${m.line}:${m.column}`} onClick={() => openAstMatch(m.file, m.line)}>
                  <span className="ps-ast-loc muted">
                    {dir && <span className="ps-ast-dir">{dir}</span>}
                    <span className="ps-ast-base">{base}</span>
                    <span className="ps-ast-pos">:{m.line}:{m.column}</span>
                  </span>
                  <span className="ps-preview">{m.text.trim()}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
