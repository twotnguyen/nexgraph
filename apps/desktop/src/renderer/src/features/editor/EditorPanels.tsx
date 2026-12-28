import type { GitHunk, LspDiagnostic, LspDocumentSymbol } from '@nexgraph/contracts/api'
import type { FileOutlineSymbol, GraphNode, NodeImpact, TestsForResult } from '@nexgraph/contracts/graph-types'
import type { DiagnosticOrigin, DiagnosticSeverity, TaintSliceResult, UnifiedDiagnosticItem, UnifiedDiagnosticsResult } from '@nexgraph/contracts/m3-analysis'
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { useCommand } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { fuzzyMatch } from '../../shared/lib/fuzzy'
import { type Message, msgText } from '../../shared/lib/messages'
import { LineAnnotationGutter } from '../graph/LineAnnotationGutter'
import type { ActiveEditor } from './activeEditor'
import {
  ALL_DIAGNOSTIC_ORIGINS,
  deduplicateUnifiedDiagnostics,
  filterUnifiedDiagnosticsByOrigins,
  refreshDiagnostics,
  useDiagnostics
} from './diagnostics'
import { RuleStudioPanel } from './RuleStudioPanel'
import {
  buildFallbackOutline,
  computeTextRevision,
  normalizeDocumentSymbols,
  type OutlineSource,
  pickRevisionMatchedOutline,
  shouldApplyDefaultExpand,
  smallestSymbolAt
} from './syntaxSelection'
import {
  computeTaintSliceLinePlan,
  getActiveTaintSlice
} from './taintSliceDecoration'
import './editor-tools.css'

export type OpenEditorLocation = (file: string, line: number, column?: number) => void

export type DocumentSymbolsState = {
  symbols: LspDocumentSymbol[]
  error: Message | null
  source: OutlineSource
  revision: string
  supported: boolean
  partial: boolean
  unsupportedLanguage: string | null
}

function toLspDocSymbol(sym: FileOutlineSymbol): LspDocumentSymbol {
  return {
    name: sym.name,
    kind: typeof sym.kind === 'number' ? sym.kind : 12,
    range: sym.range,
    selectionRange: sym.selectionRange,
    ...(sym.children?.length ? { children: sym.children.map(toLspDocSymbol) } : {})
  }
}

export function useDocumentSymbols(projectId: string, editor: ActiveEditor | null): DocumentSymbolsState {
  const [result, setResult] = useState<{
    editor: ActiveEditor | null
    symbols: LspDocumentSymbol[]
    error: Message | null
    source: OutlineSource
    revision: string
    supported: boolean
    partial: boolean
    unsupportedLanguage: string | null
  }>({
    editor: null,
    symbols: [],
    error: null,
    source: 'lsp',
    revision: '',
    supported: true,
    partial: false,
    unsupportedLanguage: null
  })
  useEffect(() => {
    if (!editor) return
    let live = true
    let serial = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = () => {
      const request = ++serial
      const text = editor.text()
      const revision = computeTextRevision(text)
      const cst = buildFallbackOutline(text, editor.file, revision)
      const api = window.nexgraph?.lsp?.documentSymbols
      const outlineApi = window.nexgraph?.graph?.fileOutline
      if (!api) {
        if (cst.symbols.length === 0 && !cst.supported && outlineApi) {
          void Promise.resolve().then(() => outlineApi(projectId, editor.file)).then((outline) => {
            if (!live || request !== serial) return
            const engineSyms = normalizeDocumentSymbols((outline.symbols ?? []).map(toLspDocSymbol))
            if (outline.supported && engineSyms.length > 0) {
              setResult({
                editor,
                symbols: engineSyms,
                error: null,
                source: 'cst',
                revision,
                supported: true,
                partial: false,
                unsupportedLanguage: null
              })
              return
            }
            setResult({
              editor,
              symbols: cst.symbols,
              error: null,
              source: 'cst',
              revision,
              supported: cst.supported,
              partial: !!cst.partial,
              unsupportedLanguage: cst.unsupportedLanguage ?? null
            })
          }).catch(() => {
            if (!live || request !== serial) return
            setResult({
              editor,
              symbols: cst.symbols,
              error: null,
              source: 'cst',
              revision,
              supported: cst.supported,
              partial: !!cst.partial,
              unsupportedLanguage: cst.unsupportedLanguage ?? null
            })
          })
          return
        }
        setResult({
          editor,
          symbols: cst.symbols,
          error: null,
          source: 'cst',
          revision,
          supported: cst.supported,
          partial: !!cst.partial,
          unsupportedLanguage: cst.unsupportedLanguage ?? null
        })
        return
      }
      void Promise.resolve().then(() => api(projectId, editor.file, text)).then((symbols) => {
        if (!live || request !== serial) return
        const currentRev = computeTextRevision(editor.text())
        if (currentRev !== revision) return
        const lspCandidate = {
          revision,
          source: 'lsp' as const,
          symbols: normalizeDocumentSymbols(symbols),
          supported: true,
          partial: false
        }
        const picked = pickRevisionMatchedOutline(revision, [lspCandidate, cst]) ?? cst
        setResult({
          editor,
          symbols: picked.symbols,
          error: null,
          source: picked.source,
          revision,
          supported: picked.supported,
          partial: !!picked.partial,
          unsupportedLanguage: picked.unsupportedLanguage ?? null
        })
      }).catch((error: unknown) => {
        if (!live || request !== serial) return
        const currentRev = computeTextRevision(editor.text())
        if (currentRev !== revision) return
        if (cst.symbols.length > 0 || !cst.supported) {
          setResult({
            editor,
            symbols: cst.symbols,
            error: null,
            source: 'cst',
            revision,
            supported: cst.supported,
            partial: !!cst.partial,
            unsupportedLanguage: cst.unsupportedLanguage ?? null
          })
          return
        }
        setResult({
          editor,
          symbols: [],
          error: errorMsg(error),
          source: 'lsp',
          revision,
          supported: cst.supported,
          partial: false,
          unsupportedLanguage: cst.unsupportedLanguage ?? null
        })
      })
    }
    load()
    const off = editor.handle.watchChanges?.(() => {
      serial++
      clearTimeout(timer)
      timer = setTimeout(load, 200)
    })
    return () => { live = false; clearTimeout(timer); off?.() }
  }, [projectId, editor])
  return result.editor === editor
    ? {
        symbols: result.symbols,
        error: result.error,
        source: result.source,
        revision: result.revision,
        supported: result.supported,
        partial: result.partial,
        unsupportedLanguage: result.unsupportedLanguage
      }
    : { symbols: [], error: null, source: 'lsp', revision: '', supported: true, partial: false, unsupportedLanguage: null }
}

