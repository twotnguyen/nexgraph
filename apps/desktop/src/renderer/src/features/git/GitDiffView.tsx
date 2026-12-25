import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { GitCommit, GitHunk } from '@nexgraph/contracts/api'
import type { GraphNode, NodeImpact, TestsForResult } from '@nexgraph/contracts/graph-types'
import { createDiffEditor, languageFor } from '../editor/monaco'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { Icon } from '../../shared/ui/icons'
import { errorMsg } from '../../shared/lib/errorText'
import { tr } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import {
  classifyDiffCursorTests,
  findSymbolLabelAtLine,
  parseGitHunkRange,
  type CursorImpactResolution,
  type DiffSide
} from './GitDiffViewCursor'

export interface GitDiffViewProps {
  projectId: string
  file: string
  staged: boolean
  rev?: string
  from?: string
  onClose: () => void
  onOpenFile: () => void
  onOpenNode?: (nodeId: string) => void
  onOpenCode?: (file: string, line?: number) => void
  onAskNex?: (text: string) => void
  initialCursor?: { side?: DiffSide; line?: number } | null
}

type DiffSidesState = {
  before: string | null
  after: string
  missingBaseSnapshot?: boolean
}

const evidenceLabel = (kind: string): string => {
  if (kind === 'direct') return tr('Trực tiếp')
  if (kind === 'via_caller') return tr('Gián tiếp qua caller')
  if (kind === 'import_only') return tr('Chỉ import (chưa chắc)')
  return tr('Khớp văn bản')
}

