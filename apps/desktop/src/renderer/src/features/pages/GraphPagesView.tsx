// NG-UI-2: chế độ xem các trang HTML do pipeline đồ thị sinh ra trong `<root>/.nexgraph/`.
// Mỗi lúc chỉ giữ MỘT khung nhúng (spike A3: 3 trang cùng sống ~1 GB RAM).
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { GraphPageSelection, GraphPagesStatus } from '@nexgraph/contracts/graph-pages'
import { GRAPH_PAGE_LOCALE_CHANNEL, GRAPH_PAGE_THEME_CHANNEL, canOpenPageSource, communityPageUrl, graphPageUrl, wikiPageUrl } from '@nexgraph/contracts/graph-pages'
import { tr, vi } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { useTheme } from '../../shared/lib/useTheme'
import './graph-pages.css'

type Mode = 'graph' | 'tree' | 'callflow' | 'wiki' | 'nex'

/** Nhãn ngắn của trang wiki từ đường dẫn tương đối (`<tên>-wiki/<tệp>.html`). */
const wikiLabel = (file: string): string => file.split('/').pop()?.replace(/\.html$/, '') ?? file

/** Nhãn đọc được của sơ đồ Nex từ tên tệp `nex-<slug>-<hash>.html`. */
const nexDiagramLabel = (file: string): string =>
  file.replace(/^nex-/, '').replace(/-[0-9a-f]{8}\.html$/, '').replace(/\.html$/, '') || file

interface Props {
  projectId: string
  status: GraphPagesStatus
  /** Tăng khi đồ thị được cập nhật: dựng lại khung nhúng để đọc tệp mới. */
  revision: number
  /** NG-ACT-1: mở tệp:dòng bằng lệnh mở tệp hiện có của app. */
  onOpenCode?: (file: string, line: number) => void
  /** NG-ACT-1: mở màn ảnh hưởng hiện có cho node. */
  onImpact?: (id: string) => void
  /** NG-ACT-1: điền câu hỏi kèm ngữ cảnh nút vào ô chat của agent (không tự gửi). */
  onAsk?: (text: string) => void
}

interface FrameElement extends HTMLElement {
  send?: (channel: string, ...args: unknown[]) => void
}

/** NG-ACT-1/3: câu hỏi gửi agent có đủ ngữ cảnh (nút + tệp:dòng, hoặc cộng đồng + số thành viên). */
const askText = (selection: GraphPageSelection): string => selection.memberCount !== null
  ? tr('Tóm tắt cộng đồng "{label}" ({count} thành phần) trong đồ thị này.', { label: selection.label, count: selection.memberCount })
  : selection.sourceLocation
    ? tr('Giải thích nút "{label}" ({source}) trong đồ thị này.', { label: selection.label, source: selection.sourceLocation })
    : tr('Giải thích nút "{label}" trong đồ thị này.', { label: selection.label })