function symbolMatches(symbol: LspDocumentSymbol, query: string): boolean {
  return !!fuzzyMatch(query, symbol.name) || !!symbol.children?.some((child) => symbolMatches(child, query))
}

const symbolKey = (symbol: LspDocumentSymbol): string =>
  `${symbol.kind}:${symbol.name}:${symbol.range.start.line}:${symbol.range.start.character}:${symbol.range.end.line}:${symbol.range.end.character}`

function allKeys(symbols: readonly LspDocumentSymbol[]): string[] {
  return symbols.flatMap((symbol) => [symbolKey(symbol), ...allKeys(symbol.children ?? [])])
}

/** Khoá của nút đang chứa con trỏ và các nút cha, để tự mở đường tới ký hiệu đó. */
function symbolPath(symbols: readonly LspDocumentSymbol[], target: LspDocumentSymbol): string[] {
  for (const symbol of symbols) {
    if (symbol === target) return [symbolKey(symbol)]
    const nested = symbolPath(symbol.children ?? [], target)
    if (nested.length) return [symbolKey(symbol), ...nested]
  }
  return []
}

interface ListProps {
  symbols: LspDocumentSymbol[]
  query: string
  collapsed: string[]
  active: LspDocumentSymbol | null
  onPick: (symbol: LspDocumentSymbol) => void
  onToggle: (key: string) => void
  register: (key: string, node: HTMLButtonElement | null) => void
}

function keysBeyondDepth(symbols: readonly LspDocumentSymbol[], maxDepth: number, depth = 0): string[] {
  const out: string[] = []
  for (const symbol of symbols) {
    const children = symbol.children ?? []
    if (children.length > 0) {
      if (depth >= maxDepth) out.push(symbolKey(symbol))
      out.push(...keysBeyondDepth(children, maxDepth, depth + 1))
    }
  }
  return out
}

const hasRealSymbolLocation = (symbol: LspDocumentSymbol, source?: OutlineSource): boolean =>
  source !== 'summary' && symbol.selectionRange.start.line >= 0 && symbol.range.start.line >= 0

function SymbolList({ symbols, query, collapsed, active, source, onPick, onToggle, register }: ListProps & { source?: OutlineSource }) {
  return <ul>{symbols.filter((symbol) => symbolMatches(symbol, query)).map((symbol) => {
    const key = symbolKey(symbol)
    const children = symbol.children ?? []
    const isCollapsed = collapsed.includes(key)
    const canJump = hasRealSymbolLocation(symbol, source)
    return <li key={key}>
      <span className="outline-row">
        {children.length > 0 && <button type="button" aria-expanded={!isCollapsed} aria-label={`${isCollapsed ? tr('Mở rộng') : tr('Thu gọn')} ${symbol.name}`} onClick={() => onToggle(key)}>{isCollapsed ? '▸' : '▾'}</button>}
        <button
          ref={(node) => register(key, node)}
          type="button"
          disabled={!canJump}
          className={active === symbol ? 'outline-active' : undefined}
          style={active === symbol ? { background: 'var(--accent-soft)' } : undefined}
          data-symbol-key={key}
          title={canJump ? symbol.name : tr('{name} (bản tóm tắt không có dòng nguồn)', { name: symbol.name })}
          onClick={() => { if (canJump) onPick(symbol) }}
        >{symbol.name}</button>
      </span>
      {children.length > 0 && !isCollapsed && <SymbolList symbols={children} query={query} collapsed={collapsed} active={active} source={source} onPick={onPick} onToggle={onToggle} register={register} />}
    </li>
  })}</ul>
}