/** Thẻ diff Git, gồm các khối có thể stage hoặc bỏ stage riêng và ánh xạ con trỏ hunk hai phía. */
export function GitDiffView({
  projectId,
  file,
  staged,
  rev,
  from,
  onClose,
  onOpenFile,
  onOpenNode,
  onOpenCode,
  onAskNex,
  initialCursor
}: GitDiffViewProps) {
  const host = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<Message | null>(null)
  const [actionError, setActionError] = useState<Message | null>(null)
  const [hunks, setHunks] = useState<GitHunk[]>([])
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  const [baseChoice, setBaseChoice] = useState<string | undefined>(undefined)
  const [baseOptions, setBaseOptions] = useState<GitCommit[]>([])
  const [diffSides, setDiffSides] = useState<DiffSidesState | null>(null)
  const [cursorSide, setCursorSide] = useState<DiffSide>(initialCursor?.side ?? 'right')
  const [cursorLine, setCursorLine] = useState<number>(Math.max(1, initialCursor?.line ?? 1))
  const [activeHunkId, setActiveHunkId] = useState<string | null>(null)
  const [overlayOpen, setOverlayOpen] = useState(false)
  const [cursorLoading, setCursorLoading] = useState(false)
  const [cursorError, setCursorError] = useState<Message | null>(null)
  const [cursorResolution, setCursorResolution] = useState<CursorImpactResolution | null>(null)
  const cursorReqSeq = useRef(0)
  const cursorSideRef = useRef<DiffSide>(cursorSide)
  const initialLineRef = useRef<number | undefined>(initialCursor?.line)
  cursorSideRef.current = cursorSide
  initialLineRef.current = initialCursor?.line

  const effectiveRef = useMemo(() => rev ?? baseChoice ?? 'HEAD', [rev, baseChoice])
  const parsedHunks = useMemo(() => hunks.map(parseGitHunkRange), [hunks])

  useEffect(() => {
    if (rev !== undefined) return
    let live = true
    void window.nexgraph.git?.history(projectId, false).then((commits) => {
      if (live) setBaseOptions(commits.slice(0, 8))
    }).catch(() => {})
    return () => { live = false }
  }, [projectId, rev])

  useEffect(() => {
    if (rev !== undefined) return
    const off = window.nexgraph.index.onEvent((event) => {
      if (event.type === 'changes_updated' && event.project_id === projectId) setRevision((n) => n + 1)
    })
    const onGitChange = (event: Event) => {
      if ((event as CustomEvent<string>).detail === projectId) setRevision((n) => n + 1)
    }
    window.addEventListener('nexgraph:git-changed', onGitChange)
    return () => { off(); window.removeEventListener('nexgraph:git-changed', onGitChange) }
  }, [projectId, rev])

  useEffect(() => {
    void projectId
    void file
    void staged
    void rev
    void from
    setActionError(null)
  }, [projectId, file, staged, rev, from])

  useEffect(() => {
    void revision
    let live = true
    let handle: { dispose(): void } | null = null
    setHunks([])
    setDiffSides(null)
    setError(null)
    const api = window.nexgraph.git
    if (!api) {
      setError(msg('Git không dùng được ở chế độ này.'))
      return () => { live = false }
    }
    const sides = rev === undefined ? api.diff(projectId, file, staged, baseChoice) : api.commitDiff(projectId, rev, file, from)
    void sides.then((result) => {
      if (!live) return
      const resExt = result as { before?: string | null; after?: string; missingBaseSnapshot?: boolean }
      const beforeMissing = resExt.missingBaseSnapshot === true || resExt.before === null || resExt.before === undefined
      setDiffSides({
        before: typeof resExt.before === 'string' ? resExt.before : null,
        after: resExt.after ?? '',
        missingBaseSnapshot: beforeMissing
      })
      if (host.current && typeof resExt.before === 'string') {
        handle = createDiffEditor(host.current, { before: resExt.before, after: resExt.after ?? '', language: languageFor(file) })
      }
    }).catch((e: unknown) => {
      if (!live) return
      setDiffSides({ before: null, after: '', missingBaseSnapshot: true })
      setError(errorMsg(e))
    })
    if (rev === undefined && baseChoice === undefined) {
      void api.hunks(projectId, file, staged).then((result) => {
        if (!live) return
        setHunks(result)
        if (result.length > 0 && !initialLineRef.current) {
          const first = parseGitHunkRange(result[0])
          setActiveHunkId(first.id)
          setCursorLine(cursorSideRef.current === 'left' ? first.oldStart : first.newStart)
        }
      }).catch((e: unknown) => { if (live) setError(errorMsg(e)) })
    }
    return () => { live = false; handle?.dispose() }
  }, [projectId, file, staged, rev, from, baseChoice, revision])

  const resolveCursor = useCallback(async (side: DiffSide, line: number, refName: string | null) => {
    const reqId = ++cursorReqSeq.current
    const cursor = { file, ref: refName, side, line }

    // Khi xem bản cũ (`side === 'left'`), chờ kết quả diff trả về nếu đang tải để không bỏ sót thiếu snapshot hoặc nhãn lịch sử.
    if (side === 'left' && !diffSides && window.nexgraph?.git && !error) {
      setCursorLoading(true)
      setCursorError(null)
      return
    }

    // Khi xem bản cũ (`side === 'left'`) mà thiếu snapshot `base`: báo cảnh báo, TUYỆT ĐỐI không thay bằng working tree.
    if (side === 'left' && diffSides && (diffSides.missingBaseSnapshot || diffSides.before === null)) {
      if (reqId !== cursorReqSeq.current) return
      setCursorLoading(false)
      setCursorError(null)
      setCursorResolution({
        cursor,
        symbolLabel: null,
        symbolNode: null,
        impact: null,
        classifiedTests: [],
        testStatus: 'insufficient_test_index',
        missingBaseSnapshot: true,
        sourceKind: 'missing'
      })
      return
    }

    const graphApi = window.nexgraph?.graph
    const historicalLabel = side === 'left' ? findSymbolLabelAtLine(diffSides?.before, line) : null
    if (!graphApi) {
      setCursorLoading(false)
      setCursorError(null)
      setCursorResolution({
        cursor,
        symbolLabel: historicalLabel,
        symbolNode: null,
        impact: null,
        classifiedTests: [],
        testStatus: 'no_linked_tests',
        missingBaseSnapshot: false,
        sourceKind: side === 'left' ? 'snapshot' : 'graph_db'
      })
      return
    }

    setCursorLoading(true)
    setCursorError(null)
    try {
      let resolvedNode: GraphNode | null = null
      let impactRes: NodeImpact | null = null
      let testsRes: TestsForResult | null = null
      let statsRes: { nodes_by_kind?: Record<string, number>; edges_by_type?: Record<string, number> } | null = null

      if (side === 'right') {
        if (typeof graphApi.locate === 'function') {
          const located = await graphApi.locate(projectId, file, line)
          if (reqId !== cursorReqSeq.current) return
          resolvedNode = located?.node ?? null
        }
      } else if (side === 'left') {
        // Phía bản cũ (`side === 'left'`): KHÔNG tra working-tree locate/search (dễ khớp nhầm symbol đã sửa/xoá);
        // luôn hỏi trực tiếp impactOf theo anchor bản cũ (dùng historicalLabel làm nhãn dự phòng hiển thị).
        const [leftImpact, leftStats] = await Promise.all([
          typeof graphApi.impactOf === 'function'
            ? graphApi.impactOf(projectId, undefined, {
                anchor: { kind: 'diff_line', file, line, side: 'left', ...(refName ? { ref: refName } : {}) },
                diffScope: staged ? 'staged' : 'unstaged'
              })
            : Promise.resolve<NodeImpact | null>(null),
          typeof graphApi.stats === 'function' ? graphApi.stats(projectId) : Promise.resolve(null)
        ])
        if (reqId !== cursorReqSeq.current) return
        impactRes = leftImpact
        statsRes = leftStats
        if (impactRes?.missing_base_snapshot) {
          setCursorResolution({
            cursor,
            symbolLabel: null,
            symbolNode: null,
            impact: impactRes,
            classifiedTests: [],
            testStatus: 'insufficient_test_index',
            missingBaseSnapshot: true,
            sourceKind: 'missing'
          })
          return
        }
        resolvedNode = impactRes?.node ?? null
      }

      if (resolvedNode) {
        const [imp, tests, st] = await Promise.all([
          impactRes
            ? Promise.resolve(impactRes)
            : (typeof graphApi.impactOf === 'function'
                ? graphApi.impactOf(projectId, resolvedNode.id, {
                    anchor: { kind: 'diff_line', node_id: resolvedNode.id, file, line, side, ...(refName ? { ref: refName } : {}) },
                    diffScope: staged ? 'staged' : 'unstaged'
                  })
                : Promise.resolve<NodeImpact | null>(null)),
          typeof graphApi.testsFor === 'function'
            ? graphApi.testsFor(projectId, resolvedNode.id, { includePaths: true })
            : Promise.resolve<TestsForResult | null>(null),
          statsRes
            ? Promise.resolve(statsRes)
            : (typeof graphApi.stats === 'function' ? graphApi.stats(projectId) : Promise.resolve(null))
        ])
        if (reqId !== cursorReqSeq.current) return
        impactRes = imp
        testsRes = tests
        statsRes = st
      } else if (!statsRes && typeof graphApi.stats === 'function') {
        statsRes = await graphApi.stats(projectId)
        if (reqId !== cursorReqSeq.current) return
      }

      const hasIndexedTests = statsRes
        ? ((statsRes.nodes_by_kind?.test ?? 0) > 0 || (statsRes.edges_by_type?.TESTED_BY ?? 0) > 0)
        : false
      const { classifiedTests, testStatus: rawStatus } = classifyDiffCursorTests(testsRes, impactRes, hasIndexedTests)
      const testStatus = classifiedTests.length === 0 && impactRes?.test_status === 'insufficient_test_index'
        ? 'insufficient_test_index'
        : rawStatus
      const impactSym = impactRes?.symbol as { qualified_name?: string; label?: string } | null | undefined
      setCursorResolution({
        cursor,
        symbolLabel: resolvedNode?.qualified_name || resolvedNode?.label || impactSym?.qualified_name || impactSym?.label || historicalLabel,
        symbolNode: resolvedNode,
        impact: impactRes,
        classifiedTests,
        testStatus,
        missingBaseSnapshot: Boolean(impactRes?.missing_base_snapshot),
        sourceKind: side === 'left' ? 'snapshot' : 'graph_db'
      })
    } catch (e: unknown) {
      if (reqId !== cursorReqSeq.current) return
      setCursorError(errorMsg(e))
    } finally {
      if (reqId === cursorReqSeq.current) setCursorLoading(false)
    }
  }, [projectId, file, diffSides, staged, error])

  useEffect(() => {
    void resolveCursor(cursorSide, cursorLine, effectiveRef)
    return () => {
      cursorReqSeq.current++
    }
  }, [resolveCursor, cursorSide, cursorLine, effectiveRef])

  const selectHunk = (hunk: GitHunk) => {
    const parsed = parseGitHunkRange(hunk)
    setActiveHunkId(parsed.id)
    setCursorLine(cursorSide === 'left' ? parsed.oldStart : parsed.newStart)
  }

  const switchSide = (nextSide: DiffSide) => {
    setCursorSide(nextSide)
    if (activeHunkId) {
      const currentHunk = parsedHunks.find((h) => h.id === activeHunkId)
      if (currentHunk) {
        setCursorLine(nextSide === 'left' ? currentHunk.oldStart : currentHunk.newStart)
      }
    }
  }

  const applyHunk = async (id: string) => {
    const api = window.nexgraph.git
    if (!api || busy) return
    setBusy(true)
    setActionError(null)
    try {
      await api.applyHunk(projectId, file, staged, id)
      window.dispatchEvent(new CustomEvent('nexgraph:git-changed', { detail: projectId }))
    } catch (e) {
      setActionError(errorMsg(e))
      setRevision((n) => n + 1)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="code-viewer editor-tab git-diff">
      <header className="code-head">
        <span className="editor-path mono" title={file}><FileTypeIcon name={file} size={14} /> {file} <span className="muted">· {rev !== undefined ? `commit ${rev.slice(0, 7)}` : baseChoice !== undefined ? tr('so với {base}', { base: baseChoice.slice(0, 7) }) : staged ? tr('đã stage') : tr('chưa stage')}</span></span>
        <span className="ws-editor-actions">
          {rev === undefined && <label className="git-diff-base">{tr('Base')}{' '}
            <select aria-label={tr('Base để so sánh')} value={baseChoice ?? ''} onChange={(event) => setBaseChoice(event.target.value || undefined)}>
              <option value="">{tr('HEAD')}</option>
              {baseChoice && !baseOptions.some((commit) => commit.sha === baseChoice) && <option value={baseChoice}>{baseChoice.slice(0, 7)}</option>}
              {baseOptions.map((commit) => <option key={commit.sha} value={commit.sha}>{commit.sha.slice(0, 7)} {commit.subject}</option>)}
            </select>
          </label>}
          <button
            type="button"
            className="btn-action git-cursor-impact-btn"
            aria-expanded={overlayOpen}
            onClick={() => setOverlayOpen((prev) => !prev)}
          >
            {tr('Ảnh hưởng tại con trỏ')}
          </button>
          <button type="button" className="ws-icon-button" aria-label={tr('Mở tệp')} title={tr('Mở tệp')} onClick={onOpenFile}><Icon name="pencil" size={15} /></button>
          <button type="button" className="ws-icon-button" aria-label={tr('Đóng diff')} title={tr('Đóng diff')} onClick={onClose}><Icon name="close" size={15} /></button>
        </span>
      </header>
      <div className="git-cursor-bar" role="region" aria-label={tr('Con trỏ diff hai phía')}>
        <span className="mono small" data-testid="git-diff-cursor-coord">
          {file}:{cursorLine} ({cursorSide === 'left' ? tr('bên trái · bản cũ') : tr('bên phải · bản mới')} · {effectiveRef ? effectiveRef.slice(0, 7) : 'HEAD'})
        </span>
        <span className="git-cursor-controls">
          <button type="button" aria-pressed={cursorSide === 'left'} onClick={() => switchSide('left')}>
            {tr('Phía cũ (trái)')}
          </button>
          <button type="button" aria-pressed={cursorSide === 'right'} onClick={() => switchSide('right')}>
            {tr('Phía mới (phải)')}
          </button>
          <label className="small">
            {tr('Dòng')}{' '}
            <input
              type="number"
              min={1}
              aria-label={tr('Dòng con trỏ diff')}
              value={cursorLine}
              onChange={(event) => {
                const n = Number(event.target.value)
                if (Number.isFinite(n) && n >= 1) setCursorLine(Math.trunc(n))
              }}
            />
          </label>
        </span>
        {cursorResolution?.symbolLabel && (
          <span className="mono small git-cursor-symbol" title={cursorResolution.symbolLabel}>
            {cursorResolution.symbolLabel}
          </span>
        )}
      </div>
      {cursorResolution?.missingBaseSnapshot && (
        <div role="alert" className="ws-editor-loading error git-missing-snapshot">
          <span>
            {tr('Thiếu snapshot bản cũ ({ref}) cho {file} — không tự thay bằng working tree.', {
              ref: effectiveRef ? effectiveRef.slice(0, 7) : 'HEAD',
              file
            })}
          </span>
          <button type="button" className="btn-action" onClick={onOpenFile}>
            {tr('Xem phiên bản hiện hành')}
          </button>
        </div>
      )}
      {error && <p role="alert" className="ws-editor-loading error">{msgText(error)}</p>}
      {actionError && <p role="alert" className="ws-editor-loading error git-hunk-error">{msgText(actionError)}</p>}
      {cursorError && !overlayOpen && <p role="alert" className="ws-editor-loading error">{msgText(cursorError)}</p>}
      {overlayOpen && (
        <section className="git-impact-overlay" aria-label={tr('Vùng ảnh hưởng tại con trỏ')}>
          <header className="git-head">
            <span>
              {tr('Vùng ảnh hưởng tại dòng {line} ({side})', {
                line: cursorLine,
                side: cursorSide === 'left' ? tr('bản cũ') : tr('bản mới')
              })}
            </span>
            <button type="button" className="btn-action" onClick={() => setOverlayOpen(false)}>
              {tr('Đóng lớp phủ')}
            </button>
          </header>
          {cursorLoading && <p role="status" className="muted small">{tr('Đang ánh xạ con trỏ diff…')}</p>}
          {cursorError && <p role="alert" className="error small">{msgText(cursorError)}</p>}
          {!cursorLoading && cursorResolution && !cursorResolution.missingBaseSnapshot && (
            <div className="git-impact-body">
              <p className="small">
                <b>{tr('Ký hiệu')}:</b>{' '}
                {cursorResolution.symbolLabel ? (
                  <span className="mono">{cursorResolution.symbolLabel}</span>
                ) : (
                  <span className="muted">{tr('Không xác định ký hiệu tại dòng này')}</span>
                )}
              </p>
              {cursorResolution.impact && cursorResolution.impact.impacted.length > 0 && (
                <div>
                  <b className="small">{tr('Nút bị ảnh hưởng ({n})', { n: cursorResolution.impact.impacted.length })}</b>
                  <ul className="small">
                    {cursorResolution.impact.impacted.slice(0, 8).map((item) => (
                      <li key={item.node.id}>
                        {onOpenNode ? (
                          <button type="button" className="link" onClick={() => onOpenNode(item.node.id)}>
                            {item.node.qualified_name || item.node.label}
                          </button>
                        ) : (
                          <span>{item.node.qualified_name || item.node.label}</span>
                        )}{' '}
                        <span className="muted">({item.hops} {tr('bước')})</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div>
                <b className="small">{tr('Test liên quan')}</b>
                {cursorResolution.testStatus === 'insufficient_test_index' && (
                  <p role="status" className="small muted">
                    {tr('Chỉ mục test chưa đủ độ phủ — chưa thể khẳng định không có test.')}
                  </p>
                )}
                {cursorResolution.testStatus === 'no_linked_tests' && (
                  <p className="small muted">{tr('Không tìm thấy test liên kết.')}</p>
                )}
                {cursorResolution.classifiedTests.length > 0 && (
                  <ul className="small">
                    {cursorResolution.classifiedTests.map((t) => (
                      <li key={t.node.id} className="git-impact-test-row">
                        <span className="git-evidence-badge" data-evidence={t.evidenceType}>
                          {evidenceLabel(t.evidenceType)}
                        </span>{' '}
                        {onOpenCode && t.node.file ? (
                          <button
                            type="button"
                            className="link"
                            onClick={() => onOpenCode(t.node.file as string, t.node.match_line ?? t.node.line_start ?? undefined)}
                          >
                            {t.node.label}
                          </button>
                        ) : onOpenNode ? (
                          <button type="button" className="link" onClick={() => onOpenNode(t.node.id)}>
                            {t.node.label}
                          </button>
                        ) : (
                          <span>{t.node.label}</span>
                        )}
                        {t.viaCaller && <span className="muted mono"> · {tr('qua {caller}', { caller: t.viaCaller })}</span>}
                        {t.evidenceType === 'import_only' && onAskNex && (
                          <button
                            type="button"
                            className="link small"
                            onClick={() => onAskNex(tr('Vì sao {test} chỉ có bằng chứng import và có thể chưa chắc chắn cho {file}:{line}?', { test: t.node.label, file, line: cursorLine }))}
                          >
                            {tr('Hỏi Nex vì sao chưa chắc')}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </section>
      )}
      {rev === undefined && baseChoice === undefined && hunks.length > 0 && (
        <section className="git-hunk-bar" aria-label={tr('Các khối thay đổi')}>
          <header className="git-head">{tr('Các khối thay đổi')}</header>
          {hunks.map((hunk, i) => (
            <div className="git-row git-hunk-row" key={hunk.id}>
              <button
                type="button"
                className="link mono git-hunk-header"
                aria-pressed={activeHunkId === hunk.id}
                title={hunk.header}
                onClick={() => selectHunk(hunk)}
              >
                {hunk.header}
              </button>
              <button type="button" className="btn-action git-hunk-action" disabled={busy}
                aria-label={tr('{action} khối {index}: {header}', { action: staged ? tr('Bỏ stage') : 'Stage', index: i + 1, header: hunk.header })} onClick={() => void applyHunk(hunk.id)}>
                {staged ? tr('Bỏ stage khối') : tr('Stage khối')}
              </button>
            </div>
          ))}
        </section>
      )}
      <div ref={host} className="editor-host diff-host git-hunk-host" />
    </div>
  )
}
