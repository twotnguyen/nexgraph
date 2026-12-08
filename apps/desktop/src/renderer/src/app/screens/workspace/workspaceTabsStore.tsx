import { createContext, useContext, useRef, type ReactNode } from 'react'
import type { OpenFile, SplitSide, Tab } from './types'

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
