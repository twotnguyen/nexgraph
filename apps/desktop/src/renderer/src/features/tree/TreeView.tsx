import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { GraphNode, NodeKind } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { eventToStroke, IS_MAC, isMacPlatform, runCommand } from '../../shared/lib/commands'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { registerActiveLocalShortcuts, type LocalShortcutMeta } from '../../shared/lib/viewShortcuts'
import {
  coveragePercentLabel,
  normalizeParseErrors,
  parseErrorGroup,
  parseErrorKindLabel,
  type NormalizedParseErrorItem
} from '../changes/coverageHelpers'
import { useChanges } from '../changes/useChanges'
import { useDiagnostics } from '../editor/diagnostics'
import { kindLabel, kindStyle } from '../graph/kindStyle'
import { Icon } from '../../shared/ui/icons'
import { FileTypeIcon } from '../../shared/ui/FileTypeIcon'
import { runConfirmed } from '../../shared/ui/ConfirmDialog'
import './tree-view.css'

interface Props {
  projectId: string
  onOpenNode: (id: string) => void
  onOpenCode: (file: string, line?: number) => void
  compact?: boolean
  activeFile?: string
  revision?: number
  projectPath?: string
  dirtyFiles?: ReadonlySet<string>
  onRename?: (from: string, to: string) => void
  onTrash?: (path: string) => void
  onPreviewFile?: (file: string, line?: number) => void
  onPinFile?: (file: string, line?: number) => void
  onCloseFile?: (file: string) => void
}

const ROOT = '.#repository'
const LIMIT = 500
const CONTAINERS: NodeKind[] = ['repository', 'package', 'directory', 'file', 'module', 'class', 'mixin', 'enum', 'extension', 'widget', 'screen']
const rank = (k: NodeKind) => (k === 'package' || k === 'directory' ? 0 : k === 'file' ? 1 : 2)

type TreeNode = Pick<GraphNode, 'id' | 'kind' | 'label' | 'file' | 'line_start'>

const sortKids = (kids: TreeNode[]) =>
  [...kids].sort((a, b) => rank(a.kind) - rank(b.kind) || (a.line_start ?? 0) - (b.line_start ?? 0) || a.label.localeCompare(b.label))

