import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type WheelEvent as ReactWheelEvent
} from 'react'
import { createPortal } from 'react-dom'
import type { TabPrefItem } from '@nexgraph/contracts/view-shell'
import type { AgentInspection } from '../../../features/agent/useAgentWorkbench'
import type { MultiBufferRequest } from '../../../features/editor/multiBuffer'
import { leaveSession, type CollabState } from '../../../features/collab/collab'
import { Icon, VIEW_TONE } from '../../../shared/ui/icons'
import { FileTypeIcon } from '../../../shared/ui/FileTypeIcon'
import { msgText } from '../../../shared/lib/messages'
import { tr, vi } from '../../../i18n/strings'
import { baseName, diffKey, MAIN_TABS, tabLabels, type DiffTab, type MainTab, type OpenFile, type Tab } from './types'

interface WorkspaceTabBarProps {
  tab: Tab
  viewId: string
  tabId: (name: Tab) => string
  hasPages: boolean
  prsAvailable: boolean
  visibleMainTabs?: MainTab[]
  availableTabPrefs?: TabPrefItem[]
  onToggleMainTabPin?: (id: MainTab) => void
  onToggleMainTabHidden?: (id: MainTab) => void
  onReorderMainTabs?: (from: MainTab, to: MainTab) => void
  onResetMainTabs?: () => void
  onSelectHiddenMainTab?: (id: MainTab) => void
  orderedFiles: OpenFile[]
  previews: string[]
  ephemeralPreview: string | null
  inspections: AgentInspection[]
  diffs: DiffTab[]
  multiBuffers: MultiBufferRequest[]
  collab: CollabState
  dirtyFiles: ReadonlySet<string>
  lockedFiles: ReadonlySet<string>
  pinned: ReadonlySet<string>
  dropTarget: string | null
  setDropTarget: (file: string | null | ((cur: string | null) => string | null)) => void
  draggedTab: MutableRefObject<string | null>
  tabCycle: MutableRefObject<{ order: string[]; index: number } | null>
  focusTabAfterClose: MutableRefObject<boolean>
  tabMenu: { file: string; x: number; y: number } | null
  setTabMenu: (menu: { file: string; x: number; y: number } | null) => void
  onSelectView: (view: MainTab) => void
  onSelectTab: (tab: Tab) => void
  onMoveTab: (from: string, to: string) => void
  onCloseFile: (file: string) => void
  onCloseFiles: (files: string[]) => void
  onToggleLocked: (file: string) => void
  onTogglePinned: (file: string) => void
  onPinPreview: (file: string) => void
  onClosePreview: (file: string) => void
  onCloseInspect: (id: string) => void
  onCloseDiff: (diff: DiffTab) => void
  onCloseMulti: (request: MultiBufferRequest) => void
}

/**
 * Thanh thẻ vùng giữa, xếp 2 hàng dưới thanh trên cùng của app (hàng ← Tổng quan + đường dẫn
 * được WorkspaceHeader portal lên cùng hàng với tên dự án/nhánh; hosted thì inline ở đầu vùng giữa):
 * hàng trên chỉ chứa thẻ góc nhìn/tính năng chính (+ Pull request), hàng dưới — chỉ hiện khi có
 * tài liệu đang mở — chứa thẻ tệp (kéo thả, ghim, khoá chỉ đọc), xem trước, diff, multibuffer,
 * cộng tác và menu ngữ cảnh. Nội dung ở `.canvas-wrap` nằm dưới cả hai hàng.
 */
