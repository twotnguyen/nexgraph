import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import type { TabPrefItem } from '@nexgraph/contracts/view-shell'
import { MAIN_TABS, type MainTab, type OpenFile, type SplitSide, type Tab } from './types'

export interface SavedWorkspaceTabs {
  files: OpenFile[]
  previews: string[]
  ephemeralPreview: string | null
  pinned: string[]
  lockedFiles: string[]
  side: string | null
  previewSide: string | null
  splitSide: SplitSide
  lastFileTab?: Tab
}

export interface WorkspaceTabsStore {
  get: (projectId: string) => SavedWorkspaceTabs | undefined
  set: (projectId: string, snapshot: SavedWorkspaceTabs) => void
  clear: (projectId: string) => void
}

const WorkspaceTabsContext = createContext<WorkspaceTabsStore | null>(null)

/** Lưu danh sách thẻ Monaco đang mở theo từng `projectId` trong phiên ứng dụng (sống qua chuyển màn `← Tổng quan`). */
export function WorkspaceTabsProvider({ children }: { children: ReactNode }) {
  const mapRef = useRef<Map<string, SavedWorkspaceTabs>>(new Map())
  const storeRef = useRef<WorkspaceTabsStore | null>(null)
  if (!storeRef.current) {
    storeRef.current = {
      get: (projectId) => mapRef.current.get(projectId),
      set: (projectId, snapshot) => { mapRef.current.set(projectId, snapshot) },
      clear: (projectId) => { mapRef.current.delete(projectId) }
    }
  }
  return <WorkspaceTabsContext.Provider value={storeRef.current}>{children}</WorkspaceTabsContext.Provider>
}

export function useWorkspaceTabsStore(): WorkspaceTabsStore | null {
  return useContext(WorkspaceTabsContext)
}

const TAB_PREFS_STORAGE_PREFIX = 'nexgraph.tabPrefs:'

export function defaultTabPrefs(knownTabs: readonly MainTab[] = MAIN_TABS): TabPrefItem[] {
  return knownTabs.map((id, order) => ({ id, pinned: false, hidden: false, order }))
}

/**
 * Hợp nhất cấu hình thẻ đã lưu với `MAIN_TABS` hiện hành:
 * - Bỏ qua ID lạ không còn tồn tại.
 * - Thêm các thẻ mới (ví dụ M1–M4) ở cuối với `hidden: false` để luôn hiển thị mặc định.
 * - Bảo toàn bất biến: luôn có ít nhất 1 thẻ khả dụng đang hiển thị.
 */
export function reconcileTabPrefs(
  saved: readonly TabPrefItem[],
  knownTabs: readonly MainTab[] = MAIN_TABS,
  availableTabs: readonly MainTab[] = knownTabs
): TabPrefItem[] {
  const knownSet = new Set<string>(knownTabs)
  const seen = new Set<string>()
  const validSaved = [...saved]
    .filter((item) => item && typeof item.id === 'string' && knownSet.has(item.id))
    .sort((a, b) => (Number.isFinite(a.order) ? a.order : 0) - (Number.isFinite(b.order) ? b.order : 0))

  const merged: TabPrefItem[] = []
  for (const item of validSaved) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push({
      id: item.id,
      pinned: Boolean(item.pinned),
      hidden: Boolean(item.hidden),
      order: merged.length
    })
  }
  for (const id of knownTabs) {
    if (seen.has(id)) continue
    seen.add(id)
    merged.push({ id, pinned: false, hidden: false, order: merged.length })
  }

  const availableSet = new Set<string>(availableTabs)
  if (availableTabs.length > 0 && !merged.some((item) => availableSet.has(item.id) && !item.hidden)) {
    const fallbackId = availableTabs[0]
    for (let i = 0; i < merged.length; i++) {
      if (merged[i].id === fallbackId) {
        merged[i] = { ...merged[i], hidden: false }
        break
      }
    }
  }
  return merged.map((item, order) => ({ ...item, order }))
}

