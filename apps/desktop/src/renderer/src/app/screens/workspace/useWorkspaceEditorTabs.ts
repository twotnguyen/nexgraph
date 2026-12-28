import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AgentEditorState } from '@nexgraph/contracts/agent-types'
import type { AgentInspection } from '../../../features/agent/useAgentWorkbench'
import type { EditorContextGetter } from '../../../features/editor/EditorTab'
import { useDocumentSymbols } from '../../../features/editor/EditorPanels'
import { useActiveEditor } from '../../../features/editor/activeEditor'
import { recordNavigation } from '../../../features/editor/navigationHistory'
import { startDiagnostics } from '../../../features/editor/diagnostics'
import { consumePendingMultiBuffer, getPendingMultiBuffer, subscribeMultiBuffer, type MultiBufferRequest } from '../../../features/editor/multiBuffer'
import { isVirtualSource } from '../../../features/graph/virtualSource'
import { confirmAction } from '../../../shared/ui/ConfirmDialog'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../../shared/lib/escapeStack'
import { errorMsg } from '../../../shared/lib/errorText'
import { msg, type Message } from '../../../shared/lib/messages'
import { tr, vi } from '../../../i18n/strings'
import {
  baseName,
  containsPath,
  diffKey,
  isMarkdownFile,
  readRecentFiles,
  type DiffTab,
  type InitialTab,
  type OpenFile,
  type SplitSide,
  type Tab
} from './types'
import { useWorkspaceTabsStore } from './workspaceTabsStore'

interface UseWorkspaceEditorTabsOptions {
  projectId: string
  initialTab?: InitialTab
  hidden: boolean
  setFeedback: (message: Message | null) => void
}

/**
 * Quản lý thẻ đang mở (tệp mã, xem trước, diff, multibuffer, kiểm tra tác vụ),
 * trình soạn thảo chia đôi, trạng thái bẩn (dirty), lịch sử MRU/gần đây và ngữ cảnh gửi trợ lý AI.
 */