interface Loaded { kids: TreeNode[]; truncated: boolean }
interface Row { node: TreeNode; level: number; parent: string | null }
type Clipboard = { path: string; kind: 'file' | 'directory'; cut: boolean }
const clipboards = new Map<string, Clipboard>()
const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.'
const childPath = (directory: string, name: string) => directory === '.' ? name : `${directory}/${name}`
const insidePath = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`)
const entryPath = (node?: TreeNode | null) => node?.file && (node.kind === 'file' || node.kind === 'directory') ? node.file : null
type Editing = { kind: 'file' | 'directory' | 'rename'; parent: string; node?: TreeNode; value: string }
type TreeMenu = { node: TreeNode | null; x: number; y: number }

const TREE_LOCAL_SHORTCUTS: readonly LocalShortcutMeta[] = [
  { key: 'a', title: 'Tệp mới', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'shift+a', title: 'Thư mục mới', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'f2', title: 'Đổi tên', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'mod+d', title: 'Nhân bản', category: 'Cây tệp', scope: 'TreeView' },
  { key: { win: 'delete', mac: 'mod+backspace' }, title: 'Chuyển vào Thùng rác', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'mod+alt+r', title: 'Hiện trong Explorer / Finder', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'mod+alt+c', title: 'Sao chép đường dẫn tuyệt đối', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'mod+alt+shift+c', title: 'Sao chép đường dẫn tương đối', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'mod+shift+arrowleft', title: 'Thu gọn tất cả thư mục', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'r', title: 'Làm mới cây tệp', category: 'Cây tệp', scope: 'TreeView' },
  { key: '/', title: 'Lọc cây tệp', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'mod+f', title: 'Lọc cây tệp', category: 'Cây tệp', scope: 'TreeView' },
  { key: { win: 'home', mac: 'mod+arrowup' }, title: 'Về mục đầu cây', category: 'Cây tệp', scope: 'TreeView' },
  { key: { win: 'end', mac: 'mod+arrowdown' }, title: 'Tới mục cuối cây', category: 'Cây tệp', scope: 'TreeView' },
  { key: 'shift+f10', title: 'Mở menu ngữ cảnh', category: 'Cây tệp', scope: 'TreeView' }
]


export function TreeView({ projectId, projectPath, onOpenNode, onOpenCode, compact = false, activeFile, revision, dirtyFiles, onRename, onTrash, onPreviewFile, onPinFile, onCloseFile }: Props) {
  const fs = window.nexgraph.fs
  const list = compact && !window.nexgraph.host ? fs.list : undefined
  const canEdit = Boolean(list && fs.createFile)
  const [loaded, setLoaded] = useState<Map<string, Loaded>>(new Map())
  const loadedRef = useRef(loaded)
  loadedRef.current = loaded
  const [expanded, setExpanded] = useState<Set<string>>(new Set([ROOT]))
  const [focused, setFocused] = useState<string | null>(null)
  const [errors, setErrors] = useState<Map<string, Message>>(new Map())
  const [edit, setEdit] = useState<Editing | null>(null)
  const [operationError, setOperationError] = useState<Message | null>(null)
  const [working, setWorking] = useState(false)
  const [menu, setMenu] = useState<TreeMenu | null>(null)
  const [clipboard, setClipboard] = useState<Clipboard | undefined>(() => clipboards.get(projectId))
  const refs = useRef(new Map<string, HTMLDivElement>())
  const tree = useRef<HTMLDivElement>(null)
  const filterInputRef = useRef<HTMLInputElement>(null)
  const activeFileRef = useRef(activeFile)
  activeFileRef.current = activeFile
  const pendingRevealIdRef = useRef<string | null>(null)
  const requests = useRef(new Set<string>())
  const visibleExpanded = useRef([ROOT])
  const refreshedExpanded = useRef<string[] | null>(null)
  const reload = useRef(() => {})
  const lastRevision = useRef(revision)
  const [preview, setPreview] = useState<Set<string>>(new Set())
  const [tooltip, setTooltip] = useState<{ path: string; x: number; y: number } | null>(null)
  const [treeFilter, setTreeFilter] = useState('')
  const tooltipTimer = useRef<number | undefined>(undefined)
  const { changes, stats, statsError } = useChanges(projectId)
  const diagnostics = useDiagnostics(projectId)
  const [showParseErrors, setShowParseErrors] = useState(false)
  const [errorPathFilter, setErrorPathFilter] = useState<string | null>(null)
  const coverage = stats?.coverage ?? null
  const parseErrors = useMemo(() => normalizeParseErrors(stats?.parse_errors), [stats?.parse_errors])
  const parseErrorsByPath = useMemo(() => {
    const map = new Map<string, NormalizedParseErrorItem[]>()
    const add = (key: string, err: NormalizedParseErrorItem) => {
      const list = map.get(key)
      if (list) list.push(err)
      else map.set(key, [err])
    }
    for (const err of parseErrors) {
      const norm = err.file.replace(/\\/g, '/')
      add(norm, err)
      let dir = parentOf(norm)
      while (dir && dir !== '.') {
        add(dir, err)
        dir = parentOf(dir)
      }
    }
    return map
  }, [parseErrors])
  const parseErrorsOf = (path: string | null): NormalizedParseErrorItem[] =>
    path ? (parseErrorsByPath.get(path.replace(/\\/g, '/')) ?? []) : []
  const gitStatusByPath = useMemo(() => {
    const map = new Map<string, string>()
    for (const f of changes?.changed_files ?? []) {
      const norm = f.path.replace(/\\/g, '/')
      map.set(norm, f.status)
      let dir = parentOf(norm)
      while (dir && dir !== '.') {
        if (!map.has(dir)) map.set(dir, f.status)
        dir = parentOf(dir)
      }
    }
    return map
  }, [changes])
  const statusOf = (path: string | null) => (path ? (gitStatusByPath.get(path.replace(/\\/g, '/')) ?? null) : null)
  const issueCountByPath = useMemo(() => {
    const map = new Map<string, number>()
    for (const [file, list] of Object.entries(diagnostics)) {
      if (!list.length) continue
      const norm = file.replace(/\\/g, '/')
      map.set(norm, (map.get(norm) ?? 0) + list.length)
      let dir = parentOf(norm)
      while (dir && dir !== '.') {
        map.set(dir, (map.get(dir) ?? 0) + list.length)
        dir = parentOf(dir)
      }
    }
    return map
  }, [diagnostics])
  const issuesOf = (path: string | null) => (path ? (issueCountByPath.get(path.replace(/\\/g, '/')) ?? 0) : 0)
  const hideTooltip = () => {
    clearTimeout(tooltipTimer.current)
    tooltipTimer.current = undefined
    setTooltip(null)
  }
  const showTooltip = (path: string, x: number, y: number) => {
    hideTooltip()
    tooltipTimer.current = window.setTimeout(() => setTooltip({ path, x, y }), 1500)
  }

  const load = useCallback((id: string, refresh = false) => {
    const pending = requests.current
    if ((!refresh && loadedRef.current.has(id)) || pending.has(id)) return
    pending.add(id)
    setErrors((current) => {
      if (!current.has(id)) return current
      const next = new Map(current)
      next.delete(id)
      return next
    })
    const directory = id === ROOT ? '.' : id.endsWith('#directory') ? id.slice(0, -'#directory'.length) : undefined
    const data = list && directory !== undefined
      ? list(projectId, directory).then(({ entries, truncated }) => ({
        kids: entries.map(({ path, name, kind }) => ({ id: `${path}#${kind}`, label: name, kind, file: path, line_start: null })),
        truncated
      }))
      : window.nexgraph.graph.neighbors(projectId, { node: id, types: ['CONTAINS', 'DEFINES'], direction: 'out', depth: 1, limit: LIMIT }).then((h) => {
        const members = new Set(h.edges.filter((e) => e.source === id).map((e) => e.target))
        const kids = h.nodes.filter((n) => n.id !== id && members.has(n.id))
        return { kids: sortKids(kids), truncated: h.truncated }
      })

    void data.then((branch) => {
      if (pending === requests.current) setLoaded((m) => new Map(m).set(id, branch))
    })
      .catch((e: { code?: string; message?: string }) => {
        if (pending !== requests.current) return
        if (list && id.endsWith('#file') && (e?.code === 'unknown_node' || e?.code === 'not_indexed')) {
          setLoaded((m) => new Map(m).set(id, { kids: [], truncated: false }))
        } else setErrors((current) => new Map(current).set(id, errorMsg(e)))
      })
      .finally(() => pending.delete(id))
  }, [projectId, list])

  useEffect(() => {
    reload.current = () => {
      requests.current = new Set()
      const branches = new Set(visibleExpanded.current)
      // Giữ nhánh mở. Nhánh đang ẩn được đọc lại khi người dùng mở chúng.
      setLoaded((current) => new Map([...current].filter(([id]) => branches.has(id))))
      setErrors(new Map())
      for (const id of branches) load(id, true)
    }
    requests.current = new Set()
    visibleExpanded.current = [ROOT]
    setLoaded(new Map())
    setErrors(new Map())
    setExpanded(new Set([ROOT]))
    setFocused(null)
    load(ROOT, true)
    const off = window.nexgraph.index.onEvent((e) => {
      if (lastRevision.current === undefined && e.type === 'graph_updated' && e.project_id === projectId) reload.current()
    })
    return () => {
      off()
      requests.current = new Set()
      reload.current = () => {}
    }
  }, [projectId, load])

  useEffect(() => {
    if (lastRevision.current === revision) return
    lastRevision.current = revision
    reload.current()
  }, [revision])
  useEffect(() => {
    if (!activeFile) return
    const normalized = activeFile.replace(/\\/g, '/')
    const parts = normalized.split('/').slice(0, -1)
    const ids = parts.map((_, i) => `${parts.slice(0, i + 1).join('/')}#directory`)
    setExpanded((current) => new Set([...current, ...ids]))
    for (const id of ids) load(id)
  }, [activeFile, load])
  useEffect(() => {
    void loaded
    if (pendingRevealIdRef.current) {
      const target = refs.current.get(pendingRevealIdRef.current)
      if (target) {
        target.scrollIntoView?.({ block: 'nearest' })
        target.focus()
        pendingRevealIdRef.current = null
        return
      }
    }
    if (!activeFile) return
    refs.current.get(`${activeFile.replace(/\\/g, '/')}#file`)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeFile, loaded])
  useEffect(() => {
    const onRevealActive = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string; file?: string } | string | null>).detail
      const raw = typeof detail === 'string' ? detail : (detail?.path ?? detail?.file ?? activeFileRef.current)
      if (!raw) return
      const normalized = raw.replace(/\\/g, '/')
      const parts = normalized.split('/').slice(0, -1)
      const ids = parts.map((_, i) => `${parts.slice(0, i + 1).join('/')}#directory`)
      const targetId = `${normalized}#file`
      setTreeFilter('')
      setExpanded((current) => new Set([...current, ROOT, ...ids]))
      for (const id of ids) load(id)
      pendingRevealIdRef.current = targetId
      setFocused(targetId)
      const existing = refs.current.get(targetId)
      if (existing) {
        existing.scrollIntoView?.({ block: 'nearest' })
        existing.focus()
        pendingRevealIdRef.current = null
      }
    }
    window.addEventListener('nexgraph:reveal-active-file', onRevealActive)
    return () => window.removeEventListener('nexgraph:reveal-active-file', onRevealActive)
  }, [load])
  useEffect(() => registerActiveLocalShortcuts(TREE_LOCAL_SHORTCUTS), [])
  useEffect(() => () => clearTimeout(tooltipTimer.current), [])

  const normalizedFilter = treeFilter.trim().toLowerCase()

  const rows = useMemo(() => {
    const out: (Row | { more: string; level: number })[] = []
    const visited = new Set([ROOT])
    const matchesSubtree = (node: TreeNode): boolean => {
      if (!normalizedFilter) return true
      if (node.label.toLowerCase().includes(normalizedFilter) || (node.file ?? '').toLowerCase().includes(normalizedFilter)) {
        return true
      }
      const branch = loaded.get(node.id)
      return branch ? branch.kids.some(matchesSubtree) : false
    }
    const walk = (id: string, level: number) => {
      const l = loaded.get(id)
      if (!l) return
      for (const node of l.kids) {
        if (visited.has(node.id)) continue
        if (normalizedFilter && !matchesSubtree(node)) continue
        visited.add(node.id)
        out.push({ node, level, parent: id === ROOT ? null : id })
        if (expanded.has(node.id) || (normalizedFilter && loaded.has(node.id))) walk(node.id, level + 1)
      }
      if (l.truncated && !normalizedFilter) out.push({ more: id, level })
    }
    walk(ROOT, 1)
    return out
  }, [loaded, expanded, normalizedFilter])
  const items = rows.filter((r): r is Row => 'node' in r)
  visibleExpanded.current = [ROOT, ...items.filter(({ node }) => expanded.has(node.id)).map(({ node }) => node.id)]
  useEffect(() => {
    void expanded
    if (!refreshedExpanded.current) return
    visibleExpanded.current = refreshedExpanded.current
    refreshedExpanded.current = null
    reload.current()
  }, [expanded])

  useEffect(() => {
    void rows
    if (!edit && focused && tree.current?.contains(document.activeElement)) refs.current.get(focused)?.focus()
  }, [focused, rows, edit])

  const toggle = (id: string, open?: boolean) => {
    setExpanded((s) => {
      const next = new Set(s)
      const willOpen = open ?? !s.has(id)
      if (willOpen) next.add(id)
      else next.delete(id)
      return next
    })
    if (open ?? !expanded.has(id)) load(id)
  }

  const open = (node: TreeNode) => {
    if (compact && node.kind === 'file' && node.file) onOpenCode(node.file, node.line_start ?? 1)
    else if (compact && (node.kind === 'directory' || node.kind === 'package')) toggle(node.id)
    else onOpenNode(node.id)
  }
  const openPreview = (node: TreeNode) => {
    const file = entryPath(node)
    if (!compact || node.kind !== 'file' || !file) { open(node); return }
    setPreview((current) => new Set(current).add(file))
    if (onPreviewFile) onPreviewFile(file, node.line_start ?? 1)
    else onOpenCode(file, node.line_start ?? 1)
  }
  const pin = (node: TreeNode) => {
    const file = entryPath(node)
    if (!compact || node.kind !== 'file' || !file) { open(node); return }
    setPreview((current) => { const next = new Set(current); next.delete(file); return next })
    if (onPinFile) onPinFile(file, node.line_start ?? 1)
    else onOpenCode(file, node.line_start ?? 1)
  }
  const close = (node: TreeNode) => {
    const file = entryPath(node)
    if (!file) return
    setPreview((current) => { const next = new Set(current); next.delete(file); return next })
    if (onCloseFile) onCloseFile(file)
    else if (file === activeFile) runCommand('tab.close')
  }

  useEffect(() => {
    setClipboard(clipboards.get(projectId))
    setEdit(null)
    setOperationError(null)
    setShowParseErrors(false)
    setErrorPathFilter(null)
    setTreeFilter('')
  }, [projectId])

  useEscapeLayer(ESCAPE_PRIORITY.MENU, !!menu, () => setMenu(null))

  const updateClipboard = (next?: Clipboard) => {
    if (next) clipboards.set(projectId, next)
    else clipboards.delete(projectId)
    setClipboard(next)
  }
  const refreshAfter = (oldPath?: string, newPath?: string, targetDirectory?: string) => {
    let next = visibleExpanded.current
    if (oldPath) {
      next = next.flatMap((id) => {
        const hash = id.lastIndexOf('#')
        const path = id.slice(0, hash)
        if (!insidePath(path, oldPath)) return [id]
        return newPath ? [`${newPath}${path.slice(oldPath.length)}${id.slice(hash)}`] : []
      })
    }
    if (targetDirectory && targetDirectory !== '.') next = [...new Set([...next, `${targetDirectory}#directory`])]
    if (oldPath || targetDirectory && targetDirectory !== '.') {
      refreshedExpanded.current = next
      setExpanded(new Set(next))
    } else reload.current()
  }
  const hasDirty = (path: string) => [...(dirtyFiles ?? [])].some((file) => insidePath(file, path))
  const allowRename = (path: string) => {
    if (!hasDirty(path)) return true
    setOperationError(msg('Hãy lưu các tệp đang sửa trước khi đổi tên hoặc di chuyển.'))
    return false
  }
  const run = async (action: () => Promise<void>) => {
    setOperationError(null)
    setWorking(true)
    try {
      await action()
      return true
    } catch (error) {
      setOperationError(errorMsg(error))
      return false
    } finally {
      setWorking(false)
    }
  }
  const directoryFor = (node: TreeNode | null) => {
    const path = entryPath(node)
    return path ? node?.kind === 'directory' ? path : parentOf(path) : '.'
  }
  const beginCreate = (kind: 'file' | 'directory', node: TreeNode | null) => {
    const parent = directoryFor(node)
    if (node?.kind === 'directory' && !expanded.has(node.id)) toggle(node.id, true)
    setOperationError(null)
    setEdit({ kind, parent, value: '' })
  }
  const beginRename = (node: TreeNode) => {
    const path = entryPath(node)
    if (!path || !allowRename(path)) return
    setOperationError(null)
    setEdit({ kind: 'rename', parent: parentOf(path), node, value: node.label })
  }
  const submitEdit = async () => {
    if (!edit || working) return
    const name = edit.value.trim()
    if (!name) { setOperationError(msg('Tên tệp hoặc thư mục không được để trống.')); return }
    const target = childPath(edit.parent, name)
    const old = entryPath(edit.node)
    if (edit.kind === 'rename' && old === target) { setEdit(null); return }
    if (edit.kind === 'rename' && old && !allowRename(old)) return
    const ok = await run(async () => {
      if (edit.kind === 'rename' && old && fs.rename) {
        await fs.rename(projectId, old, target)
        onRename?.(old, target)
        refreshAfter(old, target)
      } else if (edit.kind === 'file' && fs.createFile) {
        await fs.createFile(projectId, target)
        refreshAfter()
        onOpenCode(target)
      } else if (edit.kind === 'directory' && fs.createDir) {
        await fs.createDir(projectId, target)
        refreshAfter()
      } else throw new Error(tr('Thao tác không được hỗ trợ ở chế độ này.'))
    })
    if (ok) setEdit(null)
  }
  const duplicate = (node: TreeNode) => {
    const path = entryPath(node)
    const copyFn = fs.copy
    if (!path || !copyFn) return
    void run(async () => {
      const copied = await copyFn(projectId, path, parentOf(path))
      refreshAfter()
      if (node.kind === 'file') onOpenCode(copied)
    })
  }
  const paste = (node: TreeNode | null) => {
    if (!clipboard) return
    let directory = directoryFor(node)
    if (directory === clipboard.path) directory = parentOf(directory)
    if (clipboard.cut) {
      const renameFn = fs.rename
      if (parentOf(clipboard.path) === directory || !renameFn || !allowRename(clipboard.path)) return
      const from = clipboard.path
      const target = childPath(directory, from.slice(from.lastIndexOf('/') + 1))
      void run(async () => {
        await renameFn(projectId, from, target)
        onRename?.(from, target)
        updateClipboard({ ...clipboard, path: target, cut: false })
        refreshAfter(from, target, directory)
      })
    } else if (fs.copy) {
      const copyFn = fs.copy
      void run(async () => {
        const copied = await copyFn(projectId, clipboard.path, directory)
        refreshAfter(undefined, undefined, directory)
        if (clipboard.kind === 'file') onOpenCode(copied)
      })
    }
  }
  const trash = (node: TreeNode) => {
    const path = entryPath(node)
    const trashFn = fs.trash
    if (!path || !trashFn) return
    if (hasDirty(path)) { setOperationError(msg('Hãy lưu các tệp đang sửa trước khi chuyển vào Thùng rác.')); return }
    runConfirmed({ message: tr('Chuyển “{name}” vào Thùng rác?', { name: node.label }), confirmLabel: tr('Chuyển vào Thùng rác'), danger: true }, () => {
      void run(async () => {
        await trashFn(projectId, path)
        onTrash?.(path)
        if (clipboard && insidePath(clipboard.path, path)) updateClipboard()
        refreshAfter(path)
      })
    })
  }
  const reveal = (node: TreeNode | null) => {
    const path = entryPath(node) ?? '.'
    const revealFn = fs.reveal
    if (revealFn) void run(() => revealFn(projectId, path))
  }
  const copyPath = (node: TreeNode | null, relative: boolean) => {
    const path = entryPath(node) ?? '.'
    const separator = projectPath?.includes('\\') ? '\\' : '/'
    const value = relative ? path : `${projectPath?.replace(/[/\\]+$/, '') ?? ''}${path === '.' ? '' : separator + path.replace(/\//g, separator)}`
    void run(async () => {
      if (!navigator.clipboard) throw new Error(tr('Không thể truy cập clipboard.'))
      await navigator.clipboard.writeText(value)
    })
  }

  const focusFilterInput = () => {
    filterInputRef.current?.focus()
    filterInputRef.current?.select()
  }
  const collapseAll = () => {
    setExpanded(new Set([ROOT]))
    setFocused(null)
  }

  const onKey = (e: KeyboardEvent, row: Row) => {
    const i = items.findIndex((r) => r.node.id === row.node.id)
    const node = row.node
    const path = entryPath(node)
    const canOpen = CONTAINERS.includes(node.kind)
    const isOpen = expanded.has(node.id)
    const stroke = eventToStroke(e.nativeEvent)
    if (!stroke) return
    const mac = isMacPlatform()
    let handled = true
    if (canEdit && path && stroke === 'mod+alt+r') reveal(node)
    else if (canEdit && path && stroke === 'mod+alt+c') copyPath(node, false)
    else if (canEdit && path && stroke === 'mod+alt+shift+c') copyPath(node, true)
    else if (canEdit && path && stroke === 'mod+d') duplicate(node)
    else if (canEdit && path && (stroke === 'mod+c' || stroke === 'mod+x')) updateClipboard({ path, kind: node.kind as Clipboard['kind'], cut: stroke === 'mod+x' })
    else if (canEdit && stroke === 'mod+v') paste(node)
    else if (canEdit && stroke === 'a') beginCreate('file', node)
    else if (canEdit && stroke === 'shift+a') beginCreate('directory', node)
    else if (canEdit && path && stroke === 'f2') beginRename(node)
    else if (canEdit && path && (stroke === 'backspace' || stroke === 'delete' || (mac && stroke === 'mod+backspace'))) trash(node)
    else if (canEdit && stroke === 'shift+f10') {
      const rect = e.currentTarget.getBoundingClientRect()
      setMenu({ node: path ? node : null, x: rect.left, y: rect.bottom })
    }
    else if (stroke === 'mod+shift+arrowleft') collapseAll()
    else if (stroke === 'r') reload.current()
    else if ((stroke === 'mod+f' || stroke === '/') && filterInputRef.current) focusFilterInput()
    else if (stroke === 'arrowdown' && i < items.length - 1) setFocused(items[i + 1].node.id)
    else if (stroke === 'arrowup' && i > 0) setFocused(items[i - 1].node.id)
    else if (stroke === 'arrowright' && canOpen && !isOpen) toggle(node.id, true)
    else if (stroke === 'arrowright' && isOpen && items[i + 1]?.parent === node.id) setFocused(items[i + 1].node.id)
    else if (stroke === 'arrowleft' && isOpen) toggle(node.id, false)
    else if (stroke === 'arrowleft' && row.parent) setFocused(row.parent)
    else if (stroke === 'home' || (mac && stroke === 'mod+arrowup')) setFocused(items[0]?.node.id ?? null)
    else if (stroke === 'end' || (mac && stroke === 'mod+arrowdown')) setFocused(items.at(-1)?.node.id ?? null)
    else if (stroke === 'enter' || stroke === 'space') open(node)
    else handled = false
    if (handled) { e.preventDefault(); e.stopPropagation() }
  }

  const onTreeContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const stroke = eventToStroke(event.nativeEvent)
    if (!stroke) return
    const target = event.target instanceof Element ? event.target : null
    const inInput = Boolean(target?.closest('input, textarea, select, [contenteditable="true"]'))
    if (stroke === 'mod+f' && filterInputRef.current) {
      event.preventDefault()
      event.stopPropagation()
      focusFilterInput()
      return
    }
    if (inInput) return
    if (stroke === '/' && filterInputRef.current) {
      event.preventDefault()
      event.stopPropagation()
      focusFilterInput()
      return
    }
    if (event.target !== tree.current) return
    let handled = true
    if (canEdit && stroke === 'mod+v') paste(null)
    else if (canEdit && stroke === 'a') beginCreate('file', null)
    else if (canEdit && stroke === 'shift+a') beginCreate('directory', null)
    else if (stroke === 'mod+shift+arrowleft') collapseAll()
    else if (stroke === 'r') reload.current()
    else handled = false
    if (handled) { event.preventDefault(); event.stopPropagation() }
  }

  const tabStop = items.some(({ node }) => node.id === focused) ? focused : items[0]?.node.id
  const renderError = (id: string) => errors.has(id) ? (
    <div role="alert" className="tree-error">{msgText(errors.get(id))} <button type="button" onClick={() => load(id, true)}>{tr('Thử lại')}</button></div>
  ) : null
  const editor = edit && <input className="tree-edit" autoFocus disabled={working}
    aria-label={edit.kind === 'rename' ? tr('Đổi tên') : edit.kind === 'file' ? tr('Tệp mới') : tr('Thư mục mới')}
    value={edit.value} onClick={(event) => event.stopPropagation()}
    onFocus={(event) => {
      if (edit.kind !== 'rename') return
      const dot = edit.node?.kind === 'file' ? edit.value.lastIndexOf('.') : -1
      event.currentTarget.setSelectionRange(0, dot > 0 ? dot : edit.value.length)
    }}
    onChange={(event) => setEdit({ ...edit, value: event.target.value })}
    onBlur={() => { if (!working) { setEdit(null); setOperationError(null) } }}
    onKeyDown={(event) => {
      event.stopPropagation()
      if (event.key === 'Enter') { event.preventDefault(); void submitEdit() }
      else if (event.key === 'Escape') { event.preventDefault(); setEdit(null); setOperationError(null) }
    }} />
  const menuNode = menu?.node ?? null
  const menuPath = entryPath(menuNode)
  const menuItems = [
    { label: tr('Tệp mới'), action: () => beginCreate('file', menuNode), disabled: !fs.createFile },
    { label: tr('Thư mục mới'), action: () => beginCreate('directory', menuNode), disabled: !fs.createDir },
    ...(menuPath && menuNode ? [
      { label: tr('Đổi tên'), action: () => beginRename(menuNode), disabled: !fs.rename },
      { label: tr('Nhân bản'), action: () => duplicate(menuNode), disabled: !fs.copy },
      { label: tr('Sao chép'), action: () => updateClipboard({ path: menuPath, kind: menuNode.kind as Clipboard['kind'], cut: false }) },
      { label: tr('Cắt'), action: () => updateClipboard({ path: menuPath, kind: menuNode.kind as Clipboard['kind'], cut: true }) }
    ] : []),
    { label: tr('Dán'), action: () => paste(menuNode), disabled: !clipboard },
    ...(menuPath && menuNode ? [{ label: tr('Xoá'), action: () => trash(menuNode), disabled: !fs.trash }] : []),
    { label: IS_MAC ? tr('Hiện trong Finder') : tr('Hiện trong Explorer'), action: () => reveal(menuNode), disabled: !fs.reveal },
    { label: tr('Sao chép đường dẫn'), action: () => copyPath(menuNode, false), disabled: !projectPath },
    { label: tr('Sao chép đường dẫn tương đối'), action: () => copyPath(menuNode, true) }
  ]
  const newEditor = (parent: string, indent: number) => edit && edit.kind !== 'rename' && edit.parent === parent && (
    <div className="tree-row tree-new" style={{ paddingInlineStart: indent }}>
      <span className="twisty" /><span className="tree-icon"><Icon name={edit.kind === 'directory' ? 'folder' : 'plus'} size={15} /></span>{editor}
    </div>
  )


  const coveragePct = coverage ? coveragePercentLabel(coverage) : null
  const visibleParseErrors = useMemo(
    () => (errorPathFilter ? parseErrors.filter((e) => insidePath(e.file, errorPathFilter)) : parseErrors),
    [parseErrors, errorPathFilter]
  )

  const hasExpandableDir = useMemo(() => {
    for (const branch of loaded.values()) {
      if (branch.kids.some((k) => k.kind === 'directory' || k.kind === 'package')) return true
    }
    return loaded.size > 1
  }, [loaded])

  const expandAll = () => {
    const ids = new Set<string>([ROOT, ...loaded.keys()])
    for (const branch of loaded.values()) {
      for (const kid of branch.kids) {
        if (kid.kind === 'directory' || kid.kind === 'package') {
          ids.add(kid.id)
          load(kid.id)
        }
      }
    }
    setExpanded(ids)
  }

  return (
    <div className={`tree-view${compact ? ' tree-compact' : ''}`}
      onKeyDown={onTreeContainerKeyDown}
      onContextMenu={(event) => { if (canEdit) { event.preventDefault(); setMenu({ node: null, x: event.clientX, y: event.clientY }) } }}>
      {compact && (
        <>
          <div className="tree-tools">
            <span>{list ? tr('Tệp') : tr('Tệp đã lập chỉ mục')}</span>
            <button type="button" className="ws-icon-button" aria-label={tr('Tải lại cây tệp')} title={tr('Tải lại cây tệp')} onClick={() => reload.current()}>
              <Icon name="refresh" size={14} />
            </button>
            <button type="button" className="ws-icon-button" aria-label={tr('Thu gọn cây tệp')} title={tr('Thu gọn cây tệp')}
              disabled={expanded.size === 1} onClick={() => { setExpanded(new Set([ROOT])); setFocused(null) }}>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <rect x="3" y="7" width="14" height="14" rx="2" /><path d="M7 3h12a2 2 0 0 1 2 2v12M7 14h6" />
              </svg>
            </button>
            <button type="button" className="ws-icon-button" aria-label={tr('Mở rộng cây tệp')} title={tr('Mở rộng cây tệp')}
              disabled={!hasExpandableDir} onClick={expandAll}>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <path d="m5 8 5 5-5 5M13 8l5 5-5 5" />
              </svg>
            </button>
          </div>
          <div className="tree-filter-bar">
            <input
              ref={filterInputRef}
              type="search"
              className="tree-filter-input"
              aria-label={tr('Lọc cây tệp')}
              placeholder={tr('Lọc tệp…')}
              value={treeFilter}
              onChange={(e) => setTreeFilter(e.target.value)}
            />
            {treeFilter && (
              <button
                type="button"
                className="ws-icon-button tree-filter-clear"
                aria-label={tr('Xoá bộ lọc cây tệp')}
                onClick={() => setTreeFilter('')}
              >
                ×
              </button>
            )}
          </div>
        </>
      )}
      {(coverage || parseErrors.length > 0 || statsError) && (
        <div className="tree-coverage-bar" role="region" aria-label={tr('Trạng thái độ phủ và lỗi phân tích')}>
          {statsError && (
            <p role="status" className="muted small" style={{ margin: 0 }}>
              {tr('Không đọc được thống kê độ phủ: {err}', { err: msgText(statsError) })}
            </p>
          )}
          <div className="tree-coverage-counts">
            {coverage && (
              <>
                <span className="tree-cov-pill is-included">
                  {tr('Đã quét')}: {formatNumber(coverage.included)}
                  {coveragePct ? ` (${coveragePct})` : ''}
                </span>
                {coverage.partial > 0 && (
                  <span className="tree-cov-pill is-partial">{tr('Một phần')}: {formatNumber(coverage.partial)}</span>
                )}
                {coverage.failed > 0 && (
                  <span className="tree-cov-pill is-failed">{tr('Lỗi')}: {formatNumber(coverage.failed)}</span>
                )}
                {coverage.excluded > 0 && (
                  <span className="tree-cov-pill is-muted">{tr('Loại trừ')}: {formatNumber(coverage.excluded)}</span>
                )}
                {coverage.skipped > 0 && (
                  <span className="tree-cov-pill is-muted">{tr('Bỏ qua')}: {formatNumber(coverage.skipped)}</span>
                )}
                {coverage.unindexed > 0 && (
                  <span className="tree-cov-pill is-muted">{tr('Chưa lập chỉ mục')}: {formatNumber(coverage.unindexed)}</span>
                )}
                <span className="tree-cov-pill is-unresolved" title={tr('Lời gọi chưa nối — không tính vào tệp lỗi')}>
                  {tr('Tham chiếu gọi chưa nối')}: {formatNumber(coverage.unresolved_refs)}
                </span>
              </>
            )}
          </div>
          {parseErrors.length > 0 && (
            <button
              type="button"
              className="tree-cov-toggle"
              aria-expanded={showParseErrors}
              onClick={() => {
                setErrorPathFilter(null)
                setShowParseErrors((v) => !v)
              }}
            >
              {tr('Kiểm tra lỗi phân tích ({n})', { n: formatNumber(parseErrors.length) })}
            </button>
          )}
        </div>
      )}
      {showParseErrors && parseErrors.length > 0 && (
        <div className="tree-parse-errors" role="region" aria-label={tr('Chi tiết lỗi phân tích')}>
          <div className="tree-parse-errors-head">
            <span>
              {errorPathFilter
                ? tr('Lỗi tại {path}', { path: errorPathFilter })
                : tr('Lỗi phân tích ({n})', { n: formatNumber(visibleParseErrors.length) })}
            </span>
            <div>
              {errorPathFilter && (
                <button type="button" className="link" onClick={() => setErrorPathFilter(null)}>
                  {tr('Hiện tất cả')}
                </button>
              )}
              <button type="button" className="link" aria-label={tr('Đóng')} onClick={() => setShowParseErrors(false)}>
                ×
              </button>
            </div>
          </div>
          <ul className="tree-parse-errors-list">
            {visibleParseErrors.map((err, idx) => (
              <li key={`${err.file}:${err.line ?? 0}:${err.kind}:${idx}`} className="tree-parse-error-item">
                <div className="tree-parse-error-meta">
                  <button
                    type="button"
                    className="link mono"
                    onClick={() => onOpenCode(err.file, err.line ?? 1)}
                  >
                    {err.file}{err.line != null ? `:${err.line}` : ''}
                  </button>
                  <span className="tree-cov-pill" data-kind={parseErrorGroup(err.kind)}>
                    {parseErrorKindLabel(err.kind)}
                  </span>
                </div>
                <div className="tree-parse-error-sub muted">
                  <span>{err.language}</span> · <span>{err.phase}</span>
                </div>
                <p className="tree-parse-error-msg">{err.message}</p>
                {err.remediation && (
                  <p className="tree-parse-error-rem muted">{err.remediation}</p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {renderError(ROOT)}
      {operationError && <div className="tree-error" role="alert">{msgText(operationError)}</div>}
      {!errors.has(ROOT) && !loaded.has(ROOT) && <p role="status" className="muted">{list ? tr('Đang đọc thư mục…') : vi.tree.loading}</p>}
      {loaded.has(ROOT) && rows.length === 0 && !edit && (
        <p className="muted">
          {normalizedFilter
            ? tr('Không tìm thấy tệp khớp bộ lọc.')
            : list
              ? tr('Thư mục trống.')
              : tr('Chưa có tệp trong phạm vi chỉ mục.')}
        </p>
      )}
      <div ref={tree} role="tree" aria-label={vi.tree.label} tabIndex={items.length ? undefined : 0}>
        {newEditor('.', 0)}
        {rows.map((r) => {
          if (!('node' in r)) return <p key={`more:${r.more}`} className="muted small tree-more" style={{ paddingInlineStart: r.level * 16 }}>
            {list && (r.more === ROOT || r.more.endsWith('#directory')) ? tr('Thư mục có nhiều mục. Cây hiển thị tối đa 500 mục.') : vi.tree.more}
          </p>
          const n = r.node
          const folder = n.kind === 'directory' || n.kind === 'package'
          const file = n.kind === 'file'
          const canOpen = CONTAINERS.includes(n.kind)
          const isOpen = expanded.has(n.id)
          const indent = Math.min(r.level - 1, compact ? 8 : 24) * (compact ? 20 : 16)
          const branch = loaded.get(n.id)
          const empty = list && isOpen && !errors.has(n.id) && branch && branch.kids.length === 0 && !branch.truncated
          const path = entryPath(n)
          const status = statusOf(path)
          const issues = issuesOf(path)
          const rowParseErrors = parseErrorsOf(path)
          const rowErrorGroup = rowParseErrors.length > 0
            ? (rowParseErrors.some((e) => parseErrorGroup(e.kind) === 'failed')
              ? 'failed'
              : rowParseErrors.some((e) => parseErrorGroup(e.kind) === 'partial')
                ? 'partial'
                : parseErrorGroup(rowParseErrors[0].kind))
            : null
          return (
            <Fragment key={n.id}>
              <div
                ref={(el) => void (el ? refs.current.set(n.id, el) : refs.current.delete(n.id))}
                role="treeitem"
                aria-label={n.label}
                aria-level={r.level}
                aria-expanded={canOpen ? isOpen : undefined}
                aria-selected={compact && file ? Boolean(activeFile && n.file === activeFile) : undefined}
                tabIndex={n.id === tabStop ? 0 : -1}
                className={`tree-row${compact && file && path && preview.has(path) ? ' tree-preview' : ''}`}
                style={{ paddingInlineStart: indent }}
                onFocus={() => setFocused(n.id)}
                onMouseEnter={(e) => { if (path) showTooltip(path, e.clientX, e.clientY) }}
                onMouseLeave={hideTooltip}
                onClick={compact ? (e) => { e.currentTarget.focus(); hideTooltip(); if (e.detail > 1) return; openPreview(n) } : () => open(n)}
                onDoubleClick={compact ? () => { hideTooltip(); pin(n) } : undefined}
                onAuxClick={compact ? (e) => { if (e.button !== 1) return; e.preventDefault(); hideTooltip(); close(n) } : undefined}
                onKeyDown={(e) => { if (e.currentTarget === e.target) onKey(e, r) }}
                onContextMenu={canEdit && entryPath(n) ? (event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setFocused(n.id)
                  setMenu({ node: n, x: event.clientX, y: event.clientY })
                } : undefined}
              >
                {compact && indent > 0 && <span aria-hidden="true" className="tree-indent" style={{ width: indent }} />}
                {canOpen ? (
                  <button type="button" tabIndex={-1} className="twisty"
                    aria-label={file
                      ? (isOpen ? tr('Thu gọn ký hiệu trong {name}', { name: n.label }) : tr('Mở rộng ký hiệu trong {name}', { name: n.label }))
                      : `${isOpen ? vi.tree.collapse : vi.tree.expand} ${n.label}`}
                    onClick={(e) => { e.stopPropagation(); hideTooltip(); e.currentTarget.parentElement?.focus(); toggle(n.id) }}>
                    <Icon name="chevron" size={compact ? 12 : 14} />
                  </button>
                ) : <span className="twisty twisty-leaf" aria-hidden="true"><Icon name="chevron" size={compact ? 12 : 14} /></span>}
                <span className={`tree-icon tree-icon-${folder ? 'folder' : file ? 'file' : 'symbol'}`} aria-hidden="true">
                  {folder ? <Icon name="folder" size={compact ? 15 : 14} /> : file ? <FileTypeIcon name={n.label} /> : '•'}
                </span>
                {edit?.kind === 'rename' && edit.node?.id === n.id ? editor
                  : <span className="tree-label">{n.label}</span>}
                {status && <span className="tree-git" aria-label={tr('Thay đổi git: {status}', { status })}>{status}</span>}
                {issues > 0 && <span className="tree-diag" aria-label={tr('{count} vấn đề', { count: issues })}>{issues}</span>}
                {rowErrorGroup && path && (
                  <button
                    type="button"
                    tabIndex={-1}
                    className={`tree-parse-badge is-${rowErrorGroup}`}
                    aria-label={tr('{count} lỗi phân tích tại {path}', { count: rowParseErrors.length, path })}
                    title={rowParseErrors[0]?.message}
                    onClick={(e) => {
                      e.stopPropagation()
                      setErrorPathFilter(path)
                      setShowParseErrors(true)
                    }}
                  >
                    {rowErrorGroup === 'partial'
                      ? tr('Một phần')
                      : rowErrorGroup === 'excluded'
                        ? tr('Loại trừ')
                        : rowErrorGroup === 'skipped'
                          ? tr('Bỏ qua')
                          : tr('Lỗi')}
                  </button>
                )}
                <span className="kind" style={{ color: kindStyle(n.kind).color }}>{kindLabel(n.kind)}</span>
                {n.file && n.kind !== 'directory' && !(compact && (folder || file)) && (
                  <button type="button" tabIndex={-1} className="link" aria-label={`${vi.tree.openCode} ${n.label}`}
                    onClick={(e) => { e.stopPropagation(); onOpenCode(n.file as string, n.line_start ?? undefined) }}>{'</>'}</button>
                )}
              </div>
              {folder && isOpen && n.file && newEditor(n.file, indent + 20)}
              {isOpen && renderError(n.id)}
              {empty && <p className="tree-branch-empty muted" style={{ paddingInlineStart: indent + 22 }}>
                {file ? tr('Chưa có ký hiệu trong chỉ mục.') : tr('Thư mục trống.')}
              </p>}
            </Fragment>
          )
        })}
      </div>
      {tooltip && (
        <div
          role="tooltip"
          className="tree-tooltip"
          style={{
            left: Math.max(4, Math.min(tooltip.x + 12, (typeof window !== 'undefined' ? window.innerWidth : 1024) - 332)),
            top: Math.max(4, Math.min(tooltip.y + 12, (typeof window !== 'undefined' ? window.innerHeight : 768) - 40))
          }}
        >
          {tooltip.path}
        </div>
      )}
      {menu && <>
        <div className="menu-backdrop" onClick={() => setMenu(null)} onContextMenu={(event) => { event.preventDefault(); setMenu(null) }} />
        <div role="menu" aria-label={menuNode?.label ?? tr('Dự án')} className="context-menu tree-context"
          style={{ left: Math.max(4, Math.min(menu.x, window.innerWidth - 220)), top: Math.max(4, Math.min(menu.y, window.innerHeight - 380)) }}>
          {menuItems.map((item) => <button key={item.label} type="button" role="menuitem" disabled={working || item.disabled}
            onClick={() => { setMenu(null); item.action() }}>{item.label}</button>)}
        </div>
      </>}
    </div>
  )
}
