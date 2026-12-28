import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { GitCommit, GitHunk } from '@nexgraph/contracts/api'
import type { GraphNode, NodeImpact, TestsForResult } from '@nexgraph/contracts/graph-types'
import type { PrDiffTourHunk } from '@nexgraph/contracts/m4-review'
import { createDiffEditor, languageFor } from '../editor/monaco'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { Icon } from '../../shared/ui/icons'
import { eventToStroke, useCommand } from '../../shared/lib/commands'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { errorMsg } from '../../shared/lib/errorText'
import { tr } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { registerActiveLocalShortcuts, type LocalShortcutMeta } from '../../shared/lib/viewShortcuts'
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
  prHunk?: PrDiffTourHunk | null
  prRepoKey?: string | null
  onTogglePrHunkRead?: (hunk: PrDiffTourHunk, nextRead: boolean) => Promise<void> | void
}

type DiffSidesState = {
  before: string | null
  after: string
  binary?: boolean
  deleted?: boolean
  missingBaseSnapshot?: boolean
}

const PR_KIND_LABELS: Record<PrDiffTourHunk['kind'], string> = {
  signature: 'Chữ ký',
  body: 'Thân hàm',
  format: 'Định dạng',
  lockfile: 'Lockfile'
}

const DIFF_LOCAL_SHORTCUTS: readonly LocalShortcutMeta[] = [
  { key: 'mod+alt+shift+m', title: 'Bật/tắt lớp phủ Ảnh hưởng tại con trỏ', category: 'Git', scope: 'GitDiffView' }
]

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
  initialCursor,
  prHunk,
  prRepoKey,
  onTogglePrHunkRead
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
  const [prReadBusy, setPrReadBusy] = useState(false)
  const [prReadState, setPrReadState] = useState<{ key: string; read: boolean } | null>(null)
  const [prReadError, setPrReadError] = useState<Message | null>(null)
  const [resolvedRepoState, setResolvedRepoState] = useState<{ projectId: string; repoKey: string | null } | null>(null)
  const prHunkKey = `${prHunk?.hunk_digest ?? ''}:${String(prHunk?.read ?? false)}`
  const prReadLocal = prReadState?.key === prHunkKey ? prReadState.read : null
  const resolvedRepoKey = prRepoKey ?? (resolvedRepoState?.projectId === projectId ? resolvedRepoState.repoKey : null)
  const cursorReqSeq = useRef(0)
  const cursorSideRef = useRef<DiffSide>(cursorSide)
  const initialLineRef = useRef<number | undefined>(initialCursor?.line)
  cursorSideRef.current = cursorSide
  initialLineRef.current = initialCursor?.line

  useEffect(() => {
    if (prRepoKey || !prHunk) return
    let live = true
    const prsApi = window.nexgraph?.prs
    if (typeof prsApi?.status !== 'function') {
      setPrReadError(msg('Không xác định được repo_key để đánh dấu hunk PR đã đọc (kênh prs.status không khả dụng).'))
      return () => { live = false }
    }
    void prsApi.status(projectId).then((st) => {
      if (!live) return
      if (st.repo) {
        setResolvedRepoState({ projectId, repoKey: st.repo })
        setPrReadError(null)
      } else {
        setResolvedRepoState({ projectId, repoKey: null })
        setPrReadError(msg('Không xác định được repo_key của kho GitHub ({reason}) — chưa thể đánh dấu hunk đã đọc.', {
          reason: st.reason ?? 'missing_repo'
        }))
      }
    }).catch((e: unknown) => {
      if (!live) return
      setResolvedRepoState({ projectId, repoKey: null })
      setPrReadError(errorMsg(e))
    })
    return () => { live = false }
  }, [projectId, prHunk, prRepoKey])

  useEffect(() => {
    if (initialCursor?.side) setCursorSide(initialCursor.side)
    if (initialCursor?.line && initialCursor.line >= 1) setCursorLine(Math.trunc(initialCursor.line))
  }, [initialCursor?.side, initialCursor?.line])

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
      const resExt = result as { before?: string | null; after?: string; binary?: boolean; deleted?: boolean; missingBaseSnapshot?: boolean }
      const isBinary = resExt.binary === true
      const isDeleted = resExt.deleted === true
      const beforeMissing = !isBinary && (resExt.missingBaseSnapshot === true || resExt.before === null || resExt.before === undefined)
      setDiffSides({
        before: typeof resExt.before === 'string' ? resExt.before : null,
        after: resExt.after ?? '',
        binary: isBinary,
        deleted: isDeleted,
        missingBaseSnapshot: beforeMissing
      })
      if (!isBinary && host.current && typeof resExt.before === 'string') {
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
    if (diffSides?.binary) {
      if (reqId !== cursorReqSeq.current) return
      setCursorLoading(false)
      setCursorError(null)
      setCursorResolution(null)
      return
    }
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

      const isUnindexedFileErr = (err: unknown): boolean => {
        if (!err) return false
        const code = typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : ''
        if (code === 'not_indexed' || code === 'file_not_indexed' || code === 'unknown_node' || code === 'file_not_found' || code === 'not_found') {
          return true
        }
        const message = err instanceof Error ? err.message : String(err)
        return /chưa được lập chỉ mục|not indexed|file not indexed|unknown_node|no node found/i.test(message)
      }

      if (side === 'right') {
        if (typeof graphApi.locate === 'function') {
          try {
            const located = await graphApi.locate(projectId, file, line)
            if (reqId !== cursorReqSeq.current) return
            resolvedNode = located?.node ?? null
          } catch (locateErr: unknown) {
            if (!isUnindexedFileErr(locateErr)) throw locateErr
            resolvedNode = null
          }
        }
      } else if (side === 'left') {
        // Phía bản cũ (`side === 'left'`): KHÔNG tra working-tree locate/search (dễ khớp nhầm symbol đã sửa/xoá);
        // luôn hỏi trực tiếp impactOf theo anchor bản cũ (dùng historicalLabel làm nhãn dự phòng hiển thị).
        const [leftImpact, leftStats] = await Promise.all([
          typeof graphApi.impactOf === 'function'
            ? graphApi.impactOf(projectId, undefined, {
                anchor: { kind: 'diff_line', file, line, side: 'left', ...(refName ? { ref: refName } : {}) },
                diffScope: staged ? 'staged' : 'unstaged'
              }).catch((impactErr: unknown) => {
                if (isUnindexedFileErr(impactErr)) return null
                throw impactErr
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

  const stepHunk = (dir: 1 | -1) => {
    if (hunks.length === 0) return
    const currentIdx = activeHunkId ? hunks.findIndex((h) => h.id === activeHunkId) : -1
    const nextIdx = currentIdx === -1
      ? (dir > 0 ? 0 : hunks.length - 1)
      : (currentIdx + dir + hunks.length) % hunks.length
    const nextHunk = hunks[nextIdx]
    if (nextHunk) selectHunk(nextHunk)
  }

  useCommand('git.next_change', () => stepHunk(1), hunks.length > 0)
  useCommand('git.prev_change', () => stepHunk(-1), hunks.length > 0)
  useCommand('editor.focus_split_left', () => switchSide('left'))
  useCommand('editor.focus_split_right', () => switchSide('right'))
  useEscapeLayer(ESCAPE_PRIORITY.OVERLAY, overlayOpen, () => setOverlayOpen(false))
  useEffect(() => registerActiveLocalShortcuts(DIFF_LOCAL_SHORTCUTS), [])

  const onDiffKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const stroke = eventToStroke(event.nativeEvent)
    if (stroke === 'mod+alt+shift+m') {
      event.preventDefault()
      event.stopPropagation()
      setOverlayOpen((prev) => !prev)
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

  const togglePrRead = async () => {
    if (!prHunk || prReadBusy) return
    if (!resolvedRepoKey) {
      setPrReadError(msg('Thiếu repo_key hợp lệ từ kho GitHub — không thể đánh dấu hunk đã đọc.'))
      return
    }
    const nextRead = !(prReadLocal ?? prHunk.read)
    setPrReadBusy(true)
    setPrReadError(null)
    try {
      if (onTogglePrHunkRead) {
        await onTogglePrHunkRead(prHunk, nextRead)
        setPrReadState({ key: prHunkKey, read: nextRead })
      } else {
        const markFn = window.nexgraph?.prs?.markHunkRead
        if (typeof markFn !== 'function') {
          setPrReadError(msg('Kênh đánh dấu hunk đã đọc chưa khả dụng.'))
          return
        }
        const res = await markFn(projectId, {
          project_id: projectId,
          repo_key: resolvedRepoKey,
          base_sha: prHunk.base_sha,
          head_sha: prHunk.head_sha,
          file_path: prHunk.file_path,
          hunk_digest: prHunk.hunk_digest,
          read: nextRead
        })
        setPrReadState({ key: prHunkKey, read: res?.read ?? nextRead })
      }
    } catch (e) {
      setPrReadError(errorMsg(e))
    } finally {
      setPrReadBusy(false)
    }
  }

  const effectivePrRead = prReadLocal ?? prHunk?.read ?? false

  return (
    <div className="code-viewer editor-tab git-diff" tabIndex={-1} onKeyDown={onDiffKeyDown} style={{ minWidth: 0, overflow: 'hidden' }}>
      <header className="code-head" style={{ flexWrap: 'wrap', height: 'auto', paddingBlock: 4, gap: 6 }}>
        <span className="editor-path mono" title={file}><FileTypeIcon name={file} size={14} /> {file} <span className="muted">· {rev !== undefined ? `commit ${rev.slice(0, 7)}` : baseChoice !== undefined ? tr('so với {base}', { base: baseChoice.slice(0, 7) }) : staged ? tr('đã stage') : tr('chưa stage')}</span></span>
        <span className="ws-editor-actions" style={{ flexWrap: 'wrap', whiteSpace: 'normal', minWidth: 0, gap: 4 }}>
          {rev === undefined && <label className="git-diff-base">{tr('Base')}{' '}
            <select aria-label={tr('Base để so sánh')} value={baseChoice ?? ''} onChange={(event) => setBaseChoice(event.target.value || undefined)} style={{ maxWidth: 220 }}>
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
      <div
        className="git-cursor-bar"
        role="region"
        aria-label={tr('Con trỏ diff hai phía')}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '6px 10px',
          padding: '6px 10px',
          borderBottom: '1px solid var(--color-border)',
          background: 'var(--color-surface)',
          minWidth: 0
        }}
      >
        <span className="mono small" data-testid="git-diff-cursor-coord">
          {file}:{cursorLine} ({cursorSide === 'left' ? tr('bên trái · bản cũ') : tr('bên phải · bản mới')} · {effectiveRef ? effectiveRef.slice(0, 7) : 'HEAD'})
        </span>
        <span className="git-cursor-controls" style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 }}>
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
      {prHunk && (
        <section
          className="git-pr-tour-bar"
          aria-label={tr('Điều khiển hunk tour PR')}
          data-testid="git-pr-tour-bar"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '6px 10px',
            padding: '6px 10px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--panel-raised, var(--color-surface))',
            minWidth: 0
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span className="mono small" style={{ fontWeight: 600 }}>#{prHunk.order} · {tr(PR_KIND_LABELS[prHunk.kind])}</span>
            <span className="small">{prHunk.reason}</span>
            <span className="mono muted small">
              base {prHunk.base_sha.slice(0, 7)} · head {prHunk.head_sha.slice(0, 7)}
            </span>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, flex: 'none' }}>
            <button
              type="button"
              className="btn-action"
              aria-pressed={effectivePrRead}
              disabled={prReadBusy || (!onTogglePrHunkRead && !resolvedRepoKey)}
              onClick={() => void togglePrRead()}
            >
              {prReadBusy ? tr('Đang lưu…') : effectivePrRead ? tr('Đã đọc') : tr('Đánh dấu đã đọc')}
            </button>
            {onOpenCode && (
              <button
                type="button"
                className="btn-action"
                onClick={() => onOpenCode(prHunk.file_path, Math.max(1, prHunk.new_start))}
              >
                {tr('Mở tại dòng {line}', { line: Math.max(1, prHunk.new_start) })}
              </button>
            )}
          </div>
        </section>
      )}
      {prReadError && <p role="alert" className="ws-editor-loading error">{msgText(prReadError)}</p>}
      {diffSides?.binary && (
        <div
          role="status"
          data-testid="git-diff-binary-notice"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            padding: '10px 12px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-surface)',
            fontSize: 12
          }}
        >
          <span>
            {diffSides.deleted
              ? tr('Tệp nhị phân đã bị xoá ({file}) — không hiển thị nội dung nhị phân.', { file })
              : tr('Tệp nhị phân ({file}) — không hiển thị diff dạng văn bản.', { file })}
          </span>
        </div>
      )}
      {!diffSides?.binary && diffSides?.deleted && (
        <div
          role="status"
          data-testid="git-diff-deleted-notice"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            padding: '6px 12px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-surface)',
            fontSize: 12
          }}
        >
          <span>{tr('Tệp đã bị xoá khỏi working tree — hiển thị nội dung bản cũ ở phía trái.')}</span>
        </div>
      )}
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
      {error && prHunk?.diff_text ? (
        <div
          role="status"
          data-testid="git-pr-hunk-fallback-notice"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            padding: '6px 12px',
            borderBottom: '1px solid var(--color-border)',
            background: 'var(--color-surface)',
            color: 'var(--color-muted)',
            fontSize: 12
          }}
        >
          <span>{tr('Commit PR chưa được fetch cục bộ — đang hiển thị bản vá hunk từ GitHub PR.')}</span>
        </div>
      ) : error ? (
        <p role="alert" className="ws-editor-loading error">{msgText(error)}</p>
      ) : null}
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
        <section className="git-hunk-bar" aria-label={tr('Các khối thay đổi')} style={{ flex: 'none', maxHeight: 132, overflow: 'auto', borderBottom: '1px solid var(--color-border)' }}>
          <header className="git-head">{tr('Các khối thay đổi')}</header>
          {hunks.map((hunk, i) => (
            <div className="git-row git-hunk-row" key={hunk.id} style={{ flexWrap: 'wrap', gap: 6 }}>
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
      {!diffSides?.binary && (
        <>
          {error && prHunk?.diff_text && (
            <pre
              className="mono small"
              data-testid="git-pr-hunk-patch"
              style={{
                margin: 0,
                padding: '10px 12px',
                overflow: 'auto',
                borderBottom: diffSides?.before != null ? '1px solid var(--color-border)' : undefined,
                background: 'var(--panel, var(--color-surface))',
                whiteSpace: 'pre',
                ...(diffSides?.before != null ? { maxHeight: 240 } : { flex: '1 1 auto', minHeight: 160 })
              }}
            >
              <code>{prHunk.diff_text}</code>
            </pre>
          )}
          <div
            ref={host}
            className="editor-host diff-host git-hunk-host"
            style={error && prHunk?.diff_text && diffSides?.before == null ? { display: 'none' } : undefined}
          />
        </>
      )}
    </div>
  )
}