export function useWorkspaceEditorTabs({ projectId, initialTab, hidden, setFeedback }: UseWorkspaceEditorTabsOptions) {
  const tabsStore = useWorkspaceTabsStore()
  const initialSaved = tabsStore?.get(projectId)
  const resolvedInitialTab: Tab = initialTab && initialTab !== 'tree'
    ? initialTab
    : (!initialTab && initialSaved?.lastFileTab ? initialSaved.lastFileTab : 'overview')
  const [tab, setTab] = useState<Tab>(resolvedInitialTab)
  const [lastMain, setLastMain] = useState<Tab>(initialTab && initialTab !== 'tree' ? initialTab : 'overview')
  const activeFile = tab.startsWith('file:') ? tab.slice('file:'.length) : undefined
  const previewFile = tab.startsWith('preview:') ? tab.slice('preview:'.length) : undefined

  const focusTabAfterClose = useRef(false)
  const editorContexts = useRef(new Map<string, EditorContextGetter>())
  const closedFiles = useRef<OpenFile[]>([])
  const fileMru = useRef<string[]>([])
  const tabCycle = useRef<{ order: string[]; index: number } | null>(null)
  const draggedTab = useRef<string | null>(null)
  const openSeqRef = useRef(initialSaved?.files.reduce((max, item) => Math.max(max, item.seq), 0) ?? 0)

  const [openSeq, setOpenSeq] = useState(openSeqRef.current)
  const nextOpenSeq = useCallback(() => {
    const seq = ++openSeqRef.current
    setOpenSeq(seq)
    return seq
  }, [])

  const [files, setFiles] = useState<OpenFile[]>(() => initialSaved?.files ?? [])
  const [previews, setPreviews] = useState<string[]>(() => initialSaved?.previews ?? [])
  const [ephemeralPreview, setEphemeralPreview] = useState<string | null>(() => initialSaved?.ephemeralPreview ?? null)
  const [readOnlyFiles, setReadOnlyFiles] = useState<Record<string, boolean>>({})
  const [lockedFiles, setLockedFiles] = useState<Set<string>>(() => new Set(initialSaved?.lockedFiles ?? []))
  const [viewerErrors, setViewerErrors] = useState<Record<string, string | null>>({})
  const [pinned, setPinned] = useState<Set<string>>(() => new Set(initialSaved?.pinned ?? []))
  const [tabMenu, setTabMenu] = useState<{ file: string; x: number; y: number } | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [dirtyFiles, setDirtyFiles] = useState<Set<string>>(new Set())
  const [side, setSide] = useState<string | null>(() => initialSaved?.side ?? null)
  const [previewSide, setPreviewSide] = useState<string | null>(() => initialSaved?.previewSide ?? null)
  const [splitSide, setSplitSide] = useState<SplitSide>(() => initialSaved?.splitSide ?? 'right')
  const [diffs, setDiffs] = useState<DiffTab[]>([])
  const [multiBuffers, setMultiBuffers] = useState<MultiBufferRequest[]>([])
  const [inspections, setInspections] = useState<AgentInspection[]>([])
  const [recentStore, setRecentStore] = useState(() => ({ projectId, paths: readRecentFiles(projectId) }))
  const recentFiles = recentStore.projectId === projectId ? recentStore.paths : []
  const filesRef = useRef(files)
  filesRef.current = files
  const ephemeralRef = useRef(ephemeralPreview)
  ephemeralRef.current = ephemeralPreview
  const dirtyRef = useRef(dirtyFiles)
  dirtyRef.current = dirtyFiles
  const pinnedRef = useRef(pinned)
  pinnedRef.current = pinned

  const activeEditor = useActiveEditor()
  const documentSymbols = useDocumentSymbols(projectId, hidden ? null : activeEditor)
  useLayoutEffect(() => startDiagnostics(), [])

  const orderedFiles = useMemo(
    () => [...files.filter((f) => pinned.has(f.file)), ...files.filter((f) => !pinned.has(f.file))],
    [files, pinned]
  )

  const flushEditorState = useCallback(async () => {
    const states: AgentEditorState[] = []
    for (const [file, get] of editorContexts.current) {
      const snapshot = get()
      if (snapshot) states.push({ file, dirty: snapshot.dirty === true, version: snapshot.version })
    }
    await window.nexgraph.agent.editorState(projectId, states)
  }, [projectId])

  const contextReady = useCallback((file: string, get: EditorContextGetter | null) => {
    if (get) editorContexts.current.set(file, get)
    else editorContexts.current.delete(file)
    void flushEditorState().catch(() => {})
  }, [flushEditorState])

  useEffect(() => {
    if (
      !tab.startsWith('file:') &&
      !tab.startsWith('preview:') &&
      !tab.startsWith('task:') &&
      !tab.startsWith('multi:') &&
      !tab.startsWith('diff:') &&
      tab !== 'collab'
    ) {
      setLastMain(tab)
    }
  }, [tab])

  useEffect(() => subscribeMultiBuffer(() => {
    const request = getPendingMultiBuffer()
    if (!request) return
    setMultiBuffers((cur) => cur.some((item) => item.id === request.id)
      ? cur.map((item) => item.id === request.id ? request : item)
      : [...cur, request])
    setTab(`multi:${request.id}`)
    consumePendingMultiBuffer()
  }), [])

  useEffect(() => {
    setRecentStore({ projectId, paths: readRecentFiles(projectId) })
    fileMru.current = []
    closedFiles.current = []
    tabCycle.current = null
  }, [projectId])

  useEffect(() => {
    if (!tabsStore) return
    const lastFileTab = tab.startsWith('file:') || tab.startsWith('preview:') ? tab : undefined
    tabsStore.set(projectId, {
      files,
      previews,
      ephemeralPreview,
      pinned: [...pinned],
      lockedFiles: [...lockedFiles],
      side,
      previewSide,
      splitSide,
      lastFileTab
    })
  }, [tabsStore, projectId, files, previews, ephemeralPreview, pinned, lockedFiles, side, previewSide, splitSide, tab])

  useEffect(() => {
    const file = activeFile ?? previewFile
    if (!file) return
    if (!tabCycle.current) fileMru.current = [file, ...fileMru.current.filter((item) => item !== file)]
    setRecentStore((current) => {
      const paths = current.projectId === projectId ? current.paths : readRecentFiles(projectId)
      return paths[0] === file && current.projectId === projectId
        ? current
        : { projectId, paths: [file, ...paths.filter((item) => item !== file)].slice(0, 100) }
    })
  }, [activeFile, previewFile, projectId])

  useEffect(() => {
    if (recentStore.projectId !== projectId) return
    try { localStorage.setItem(`nexgraph.recentFiles:${projectId}`, JSON.stringify(recentStore.paths)) } catch { /* sở thích tạm thời */ }
  }, [projectId, recentStore])

  useEffect(() => {
    const finishCycle = () => {
      const cycle = tabCycle.current
      if (!cycle) return
      const file = cycle.order[cycle.index]
      if (file) fileMru.current = [file, ...fileMru.current.filter((item) => item !== file)]
      tabCycle.current = null
    }
    if (hidden) { finishCycle(); return }
    const keyup = (event: KeyboardEvent) => { if (!event.ctrlKey && !event.metaKey) finishCycle() }
    window.addEventListener('keyup', keyup)
    window.addEventListener('blur', finishCycle)
    return () => { window.removeEventListener('keyup', keyup); window.removeEventListener('blur', finishCycle) }
  }, [hidden])

  useEscapeLayer(ESCAPE_PRIORITY.MENU, Boolean(tabMenu) && !hidden, () => setTabMenu(null))

  useEffect(() => {
    if (!hidden) return
    tabCycle.current = null
    setTabMenu(null)
  }, [hidden])

  // Đóng cửa sổ khi còn tệp chưa lưu: chặn unload, main hỏi bằng hộp thoại hệ thống (will-prevent-unload).
  useEffect(() => {
    if (dirtyFiles.size === 0) return
    const block = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', block)
    return () => window.removeEventListener('beforeunload', block)
  }, [dirtyFiles.size])

  const openCode = useCallback((file: string, line = 1, lineEnd?: number, column?: number, record = true) => {
    // MIN-54: node nguồn ảo (`nguon://cargo`, `nguon://scip`…) không có tệp trên đĩa. Mọi surface
    // (inspector, luồng, vùng ảnh hưởng, trích dẫn…) đều đi qua đây, nên chặn một chỗ thay vì mở tab chết.
    if (isVirtualSource(file)) { setFeedback(msg('Nguồn ảo — chọn node trên đồ thị để xem chi tiết.')); return }
    // Các lệnh đi tới/quay lại chỉ di chuyển con trỏ trong lịch sử, không thêm mục mới.
    if (record) recordNavigation(projectId, { file, line, column: column ?? 1 })
    // Trong extension, tệp mở bằng editor của nền thay cho thẻ Monaco.
    if (window.nexgraph.host) {
      void window.nexgraph.host.openFile(file, line, lineEnd).catch((e: unknown) => setFeedback(errorMsg(e)))
      return
    }
    const seq = nextOpenSeq()
    setEphemeralPreview((cur) => (cur === file ? null : cur))
    setFiles((cur) => (cur.some((f) => f.file === file)
      ? cur.map((f) => (f.file === file ? { file, line, lineEnd, column, seq } : f))
      : [...cur, { file, line, lineEnd, column, seq }]))
    setTab(`file:${file}`)
  }, [projectId, setFeedback, nextOpenSeq])

  const previewCode = useCallback((file: string, line = 1) => {
    if (isVirtualSource(file)) { setFeedback(msg('Nguồn ảo — chọn node trên đồ thị để xem chi tiết.')); return }
    if (window.nexgraph.host) {
      openCode(file, line)
      return
    }
    recordNavigation(projectId, { file, line, column: 1 })
    const seq = nextOpenSeq()
    const currentEphemeral = ephemeralRef.current
    const alreadyRegular = filesRef.current.some((f) => f.file === file) && currentEphemeral !== file
    if (alreadyRegular) {
      setFiles((cur) => cur.map((f) => (f.file === file ? { ...f, line, seq } : f)))
      setTab(`file:${file}`)
      return
    }
    const replaceable = currentEphemeral && currentEphemeral !== file && !dirtyRef.current.has(currentEphemeral) && !pinnedRef.current.has(currentEphemeral)
      ? currentEphemeral
      : null
    setFiles((cur) => {
      const next = replaceable ? cur.filter((f) => f.file !== replaceable) : cur
      return next.some((f) => f.file === file)
        ? next.map((f) => (f.file === file ? { file, line, seq } : f))
        : [...next, { file, line, seq }]
    })
    setEphemeralPreview(file)
    if (isMarkdownFile(file)) {
      setPreviews((cur) => {
        const cleaned = replaceable ? cur.filter((item) => item !== replaceable) : cur
        return cleaned.includes(file) ? cleaned : [...cleaned, file]
      })
      setTab(`preview:${file}`)
    } else {
      if (replaceable) setPreviews((cur) => cur.filter((item) => item !== replaceable))
      setTab(`file:${file}`)
    }
  }, [openCode, projectId, setFeedback, nextOpenSeq])

  const pinFile = useCallback((file: string, line?: number) => {
    setEphemeralPreview((cur) => (cur === file ? null : cur))
    setPreviews((cur) => cur.filter((item) => item !== file))
    openCode(file, line ?? 1)
  }, [openCode])

  const onDirtyChange = useCallback((file: string, dirty: boolean) => {
    if (dirty) setEphemeralPreview((cur) => (cur === file ? null : cur))
    setDirtyFiles((cur) => {
      if (cur.has(file) === dirty) return cur
      const next = new Set(cur)
      if (dirty) next.add(file)
      else next.delete(file)
      return next
    })
    void flushEditorState().catch((e) => setFeedback(errorMsg(e)))
  }, [flushEditorState, setFeedback])

  const guardLeave = (go?: () => void): (() => void) | undefined =>
    go && (() => {
      if (dirtyFiles.size === 0) { go(); return }
      void confirmAction({ message: vi.editor.confirmLeave(dirtyFiles.size), confirmLabel: tr('Rời đi'), danger: true }).then((ok) => { if (ok) go() })
    })

  const moveTab = (from: string, to: string) => {
    if (!from || from === to) return
    const order = orderedFiles.map((item) => item.file)
    const fromIndex = order.indexOf(from)
    const toIndex = order.indexOf(to)
    if (fromIndex < 0 || toIndex < 0) return
    order.splice(toIndex, 0, ...order.splice(fromIndex, 1))
    setFiles((cur) => [...cur].sort((a, b) => order.indexOf(a.file) - order.indexOf(b.file)))
    tabCycle.current = null
  }

  const toggleLocked = (file: string) => setLockedFiles((cur) => {
    const next = new Set(cur)
    if (next.has(file)) next.delete(file)
    else next.add(file)
    return next
  })

  const togglePinned = (file: string) => {
    setEphemeralPreview((cur) => (cur === file ? null : cur))
    setPinned((current) => {
      const next = new Set(current)
      if (next.has(file)) next.delete(file)
      else next.add(file)
      return next
    })
  }

  const applyCloseFiles = (selectedFiles: OpenFile[]) => {
    const closing = new Set(selectedFiles.map((item) => item.file))
    closedFiles.current = [...closedFiles.current, ...selectedFiles].slice(-100)
    fileMru.current = fileMru.current.filter((file) => !closing.has(file))
    tabCycle.current = null
    const current = activeFile ?? previewFile
    const index = orderedFiles.findIndex((item) => item.file === current)
    const nextFile = orderedFiles.slice(0, Math.max(index, 0)).reverse().find((item) => !closing.has(item.file))
      ?? orderedFiles.find((item) => !closing.has(item.file))
    if (current && closing.has(current)) {
      focusTabAfterClose.current = true
      const next = nextFile ? `file:${nextFile.file}` as Tab : lastMain
      setTab(next)
    }
    setFiles((cur) => cur.filter((item) => !closing.has(item.file)))
    setPreviews((cur) => cur.filter((item) => !closing.has(item)))
    setEphemeralPreview((cur) => (cur && closing.has(cur) ? null : cur))
    setReadOnlyFiles((cur) => Object.fromEntries(Object.entries(cur).filter(([file]) => !closing.has(file))))
    setViewerErrors((cur) => Object.fromEntries(Object.entries(cur).filter(([file]) => !closing.has(file))))
    setPinned((cur) => new Set([...cur].filter((item) => !closing.has(item))))
    setLockedFiles((cur) => new Set([...cur].filter((item) => !closing.has(item))))
    setSide((cur) => cur && closing.has(cur) ? null : cur)
    setPreviewSide((cur) => cur && closing.has(cur) ? null : cur)
  }

  const closeFiles = (paths: string[], force = false) => {
    const selectedFiles = orderedFiles.filter((item) => paths.includes(item.file))
    if (!selectedFiles.length) return
    const dirty = force ? [] : selectedFiles.filter((item) => dirtyFiles.has(item.file))
    if (dirty.length === 0) {
      applyCloseFiles(selectedFiles)
      return
    }
    void (async () => {
      for (const item of dirty) {
        if (!(await confirmAction({ message: vi.editor.confirmClose(baseName(item.file)), confirmLabel: tr('Đóng'), danger: true }))) return
      }
      applyCloseFiles(selectedFiles)
    })()
  }

  const closeFile = (file: string) => closeFiles([file])

  const renamedPath = (from: string, to: string) => {
    const remap = (path: string) => containsPath(from, path) ? to + path.slice(from.length) : path
    setFiles((cur) => cur.map((item) => ({ ...item, file: remap(item.file) })))
    setPreviews((cur) => cur.map(remap))
    setEphemeralPreview((cur) => (cur ? remap(cur) : cur))
    setDirtyFiles((cur) => new Set([...cur].map(remap)))
    setReadOnlyFiles((cur) => Object.fromEntries(Object.entries(cur).map(([file, value]) => [remap(file), value])))
    setViewerErrors((cur) => Object.fromEntries(Object.entries(cur).map(([file, value]) => [remap(file), value])))
    setPinned((cur) => new Set([...cur].map(remap)))
    setLockedFiles((cur) => new Set([...cur].map(remap)))
    setSide((cur) => cur ? remap(cur) : cur)
    setPreviewSide((cur) => cur ? remap(cur) : cur)
    setTab((cur) => {
      if (cur.startsWith('file:')) return `file:${remap(cur.slice(5))}`
      if (cur.startsWith('preview:')) return `preview:${remap(cur.slice(8))}`
      return cur
    })
    fileMru.current = fileMru.current.map(remap)
    closedFiles.current = closedFiles.current.map((item) => ({ ...item, file: remap(item.file) }))
    setRecentStore((cur) => ({ ...cur, paths: [...new Set(cur.paths.map(remap))] }))
    tabCycle.current = null
  }

  const trashedPath = (path: string) => {
    const closing = new Set(files.filter((item) => containsPath(path, item.file)).map((item) => item.file))
    setFiles((cur) => cur.filter((item) => !closing.has(item.file)))
    setPreviews((cur) => cur.filter((item) => !containsPath(path, item)))
    setEphemeralPreview((cur) => (cur && containsPath(path, cur) ? null : cur))
    setDirtyFiles((cur) => new Set([...cur].filter((file) => !containsPath(path, file))))
    setReadOnlyFiles((cur) => Object.fromEntries(Object.entries(cur).filter(([file]) => !containsPath(path, file))))
    setViewerErrors((cur) => Object.fromEntries(Object.entries(cur).filter(([file]) => !containsPath(path, file))))
    setPinned((cur) => new Set([...cur].filter((item) => !containsPath(path, item))))
    setLockedFiles((cur) => new Set([...cur].filter((item) => !containsPath(path, item))))
    setSide((cur) => cur && containsPath(path, cur) ? null : cur)
    setPreviewSide((cur) => cur && containsPath(path, cur) ? null : cur)
    if ((activeFile && containsPath(path, activeFile)) || (previewFile && containsPath(path, previewFile))) setTab(lastMain)
    fileMru.current = fileMru.current.filter((file) => !containsPath(path, file))
    closedFiles.current = closedFiles.current.filter((item) => !containsPath(path, item.file))
    setRecentStore((cur) => ({ ...cur, paths: cur.paths.filter((file) => !containsPath(path, file)) }))
    tabCycle.current = null
  }

  const closePreview = (file: string) => {
    if (ephemeralRef.current === file) {
      closeFiles([file])
      return
    }
    setPreviews((cur) => cur.filter((item) => item !== file))
    if (tab === `preview:${file}`) setTab(`file:${file}`)
  }

  const openDiff = (file: string, staged: boolean, rev?: string, from?: string) => {
    const item = { file, staged, rev, from }
    setDiffs((cur) => cur.some((d) => diffKey(d) === diffKey(item)) ? cur : [...cur, item])
    setTab(diffKey(item))
  }

  const closeDiff = (d: DiffTab) => {
    setDiffs((cur) => cur.filter((item) => diffKey(item) !== diffKey(d)))
    if (tab === diffKey(d)) setTab(lastMain)
  }

  const closeMulti = (request: MultiBufferRequest) => {
    setMultiBuffers((cur) => cur.filter((item) => item.id !== request.id))
    if (tab === `multi:${request.id}`) setTab(lastMain)
  }

  const inspect = (inspection: AgentInspection) => {
    setInspections((current) => current.some((item) => item.id === inspection.id)
      ? current.map((item) => item.id === inspection.id ? inspection : item)
      : [...current, inspection])
    setTab(`task:${inspection.id}`)
  }

  const closeInspect = useCallback((id: string) => {
    setInspections((current) => current.filter((item) => item.id !== id))
    setTab((current) => current === `task:${id}` ? lastMain : current)
  }, [lastMain])

  const cycleFiles = (step: number) => {
    const available = orderedFiles.map((item) => item.file)
    if (!available.length) return
    let cycle = tabCycle.current
    if (!cycle) {
      const current = activeFile ?? previewFile
      const recent = fileMru.current.filter((file) => available.includes(file) && file !== current)
      const order = [...(current ? [current] : []), ...recent, ...available.filter((file) => file !== current && !recent.includes(file))]
      cycle = { order, index: current ? 0 : step > 0 ? -1 : 0 }
      tabCycle.current = cycle
    }
    cycle.index = (cycle.index + step + cycle.order.length) % cycle.order.length
    setTab(`file:${cycle.order[cycle.index]}`)
  }

  /** Duyệt tuần tự theo thanh thẻ đang hiển thị (không theo MRU): ưu tiên hàng thẻ tài liệu khi đang ở thẻ tài liệu, hoặc hàng thẻ góc nhìn khi đang ở góc nhìn. */
  const stepTab = (step: 1 | -1, featureTabs: readonly Tab[], collabGuestFile: string | null) => {
    tabCycle.current = null
    const visibleFiles = orderedFiles
      .filter((f) => !(f.file === ephemeralPreview && previews.includes(f.file)))
      .map((f): Tab => `file:${f.file}`)
    const docTabs: Tab[] = [
      ...visibleFiles,
      ...previews.map((file): Tab => `preview:${file}`),
      ...inspections.map((item): Tab => `task:${item.id}`),
      ...(collabGuestFile ? (['collab'] as Tab[]) : []),
      ...diffs.map((d): Tab => diffKey(d)),
      ...multiBuffers.map((item): Tab => `multi:${item.id}`)
    ]
    const docIndex = docTabs.indexOf(tab)
    if (docIndex >= 0 && docTabs.length > 0) {
      setTab(docTabs[(docIndex + step + docTabs.length) % docTabs.length])
      return
    }
    const featIndex = featureTabs.indexOf(tab)
    if (featIndex >= 0 && featureTabs.length > 0) {
      setTab(featureTabs[(featIndex + step + featureTabs.length) % featureTabs.length])
      return
    }
    if (docTabs.length > 0) {
      setTab(step > 0 ? docTabs[0] : docTabs[docTabs.length - 1])
    } else if (featureTabs.length > 0) {
      setTab(step > 0 ? featureTabs[0] : featureTabs[featureTabs.length - 1])
    }
  }

  const closeAllDocumentTabs = () => {
    const unpinnedFiles = orderedFiles.filter((item) => !pinned.has(item.file)).map((item) => item.file)
    if (unpinnedFiles.length > 0) closeFiles(unpinnedFiles)
    setPreviews((cur) => cur.filter((file) => pinned.has(file)))
    setDiffs([])
    setMultiBuffers([])
    setInspections([])
    if (
      tab.startsWith('diff:') ||
      tab.startsWith('multi:') ||
      tab.startsWith('task:') ||
      (previewFile && !pinned.has(previewFile))
    ) {
      const remainingPinned = orderedFiles.find((item) => pinned.has(item.file))
      setTab(remainingPinned ? `file:${remainingPinned.file}` : lastMain)
    }
  }

  const closeOtherDocumentTabs = () => {
    const currentDocFile = activeFile ?? previewFile
    const filesToClose = orderedFiles
      .filter((item) => item.file !== currentDocFile && !pinned.has(item.file))
      .map((item) => item.file)
    if (filesToClose.length > 0) closeFiles(filesToClose)
    setPreviews((cur) => cur.filter((file) => file === previewFile || pinned.has(file)))
    setDiffs((cur) => cur.filter((item) => diffKey(item) === tab))
    setMultiBuffers((cur) => cur.filter((item) => `multi:${item.id}` === tab))
    setInspections((cur) => cur.filter((item) => `task:${item.id}` === tab))
  }

  const activateFile = (index: number) => {
    tabCycle.current = null
    const item = index === 0 ? orderedFiles.at(-1) : orderedFiles[index - 1]
    if (item) setTab(`file:${item.file}`)
  }

  const reopenClosedTab = () => {
    let item = closedFiles.current.pop()
    while (item && files.some((file) => file.file === item?.file)) item = closedFiles.current.pop()
    if (item) openCode(item.file, item.line, item.lineEnd, item.column)
  }

  const splitTo = (direction: SplitSide) => {
    if (previewSide) setPreviewSide(null)
    if (side) {
      if (splitSide === direction) { setSide(null); setSplitSide('right') }
      else setSplitSide(direction)
      return
    }
    // Thẻ xem trước (`preview:` hoặc thẻ xem trước tạm từ cây tệp): chia đôi sẽ thăng cấp thành tab thường.
    const current = activeFile ?? previewFile
    if (current) {
      setSplitSide(direction)
      setSide(current)
      setEphemeralPreview((cur) => (cur === current ? null : cur))
      if (!activeFile && previewFile) {
        setPreviews((cur) => cur.filter((file) => file !== previewFile))
        setTab(`file:${previewFile}`)
      }
    }
  }

  const previewSideShown = !!activeFile && previewSide === activeFile
  // Thẻ xem trước (`preview:`) không có `activeFile` nhưng vẫn là một tệp đang xem — chia đôi phải hiện.
  const sideShown = previewSideShown || (side !== null && (activeFile ?? previewFile) !== undefined && files.some((f) => f.file === side))
  const currentFile = activeFile ?? previewFile
  const chatFile = files.find(({ file }) => file === currentFile)

  const onReadOnlyChange = useCallback((file: string, readOnly: boolean) => {
    setReadOnlyFiles((cur) => cur[file] === readOnly ? cur : { ...cur, [file]: readOnly })
  }, [])

  const onLoadError = useCallback((file: string, error: string | null) => {
    setViewerErrors((cur) => (cur[file] ?? null) === error ? cur : { ...cur, [file]: error })
  }, [])

  const onSavedAs = (from: string, to: string) => {
    closeFiles([from], true)
    openCode(to)
  }

  return {
    tab,
    setTab,
    lastMain,
    activeFile,
    previewFile,
    focusTabAfterClose,
    editorContexts,
    flushEditorState,
    contextReady,
    activeEditor,
    documentSymbols,
    openSeq,
    nextOpenSeq,
    files,
    orderedFiles,
    previews,
    ephemeralPreview,
    setPreviews,
    readOnlyFiles,
    lockedFiles,
    viewerErrors,
    pinned,
    tabMenu,
    setTabMenu,
    dropTarget,
    setDropTarget,
    draggedTab,
    tabCycle,
    dirtyFiles,
    onDirtyChange,
    guardLeave,
    side,
    setSide,
    previewSide,
    setPreviewSide,
    splitSide,
    sideShown,
    previewSideShown,
    diffs,
    multiBuffers,
    inspections,
    setInspections,
    recentFiles,
    chatFile,
    openCode,
    previewCode,
    pinFile,
    moveTab,
    toggleLocked,
    togglePinned,
    closeFiles,
    closeFile,
    closePreview,
    renamedPath,
    trashedPath,
    openDiff,
    closeDiff,
    closeMulti,
    inspect,
    closeInspect,
    cycleFiles,
    stepTab,
    closeAllDocumentTabs,
    closeOtherDocumentTabs,
    activateFile,
    reopenClosedTab,
    splitTo,
    onReadOnlyChange,
    onLoadError,
    onSavedAs
  }
}