export function toggleMainTabPin(prefs: readonly TabPrefItem[], id: MainTab): TabPrefItem[] {
  const next = prefs.map((item) => {
    if (item.id !== id) return item
    const pinned = !item.pinned
    return { ...item, pinned, ...(pinned ? { hidden: false } : {}) }
  })
  const ordered = [...next.filter((item) => item.pinned), ...next.filter((item) => !item.pinned)]
  return ordered.map((item, order) => ({ ...item, order }))
}

export function toggleMainTabHidden(
  prefs: readonly TabPrefItem[],
  id: MainTab,
  availableTabs: readonly MainTab[]
): TabPrefItem[] {
  const availableSet = new Set<string>(availableTabs)
  const visibleAvailableCount = prefs.filter((item) => availableSet.has(item.id) && !item.hidden).length
  const target = prefs.find((item) => item.id === id)
  if (!target) return [...prefs]
  if (!target.hidden && availableSet.has(id) && visibleAvailableCount <= 1) {
    return [...prefs]
  }
  return prefs.map((item) => {
    if (item.id !== id) return item
    const hidden = !item.hidden
    return { ...item, hidden, ...(hidden ? { pinned: false } : {}) }
  })
}

export function reorderMainTabs(prefs: readonly TabPrefItem[], fromId: MainTab, toId: MainTab): TabPrefItem[] {
  if (fromId === toId) return [...prefs]
  const list = [...prefs]
  const fromIndex = list.findIndex((item) => item.id === fromId)
  const toIndex = list.findIndex((item) => item.id === toId)
  if (fromIndex < 0 || toIndex < 0) return list
  const [moved] = list.splice(fromIndex, 1)
  list.splice(toIndex, 0, moved)
  return list.map((item, order) => ({ ...item, order }))
}

function readLocalTabPrefs(projectId: string): TabPrefItem[] {
  try {
    const raw = globalThis.localStorage?.getItem(`${TAB_PREFS_STORAGE_PREFIX}${projectId}`)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as TabPrefItem[]) : []
  } catch {
    return []
  }
}

function writeLocalTabPrefs(projectId: string, items: readonly TabPrefItem[]): void {
  try {
    globalThis.localStorage?.setItem(`${TAB_PREFS_STORAGE_PREFIX}${projectId}`, JSON.stringify(items))
  } catch {
    // Bỏ qua khi storage không khả dụng
  }
}

