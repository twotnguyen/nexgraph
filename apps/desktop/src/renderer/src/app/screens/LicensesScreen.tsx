import { Children, cloneElement, isValidElement, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { eventToStroke } from '../../shared/lib/commands'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { registerActiveLocalShortcuts } from '../../shared/lib/viewShortcuts'
import { tr } from '../../i18n/strings'
import './licenses.css'

type Section = { title: string; body: string }

/**
 * Tách `THIRD_PARTY_LICENSES.md` thành các mục `## …` để ô tìm lọc theo mục.
 * Phần trước tiêu đề đầu tiên là lời dẫn, luôn hiện.
 * Xuống dòng được chuẩn hoá về LF trước khi tách: bản cài Windows dựng từ checkout CRLF
 * (`core.autocrlf`) nếu không sẽ mang `\r` vào thân mục trên DOM.
 */
/**
 * Lọc bỏ ghi chú quy trình PR / mã nội bộ (vd. "Cập nhật trong cùng PR…", mã kiểm toán SEC-02/H-01)
 * khỏi văn bản hiển thị cho người dùng cuối, giữ nguyên toàn bộ thông báo bản quyền và nội dung giấy phép.
 */
function sanitizeLicenseMarkdown(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => {
      if (/cập nhật trong cùng pr/i.test(line)) return ''
      return line
        .replace(/\s*\((?:[^)]*\b(?:SEC-\d+|H-\d+|PR-\d+|ADR\s*\d+)\b[^)]*)\)/gi, '')
        .replace(/\s*\(\s*commit\s+[0-9a-f]{7,40}\s*\)/gi, '')
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function splitLicenseSections(raw: string): { intro: string; sections: Section[] } {
  const text = sanitizeLicenseMarkdown(raw)
  const first = text.search(/^## /m)
  if (first < 0) return { intro: '', sections: [{ title: '', body: text.trim() }] }
  const intro = text.slice(0, first).trim()
  const sections: Section[] = []
  const rest = text.slice(first)
  for (const block of rest.split(/^## /m).slice(1)) {
    const newline = block.indexOf('\n')
    const title = (newline < 0 ? block : block.slice(0, newline)).trim()
    const body = (newline < 0 ? '' : block.slice(newline + 1)).trim()
    sections.push({ title, body })
  }
  return { intro, sections }
}

/** Tô sáng mọi lần xuất hiện của `query` (không phân biệt hoa thường), giữ nguyên chữ gốc. */
function highlightString(text: string, query: string): ReactNode {
  if (!query) return text
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'))
  let offset = 0
  return parts.map((part) => {
    const start = offset
    offset += part.length
    return part.toLocaleLowerCase('vi') === query.toLocaleLowerCase('vi')
      ? <mark key={`${start}:${part}`}>{part}</mark>
      : part
  })
}

/** Tô sáng đệ quy trên mọi nút văn bản trong cây Markdown đã dựng. */
function highlightChildren(children: ReactNode, query: string): ReactNode {
  if (!query) return children
  return Children.map(children, (child) => {
    if (typeof child === 'string') return highlightString(child, query)
    if (isValidElement<{ children?: ReactNode }>(child) && child.props.children !== undefined) {
      return cloneElement(child as ReactElement<{ children?: ReactNode }>, undefined, highlightChildren(child.props.children, query))
    }
    return child
  })
}

function LicenseMarkdown({ source, query }: { source: string; query: string }) {
  const components = useMemo<Components>(() => ({
    h1: ({ children }) => <h2 className="license-md-h1">{highlightChildren(children, query)}</h2>,
    h2: ({ children }) => <h3>{highlightChildren(children, query)}</h3>,
    h3: ({ children }) => <h4>{highlightChildren(children, query)}</h4>,
    h4: ({ children }) => <h5>{highlightChildren(children, query)}</h5>,
    p: ({ children }) => <p>{highlightChildren(children, query)}</p>,
    li: ({ children }) => <li>{highlightChildren(children, query)}</li>,
    strong: ({ children }) => <strong>{highlightChildren(children, query)}</strong>,
    em: ({ children }) => <em>{highlightChildren(children, query)}</em>,
    blockquote: ({ children }) => <blockquote>{highlightChildren(children, query)}</blockquote>,
    td: ({ children }) => <td>{highlightChildren(children, query)}</td>,
    th: ({ children }) => <th>{highlightChildren(children, query)}</th>,
    code: ({ className, children }) => <code className={className}>{highlightChildren(children, query)}</code>,
    a: ({ href, children }) => href && /^https?:\/\//i.test(href)
      ? <a href={href} target="_blank" rel="noopener noreferrer">{highlightChildren(children, query)}</a>
      : <span>{highlightChildren(children, query)}</span>
  }), [query])

  return (
    <div className="license-markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={components}>
        {source}
      </ReactMarkdown>
    </div>
  )
}

/**
 * LIC-2: màn Giấy phép mã nguồn mở — chỗ DUY NHẤT trong UI được nêu tên dự án nguồn
 * (ADR 0025). Nội dung đọc từ `THIRD_PARTY_LICENSES.md` đã đóng gói, chỉ đọc, dựng Markdown chuẩn, có ô tìm.
 */
export function LicensesScreen({ onBack }: { onBack: () => void }) {
  const [doc, setDoc] = useState<{ text: string; path: string } | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const [query, setQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)

  useEscapeLayer(ESCAPE_PRIORITY.DIALOG, true, onBack)
  useEffect(() => registerActiveLocalShortcuts([
    { key: 'escape', title: 'Đóng màn hình', scope: 'Licenses' },
    { key: 'mod+f', title: 'Tìm trong giấy phép', scope: 'Licenses' }
  ]), [])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('[data-keymap-recorder]')) return
      if (eventToStroke(event) === 'mod+f') {
        event.preventDefault()
        event.stopPropagation()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    let alive = true
    window.nexgraph?.licenses?.read()
      .then((value) => { if (alive) setDoc(value) })
      .catch((e: unknown) => { if (alive) setError(errorMsg(e)) })
    return () => { alive = false }
  }, [])

  const parsed = useMemo(() => (doc ? splitLicenseSections(doc.text) : { intro: '', sections: [] }), [doc])
  const trimmed = query.trim()
  const q = trimmed.toLocaleLowerCase('vi')
  const shown = q
    ? parsed.sections.filter((section) => `${section.title}\n${section.body}`.toLocaleLowerCase('vi').includes(q))
    : parsed.sections

  return (
    <main className="screen licenses">
      <header className="licenses-header">
        <button type="button" className="licenses-back" onClick={onBack}>{tr('Quay lại')}</button>
        <div className="licenses-title">
          <h1>{tr('Giấy phép mã nguồn mở')}</h1>
          <p className="muted">{tr('Phần mềm bên thứ ba và giấy phép đi kèm bản cài NexGraph.')}</p>
        </div>
        <label className="licenses-search">
          <input ref={searchInputRef} type="search" aria-label={tr('Tìm trong giấy phép')} placeholder={tr('Tìm trong giấy phép…')}
            value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
      </header>

      {error && <p role="alert" className="inline-message error">{msgText(error)}</p>}
      {!doc && !error && <p className="muted licenses-loading" role="status">{tr('Đang tải giấy phép…')}</p>}

      {doc && (
        <div className="licenses-doc" role="document" aria-readonly="true" aria-label={tr('Giấy phép mã nguồn mở')}>
          {parsed.intro && (
            <div className="licenses-intro">
              <LicenseMarkdown source={parsed.intro} query={trimmed} />
            </div>
          )}
          <p className="muted small licenses-count" role="status">{tr('{shown}/{total} mục', { shown: shown.length, total: parsed.sections.length })}</p>
          {shown.length === 0
            ? <p className="licenses-empty">{tr('Không có mục nào khớp “{query}”', { query: trimmed })}</p>
            : shown.map((section) => (
              <section className="license-section" key={section.title || 'root'}>
                {section.title && <h2>{highlightString(section.title, trimmed)}</h2>}
                <LicenseMarkdown source={section.body} query={trimmed} />
              </section>
            ))}
          <p className="muted small licenses-source">{tr('Tệp: {name}', { name: 'THIRD_PARTY_LICENSES.md' })}</p>
        </div>
      )}
    </main>
  )
}