export function WorkspaceTabBar({
  tab,
  viewId,
  tabId,
  hasPages,
  prsAvailable,
  visibleMainTabs,
  availableTabPrefs,
  onToggleMainTabPin,
  onToggleMainTabHidden,
  onReorderMainTabs,
  onResetMainTabs,
  onSelectHiddenMainTab,
  orderedFiles,
  previews,
  ephemeralPreview,
  inspections,
  diffs,
  multiBuffers,
  collab,
  dirtyFiles,
  lockedFiles,
  pinned,
  dropTarget,
  setDropTarget,
  draggedTab,
  tabCycle,
  focusTabAfterClose,
  tabMenu,
  setTabMenu,
  onSelectView,
  onSelectTab,
  onMoveTab,
  onCloseFile,
  onCloseFiles,
  onToggleLocked,
  onTogglePinned,
  onPinPreview,
  onClosePreview,
  onCloseInspect,
  onCloseDiff,
  onCloseMulti
}: WorkspaceTabBarProps) {
  const featureList = useRef<HTMLDivElement>(null)
  const fileList = useRef<HTMLDivElement>(null)
  const overflowBtnRef = useRef<HTMLButtonElement>(null)
  const overflowMenuRef = useRef<HTMLDivElement>(null)
  const draggedMainTab = useRef<MainTab | null>(null)
  const [mainDropTarget, setMainDropTarget] = useState<MainTab | null>(null)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [overflowCoords, setOverflowCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  const [featureOverflow, setFeatureOverflow] = useState<{ left: boolean; right: boolean }>({ left: false, right: false })
  const [fileOverflow, setFileOverflow] = useState<{ left: boolean; right: boolean }>({ left: false, right: false })

  const labels = tabLabels()
  const fallbackTabs = MAIN_TABS.filter((t) => t !== 'pages' || hasPages)
  const shownMainTabs = visibleMainTabs ?? fallbackTabs
  const managerPrefs: TabPrefItem[] = availableTabPrefs ?? fallbackTabs.map((id, order) => ({ id, pinned: false, hidden: false, order }))
  const pinnedMainSet = new Set(managerPrefs.filter((p) => p.pinned).map((p) => p.id))
  const visibleCount = shownMainTabs.length
  const hiddenCount = managerPrefs.filter((p) => p.hidden).length
  const featureHasOverflow = featureOverflow.left || featureOverflow.right
  const fileHasOverflow = fileOverflow.left || fileOverflow.right

  const updateOverflowPosition = useCallback(() => {
    const trigger = overflowBtnRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const viewportW = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024
    const viewportH = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 768
    const width = overflowMenuRef.current?.offsetWidth || 280
    const height = overflowMenuRef.current?.offsetHeight || 280
    const rawLeft = rect.right >= width + 8 ? rect.right - width : rect.left
    const left = Math.max(8, Math.min(rawLeft, Math.max(8, viewportW - width - 8)))
    const fitsBelow = rect.bottom + 6 + height <= viewportH - 8
    const top = fitsBelow ? rect.bottom + 6 : Math.max(8, rect.top - height - 6)
    setOverflowCoords({ top, left })
  }, [])

  useLayoutEffect(() => {
    if (!overflowOpen) return
    updateOverflowPosition()
  }, [overflowOpen, updateOverflowPosition])

  useEffect(() => {
    if (!overflowOpen) return
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (overflowBtnRef.current?.contains(target) || overflowMenuRef.current?.contains(target)) return
      setOverflowOpen(false)
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOverflowOpen(false)
        overflowBtnRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', onOutside)
    document.addEventListener('keydown', onEscape)
    window.addEventListener('resize', updateOverflowPosition)
    window.addEventListener('scroll', updateOverflowPosition, true)
    return () => {
      document.removeEventListener('pointerdown', onOutside)
      document.removeEventListener('keydown', onEscape)
      window.removeEventListener('resize', updateOverflowPosition)
      window.removeEventListener('scroll', updateOverflowPosition, true)
    }
  }, [overflowOpen, updateOverflowPosition])

  // Vạch trượt dưới thanh tab của từng hàng + phát hiện tràn ngang để bật nút cuộn trái/phải của hàng đó.
  useLayoutEffect(() => {
    void tab
    void hasPages
    void prsAvailable
    void shownMainTabs
    void managerPrefs
    void orderedFiles
    void previews
    void diffs
    void inspections
    void multiBuffers
    const measure = (
      list: HTMLDivElement | null,
      setRowOverflow: typeof setFeatureOverflow
    ) => {
      if (!list) {
        setRowOverflow((cur) => (cur.left || cur.right ? { left: false, right: false } : cur))
        return
      }
      const active = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      if (active?.getBoundingClientRect && list.getBoundingClientRect) {
        const base = list.getBoundingClientRect()
        const item = active.getBoundingClientRect()
        const tone = active.dataset.tone
        list.style.setProperty('--tab-x', `${item.left - base.left + list.scrollLeft}px`)
        list.style.setProperty('--tab-w', `${item.width}px`)
        list.style.setProperty('--tab-tone', tone ? `var(--${tone})` : 'var(--teal)')
      } else {
        list.style.removeProperty('--tab-x')
        list.style.removeProperty('--tab-w')
        list.style.removeProperty('--tab-tone')
      }
      const left = list.scrollLeft > 1
      const right = list.scrollWidth - list.clientWidth - list.scrollLeft > 1
      setRowOverflow((cur) => (cur.left === left && cur.right === right ? cur : { left, right }))
    }
    const rows: Array<[HTMLDivElement | null, typeof setFeatureOverflow]> = [
      [featureList.current, setFeatureOverflow],
      [fileList.current, setFileOverflow]
    ]
    for (const [list, setRowOverflow] of rows) measure(list, setRowOverflow)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      for (const [list, setRowOverflow] of rows) measure(list, setRowOverflow)
    })
    const cleanups: Array<() => void> = []
    for (const [list, setRowOverflow] of rows) {
      if (!list) continue
      observer.observe(list)
      const onScroll = () => measure(list, setRowOverflow)
      list.addEventListener('scroll', onScroll, { passive: true })
      cleanups.push(() => list.removeEventListener('scroll', onScroll))
    }
    return () => {
      observer.disconnect()
      for (const cleanup of cleanups) cleanup()
    }
  }, [tab, hasPages, prsAvailable, shownMainTabs, managerPrefs, orderedFiles, previews, diffs, inspections, multiBuffers])

  useEffect(() => {
    void tab
    void orderedFiles.length
    void previews.length
    const list = featureList.current?.querySelector('[role="tab"][aria-selected="true"]')
      ? featureList.current
      : fileList.current
    const active = list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    // Tránh thẻ đang chọn bị mờ ở dải fade 18px hai mép thanh cuộn ngang.
    if (list && active) {
      const listRect = list.getBoundingClientRect()
      const activeRect = active.getBoundingClientRect()
      const pad = 18
      if (activeRect.right > listRect.right - pad) {
        list.scrollLeft += activeRect.right - (listRect.right - pad)
      } else if (activeRect.left < listRect.left + pad) {
        list.scrollLeft -= (listRect.left + pad) - activeRect.left
      }
    }
  }, [tab, orderedFiles.length, previews.length])

  const scrollTabs = (list: HTMLDivElement | null, delta: number) => {
    if (!list) return
    if (typeof list.scrollBy === 'function') list.scrollBy({ left: delta, behavior: 'smooth' })
    else list.scrollLeft += delta
  }

  const onTabWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const list = event.currentTarget
    if (list.scrollWidth <= list.clientWidth) return
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      list.scrollLeft += event.deltaY
    }
  }

  useEffect(() => {
    void tab
    if (!focusTabAfterClose.current) return
    focusTabAfterClose.current = false
    const active = featureList.current?.querySelector<HTMLButtonElement>('[role=tab][aria-selected=true]')
      ?? fileList.current?.querySelector<HTMLButtonElement>('[role=tab][aria-selected=true]')
    active?.focus()
  }, [tab, focusTabAfterClose])

  const onTabKeys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !(event.target instanceof HTMLButtonElement)) return
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]'))
    const index = buttons.indexOf(event.target)
    if (index < 0) return
    let next: number
    if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = buttons.length - 1
    else if (event.key === 'ArrowRight') next = (index + 1) % buttons.length
    else if (event.key === 'ArrowLeft') next = (index + buttons.length - 1) % buttons.length
    else return
    event.preventDefault()
    buttons[next]?.focus()
    buttons[next]?.click()
  }

  // Nếu tệp Markdown đang ở chế độ xem trước tạm (bấm 1 lần từ cây tệp), ẩn thẻ tệp trùng để chỉ hiện 1 thẻ Xem trước.
  const visibleOrderedFiles = orderedFiles.filter((f) => !(f.file === ephemeralPreview && previews.includes(f.file)))
  // Hàng thẻ tài liệu chỉ tồn tại khi thật sự có tài liệu đang mở; không có thì vùng giữa chỉ gồm hàng tính năng.
  const hasDocumentTabs = visibleOrderedFiles.length > 0 || previews.length > 0 || inspections.length > 0
    || diffs.length > 0 || multiBuffers.length > 0 || (collab.role === 'guest' && !!collab.file)

  return (
    <>
      <div className="ws-tabs-wrap">
        <div className="ws-tab-row ws-feature-row" data-overflow-left={featureOverflow.left || undefined} data-overflow-right={featureOverflow.right || undefined}>
        {featureHasOverflow && (
          <button type="button" className="ws-tab-scroll ws-tab-scroll-left" aria-label={tr('Cuộn thẻ sang trái')} title={tr('Cuộn thẻ sang trái')} disabled={!featureOverflow.left} onClick={() => scrollTabs(featureList.current, -180)}>
            ‹
          </button>
        )}
      <div className="tabs ws-tabs ws-feature-tabs" role="tablist" aria-label={tr('Các thẻ không gian làm việc')} ref={featureList} style={{ scrollPaddingInline: 18 }} onKeyDown={onTabKeys} onWheel={onTabWheel}>
        {shownMainTabs.map((t) => {
          const isPinned = pinnedMainSet.has(t)
          return (
            <button
              key={t}
              id={tabId(t)}
              type="button"
              role="tab"
              aria-selected={tab === t}
              aria-controls={viewId}
              tabIndex={tab === t ? 0 : -1}
              data-tone={VIEW_TONE[t]}
              data-tab-id={t}
              data-pinned={isPinned ? 'true' : undefined}
              className={`tab${tab === t ? ' active' : ''}${mainDropTarget === t ? ' is-drop-target' : ''}`}
              draggable={!!onReorderMainTabs}
              onDragStart={(event) => {
                if (!onReorderMainTabs) return
                draggedMainTab.current = t
                if (event.dataTransfer) {
                  event.dataTransfer.setData('text/plain', t)
                  event.dataTransfer.effectAllowed = 'move'
                }
              }}
              onDragOver={(event) => {
                if (!onReorderMainTabs || !draggedMainTab.current || draggedMainTab.current === t) return
                event.preventDefault()
                setMainDropTarget(t)
              }}
              onDragLeave={() => setMainDropTarget((cur) => (cur === t ? null : cur))}
              onDrop={(event) => {
                if (!onReorderMainTabs) return
                event.preventDefault()
                const from = (draggedMainTab.current ?? event.dataTransfer?.getData('text/plain')) as MainTab | undefined
                if (from && from !== t && MAIN_TABS.includes(from)) {
                  onReorderMainTabs(from, t)
                }
                draggedMainTab.current = null
                setMainDropTarget(null)
              }}
              onDragEnd={() => {
                draggedMainTab.current = null
                setMainDropTarget(null)
              }}
              onClick={() => onSelectView(t)}
            >
              <Icon name={t} size={16} />
              <span>{labels[t]}</span>
              {isPinned && <span className="ws-tab-pin-dot" aria-hidden="true" title={tr('Đã ghim')} />}
            </button>
          )
        })}
        {prsAvailable && (
          <button id={tabId('prs')} type="button" role="tab" aria-selected={tab === 'prs'} aria-controls={viewId} tabIndex={tab === 'prs' ? 0 : -1}
            data-tone="teal" className={`tab${tab === 'prs' ? ' active' : ''}`} onClick={() => onSelectTab('prs')}>
            <Icon name="pr" size={16} /><span>{vi.prs.tab}</span>
          </button>
        )}
      </div>
        {featureHasOverflow && (
          <button type="button" className="ws-tab-scroll ws-tab-scroll-right" aria-label={tr('Cuộn thẻ sang phải')} title={tr('Cuộn thẻ sang phải')} disabled={!featureOverflow.right} onClick={() => scrollTabs(featureList.current, 180)}>
            ›
          </button>
        )}
        <button
          ref={overflowBtnRef}
          type="button"
          className="ws-tab-overflow-btn"
          aria-label={tr('Quản lý thẻ & thẻ ẩn')}
          title={hiddenCount > 0 ? `${tr('Quản lý thẻ & thẻ ẩn')} (${hiddenCount})` : tr('Quản lý thẻ & thẻ ẩn')}
          aria-haspopup="dialog"
          aria-expanded={overflowOpen}
          onClick={() => setOverflowOpen((cur) => !cur)}
        >
          »
        </button>
        </div>
        {hasDocumentTabs && (
        <div className="ws-tab-row ws-file-row" data-overflow-left={fileOverflow.left || undefined} data-overflow-right={fileOverflow.right || undefined}>
        {fileHasOverflow && (
          <button type="button" className="ws-tab-scroll ws-tab-scroll-left" aria-label={tr('Cuộn thẻ sang trái')} title={tr('Cuộn thẻ sang trái')} disabled={!fileOverflow.left} onClick={() => scrollTabs(fileList.current, -180)}>
            ‹
          </button>
        )}
      <div className="tabs ws-tabs ws-file-tabs" role="tablist" aria-label={tr('Các thẻ tệp đang mở')} ref={fileList} style={{ scrollPaddingInline: 18 }} onKeyDown={onTabKeys} onWheel={onTabWheel}>
        {visibleOrderedFiles.map((f) => {
          const locked = lockedFiles.has(f.file)
          const isPreview = ephemeralPreview === f.file
          return (
            <span key={f.file} className={`tab file-tab${tab === `file:${f.file}` ? ' active' : ''}${isPreview ? ' is-preview' : ''}`}
              data-preview={isPreview ? 'true' : undefined}
              title={isPreview ? tr('Xem trước (nhấp đúp để giữ mở)') : undefined}
              style={dropTarget === f.file ? { outline: '2px solid var(--teal)', outlineOffset: -2 } : undefined}
              draggable
              onDragStart={(event) => { draggedTab.current = f.file; if (event.dataTransfer) { event.dataTransfer.setData('text/plain', f.file); event.dataTransfer.effectAllowed = 'move' } }}
              onDragOver={(event) => { event.preventDefault(); if (draggedTab.current && draggedTab.current !== f.file) setDropTarget(f.file) }}
              onDragLeave={() => setDropTarget((cur) => cur === f.file ? null : cur)}
              onDrop={(event) => { event.preventDefault(); const from = draggedTab.current ?? event.dataTransfer?.getData('text/plain') ?? ''; onMoveTab(from, f.file); draggedTab.current = null; setDropTarget(null) }}
              onDragEnd={() => { draggedTab.current = null; setDropTarget(null) }}
              onAuxClick={(event) => { if (event.button === 1 && !pinned.has(f.file)) { event.preventDefault(); onCloseFile(f.file) } }}
              onContextMenu={(event) => { event.preventDefault(); setTabMenu({ file: f.file, x: event.clientX, y: event.clientY }) }}>
              <button id={tabId(`file:${f.file}`)} type="button" role="tab" aria-selected={tab === `file:${f.file}`} aria-controls={viewId}
                aria-label={baseName(f.file)} tabIndex={tab === `file:${f.file}` ? 0 : -1}
                title={f.file} className="tab-name"
                onClick={() => { tabCycle.current = null; onSelectTab(`file:${f.file}`) }}
                onDoubleClick={() => { if (isPreview) onPinPreview(f.file) }}>
                <FileTypeIcon name={f.file} /><span>{baseName(f.file)}</span>
                {dirtyFiles.has(f.file) && <span className="dirty-dot" aria-hidden="true"> ●</span>}
              </button>
              <button type="button" className={`tab-close tab-lock${locked ? ' is-locked' : ''}`} aria-pressed={locked}
                aria-label={locked ? tr('Bỏ khóa chỉ đọc {name}', { name: baseName(f.file) }) : tr('Khóa chỉ đọc {name}', { name: baseName(f.file) })}
                title={locked ? tr('Cho phép sửa thẻ') : tr('Chỉ đọc thẻ')} onClick={() => onToggleLocked(f.file)}>
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                  <rect x="5" y="10" width="14" height="10" rx="2" />
                  <path d={locked ? 'M8 10V7a4 4 0 0 1 8 0v3' : 'M8 10V7a4 4 0 0 1 7-2.6'} />
                </svg>
              </button>
              {pinned.has(f.file)
                ? (
                  <button type="button" className="tab-close tab-pin" aria-label={tr('Bỏ ghim {name}', { name: baseName(f.file) })} title={tr('Bỏ ghim')} onClick={() => onTogglePinned(f.file)}>
                    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m9 3 6 6-1 3 3 3-1 1-5-1-5 5 2-6-3-3 1-1 3 1z" /></svg>
                  </button>
                )
                : <button type="button" className="tab-close" aria-label={tr('Đóng {name}', { name: baseName(f.file) })} onClick={() => onCloseFile(f.file)}><Icon name="close" size={12} /></button>}
            </span>
          )
        })}
        {previews.map((file) => {
          const isEphemeral = ephemeralPreview === file
          return (
          <span key={`preview:${file}`} className={`tab file-tab${tab === `preview:${file}` ? ' active' : ''}${isEphemeral ? ' is-preview' : ''}`}
            data-preview={isEphemeral ? 'true' : undefined}>
            <button id={tabId(`preview:${file}`)} type="button" role="tab" aria-selected={tab === `preview:${file}`} aria-controls={viewId}
              tabIndex={tab === `preview:${file}` ? 0 : -1} title={file} className="tab-name"
              onClick={() => onSelectTab(`preview:${file}`)}
              onDoubleClick={() => { if (isEphemeral) onPinPreview(file) }}>
              <FileTypeIcon name={file} /><span>{tr('Xem trước {name}', { name: baseName(file) })}</span>
            </button>
            <button type="button" className="tab-close" aria-label={tr('Đóng xem trước {name}', { name: baseName(file) })} onClick={() => onClosePreview(file)}><Icon name="close" size={12} /></button>
          </span>
          )
        })}
        {inspections.map((inspection) => (
          <span key={inspection.id} className={`tab file-tab${tab === `task:${inspection.id}` ? ' active' : ''}`}>
            <button id={tabId(`task:${inspection.id}`)} type="button" role="tab" aria-selected={tab === `task:${inspection.id}`} aria-controls={viewId}
              tabIndex={tab === `task:${inspection.id}` ? 0 : -1} className="tab-name" onClick={() => onSelectTab(`task:${inspection.id}`)}>
              <Icon name="spark" size={14} /><span>{inspection.title}</span>
            </button>
            <button type="button" className="tab-close" aria-label={tr('Đóng {name}', { name: inspection.title })} onClick={() => onCloseInspect(inspection.id)}><Icon name="close" size={12} /></button>
          </span>
        ))}
        {collab.role === 'guest' && collab.file && (
          <span className={`tab file-tab${tab === 'collab' ? ' active' : ''}`}>
            <button id={tabId('collab')} type="button" role="tab" aria-selected={tab === 'collab'} aria-controls={viewId} tabIndex={tab === 'collab' ? 0 : -1} className="tab-name"
              title={tr('Cộng tác: {file}', { file: collab.file })} onClick={() => onSelectTab('collab')}><Icon name="share" size={14} /><span>{tr('{name} · cộng tác', { name: baseName(collab.file) })}</span></button>
            <button type="button" className="tab-close" aria-label={tr('Rời phiên cộng tác')} onClick={leaveSession}><Icon name="close" size={12} /></button>
          </span>
        )}
        {diffs.map((d) => (
          <span key={diffKey(d)} className={`tab file-tab${tab === diffKey(d) ? ' active' : ''}`}>
            <button id={tabId(diffKey(d))} type="button" role="tab" aria-selected={tab === diffKey(d)} aria-controls={viewId} tabIndex={tab === diffKey(d) ? 0 : -1} className="tab-name"
              title={`${d.file} (${d.staged ? tr('đã stage') : tr('chưa stage')})`} onClick={() => onSelectTab(diffKey(d))}><Icon name="commit" size={14} /><span>{baseName(d.file)} · diff</span></button>
            <button type="button" className="tab-close" aria-label={tr('Đóng diff {name}', { name: baseName(d.file) })} onClick={() => onCloseDiff(d)}><Icon name="close" size={12} /></button>
          </span>
        ))}
        {multiBuffers.map((request) => (
          <span key={request.id} className={`tab file-tab${tab === `multi:${request.id}` ? ' active' : ''}`}>
            <button id={tabId(`multi:${request.id}`)} type="button" role="tab" aria-selected={tab === `multi:${request.id}`} aria-controls={viewId}
              tabIndex={tab === `multi:${request.id}` ? 0 : -1} title={msgText(request.title)} className="tab-name" onClick={() => onSelectTab(`multi:${request.id}`)}>
              <Icon name="tree" size={14} /><span>{msgText(request.title)}</span>
            </button>
            <button type="button" className="tab-close" aria-label={tr('Đóng {name}', { name: msgText(request.title) })} onClick={() => onCloseMulti(request)}><Icon name="close" size={12} /></button>
          </span>
        ))}
      </div>
        {fileHasOverflow && (
          <button type="button" className="ws-tab-scroll ws-tab-scroll-right" aria-label={tr('Cuộn thẻ sang phải')} title={tr('Cuộn thẻ sang phải')} disabled={!fileOverflow.right} onClick={() => scrollTabs(fileList.current, 180)}>
            ›
          </button>
        )}
        </div>
        )}
      </div>
      {overflowOpen && typeof document !== 'undefined' && createPortal(
        <div
          ref={overflowMenuRef}
          role="dialog"
          aria-label={tr('Quản lý thẻ')}
          className="ws-tab-overflow-popover"
          style={{ top: `${overflowCoords.top}px`, left: `${overflowCoords.left}px` }}
        >
          <div className="ws-tab-overflow-head">
            <span className="ws-tab-overflow-title">{tr('Quản lý thẻ')}</span>
            {onResetMainTabs && (
              <button
                type="button"
                className="ws-tab-overflow-reset"
                onClick={() => {
                  onResetMainTabs()
                }}
              >
                {tr('Đặt lại mặc định')}
              </button>
            )}
          </div>
          <div className="ws-tab-overflow-list">
            {managerPrefs.map((pref) => {
              const id = pref.id as MainTab
              const label = labels[id] ?? id
              const isLastVisible = !pref.hidden && visibleCount <= 1
              return (
                <div
                  key={id}
                  className={`ws-tab-overflow-row${pref.hidden ? ' is-hidden' : ''}`}
                  data-tab-pref-id={id}
                >
                  <button
                    type="button"
                    className="ws-tab-overflow-select"
                    aria-current={tab === id ? 'true' : undefined}
                    onClick={() => {
                      if (pref.hidden && onSelectHiddenMainTab) onSelectHiddenMainTab(id)
                      else onSelectView(id)
                      setOverflowOpen(false)
                    }}
                  >
                    <Icon name={id} size={14} />
                    <span>{label}</span>
                  </button>
                  {onToggleMainTabPin && (
                    <button
                      type="button"
                      className="ws-tab-overflow-action"
                      aria-label={pref.pinned ? `${tr('Bỏ ghim')} ${label}` : `${tr('Ghim')} ${label}`}
                      aria-pressed={pref.pinned}
                      onClick={() => onToggleMainTabPin(id)}
                    >
                      {pref.pinned ? tr('Bỏ ghim') : tr('Ghim')}
                    </button>
                  )}
                  {onToggleMainTabHidden && (
                    <button
                      type="button"
                      className="ws-tab-overflow-action"
                      aria-label={pref.hidden ? `${tr('Hiện')} ${label}` : `${tr('Ẩn')} ${label}`}
                      aria-pressed={pref.hidden}
                      disabled={isLastVisible}
                      onClick={() => onToggleMainTabHidden(id)}
                    >
                      {pref.hidden ? tr('Hiện') : tr('Ẩn')}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </div>,
        document.body
      )}
      {tabMenu && (
        <>
          <div className="menu-backdrop" onClick={() => setTabMenu(null)} onContextMenu={(event) => { event.preventDefault(); setTabMenu(null) }} />
          <div role="menu" aria-label={tr('Thẻ {name}', { name: baseName(tabMenu.file) })} className="context-menu ws-tab-menu"
            style={{ left: Math.max(4, Math.min(tabMenu.x, window.innerWidth - 220)), top: Math.max(4, Math.min(tabMenu.y, window.innerHeight - 200)) }}>
            {[
              { label: tr('Đóng'), action: () => onCloseFile(tabMenu.file) },
              { label: tr('Đóng thẻ khác'), action: () => onCloseFiles(orderedFiles.filter((item) => item.file !== tabMenu.file && !pinned.has(item.file)).map((item) => item.file)) },
              { label: tr('Đóng thẻ bên phải'), action: () => onCloseFiles(orderedFiles.slice(orderedFiles.findIndex((item) => item.file === tabMenu.file) + 1).filter((item) => !pinned.has(item.file)).map((item) => item.file)) },
              { label: tr('Đóng tất cả'), action: () => onCloseFiles(orderedFiles.filter((item) => !pinned.has(item.file)).map((item) => item.file)) },
              { label: lockedFiles.has(tabMenu.file) ? tr('Cho phép sửa thẻ') : tr('Chỉ đọc thẻ'), action: () => onToggleLocked(tabMenu.file) },
              { label: pinned.has(tabMenu.file) ? tr('Bỏ ghim thẻ') : tr('Ghim thẻ'), action: () => onTogglePinned(tabMenu.file) }
            ].map((item) => (
              <button key={item.label} type="button" role="menuitem" onClick={() => { setTabMenu(null); item.action() }}>{item.label}</button>
            ))}
          </div>
        </>
      )}
    </>
  )
}