export function useMainTabPrefs({
  projectId,
  hasPages,
  tab,
  setTab
}: {
  projectId: string
  hasPages: boolean
  tab: Tab
  setTab: Dispatch<SetStateAction<Tab>>
}) {
  const availableTabs = useMemo<MainTab[]>(
    () => MAIN_TABS.filter((t) => t !== 'pages' || hasPages),
    [hasPages]
  )
  const availableTabsRef = useRef(availableTabs)
  availableTabsRef.current = availableTabs

  const [prefs, setPrefs] = useState<TabPrefItem[]>(() =>
    reconcileTabPrefs(readLocalTabPrefs(projectId), MAIN_TABS, availableTabs)
  )
  const prefsRef = useRef(prefs)
  prefsRef.current = prefs

  // Đổi dự án hoặc nạp lại từ app.db (qua IPC) khi có engine.
  useEffect(() => {
    let alive = true
    const local = reconcileTabPrefs(readLocalTabPrefs(projectId), MAIN_TABS, availableTabsRef.current)
    prefsRef.current = local
    setPrefs(local)
    const api = window.nexgraph.workspace
    if (!api?.tabPrefs) return () => { alive = false }
    void api.tabPrefs(projectId).then((res) => {
      if (!alive || !Array.isArray(res?.items) || res.items.length === 0) return
      const reconciled = reconcileTabPrefs(res.items, MAIN_TABS, availableTabsRef.current)
      prefsRef.current = reconciled
      setPrefs(reconciled)
      writeLocalTabPrefs(projectId, reconciled)
    }).catch(() => {})
    return () => { alive = false }
  }, [projectId])

  // Nếu hasPages đổi làm danh sách khả dụng không còn thẻ hiển thị nào → tự nới bất biến.
  useEffect(() => {
    const next = reconcileTabPrefs(prefsRef.current, MAIN_TABS, availableTabs)
    const changed = next.length !== prefsRef.current.length || next.some((item, i) => {
      const cur = prefsRef.current[i]
      return !cur || item.id !== cur.id || item.hidden !== cur.hidden || item.pinned !== cur.pinned || item.order !== cur.order
    })
    if (changed) {
      prefsRef.current = next
      setPrefs(next)
    }
  }, [availableTabs])

  const commitPrefs = useCallback((nextRaw: TabPrefItem[]) => {
    const next = reconcileTabPrefs(nextRaw, MAIN_TABS, availableTabsRef.current)
    prefsRef.current = next
    setPrefs(next)
    writeLocalTabPrefs(projectId, next)
    void window.nexgraph.workspace?.saveTabPrefs(projectId, next).catch(() => {})
    return next
  }, [projectId])

  // Nếu thẻ MainTab đang chọn bị ẩn, chuyển sang thẻ hiển thị đầu tiên còn lại.
  useEffect(() => {
    const availableSet = new Set<string>(availableTabs)
    const activePref = prefs.find((item) => item.id === tab)
    if (activePref && availableSet.has(activePref.id) && activePref.hidden) {
      const firstVisible = prefs.find((item) => availableSet.has(item.id) && !item.hidden)
      if (firstVisible) setTab(firstVisible.id as MainTab)
    }
  }, [prefs, availableTabs, tab, setTab])

  const visibleMainTabs = useMemo<MainTab[]>(() => {
    const availableSet = new Set<string>(availableTabs)
    return prefs
      .filter((item) => availableSet.has(item.id) && !item.hidden)
      .map((item) => item.id as MainTab)
  }, [prefs, availableTabs])

  const availableTabPrefs = useMemo<TabPrefItem[]>(() => {
    const availableSet = new Set<string>(availableTabs)
    return prefs.filter((item) => availableSet.has(item.id))
  }, [prefs, availableTabs])

  const togglePin = useCallback((id: MainTab) => {
    commitPrefs(toggleMainTabPin(prefsRef.current, id))
  }, [commitPrefs])

  const toggleHidden = useCallback((id: MainTab) => {
    const next = toggleMainTabHidden(prefsRef.current, id, availableTabsRef.current)
    const committed = commitPrefs(next)
    const target = committed.find((item) => item.id === id)
    if (target?.hidden && tab === id) {
      const availableSet = new Set<string>(availableTabsRef.current)
      const firstVisible = committed.find((item) => availableSet.has(item.id) && !item.hidden)
      if (firstVisible) setTab(firstVisible.id as MainTab)
    }
  }, [commitPrefs, tab, setTab])

  const reorder = useCallback((fromId: MainTab, toId: MainTab) => {
    commitPrefs(reorderMainTabs(prefsRef.current, fromId, toId))
  }, [commitPrefs])

  const reset = useCallback(() => {
    commitPrefs(defaultTabPrefs(MAIN_TABS))
  }, [commitPrefs])

  const ensureVisibleAndSelect = useCallback((id: MainTab) => {
    const cur = prefsRef.current.find((item) => item.id === id)
    if (cur?.hidden) {
      commitPrefs(prefsRef.current.map((item) => (item.id === id ? { ...item, hidden: false } : item)))
    }
    setTab(id)
  }, [commitPrefs, setTab])

  return {
    prefs,
    availableTabPrefs,
    visibleMainTabs,
    togglePin,
    toggleHidden,
    reorder,
    reset,
    ensureVisibleAndSelect
  }
}