export function GraphPagesView({ projectId, status, revision, onOpenCode, onImpact, onAsk }: Props) {
  const theme = useTheme()
  // Nhãn chế độ đọc qua `vi` (Proxy không tự phát lại): subscribe locale để đổi ngôn ngữ là đổi nhãn ngay.
  const locale = useLocale()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const frameRef = useRef<FrameElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const [selection, setSelection] = useState<GraphPageSelection | null>(null)
  const [frameError, setFrameError] = useState<Message | null>(null)
  // NG-ACT-3: đang xem đồ thị thành viên của một cộng đồng (null = trang tổng).
  const [community, setCommunity] = useState<{ id: number; name: string } | null>(null)

  const wikiFiles = status.wiki ?? []
  const nexFiles = status.nexDiagrams ?? []
  const modes = useMemo(() => {
    void locale
    return [
      ...(status.graph ? [{ id: 'graph' as const, file: 'graph.html', label: vi.workspace.pagesGraph }] : []),
      ...(status.tree ? [{ id: 'tree' as const, file: 'GRAPH_TREE.html', label: vi.workspace.pagesTree }] : []),
      ...(status.callflow ? [{ id: 'callflow' as const, file: status.callflow, label: vi.workspace.pagesCallflow }] : [])
    ]
  }, [status.graph, status.tree, status.callflow, locale])

  const [page, setPage] = useState<Mode>(
    modes[0]?.id ?? (wikiFiles.length > 0 ? 'wiki' : nexFiles.length > 0 ? 'nex' : 'graph')
  )
  const [wikiFile, setWikiFile] = useState<string>(wikiFiles[0] ?? '')
  const [nexFile, setNexFile] = useState<string>(nexFiles[0] ?? '')
  const active = modes.find((item) => item.id === page) ?? modes[0]
  const currentWikiFile = wikiFiles.includes(wikiFile) ? wikiFile : wikiFiles[0] ?? ''
  const currentNexFile = nexFiles.includes(nexFile) ? nexFile : nexFiles[0] ?? ''
  const isWiki = page === 'wiki' && wikiFiles.length > 0
  const isNex = page === 'nex' && nexFiles.length > 0

  // Đồ thị cập nhật hoặc đổi dự án: trang cũ có thể không còn — quay về chế độ còn tệp.
  useEffect(() => {
    if (page === 'wiki') {
      if (wikiFiles.length === 0) {
        if (modes[0]) setPage(modes[0].id)
        else if (nexFiles.length > 0) setPage('nex')
      }
      return
    }
    if (page === 'nex') {
      if (nexFiles.length === 0) {
        if (modes[0]) setPage(modes[0].id)
        else if (wikiFiles.length > 0) setPage('wiki')
      }
      return
    }
    if (!modes.some((item) => item.id === page)) {
      if (modes[0]) setPage(modes[0].id)
      else if (wikiFiles.length > 0) setPage('wiki')
      else if (nexFiles.length > 0) setPage('nex')
    }
  }, [modes, page, wikiFiles.length, nexFiles.length])
  useEffect(() => {
    void page
    void currentWikiFile
    void currentNexFile
    void revision
    void projectId
    setSelection(null)
    setCommunity(null)
    setFrameError(null)
  }, [page, currentWikiFile, currentNexFile, revision, projectId])

  const sendAppearance = useCallback(() => {
    const frame = frameRef.current
    if (!frame?.send) return
    try {
      frame.send(GRAPH_PAGE_THEME_CHANNEL, theme)
      frame.send(GRAPH_PAGE_LOCALE_CHANNEL, locale)
    } catch {
      // Khung chưa dom-ready: sự kiện dom-ready sẽ gửi lại.
    }
  }, [theme, locale])
  useEffect(() => { sendAppearance() }, [sendAppearance])
  useEffect(() => {
    void page
    void currentWikiFile
    void currentNexFile
    void revision
    void community?.id
    setFrameError(null)
    const frame = frameRef.current
    if (!frame) return
    const onReady = () => {
      setFrameError(null)
      sendAppearance()
    }
    const onFailLoad = (event: Event) => {
      const detail = event as Event & { errorCode?: number }
      // Mã -3 là ERR_ABORTED khi người dùng chuyển tab nhanh trước khi trang cũ tải xong.
      if (detail.errorCode === -3) return
      setFrameError(msg('Không thể tải trang sơ đồ. Tệp gốc được giữ nguyên.'))
    }
    frame.addEventListener('dom-ready', onReady)
    frame.addEventListener('did-finish-load', onReady)
    frame.addEventListener('did-fail-load', onFailLoad)
    return () => {
      frame.removeEventListener('dom-ready', onReady)
      frame.removeEventListener('did-finish-load', onReady)
      frame.removeEventListener('did-fail-load', onFailLoad)
    }
  }, [sendAppearance, page, currentWikiFile, currentNexFile, revision, community?.id])

  // Panel nhỏ của app (NG-UI-3): nút vừa chọn trong trang + tệp:dòng từ engine.
  useEffect(() => {
    const api = window.nexgraph?.graphPages
    if (!api?.onNodeSelected) return
    return api.onNodeSelected((picked) => {
      if (picked.projectId !== projectId || typeof picked.id !== 'string' || !picked.id.trim()) return
      if (!previousFocusRef.current) {
        previousFocusRef.current = document.activeElement as HTMLElement | null
      }
      setSelection(picked)
    })
  }, [projectId])

  useEffect(() => {
    if (!selection) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setSelection(null)
      const target = previousFocusRef.current ?? rootRef.current?.querySelector<HTMLElement>('.graph-pages-mode.active')
      previousFocusRef.current = null
      target?.focus?.()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [selection])

  const selectionCanOpen =
    canOpenPageSource(selection?.sourceFile) && typeof selection?.id === 'string' && selection.id.trim().length > 0

  if (!active && !isWiki && !isNex) {
    // F3: chưa có bộ trang hoàn chỉnh nhưng lần dựng trước thất bại — báo chưa sẵn sàng thay vì trang trống.
    return status.stale
      ? <div className="graph-pages"><p role="status" className="stale-banner">{vi.workspace.pagesStale}</p></div>
      : null
  }
  return (
    <div className="graph-pages" ref={rootRef}>
      <div className="graph-pages-modes" role="tablist" aria-label={vi.workspace.pagesModes}>
        {modes.map((item) => (
          <button key={item.id} type="button" role="tab" aria-selected={!isWiki && !isNex && item.id === active?.id}
            className={`graph-pages-mode${!isWiki && !isNex && item.id === active?.id ? ' active' : ''}`} onClick={() => setPage(item.id)}>
            {item.label}
          </button>
        ))}
        {wikiFiles.length > 0 && (
          <button type="button" role="tab" aria-selected={isWiki}
            className={`graph-pages-mode${isWiki ? ' active' : ''}`} onClick={() => setPage('wiki')}>
            {vi.workspace.pagesWiki}
          </button>
        )}
        {nexFiles.length > 0 && (
          <button type="button" role="tab" aria-selected={isNex}
            className={`graph-pages-mode${isNex ? ' active' : ''}`} onClick={() => setPage('nex')}>
            {tr('Sơ đồ Nex')}
          </button>
        )}
        <span className="graph-pages-scope-note muted"
          title={tr('Sơ đồ chỉ gồm nút mã nguồn và tài liệu tham gia phân tích (không gồm kho mã và thư mục), nên số nút có thể nhỏ hơn tổng CSDL ở Tổng quan.')}>
          {tr('Chỉ gồm nút mã & tài liệu')}
        </span>
      </div>
      {status.stale && <p role="status" className="stale-banner">{vi.workspace.pagesStale}</p>}
      {frameError && <p role="alert" className="stale-banner">{msgText(frameError)}</p>}
      {isWiki && (
        <div className="graph-pages-wiki-bar">
          <label>{vi.workspace.pagesWikiPage}
            <select aria-label={vi.workspace.pagesWikiPage} value={currentWikiFile} onChange={(e) => setWikiFile(e.target.value)}>
              {wikiFiles.map((file) => (
                <option key={file} value={file}>{wikiLabel(file)}</option>
              ))}
            </select>
          </label>
        </div>
      )}
      {isNex && (
        <div className="graph-pages-wiki-bar">
          <label>{tr('Sơ đồ đã ghim')}
            <select aria-label={tr('Sơ đồ đã ghim')} value={currentNexFile} onChange={(e) => setNexFile(e.target.value)}>
              {nexFiles.map((file) => (
                <option key={file} value={file}>{nexDiagramLabel(file)}</option>
              ))}
            </select>
          </label>
        </div>
      )}
      {community && (
        <div className="graph-pages-community-bar">
          <button type="button" className="graph-pages-back" onClick={() => { setCommunity(null); setSelection(null) }}>
            {vi.workspace.pagesBackOverview}
          </button>
          <span className="graph-pages-community-name">{tr('Cộng đồng: {name}', { name: community.name })}</span>
        </div>
      )}
      <div className="graph-pages-body">
        {createElement('webview', {
          key: `${isNex ? `nex:${currentNexFile}` : isWiki ? `wiki:${currentWikiFile}` : active?.id ?? page}:${community?.id ?? ''}:${revision}`,
          ref: (element: FrameElement | null) => { frameRef.current = element },
          className: 'graph-pages-frame',
          src: community ? communityPageUrl(projectId, community.id)
            : isNex ? graphPageUrl(projectId, currentNexFile)
              : isWiki ? wikiPageUrl(projectId, currentWikiFile)
                : graphPageUrl(projectId, active?.file ?? ''),
          partition: status.partition,
          preload: status.preload,
          webpreferences: 'sandbox=yes, contextIsolation=yes, nodeIntegration=no',
          title: community ? tr('Cộng đồng: {name}', { name: community.name })
            : isNex ? `${tr('Sơ đồ Nex')}: ${nexDiagramLabel(currentNexFile)}`
              : isWiki ? `${vi.workspace.pagesWiki}: ${wikiLabel(currentWikiFile)}`
                : active?.label ?? page
        })}
        {selection && (
          <aside role="status" aria-label={vi.workspace.pagesSelection} className="graph-pages-selection">
            <div className="graph-pages-selection-head">
              <strong>{selection.label}</strong>
              <button type="button" aria-label={vi.workspace.pagesCloseSelection} title={vi.workspace.pagesCloseSelection}
                onClick={() => setSelection(null)}>×</button>
            </div>
            <dl>
              <dt>{vi.workspace.pagesId}</dt>
              <dd className="mono">{selection.id}</dd>
              <dt>{vi.workspace.pagesSource}</dt>
              <dd className="mono">{selection.sourceLocation ?? vi.workspace.pagesNoSource}</dd>
            </dl>
            <div className="graph-pages-actions" role="group" aria-label={vi.workspace.pagesActions}>
              <button type="button" className="graph-pages-action"
                disabled={!selectionCanOpen || !onOpenCode}
                title={selectionCanOpen ? undefined : vi.workspace.pagesOpenCodeDisabled}
                onClick={() => { if (selection.sourceFile && onOpenCode) onOpenCode(selection.sourceFile, selection.sourceLine ?? 1) }}>
                {vi.workspace.pagesOpenCode}
              </button>
              <button type="button" className="graph-pages-action" disabled={!onImpact || selection.memberCount !== null} onClick={() => onImpact?.(selection.id)}>
                {vi.workspace.pagesImpact}
              </button>
              <button type="button" className="graph-pages-action" disabled={!onAsk} onClick={() => onAsk?.(askText(selection))}>
                {vi.workspace.pagesAskNex}
              </button>
              {selection.memberCount !== null && (
                <button type="button" className="graph-pages-action graph-pages-open-community"
                  onClick={() => {
                    const id = selection.community ?? Number(selection.id)
                    if (!Number.isInteger(id) || id < 0) return
                    setCommunity({ id, name: selection.label })
                    setSelection(null)
                  }}>
                  {vi.workspace.pagesOpenCommunity}
                </button>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