type PinnedOutline = { editor: ActiveEditor; symbols: LspDocumentSymbol[]; error: Message | null; source?: OutlineSource; supported?: boolean; partial?: boolean; unsupportedLanguage?: string | null }

interface DiffHunkSpan {
  id: string
  header: string
  startLine: number
  endLine: number
}

function parseHunkSpan(hunk: GitHunk): DiffHunkSpan {
  const m = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(hunk.header)
  const startLine = m ? Math.max(1, Number(m[1])) : Math.max(1, hunk.newStart || 1)
  const count = m && m[2] !== undefined ? Math.max(1, Number(m[2])) : 1
  return {
    id: hunk.id,
    header: hunk.header,
    startLine,
    endLine: startLine + count - 1
  }
}

export function EditorLineAffordance({
  projectId,
  editor,
  line,
  activeSymbol,
  onOpenImpact,
  onOpenDiff,
  onOpenCode
}: {
  projectId?: string
  editor: ActiveEditor
  line: number
  activeSymbol: LspDocumentSymbol | null
  onOpenImpact?: (nodeId: string, context?: { file: string; line: number }) => void
  onOpenDiff?: (file: string, line: number) => void
  onOpenCode?: OpenEditorLocation
}) {
  const [hunks, setHunks] = useState<DiffHunkSpan[]>([])
  const [overlayOpen, setOverlayOpen] = useState(false)
  const [annotationsOpen, setAnnotationsOpen] = useState(false)
  const [sliceOverlay, setSliceOverlay] = useState<{ slice: TaintSliceResult | null; enabled: boolean } | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [locatedNode, setLocatedNode] = useState<GraphNode | null>(null)
  const [impact, setImpact] = useState<NodeImpact | null>(null)
  const [testsRes, setTestsRes] = useState<TestsForResult | null>(null)
  const hunkSeq = useRef(0)
  const impactSeq = useRef(0)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const initial = getActiveTaintSlice(projectId)
    setSliceOverlay(initial ? { slice: initial.slice, enabled: initial.enabled } : null)
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId?: string; slice?: TaintSliceResult | null; enabled?: boolean }>).detail
      if (!detail || (projectId && detail.projectId && detail.projectId !== projectId)) return
      setSliceOverlay({ slice: detail.slice ?? null, enabled: Boolean(detail.enabled) })
    }
    window.addEventListener('nexgraph:taint-slice', handler)
    return () => window.removeEventListener('nexgraph:taint-slice', handler)
  }, [projectId])

  const taintSlicePlan = useMemo(() => {
    const totalLines = editor.handle.getLineCount?.() ?? editor.text().split('\n').length
    return computeTaintSliceLinePlan({
      slice: sliceOverlay?.slice ?? null,
      currentFile: editor.file,
      totalLines,
      enabled: Boolean(sliceOverlay?.enabled)
    })
  }, [editor, sliceOverlay])

  // Taint slice Monaco decorations thuộc quyền sở hữu duy nhất của EditorTab;
  // EditorLineAffordance chỉ hiển thị chip tóm tắt và phát sự kiện tắt lát cắt.

  useEffect(() => {
    const hunksFn = window.nexgraph?.git?.hunks
    if (!projectId || typeof hunksFn !== 'function') {
      setHunks([])
      return
    }
    const req = ++hunkSeq.current
    void hunksFn(projectId, editor.file, false)
      .then((list) => {
        if (req !== hunkSeq.current) return
        setHunks(list.map(parseHunkSpan))
      })
      .catch(() => {
        if (req !== hunkSeq.current) return
        setHunks([])
      })
    return () => { hunkSeq.current++ }
  }, [projectId, editor.file])

  const activeHunk = useMemo(
    () => hunks.find((h) => line >= h.startLine && line <= h.endLine) ?? null,
    [hunks, line]
  )

  useEffect(() => {
    if (!editor.handle.setLineNote) return
    if (activeHunk) {
      editor.handle.setLineNote(line, `${activeHunk.header}`, 'hunk')
    } else {
      editor.handle.setLineNote(line, null, 'hunk')
    }
    return () => {
      editor.handle.setLineNote?.(line, null, 'hunk')
    }
  }, [editor, line, activeHunk])

  useEffect(() => {
    void projectId
    void editor.file
    void line
    setLocatedNode(null)
    setImpact(null)
    setTestsRes(null)
    setError(null)
  }, [projectId, editor.file, line])

  useEffect(() => {
    if (!overlayOpen || !projectId) return
    const graphApi = window.nexgraph?.graph
    if (!graphApi || typeof graphApi.locate !== 'function') return
    const req = ++impactSeq.current
    setLoading(true)
    setError(null)
    void graphApi.locate(projectId, editor.file, line)
      .then(async (loc) => {
        if (req !== impactSeq.current) return
        const node = loc?.node ?? null
        setLocatedNode(node)
        if (!node) {
          setImpact(null)
          setTestsRes(null)
          return
        }
        const [imp, tests] = await Promise.all([
          typeof graphApi.impactOf === 'function' ? graphApi.impactOf(projectId, node.id) : Promise.resolve(null),
          typeof graphApi.testsFor === 'function' ? graphApi.testsFor(projectId, node.id, { includePaths: true }) : Promise.resolve(null)
        ])
        if (req !== impactSeq.current) return
        setImpact(imp)
        setTestsRes(tests)
      })
      .catch((err: unknown) => {
        if (req !== impactSeq.current) return
        setError(errorMsg(err))
      })
      .finally(() => {
        if (req === impactSeq.current) setLoading(false)
      })
    return () => { impactSeq.current++ }
  }, [overlayOpen, projectId, editor.file, line])

  const jumpHunk = (dir: -1 | 1) => {
    if (hunks.length === 0) return
    const target = dir > 0
      ? (hunks.find((h) => h.startLine > line) ?? hunks[0])
      : ([...hunks].reverse().find((h) => h.startLine < line) ?? hunks[hunks.length - 1])
    if (editor.handle.revealPosition) editor.handle.revealPosition(target.startLine, 1)
    else editor.handle.revealLines(target.startLine, target.endLine)
  }

  useCommand('git.next_change', () => jumpHunk(1), hunks.length > 0)
  useCommand('git.prev_change', () => jumpHunk(-1), hunks.length > 0)

  const handleQuickImpact = () => {
    setOverlayOpen((prev) => !prev)
  }

  const dismissTaintSlice = () => {
    setSliceOverlay(null)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nexgraph:taint-slice', {
        detail: { projectId, slice: null, enabled: false }
      }))
    }
  }

  const tests = testsRes?.tests ?? impact?.tests ?? []

  return (
    <div className="editor-line-affordance" role="region" aria-label={tr('Ngữ cảnh dòng và thay đổi')}>
      <div className="editor-codelens-row" style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', margin: '4px 0' }}>
        <span className="mono small muted" data-testid="editor-cursor-line">
          {editor.file}:{line}{activeSymbol ? ` · ${activeSymbol.name}` : ''}
        </span>
        <button
          type="button"
          className="editor-codelens-btn"
          aria-expanded={overlayOpen}
          onClick={handleQuickImpact}
        >
          {tr('Mở ảnh hưởng nhanh')}
        </button>
        {onOpenDiff && (
          <button type="button" onClick={() => onOpenDiff(editor.file, line)}>
            {tr('Xem diff')}
          </button>
        )}
        {projectId && (
          <button
            type="button"
            aria-expanded={annotationsOpen}
            onClick={() => setAnnotationsOpen((prev) => !prev)}
          >
            {tr('Ghi chú dòng')}
          </button>
        )}
        {taintSlicePlan.active && (
          <button
            type="button"
            onClick={dismissTaintSlice}
            title={tr('Tắt tô lát cắt taint ({n} dòng)', { n: taintSlicePlan.includedLines.length })}
          >
            {tr('Lát cắt: {n} dòng ×', { n: taintSlicePlan.includedLines.length })}
          </button>
        )}
        {hunks.length > 0 && (
          <>
            <button type="button" title={tr('Vùng sửa trước')} onClick={() => jumpHunk(-1)}>
              {tr('Vùng sửa trước')}
            </button>
            <button type="button" title={tr('Vùng sửa sau')} onClick={() => jumpHunk(1)}>
              {tr('Vùng sửa sau')}
            </button>
          </>
        )}
      </div>
      {activeHunk && (
        <p className="muted small mono" role="status">
          {tr('Đang ở vùng sửa {header}', { header: activeHunk.header })}
        </p>
      )}
      {annotationsOpen && projectId && (
        <LineAnnotationGutter
          projectId={projectId}
          relPath={editor.file}
          line={line}
          nodeId={locatedNode?.id ?? null}
          onJumpToLine={(relPath, targetLine) => onOpenCode?.(relPath, targetLine)}
        />
      )}
      {overlayOpen && (
        <section className="editor-impact-overlay" aria-label={tr('Ảnh hưởng tại dòng hiện tại')}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <b className="small">{tr('Ảnh hưởng tại dòng {line}', { line })}</b>
            <button type="button" onClick={() => setOverlayOpen(false)}>{tr('Đóng')}</button>
          </div>
          {loading && <p role="status" className="muted small">{tr('Đang phân tích…')}</p>}
          {error && <p role="alert" className="error small">{msgText(error)}</p>}
          {!loading && !error && locatedNode && (
            <div className="small">
              <div className="mono">{locatedNode.qualified_name || locatedNode.label}</div>
              {onOpenImpact && (
                <button
                  type="button"
                  className="link small"
                  onClick={() => onOpenImpact(locatedNode.id, { file: editor.file, line })}
                >
                  {tr('Mở bảng ảnh hưởng')}
                </button>
              )}
              {impact && (
                <div className="muted">
                  {tr('{n} nút bị ảnh hưởng', { n: impact.impacted.length })}
                </div>
              )}
              {tests.length > 0 ? (
                <ul>
                  {tests.slice(0, 5).map((t) => (
                    <li key={t.id}>
                      {onOpenCode && t.file ? (
                        <button type="button" className="link" onClick={() => onOpenCode(t.file as string, t.match_line ?? t.line_start ?? 1)}>
                          {t.label}
                        </button>
                      ) : (
                        <span>{t.label}</span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (testsRes?.status === 'insufficient_test_index' || impact?.test_status === 'insufficient_test_index') ? (
                <p role="status" className="muted">{tr('Chỉ mục test chưa đủ độ phủ — chưa thể khẳng định không có test.')}</p>
              ) : (
                <p className="muted">{tr('Chưa tìm thấy test liên kết trực tiếp.')}</p>
              )}
            </div>
          )}
          {!loading && !error && !locatedNode && (
            <p className="muted small">{tr('Không xác định ký hiệu tại dòng {line}.', { line })}</p>
          )}
        </section>
      )}
    </div>
  )
}

export function OutlinePanel({
  editor,
  symbols,
  error,
  source = 'lsp',
  supported = true,
  partial = false,
  unsupportedLanguage = null,
  defaultExpandDepth,
  projectId,
  onOpenImpact,
  onOpenDiff,
  onOpenCode
}: {
  editor: ActiveEditor | null
  symbols: LspDocumentSymbol[]
  error: Message | null
  source?: OutlineSource
  supported?: boolean
  partial?: boolean
  unsupportedLanguage?: string | null
  defaultExpandDepth?: number
  projectId?: string
  onOpenImpact?: (nodeId: string, context?: { file: string; line: number }) => void
  onOpenDiff?: (file: string, line: number) => void
  onOpenCode?: OpenEditorLocation
}) {
  const [query, setQuery] = useState('')
  const [pinned, setPinned] = useState<PinnedOutline | null>(null)
  const [collapsed, setCollapsed] = useState<string[]>([])
  const [cursor, setCursor] = useState<{ line: number; character: number } | null>(null)
  const rows = useRef(new Map<string, HTMLButtonElement>())
  const revealed = useRef<string | null>(null)
  const defaultExpandApplied = useRef(false)
  const defaultExpandKey = useRef<string | null>(null)
  const shown = pinned ?? { editor, symbols, error, source, supported, partial, unsupportedLanguage }
  const activeSymbol = cursor ? smallestSymbolAt(shown.symbols, cursor) : null
  const outlineOwnerKey = shown.editor?.file ?? null

  useEffect(() => {
    if (defaultExpandKey.current !== outlineOwnerKey) {
      defaultExpandKey.current = outlineOwnerKey
      defaultExpandApplied.current = false
    }
    if (defaultExpandDepth !== undefined && shouldApplyDefaultExpand(shown.symbols, defaultExpandApplied.current)) {
      setCollapsed(keysBeyondDepth(shown.symbols, defaultExpandDepth))
      defaultExpandApplied.current = true
    }
  }, [outlineOwnerKey, shown.symbols, defaultExpandDepth])

  useEffect(() => {
    revealed.current = null
    const target = shown.editor
    if (!target) { setCursor(null); return }
    const position = target.handle.getPosition?.()
    setCursor(position ? { line: Math.max(0, position.line - 1), character: Math.max(0, position.column - 1) } : null)
    return target.handle.onCursor?.((line, column) => setCursor({ line: line - 1, character: column - 1 }))
  }, [shown.editor])

  useEffect(() => {
    if (!activeSymbol) { revealed.current = null; return }
    const key = symbolKey(activeSymbol)
    if (revealed.current === key) return
    revealed.current = key
    const path = symbolPath(shown.symbols, activeSymbol)
    setCollapsed((current) => path.some((item) => current.includes(item)) ? current.filter((item) => !path.includes(item)) : current)
  }, [activeSymbol, shown.symbols])

  useEffect(() => {
    void shown.symbols
    void collapsed
    if (!activeSymbol) return
    const node = rows.current.get(symbolKey(activeSymbol))
    if (typeof node?.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
  }, [activeSymbol, shown.symbols, collapsed])

  const visible = shown.symbols.filter((symbol) => symbolMatches(symbol, query))
  const keys = allKeys(visible)
  const allCollapsed = keys.length > 0 && keys.every((key) => collapsed.includes(key))
  const sourceTag = shown.source === 'cst' ? 'CST' : shown.source === 'summary' ? tr('Tổng hợp') : 'LSP'
  return <div className="editor-outline">
    <div className="outline-filter" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      <input type="search" aria-label={tr('Tìm ký hiệu')} placeholder={tr('Tìm ký hiệu…')} value={query} onChange={(event) => setQuery(event.target.value)} />
      <button type="button" aria-label={tr('Xóa bộ lọc')} title={tr('Xóa bộ lọc')} disabled={!query} onClick={() => setQuery('')}>✕</button>
    </div>
    <div className="outline-actions" style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 4 }}>
      <button type="button" aria-pressed={!!pinned} disabled={!editor && !pinned} onClick={() => setPinned(pinned ? null : editor ? { editor, symbols, error, source, supported, partial, unsupportedLanguage } : null)}>
        {pinned ? tr('Bỏ ghim') : tr('Ghim editor')}
      </button>
      <button type="button" disabled={keys.length === 0} onClick={() => setCollapsed(allCollapsed ? [] : keys)}>
        {allCollapsed ? tr('Mở rộng tất cả') : tr('Thu gọn tất cả')}
      </button>
      {shown.editor && <span className="outline-source-badge muted" data-outline-source={shown.source ?? 'lsp'}>{sourceTag}</span>}
    </div>
    {shown.editor && (
      <EditorLineAffordance
        projectId={projectId}
        editor={shown.editor}
        line={cursor ? cursor.line + 1 : 1}
        activeSymbol={activeSymbol}
        onOpenImpact={onOpenImpact}
        onOpenDiff={onOpenDiff}
        onOpenCode={onOpenCode}
      />
    )}
    {shown.partial && <p role="status" className="muted">{tr('Tệp có lỗi cú pháp cục bộ — vẫn giữ các phạm vi hợp lệ.')}</p>}
    {!shown.editor ? <p className="muted">{tr('Mở một tệp để xem ký hiệu.')}</p> : shown.error ? <p role="alert">{msgText(shown.error)}</p> :
      shown.supported === false ? <p className="muted">{tr('Ngôn ngữ chưa hỗ trợ outline cấu trúc ({lang}).', { lang: shown.unsupportedLanguage ?? 'unknown' })}</p> :
      shown.symbols.length === 0 ? <p className="muted">{tr('Không có ký hiệu trong tệp.')}</p> :
      <SymbolList symbols={shown.symbols} query={query} collapsed={collapsed} active={activeSymbol} source={shown.source}
        register={(key, node) => { if (node) rows.current.set(key, node); else rows.current.delete(key) }}
        onPick={(symbol) => {
          const { line, character } = symbol.selectionRange.start
          if (shown.editor?.handle.revealPosition) shown.editor.handle.revealPosition(line + 1, character + 1)
          else shown.editor?.handle.revealLines(line + 1)
        }}
        onToggle={(key) => setCollapsed((current) => current.includes(key) ? current.filter((item) => item !== key) : [...current, key])} />}
  </div>
}

const ackKey = (projectId: string) => `nexgraph.diagnostics.ack:${projectId}`
const readAcked = (projectId: string): Set<string> => {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ackKey(projectId)) ?? '[]')
    return new Set(Array.isArray(saved) ? saved.filter((key): key is string => typeof key === 'string') : [])
  } catch { return new Set() }
}

const ORIGIN_LABELS: Record<DiagnosticOrigin, string> = {
  lsp: 'LSP',
  scip: 'SCIP',
  parser: 'Parser',
  ast_rule: 'AST Rule',
  sarif: 'SARIF',
  lint: 'Lint'
}

const toolbarButtonStyle = (active = false): CSSProperties => ({
  width: 'auto',
  display: 'inline-flex',
  flexDirection: 'row',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 4,
  padding: '4px 8px',
  border: '1px solid var(--color-border)',
  borderRadius: 4,
  background: active ? 'var(--accent-soft, var(--track))' : 'var(--color-surface)',
  color: 'var(--color-text)',
  whiteSpace: 'nowrap',
  overflowWrap: 'normal',
  flexShrink: 0
})

const sourceChipStyle = (active = false): CSSProperties => ({
  width: 'auto',
  display: 'inline-flex',
  flexDirection: 'row',
  alignItems: 'center',
  gap: 4,
  padding: '2px 7px',
  border: '1px solid var(--color-border)',
  borderRadius: 4,
  background: active ? 'var(--accent-soft, var(--track))' : 'var(--color-surface)',
  color: 'var(--color-text)',
  fontSize: 11,
  whiteSpace: 'nowrap',
  overflowWrap: 'normal',
  flexShrink: 0
})

function unifiedSeverityLabel(severity: DiagnosticSeverity): string {
  if (severity === 'warning') return tr('Cảnh báo')
  if (severity === 'info') return tr('Thông tin')
  if (severity === 'hint') return tr('Gợi ý')
  return tr('Lỗi')
}

export function DiagnosticsPanel({ projectId, onOpen }: { projectId: string; onOpen: OpenEditorLocation }) {
  const diagnostics = useDiagnostics(projectId)
  const [acked, setAcked] = useState(() => readAcked(projectId))
  const [includeWarnings, setIncludeWarnings] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [studioOpen, setStudioOpen] = useState(false)
  const [selectedOrigins, setSelectedOrigins] = useState<DiagnosticOrigin[]>([])
  const [unifiedResult, setUnifiedResult] = useState<UnifiedDiagnosticsResult | null>(null)
  const [unifiedError, setUnifiedError] = useState<Message | null>(null)
  const unifiedSeq = useRef(0)
  const loaded = useRef(projectId)
  useEffect(() => {
    if (loaded.current === projectId) return
    loaded.current = projectId
    setAcked(readAcked(projectId))
    setSelectedOrigins([])
    setUnifiedResult(null)
    setUnifiedError(null)
  }, [projectId])

  const loadUnified = useCallback(async () => {
    const unifiedApi = window.nexgraph?.lsp?.unifiedDiagnostics
    if (typeof unifiedApi !== 'function') {
      setUnifiedResult(null)
      setUnifiedError(null)
      return
    }
    const req = ++unifiedSeq.current
    try {
      const res = await unifiedApi(projectId)
      if (req !== unifiedSeq.current) return
      setUnifiedResult(res)
      setUnifiedError(null)
    } catch (err) {
      if (req !== unifiedSeq.current) return
      setUnifiedError(errorMsg(err))
    }
  }, [projectId])

  useEffect(() => {
    void diagnostics
    void loadUnified()
    return () => { unifiedSeq.current++ }
  }, [diagnostics, loadUnified])

  const hasUnifiedApi = typeof window.nexgraph?.lsp?.unifiedDiagnostics === 'function'
  const dedupedUnified = useMemo(
    () => (unifiedResult ? deduplicateUnifiedDiagnostics(unifiedResult) : null),
    [unifiedResult]
  )
  const filteredUnified = useMemo(() => {
    if (!dedupedUnified) return null
    const byOrigin = selectedOrigins.length > 0
      ? filterUnifiedDiagnosticsByOrigins(dedupedUnified, selectedOrigins)
      : dedupedUnified
    const items = includeWarnings
      ? byOrigin.items
      : byOrigin.items.filter((item) => item.severity !== 'warning')
    const byFile = new Map<string, UnifiedDiagnosticItem[]>()
    for (const item of items) {
      const list = byFile.get(item.file) ?? []
      list.push(item)
      byFile.set(item.file, list)
    }
    return [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [dedupedUnified, selectedOrigins, includeWarnings])

  const files = Object.entries(diagnostics)
    .map(([file, items]) => [file, includeWarnings ? items : items.filter((item) => item.severity !== 2)] as [string, LspDiagnostic[]])
    .filter(([, items]) => items.length > 0)
    .sort(([a], [b]) => a.localeCompare(b))

  const refresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await refreshDiagnostics(projectId)
      await loadUnified()
    } finally {
      setRefreshing(false)
    }
  }
  const toggleOriginFilter = (origin: DiagnosticOrigin) => {
    setSelectedOrigins((prev) =>
      prev.includes(origin) ? prev.filter((item) => item !== origin) : [...prev, origin]
    )
  }
  const acknowledge = (file: string, line: number) => {
    const next = new Set(acked).add(`${file}:${line}`)
    setAcked(next)
    try { localStorage.setItem(ackKey(projectId), JSON.stringify([...next])) } catch { /* chỉ là tuỳ chọn */ }
  }
  const row = (file: string, item: LspDiagnostic, seen: boolean, index: number) => {
    const { line, character } = item.range.start
    const severity = item.severity === 2 ? tr('Cảnh báo') : item.severity === 3 ? tr('Thông tin') : item.severity === 4 ? tr('Gợi ý') : tr('Lỗi')
    return <li key={`${line}:${character}:${index}`} className={seen ? 'diagnostic-seen' : undefined} style={seen ? { opacity: 0.6 } : undefined}>
      <button type="button" onClick={() => onOpen(file, line + 1, character + 1)}>
        <span>{severity}: {item.message}</span><small>{line + 1}:{character + 1}{item.source ? ` · ${item.source}` : ''}</small>
      </button>
      {!seen && <button type="button" onClick={() => acknowledge(file, line)}>{tr('Đã xem')}</button>}
    </li>
  }
  const unifiedRow = (item: UnifiedDiagnosticItem, seen: boolean) => {
    const zeroBasedLine = Math.max(0, item.range.start_line - 1)
    const severity = unifiedSeverityLabel(item.severity)
    const originText = item.origins.map((origin) => ORIGIN_LABELS[origin] ?? origin).join(' · ')
    return <li key={item.id} data-origins={item.origins.join(',')} className={seen ? 'diagnostic-seen' : undefined} style={seen ? { opacity: 0.6 } : undefined}>
      <button type="button" onClick={() => onOpen(item.file, item.range.start_line, item.range.start_col)}>
        <span>{severity}: {item.message}</span>
        <small>
          {item.range.start_line}:{item.range.start_col} · {originText}
          {item.rule_id ? ` · ${item.rule_id}` : ''}
          {item.working_tree_status === 'stale' ? ` · ${tr('Cũ')}` : ''}
        </small>
        {item.source_evidences.length > 1 && (
          <small>
            {tr('Xác nhận bởi {n} nguồn: {evidences}', {
              n: item.source_evidences.length,
              evidences: item.source_evidences.map((ev) => `${ORIGIN_LABELS[ev.origin] ?? ev.origin}${ev.rule_id ? ` (${ev.rule_id})` : ''}`).join(', ')
            })}
          </small>
        )}
      </button>
      {!seen && <button type="button" onClick={() => acknowledge(item.file, zeroBasedLine)}>{tr('Đã xem')}</button>}
    </li>
  }

  const useUnifiedView = hasUnifiedApi && filteredUnified !== null

  return <div className="editor-diagnostics">
    <div
      className="editor-tool-actions"
      style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-start', alignItems: 'center', gap: '6px', margin: '6px 0' }}
    >
      <button type="button" aria-pressed={includeWarnings} title={tr('Bao gồm cảnh báo')}
        style={toolbarButtonStyle(includeWarnings)}
        onClick={() => setIncludeWarnings((value) => !value)}>{tr('Bao gồm cảnh báo')}</button>
      <button type="button" disabled={refreshing} title={tr('Làm mới chẩn đoán')} aria-label={tr('Làm mới chẩn đoán')}
        style={toolbarButtonStyle(false)}
        onClick={() => void refresh()}>{refreshing ? tr('Đang làm mới…') : tr('Làm mới')}</button>
      <button type="button" aria-pressed={studioOpen} title={tr('Mở Rule Studio kiểm thử luật AST')}
        style={toolbarButtonStyle(studioOpen)}
        onClick={() => setStudioOpen((v) => !v)}>{tr('Rule Studio AST')}</button>
    </div>
    {hasUnifiedApi && (
      <div
        className="diagnostics-origin-filters"
        role="group"
        aria-label={tr('Lọc theo nguồn chẩn đoán')}
        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', margin: '0 0 8px' }}
      >
        <button
          type="button"
          aria-pressed={selectedOrigins.length === 0}
          style={sourceChipStyle(selectedOrigins.length === 0)}
          onClick={() => setSelectedOrigins([])}
        >
          {tr('Tất cả nguồn')}
        </button>
        {ALL_DIAGNOSTIC_ORIGINS.map((origin) => {
          const count = dedupedUnified?.counts_by_origin[origin] ?? 0
          const active = selectedOrigins.includes(origin)
          return (
            <button
              key={origin}
              type="button"
              aria-pressed={active}
              style={sourceChipStyle(active)}
              onClick={() => toggleOriginFilter(origin)}
            >
              {ORIGIN_LABELS[origin]} ({count})
            </button>
          )
        })}
      </div>
    )}
    {unifiedError && (
      <p role="alert" className="error small">{msgText(unifiedError)}</p>
    )}
    {studioOpen && <RuleStudioPanel projectId={projectId} onOpenLocation={onOpen} />}
    {useUnifiedView ? (
      filteredUnified.length === 0 ? <p className="muted">{tr('Không có lỗi trong dự án')}</p> : filteredUnified.map(([file, items]) => {
        const unseen = items.filter((item) => !acked.has(`${file}:${Math.max(0, item.range.start_line - 1)}`))
        const seen = items.filter((item) => acked.has(`${file}:${Math.max(0, item.range.start_line - 1)}`))
        return <section key={file}>
          <h3 title={file}>
            <span className="diag-file-name">{file}</span>
            <small>({unseen.length})</small>
          </h3>
          <ul aria-label={tr('Chưa xem')}>{unseen.map((item) => unifiedRow(item, false))}</ul>
          {seen.length > 0 && <>
            <h4>{tr('Đã xem')} ({seen.length})</h4>
            <ul aria-label={tr('Đã xem')}>{seen.map((item) => unifiedRow(item, true))}</ul>
          </>}
        </section>
      })
    ) : (
      files.length === 0 ? <p className="muted">{tr('Không có lỗi trong dự án')}</p> : files.map(([file, items]) => {
        const unseen = items.filter((item) => !acked.has(`${file}:${item.range.start.line}`))
        const seen = items.filter((item) => acked.has(`${file}:${item.range.start.line}`))
        return <section key={file}>
          <h3 title={file}>
            <span className="diag-file-name">{file}</span>
            <small>({unseen.length})</small>
          </h3>
          <ul aria-label={tr('Chưa xem')}>{unseen.map((item, index) => row(file, item, false, index))}</ul>
          {seen.length > 0 && <>
            <h4>{tr('Đã xem')} ({seen.length})</h4>
            <ul aria-label={tr('Đã xem')}>{seen.map((item, index) => row(file, item, true, index))}</ul>
          </>}
        </section>
      })
    )}
  </div>
}
