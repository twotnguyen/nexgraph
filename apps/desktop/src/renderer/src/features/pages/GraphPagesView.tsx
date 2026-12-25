// NG-UI-2: chế độ xem các trang HTML do pipeline đồ thị sinh ra trong `<root>/.nexgraph/`.
// Mỗi lúc chỉ giữ MỘT khung nhúng (spike A3: 3 trang cùng sống ~1 GB RAM).
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { GraphPageSelection, GraphPagesStatus } from '@nexgraph/contracts/graph-pages'
import { GRAPH_PAGE_LOCALE_CHANNEL, GRAPH_PAGE_THEME_CHANNEL, canOpenPageSource, communityPageUrl, graphPageUrl, wikiPageUrl } from '@nexgraph/contracts/graph-pages'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { useLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { useTheme } from '../../shared/lib/useTheme'
import './graph-pages.css'

type Mode = 'graph' | 'tree' | 'callflow' | 'wiki' | 'nex'
type WikiViewSubMode = 'html' | 'guide'
export type LocalWikiGoal = 'learn' | 'debug' | 'modify'

export interface LocalWikiPage {
  community: {
    id: string
    label: string
    slug?: string
    size: number
    cohesion: number
    file_count: number
  }
  offline: boolean
  synopsis: string
  files: Array<{ path: string; symbols: number; degree: number; has_parse_error?: boolean }>
  exports: Array<{ id: string; label: string; kind: string; file: string; line_start: number; line_end?: number; signature?: string | null }>
  dependencies: {
    incoming: Array<Record<string, unknown>>
    outgoing: Array<Record<string, unknown>>
    neighbor_communities?: Array<{ id: string; label: string; edge_count: number }>
    incoming_count: number
    outgoing_count: number
  }
  adrs: Array<{ id: string; kind: string; title: string; content: string; file?: string | null }>
  blind_spots: Array<{ kind: string; file?: string | null; line?: number; ref_name?: string; label?: string; detail?: string }>
  wikilinks: Array<{ target_id: string; target_label: string; edge_count: number }>
  backlinks: Array<{ source_id: string; source_label: string; edge_count: number }>
  depends_on_files?: string[]
  stale: boolean
  stale_files?: string[]
  goal_views?: Record<LocalWikiGoal, { title: string; steps: string[] }>
}

export interface LocalWikiData {
  offline: boolean
  project_name?: string
  lang?: string
  pages: LocalWikiPage[]
  stale_pages?: string[]
  glossary?: Array<{ term: string; kind: string; definition: string; file?: string | null; line?: number | null }>
}

interface LocalWikiBridge {
  graphPages?: {
    localWiki?: (projectId: string) => Promise<LocalWikiData>
  }
}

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
  /** Dữ liệu wiki cục bộ theo cụm (ngoại tuyến, H03). */
  localWiki?: LocalWikiData | null
  loadLocalWiki?: (projectId: string) => Promise<LocalWikiData>
  /** NG-ACT-1: mở tệp:dòng bằng lệnh mở tệp hiện có của app. */
  onOpenCode?: (file: string, line: number) => void
  onOpenNode?: (nodeId: string) => void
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

export function GraphPagesView({
  projectId,
  status,
  revision,
  localWiki: injectedLocalWiki,
  loadLocalWiki,
  onOpenCode,
  onOpenNode,
  onImpact,
  onAsk
}: Props) {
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
  const [fetchedLocalWiki, setFetchedLocalWiki] = useState<LocalWikiData | null>(injectedLocalWiki ?? null)
  const [localWikiError, setLocalWikiError] = useState<Message | null>(null)
  const [selectedWikiCommunityId, setSelectedWikiCommunityId] = useState<string>('')
  const [wikiGoal, setWikiGoal] = useState<LocalWikiGoal>('learn')
  const [showWikiGlossary, setShowWikiGlossary] = useState(false)

  useEffect(() => {
    void projectId
    setSelectedWikiCommunityId('')
    setWikiGoal('learn')
    setShowWikiGlossary(false)
  }, [projectId])

  useEffect(() => {
    void revision
    if (injectedLocalWiki !== undefined) {
      setFetchedLocalWiki(injectedLocalWiki)
      setLocalWikiError(null)
      return
    }
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as LocalWikiBridge | undefined) : undefined
    const loader = loadLocalWiki ?? bridge?.graphPages?.localWiki
    if (!loader) {
      setFetchedLocalWiki(null)
      setLocalWikiError(null)
      return
    }
    let alive = true
    setLocalWikiError(null)
    void loader(projectId)
      .then((res) => {
        if (!alive) return
        setFetchedLocalWiki(res)
        setLocalWikiError(null)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setFetchedLocalWiki(null)
        setLocalWikiError(errorMsg(err))
      })
    return () => { alive = false }
  }, [projectId, revision, injectedLocalWiki, loadLocalWiki])

  const localWikiData = injectedLocalWiki !== undefined ? injectedLocalWiki : fetchedLocalWiki
  const localWikiPages = localWikiData?.pages ?? []
  const hasLocalWiki = localWikiPages.length > 0

  const wikiFiles = status.wiki ?? []
  const hasAnyWiki = wikiFiles.length > 0 || hasLocalWiki
  const [wikiSubMode, setWikiSubMode] = useState<WikiViewSubMode>(wikiFiles.length > 0 ? 'html' : 'guide')
  useEffect(() => {
    if (wikiFiles.length === 0 && hasLocalWiki) setWikiSubMode('guide')
    else if (wikiFiles.length > 0 && !hasLocalWiki) setWikiSubMode('html')
  }, [wikiFiles.length, hasLocalWiki])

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
    modes[0]?.id ?? (hasAnyWiki ? 'wiki' : nexFiles.length > 0 ? 'nex' : 'graph')
  )
  const [wikiFile, setWikiFile] = useState<string>(wikiFiles[0] ?? '')
  const [nexFile, setNexFile] = useState<string>(nexFiles[0] ?? '')
  const active = modes.find((item) => item.id === page) ?? modes[0]
  const currentWikiFile = wikiFiles.includes(wikiFile) ? wikiFile : wikiFiles[0] ?? ''
  const currentNexFile = nexFiles.includes(nexFile) ? nexFile : nexFiles[0] ?? ''
  const isWiki = page === 'wiki' && hasAnyWiki
  const isNex = page === 'nex' && nexFiles.length > 0
  const activeWikiPage =
    localWikiPages.find((p) => p.community.id === selectedWikiCommunityId) ?? localWikiPages[0] ?? null

  // Đồ thị cập nhật hoặc đổi dự án: trang cũ có thể không còn — quay về chế độ còn tệp.
  useEffect(() => {
    if (page === 'wiki') {
      if (!hasAnyWiki) {
        if (modes[0]) setPage(modes[0].id)
        else if (nexFiles.length > 0) setPage('nex')
      }
      return
    }
    if (page === 'nex') {
      if (nexFiles.length === 0) {
        if (modes[0]) setPage(modes[0].id)
        else if (hasAnyWiki) setPage('wiki')
      }
      return
    }
    if (!modes.some((item) => item.id === page)) {
      if (modes[0]) setPage(modes[0].id)
      else if (hasAnyWiki) setPage('wiki')
      else if (nexFiles.length > 0) setPage('nex')
    }
  }, [modes, page, hasAnyWiki, nexFiles.length])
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
    if (!status.stale && !localWikiError) return null
    return (
      <div className="graph-pages">
        {status.stale && <p role="status" className="stale-banner">{vi.workspace.pagesStale}</p>}
        {localWikiError && <p role="alert" className="stale-banner">{msgText(localWikiError)}</p>}
      </div>
    )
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
        {hasAnyWiki && (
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
      {localWikiError && <p role="alert" className="stale-banner">{msgText(localWikiError)}</p>}
      {isWiki && (
        <div className="graph-pages-wiki-bar">
          {wikiFiles.length > 0 && (
            <label>{vi.workspace.pagesWikiPage}
              <select aria-label={vi.workspace.pagesWikiPage} value={currentWikiFile} onChange={(e) => {
                setWikiSubMode('html')
                setWikiFile(e.target.value)
              }}>
                {wikiFiles.map((file) => (
                  <option key={file} value={file}>{wikiLabel(file)}</option>
                ))}
              </select>
            </label>
          )}
          {hasLocalWiki && (
            <>
              <label>{tr('Cụm wiki (ngoại tuyến)')}
                <select
                  aria-label={tr('Cụm wiki')}
                  value={activeWikiPage?.community.id ?? ''}
                  onChange={(e) => {
                    setSelectedWikiCommunityId(e.target.value)
                    setWikiSubMode('guide')
                  }}
                >
                  {localWikiPages.map((wp) => (
                    <option key={wp.community.id} value={wp.community.id}>
                      {wp.community.label}{wp.stale ? ` (${tr('Cũ')})` : ''}
                    </option>
                  ))}
                </select>
              </label>
              {wikiFiles.length > 0 && (
                <button
                  type="button"
                  className="graph-pages-back"
                  aria-pressed={wikiSubMode === 'guide'}
                  onClick={() => setWikiSubMode((m) => (m === 'guide' ? 'html' : 'guide'))}
                >
                  {wikiSubMode === 'guide' ? tr('Xem trang HTML') : tr('Xem hướng dẫn cụm')}
                </button>
              )}
            </>
          )}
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
        {isWiki && wikiSubMode === 'guide' && activeWikiPage ? (
          <section className="graph-pages-local-wiki" aria-label={tr('Wiki cục bộ theo cụm')} style={{ padding: 14, overflow: 'auto', height: '100%' }}>
            <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
              <div>
                <h3 style={{ margin: 0 }}>{activeWikiPage.community.label}</h3>
                <span className="muted small">
                  {tr('{files} tệp · {exports} exports · Ngoại tuyến (không LLM)', {
                    files: activeWikiPage.files.length,
                    exports: activeWikiPage.exports.length
                  })}
                </span>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }} role="group" aria-label={tr('Góc nhìn wiki theo mục tiêu')}>
                {([
                  { id: 'learn' as const, label: tr('Học') },
                  { id: 'debug' as const, label: tr('Tìm lỗi') },
                  { id: 'modify' as const, label: tr('Sửa mã') }
                ]).map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className={`graph-pages-action${wikiGoal === g.id ? ' active' : ''}`}
                    aria-pressed={wikiGoal === g.id}
                    onClick={() => setWikiGoal(g.id)}
                  >
                    {g.label}
                  </button>
                ))}
                {(localWikiData?.glossary?.length ?? 0) > 0 && (
                  <button
                    type="button"
                    className="graph-pages-action"
                    aria-pressed={showWikiGlossary}
                    onClick={() => setShowWikiGlossary((v) => !v)}
                  >
                    {tr('Chú giải tùy chọn')}
                  </button>
                )}
              </div>
            </header>

            {activeWikiPage.stale && (
              <p role="status" className="stale-banner">
                {tr('Trang cũ (stale): phụ thuộc tệp đã thay đổi ({files})', {
                  files: (activeWikiPage.stale_files ?? []).join(', ')
                })}
              </p>
            )}

            <p>{activeWikiPage.synopsis}</p>

            {activeWikiPage.goal_views?.[wikiGoal] && (
              <div className="graph-pages-wiki-section">
                <h4>{activeWikiPage.goal_views[wikiGoal].title}</h4>
                <ul>
                  {activeWikiPage.goal_views[wikiGoal].steps.map((st) => (
                    <li key={`${wikiGoal}:${st}`} className="mono small">{st}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="graph-pages-wiki-section">
              <h4>{tr('Tệp thành viên ({n})', { n: activeWikiPage.files.length })}</h4>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {activeWikiPage.files.map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    className="graph-pages-action mono"
                    onClick={() => onOpenCode?.(f.path, 1)}
                  >
                    {f.path} ({f.symbols})
                  </button>
                ))}
              </div>
            </div>

            {activeWikiPage.exports.length > 0 && (
              <div className="graph-pages-wiki-section">
                <h4>{tr('Exports ({n})', { n: activeWikiPage.exports.length })}</h4>
                <ul>
                  {activeWikiPage.exports.map((ex) => (
                    <li key={ex.id}>
                      <button
                        type="button"
                        className="graph-pages-action mono"
                        onClick={() => onOpenCode ? onOpenCode(ex.file, ex.line_start) : onOpenNode?.(ex.id)}
                      >
                        {ex.label} · {ex.kind} ({ex.file}:{ex.line_start})
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {activeWikiPage.adrs.length > 0 && (
              <div className="graph-pages-wiki-section">
                <h4>{tr('Quyết định kiến trúc & ADR ({n})', { n: activeWikiPage.adrs.length })}</h4>
                <ul>
                  {activeWikiPage.adrs.map((adr) => (
                    <li key={adr.id}>
                      <strong>{adr.title}</strong> — <span className="muted small">{adr.content}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {activeWikiPage.blind_spots.length > 0 && (
              <div className="graph-pages-wiki-section">
                <h4>{tr('Vùng mù ({n})', { n: activeWikiPage.blind_spots.length })}</h4>
                <ul>
                  {activeWikiPage.blind_spots.map((bs) => (
                    <li key={`${bs.kind}:${bs.file ?? ''}:${bs.line ?? 0}:${bs.ref_name ?? bs.label ?? ''}`} className="small">
                      [{bs.kind}] {bs.ref_name ?? bs.label ?? bs.detail ?? ''} {bs.file ? `(${bs.file}${bs.line ? `:${bs.line}` : ''})` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="graph-pages-wiki-section">
              <h4>{tr('Liên kết đi (Wikilinks: {n})', { n: activeWikiPage.wikilinks.length })}</h4>
              {activeWikiPage.wikilinks.length === 0 ? (
                <p className="muted small">{tr('Không có liên kết đi tới cụm khác.')}</p>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {activeWikiPage.wikilinks.map((wl) => (
                    <button
                      key={wl.target_id}
                      type="button"
                      className="graph-pages-action"
                      onClick={() => setSelectedWikiCommunityId(wl.target_id)}
                    >
                      [[{wl.target_label}]] ({wl.edge_count})
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="graph-pages-wiki-section">
              <h4>{tr('Liên kết ngược (Backlinks: {n})', { n: activeWikiPage.backlinks.length })}</h4>
              {activeWikiPage.backlinks.length === 0 ? (
                <p className="muted small">{tr('Chưa có cụm khác trỏ về cụm này.')}</p>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {activeWikiPage.backlinks.map((bl) => (
                    <button
                      key={bl.source_id}
                      type="button"
                      className="graph-pages-action"
                      onClick={() => setSelectedWikiCommunityId(bl.source_id)}
                    >
                      ← {bl.source_label} ({bl.edge_count})
                    </button>
                  ))}
                </div>
              )}
            </div>

            {showWikiGlossary && (localWikiData?.glossary?.length ?? 0) > 0 && (
              <div className="graph-pages-wiki-section">
                <h4>{tr('Chú giải thuật ngữ')}</h4>
                <ul>
                  {(localWikiData?.glossary ?? []).map((g, idx) => (
                    <li key={`${g.term}-${idx}`} className="small">
                      <strong>{g.term}</strong> ({g.kind}): {g.definition}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        ) : createElement('webview', {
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
