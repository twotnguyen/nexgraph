import type { ComponentTreeData, ComponentTreeNode, ScreensBundleData, ScreensClientBridge, ScreensStoryboardData, ScreensSubView, StateEventFlow, StateManagementData, StateStoreItem, UserJourneyItem, UserJourneysData } from '@nexgraph/contracts/m3-screens'
import type { CreatePinnedReportInput, CrossLinkEntity, CrossLinkTarget, ViewEvidenceItem, ViewExportFormat, ViewSummaryData } from '@nexgraph/contracts/view-shell'
import { Background, Controls, ReactFlow } from '@xyflow/react'
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { AutoFit } from '../../shared/ui/AutoFit'
import { CanvasState } from '../../shared/ui/CanvasState'
import { ConfidenceBadge, CrossLinkMenu, ViewShell, breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'
import { apiCallKey, apiCallLabel, collectTreemapItems, computeTreemapTiles, countComponents, filterComponentTree, findComponentById, layoutScreenNodes, resolveNodeLoc, rwFile, rwLabel, rwLine, screenRouteText } from './screensModel'
import { screenFlowNodeTypes } from './ScreenFlowNode'
import { buildScreensCsv, buildScreensMarkdown, buildScreensMermaid, buildScreensSvg, triggerDownload } from './screensExport'
import { ComponentTreeRows } from './ComponentTreeRows'
import './screens-view.css'

interface ScreensBridge {
  screens?: ScreensClientBridge
  report?: {
    pin?: (projectId: string, input: CreatePinnedReportInput) => Promise<unknown>
  }
  exporter?: {
    png?: (
      projectId: string,
      rect?: { x: number; y: number; width: number; height: number },
      options?: { mode?: string; hiRes?: boolean }
    ) => Promise<string | null>
  }
}

export interface ScreensViewProps {
  projectId: string
  projectName?: string
  revision?: number
  initialSubView?: ScreensSubView
  /** Dữ liệu truyền trực tiếp cho unit test hoặc trạng thái nạp sẵn. */
  data?: ScreensBundleData | null
  /** Bộ nạp tổng hợp tuỳ chọn; mặc định ưu tiên `window.nexgraph.screens.bundle` hoặc 4 endpoint lẻ. */
  loadBundle?: (projectId: string) => Promise<ScreensBundleData>
  loadStoryboard?: (projectId: string) => Promise<ScreensStoryboardData>
  loadComponents?: (projectId: string) => Promise<ComponentTreeData>
  loadState?: (projectId: string) => Promise<StateManagementData>
  loadJourneys?: (projectId: string) => Promise<UserJourneysData>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat, data: ScreensBundleData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

const SUPPORTED_UI_FRAMEWORKS = [
  'React Router',
  'Next.js',
  'Vue Router',
  'Flutter Navigator / go_router / GetX',
  'Android Navigation / Compose',
  'SwiftUI NavigationStack'
]

const SCREENS_EXPORT_FORMATS: readonly ViewExportFormat[] = [
  'mermaid',
  'markdown',
  'csv',
  'svg',
  'png'
]
function stepKindLabel(kind: string): string {
  if (kind === 'screen') return tr('Màn hình')
  if (kind === 'navigate') return tr('Điều hướng')
  if (kind === 'action') return tr('Hành động')
  if (kind === 'state') return 'State'
  if (kind === 'api') return 'API'
  if (kind === 'handler') return tr('Xử lý')
  if (kind === 'db') return tr('Bảng DB')
  return kind
}

function stepKindClass(kind: string): string {
  if (kind === 'screen') return 'is-screen'
  if (kind === 'navigate') return 'is-navigate'
  if (kind === 'action') return 'is-action'
  if (kind === 'state') return 'is-state'
  if (kind === 'api') return 'is-api'
  if (kind === 'handler') return 'is-handler'
  if (kind === 'db') return 'is-db'
  return ''
}

/**
 * Thẻ Màn hình & Giao diện (M3) xây dựng trên ViewShell:
 * 1. Storyboard: sơ đồ chuyển màn hình `NAVIGATES_TO` + thẻ chi tiết (route, params, APIs, state, file:line)
 * 2. Cây Component & Treemap: cây lồng nhau + SVG Treemap theo tỷ trọng LOC
 * 3. State Management: Store/BLoC/Provider/Slice (readers/writers/actions) + chuỗi sự kiện
 * 4. Luồng người dùng: chuỗi đầu-cuối Screen → Action → API → DB Table kèm CrossLinkMenu.
 */
export function ScreensView({
  projectId,
  projectName,
  revision = 0,
  initialSubView,
  data: injectedData,
  loadBundle,
  loadStoryboard,
  loadComponents,
  loadState,
  loadJourneys,
  onOpenCode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: ScreensViewProps) {
  const [fetchedData, setFetchedData] = useState<ScreensBundleData | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [subView, setSubView] = useState<ScreensSubView>(initialSubView ?? 'storyboard')
  const [frameworkFilter, setFrameworkFilter] = useState<string>('ALL')
  const [query, setQuery] = useState('')
  const [selectedScreenId, setSelectedScreenId] = useState<string | null>(null)
  const [selectedCompId, setSelectedCompId] = useState<string | null>(null)
  const [collapsedCompIds, setCollapsedCompIds] = useState<Set<string>>(() => new Set())

  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)

  useEffect(() => {
    void revision
    void reloadSeq
    if (injectedData !== undefined) {
      setFetchedData(injectedData)
      setLoading(false)
      setError(null)
      return
    }
    let alive = true
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as ScreensBridge | undefined) : undefined
    const bundleLoader = loadBundle ?? bridge?.screens?.bundle
    const sbLoader = loadStoryboard ?? bridge?.screens?.storyboard
    const compLoader = loadComponents ?? bridge?.screens?.components
    const stateLoader = loadState ?? bridge?.screens?.state
    const journeyLoader = loadJourneys ?? bridge?.screens?.journeys

    if (!bundleLoader && !sbLoader && !compLoader && !stateLoader && !journeyLoader) {
      setLoading(false)
      return
    }

    setLoading(true)
    setError(null)

    const loadTask: Promise<ScreensBundleData> = bundleLoader
      ? bundleLoader(projectId)
      : Promise.all([
          sbLoader ? sbLoader(projectId) : Promise.resolve(undefined),
          compLoader ? compLoader(projectId) : Promise.resolve(undefined),
          stateLoader ? stateLoader(projectId) : Promise.resolve(undefined),
          journeyLoader ? journeyLoader(projectId) : Promise.resolve(undefined)
        ]).then(([storyboard, components, state, journeys]) => ({
          storyboard,
          components,
          state,
          journeys
        }))

    void loadTask
      .then((res) => {
        if (!alive) return
        setFetchedData(res)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      })

    return () => {
      alive = false
    }
  }, [
    projectId,
    revision,
    reloadSeq,
    injectedData,
    loadBundle,
    loadStoryboard,
    loadComponents,
    loadState,
    loadJourneys
  ])

  const bundle = injectedData !== undefined ? injectedData : fetchedData

  const screens = bundle?.storyboard?.screens ?? []
  const navEdges = bundle?.storyboard?.edges ?? []
  const componentTree = bundle?.components?.tree ?? []
  const componentFlat = bundle?.components?.flat ?? []
  const stores = bundle?.state?.stores ?? []
  const eventFlows = bundle?.state?.event_flows ?? []
  const journeys = bundle?.journeys?.journeys ?? []

  const totalComponents = useMemo(
    () =>
      bundle?.components?.total_components ??
      bundle?.components?.stats?.total_components ??
      (componentTree.length > 0 ? countComponents(componentTree) : componentFlat.length),
    [bundle?.components, componentTree, componentFlat]
  )

  const totalLoc = useMemo(() => {
    if (typeof bundle?.components?.total_loc === 'number') return bundle.components.total_loc
    if (typeof bundle?.components?.stats?.total_loc === 'number') return bundle.components.stats.total_loc
    if (componentTree.length > 0) {
      return componentTree.reduce((acc, n) => acc + resolveNodeLoc(n), 0)
    }
    return componentFlat.reduce((acc, n) => acc + Math.max(0, n.loc), 0)
  }, [bundle?.components, componentTree, componentFlat])

  const isEmpty =
    !bundle ||
    (screens.length === 0 &&
      componentTree.length === 0 &&
      componentFlat.length === 0 &&
      stores.length === 0 &&
      eventFlows.length === 0 &&
      journeys.length === 0)

  // Nếu dự án chưa phát hiện screen nhưng có component/state, chuyển tự động tới tab có dữ liệu khi không ép initialSubView.
  useEffect(() => {
    if (initialSubView || !bundle || isEmpty) return
    if (screens.length === 0) {
      if (componentTree.length > 0 || componentFlat.length > 0) {
        setSubView('components')
      } else if (stores.length > 0 || eventFlows.length > 0) {
        setSubView('state')
      } else if (journeys.length > 0) {
        setSubView('journeys')
      }
    }
  }, [initialSubView, bundle, isEmpty, screens.length, componentTree.length, componentFlat.length, stores.length, eventFlows.length, journeys.length])

  const frameworks = useMemo(() => {
    const set = new Set<string>(bundle?.storyboard?.frameworks ?? [])
    for (const s of screens) {
      if (s.framework) set.add(s.framework)
    }
    for (const st of stores) {
      if (st.framework) set.add(st.framework)
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [bundle?.storyboard?.frameworks, screens, stores])

  const needle = query.trim().toLowerCase()

  const filteredScreens = useMemo(() => {
    return screens.filter((s) => {
      if (frameworkFilter !== 'ALL' && (s.framework ?? '') !== frameworkFilter) return false
      if (!needle) return true
      const hay = [
        s.name,
        screenRouteText(s),
        s.framework ?? '',
        s.file ?? '',
        ...(s.params ?? []),
        ...(s.states_used ?? []),
        ...(s.apis_called ?? []).map(apiCallLabel)
      ]
      return hay.some((item) => item.toLowerCase().includes(needle))
    })
  }, [screens, frameworkFilter, needle])

  const filteredEdges = useMemo(() => {
    const visibleIds = new Set(filteredScreens.map((s) => s.id))
    return navEdges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target))
  }, [filteredScreens, navEdges])

  const effectiveScreenId = useMemo(() => {
    if (selectedScreenId && filteredScreens.some((s) => s.id === selectedScreenId)) return selectedScreenId
    return filteredScreens[0]?.id ?? null
  }, [filteredScreens, selectedScreenId])

  const flowGraph = useMemo(
    () => layoutScreenNodes(filteredScreens, filteredEdges, effectiveScreenId),
    [filteredScreens, filteredEdges, effectiveScreenId]
  )

  const filteredTree = useMemo(
    () => filterComponentTree(componentTree, needle),
    [componentTree, needle]
  )

  const treemapSource = useMemo(
    () => collectTreemapItems(componentTree, componentFlat, needle),
    [componentTree, componentFlat, needle]
  )

  const treemapTiles = useMemo(
    () => computeTreemapTiles(treemapSource, 640, 340),
    [treemapSource]
  )

  const selectedComp = useMemo(() => {
    const hit = findComponentById(componentTree, selectedCompId)
    if (hit) {
      return {
        id: hit.id,
        name: hit.name,
        kind: hit.kind,
        file: hit.file,
        line: hit.line,
        loc: resolveNodeLoc(hit),
        usages: hit.usages ?? 0,
        props: hit.props ?? []
      }
    }
    const tile = treemapTiles.find((t) => t.id === selectedCompId) ?? treemapTiles[0] ?? null
    return tile
  }, [componentTree, selectedCompId, treemapTiles])

  const filteredStores = useMemo(() => {
    return stores.filter((st) => {
      if (frameworkFilter !== 'ALL' && (st.framework ?? '') !== frameworkFilter) return false
      if (!needle) return true
      const hay = [
        st.name,
        st.framework ?? '',
        st.kind ?? '',
        st.file ?? '',
        ...(st.actions ?? []),
        ...(st.fields ?? []),
        ...(st.readers ?? []).map(rwLabel),
        ...(st.writers ?? []).map(rwLabel)
      ]
      return hay.some((item) => item.toLowerCase().includes(needle))
    })
  }, [stores, frameworkFilter, needle])

  const filteredEventFlows = useMemo(() => {
    if (!needle) return eventFlows
    return eventFlows.filter((ef) => {
      const hay = [
        ef.label ?? '',
        ef.trigger,
        ef.handler ?? '',
        ef.state_store ?? '',
        ef.state_mutation ?? '',
        ef.api_call ?? '',
        ef.rerender_target ?? ''
      ]
      return hay.some((item) => item.toLowerCase().includes(needle))
    })
  }, [eventFlows, needle])

  const filteredJourneys = useMemo(() => {
    return journeys.filter((j) => {
      if (frameworkFilter !== 'ALL' && j.framework && j.framework !== frameworkFilter) return false
      if (!needle) return true
      const hay = [
        j.name,
        j.screen_name ?? '',
        ...(j.apis ?? []),
        ...(j.tables ?? []),
        ...j.steps.flatMap((st) => [st.label, st.detail ?? '', st.path ?? '', st.table ?? ''])
      ]
      return hay.some((item) => item.toLowerCase().includes(needle))
    })
  }, [journeys, frameworkFilter, needle])

  const summaryData: ViewSummaryData | undefined = useMemo(() => {
    if (!bundle) return undefined
    return {
      title: tr('Màn hình & Giao diện'),
      description: tr('{screens} màn hình ({edges} điều hướng), {comps} component ({loc} LOC), {stores} state store và {journeys} luồng người dùng.', {
        screens: formatNumber(screens.length),
        edges: formatNumber(navEdges.length),
        comps: formatNumber(totalComponents),
        loc: formatNumber(totalLoc),
        stores: formatNumber(stores.length),
        journeys: formatNumber(journeys.length)
      }),
      confidence: bundle.confidence ?? bundle.storyboard?.confidence ?? (screens.length > 0 ? 'EXTRACTED' : 'INFERRED'),
      metrics: [
        { id: 'screens', label: tr('Màn hình'), value: formatNumber(screens.length), tone: 'blue' },
        { id: 'nav_edges', label: tr('Chuyển màn hình'), value: formatNumber(navEdges.length), tone: 'teal' },
        { id: 'components', label: 'Component', value: formatNumber(totalComponents), tone: 'green' },
        { id: 'state_stores', label: 'State Store', value: formatNumber(stores.length), tone: 'violet' },
        { id: 'journeys', label: tr('Luồng người dùng'), value: formatNumber(journeys.length), tone: 'amber' }
      ]
    }
  }, [bundle, screens.length, navEdges.length, totalComponents, totalLoc, stores.length, journeys.length])

  const evidenceItems: ViewEvidenceItem[] = useMemo(() => {
    if (!bundle) return []
    const out: ViewEvidenceItem[] = []
    const seen = new Set<string>()
    const pushItem = (item: ViewEvidenceItem) => {
      const k = `${item.file}:${item.line}:${item.label ?? ''}`
      if (seen.has(k)) return
      seen.add(k)
      out.push(item)
    }

    for (const ev of [
      ...(bundle.evidence ?? []),
      ...(bundle.storyboard?.evidence ?? []),
      ...(bundle.components?.evidence ?? []),
      ...(bundle.state?.evidence ?? []),
      ...(bundle.journeys?.evidence ?? [])
    ]) {
      pushItem(ev)
    }
    for (const s of screens.slice(0, 25)) {
      if (s.file) {
        pushItem({
          id: `scr:${s.id}`,
          file: s.file,
          line: s.line ?? 1,
          label: s.name,
          snippet: screenRouteText(s) || undefined,
          confidence: s.confidence ?? 'EXTRACTED'
        })
      }
    }
    for (const st of stores.slice(0, 20)) {
      if (st.file) {
        pushItem({
          id: `st:${st.id}`,
          file: st.file,
          line: st.line ?? 1,
          label: st.name,
          snippet: st.framework ?? st.kind ?? undefined,
          confidence: st.confidence ?? 'INFERRED'
        })
      }
    }
    return out.slice(0, 80)
  }, [bundle, screens, stores])

  const handleToggleComp = useCallback((id: string) => {
    setCollapsedCompIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleCollapseAllComps = useCallback(() => {
    const ids = new Set<string>()
    const walk = (nodes: readonly ComponentTreeNode[]) => {
      for (const n of nodes) {
        if (n.children && n.children.length > 0) {
          ids.add(n.id)
          walk(n.children)
        }
      }
    }
    walk(componentTree)
    setCollapsedCompIds(ids)
  }, [componentTree])

  const handleExpandAllComps = useCallback(() => {
    setCollapsedCompIds(new Set())
  }, [])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) {
        onCrossLink(target, entity)
      } else if (onOpenTab) {
        onOpenTab(target)
      }
    },
    [onCrossLink, onOpenTab]
  )

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!bundle) return
      setBusyAction('export')
      setNotice(null)
      try {
        if (onExport) {
          await onExport(format, bundle)
          setNotice(msg('Đã xuất dữ liệu Màn hình & Giao diện ({format}).', { format: format.toUpperCase() }))
          return
        }
        const safeName = (projectName || 'nexgraph-screens').replace(/[^a-zA-Z0-9_-]+/g, '-')
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as ScreensBridge | undefined) : undefined
        if (format === 'mermaid') {
          triggerDownload(`${safeName}-screens.mmd`, buildScreensMermaid(bundle), 'text/plain;charset=utf-8')
          setNotice(msg('Đã xuất sơ đồ Mermaid (.mmd).'))
        } else if (format === 'markdown') {
          triggerDownload(`${safeName}-screens.md`, buildScreensMarkdown(bundle), 'text/markdown;charset=utf-8')
          setNotice(msg('Đã xuất tài liệu Markdown (.md).'))
        } else if (format === 'csv') {
          triggerDownload(`${safeName}-screens.csv`, buildScreensCsv(bundle), 'text/csv;charset=utf-8')
          setNotice(msg('Đã xuất bảng dữ liệu CSV (.csv).'))
        } else if (format === 'svg') {
          triggerDownload(`${safeName}-screens.svg`, buildScreensSvg(bundle), 'image/svg+xml;charset=utf-8')
          setNotice(msg('Đã xuất ảnh SVG.'))
        } else if (format === 'png') {
          const saved = await bridge?.exporter?.png?.(projectId, undefined, { mode: 'screens', hiRes: true })
          if (saved) setNotice(msg('Đã lưu ảnh: {path}', { path: saved }))
        }
      } finally {
        setBusyAction(null)
      }
    },
    [bundle, onExport, projectId, projectName]
  )

  const handlePin = useCallback(async () => {
    if (!bundle) return
    setBusyAction('pin')
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'screens',
        title: `${tr('Màn hình & Giao diện')}: ${screens.length} ${tr('màn hình')}, ${totalComponents} component`,
        kind: 'diagram',
        data: {
          stats: {
            screens: screens.length,
            nav_edges: navEdges.length,
            components: totalComponents,
            loc: totalLoc,
            stores: stores.length,
            journeys: journeys.length
          },
          sample_screens: screens.slice(0, 12).map((s) => ({
            name: s.name,
            route: screenRouteText(s),
            framework: s.framework
          }))
        }
      }
      if (onPinReport) {
        await onPinReport(payload)
      } else {
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as ScreensBridge | undefined) : undefined
        await bridge?.report?.pin?.(projectId, payload)
      }
      setPinned(true)
      setNotice(msg('Đã ghim Màn hình & Giao diện vào Báo cáo.'))
    } finally {
      setBusyAction(null)
    }
  }, [bundle, journeys.length, navEdges.length, onPinReport, projectId, screens, stores.length, totalComponents, totalLoc])

  if (loading) {
    return (
      <ViewShell viewId="screens" title={tr('Màn hình & Giao diện')}>
        <CanvasState kind="loading" message={tr('Đang phân tích màn hình, component và luồng giao diện…')} />
      </ViewShell>
    )
  }

  if (error) {
    return (
      <ViewShell viewId="screens" title={tr('Màn hình & Giao diện')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const toolbar = !isEmpty && (
    <div className="screens-toolbar">
      <div className="screens-subtabs" role="tablist" aria-label={tr('Chế độ Màn hình & Giao diện')}>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'storyboard'}
          className="screens-subtab"
          onClick={() => setSubView('storyboard')}
        >
          <span>Storyboard</span>
          <span className="screens-subtab-count">{screens.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'components'}
          className="screens-subtab"
          onClick={() => setSubView('components')}
        >
          <span>{tr('Cây Component & Treemap')}</span>
          <span className="screens-subtab-count">{totalComponents}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'state'}
          className="screens-subtab"
          onClick={() => setSubView('state')}
        >
          <span>State Management</span>
          <span className="screens-subtab-count">{stores.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subView === 'journeys'}
          className="screens-subtab"
          onClick={() => setSubView('journeys')}
        >
          <span>{tr('Luồng người dùng')}</span>
          <span className="screens-subtab-count">{journeys.length}</span>
        </button>
      </div>

      {frameworks.length > 0 && (
        <select
          className="screens-select"
          aria-label={tr('Lọc theo framework UI')}
          value={frameworkFilter}
          onChange={(e) => setFrameworkFilter(e.target.value)}
        >
          <option value="ALL">{tr('Tất cả framework')}</option>
          {frameworks.map((fw) => (
            <option key={fw} value={fw}>
              {fw}
            </option>
          ))}
        </select>
      )}

      <input
        type="search"
        className="screens-search"
        aria-label={tr('Tìm màn hình, route, component hoặc state')}
        placeholder={tr('Tìm tên màn hình, route, component, state…')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
    </div>
  )

  return (
    <ViewShell
      viewId="screens"
      title={tr('Màn hình & Giao diện')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{ subView, framework: frameworkFilter, query }}
      entityIds={effectiveScreenId ? [effectiveScreenId] : screens.slice(0, 10).map((s) => s.id)}
      exportFormats={isEmpty ? undefined : SCREENS_EXPORT_FORMATS}
      onExport={isEmpty ? undefined : (fmt) => void handleExport(fmt)}
      onAskNex={isEmpty ? undefined : onAskNex}
      onAskDraw={isEmpty ? undefined : onAskDraw}
      onPinReport={isEmpty ? undefined : () => void handlePin()}
      pinned={pinned}
      busyAction={busyAction}
      crossLinkTargets={['api', 'database', 'flows', 'graph', 'changes']}
      onCrossLink={onCrossLink || onOpenTab ? handleCrossLink : undefined}
      evidence={evidenceItems}
      onOpenCode={onOpenCode}
      empty={isEmpty}
      emptyGuide={{
        title: tr('Chưa phát hiện màn hình hay cây giao diện'),
        reason: tr(
          'Dự án này chưa có màn hình, router điều hướng, cây widget/component hoặc state store được nhận diện (có thể là backend thuần, CLI hoặc thư viện).'
        ),
        supportedItems: bundle?.supported_frameworks ?? bundle?.storyboard?.supported_frameworks ?? SUPPORTED_UI_FRAMEWORKS,
        supportedLabel: tr('Framework UI & định tuyến hỗ trợ'),
        actionLabel: onReindex ? tr('Quét lại dự án') : onOpenTab ? tr('Mở Graph') : undefined,
        onAction: onReindex ?? (onOpenTab ? () => onOpenTab('graph') : undefined)
      }}
    >
      {bundle && !isEmpty && (
        <div className="screens-root">
          {notice && (
            <p className="screens-notice" role="status">
              {msgText(notice)}
            </p>
          )}

          {subView === 'storyboard' && (
            <div className="screens-storyboard">
              {filteredScreens.length === 0 ? (
                <p className="screens-empty-sub">{tr('Không có màn hình nào khớp bộ lọc hiện tại.')}</p>
              ) : (
                <>
                  <section className="screens-flow-section" aria-label={tr('Sơ đồ điều hướng giữa các màn hình')}>
                    <header className="screens-section-head">
                      <h3 className="screens-section-title">
                        {tr('Luồng điều hướng màn hình (NAVIGATES_TO)')}
                      </h3>
                      <span className="screens-muted">
                        {tr('{n} màn hình · {e} chuyển hướng', {
                          n: formatNumber(filteredScreens.length),
                          e: formatNumber(filteredEdges.length)
                        })}
                      </span>
                    </header>
                    <div className="screens-flow-canvas">
                      <ReactFlow
                        nodes={flowGraph.nodes}
                        edges={flowGraph.edges}
                        nodeTypes={screenFlowNodeTypes}
                        onNodeClick={(_evt, node) => setSelectedScreenId(node.id)}
                        proOptions={{ hideAttribution: true }}
                        nodesDraggable={false}
                        nodesConnectable={false}
                        fitView
                        minZoom={0.25}
                        maxZoom={1.6}
                      >
                        <Background gap={18} size={1} />
                        <Controls showInteractive={false} />
                        <AutoFit resetKey={`${filteredScreens.length}:${filteredEdges.length}:${effectiveScreenId ?? ''}`} />
                      </ReactFlow>
                    </div>
                  </section>

                  <div className="screens-cards-grid">
                    {filteredScreens.map((scr) => {
                      const route = screenRouteText(scr)
                      const params = scr.params ?? []
                      const apis = scr.apis_called ?? []
                      const states = scr.states_used ?? []
                      const outgoing = filteredEdges.filter((e) => e.source === scr.id)
                      const isSelected = scr.id === effectiveScreenId

                      return (
                        <article
                          key={scr.id}
                          className={`screens-card${isSelected ? ' is-selected' : ''}`}
                          aria-label={scr.name}
                        >
                          <div className="screens-card-head">
                            <div className="screens-card-title-wrap">
                              <button
                                type="button"
                                className="screens-card-title-btn"
                                onClick={() => setSelectedScreenId(scr.id)}
                              >
                                <span>{scr.name}</span>
                              </button>
                              <div className="screens-chips">
                                {route && <span className="screens-chip is-route">{route}</span>}
                                {scr.framework && <span className="screens-chip">{scr.framework}</span>}
                              </div>
                            </div>
                            <div className="screens-card-head-actions">
                              {scr.confidence && <ConfidenceBadge confidence={scr.confidence} />}
                            </div>
                          </div>

                          {scr.description && (
                            <p className="screens-muted" style={{ margin: 0 }}>
                              {scr.description}
                            </p>
                          )}

                          {params.length > 0 && (
                            <div className="screens-card-meta-row">
                              <span className="screens-card-label">{tr('Tham số route')}</span>
                              <div className="screens-chips">
                                {params.map((p) => (
                                  <span key={`${scr.id}:param:${p}`} className="screens-chip is-param">
                                    :{p}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {apis.length > 0 && (
                            <div className="screens-card-meta-row">
                              <span className="screens-card-label">{tr('API được gọi')}</span>
                              <div className="screens-chips">
                                {apis.map((call) => (
                                  <span key={`${scr.id}:api:${apiCallKey(call)}`} className="screens-chip is-api">
                                    {apiCallLabel(call)}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {states.length > 0 && (
                            <div className="screens-card-meta-row">
                              <span className="screens-card-label">{tr('State sử dụng')}</span>
                              <div className="screens-chips">
                                {states.map((st) => (
                                  <span key={`${scr.id}:state:${st}`} className="screens-chip is-state">
                                    {st}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {outgoing.length > 0 && (
                            <div className="screens-card-meta-row">
                              <span className="screens-card-label">{tr('Điều hướng tới')}</span>
                              <div className="screens-chips">
                                {outgoing.map((edge) => {
                                  const targetScreen = screens.find((s) => s.id === edge.target)
                                  return (
                                    <button
                                      key={`${scr.id}:nav:${edge.target}:${edge.label ?? ''}`}
                                      type="button"
                                      className="screens-pill"
                                      onClick={() => setSelectedScreenId(edge.target)}
                                    >
                                      <span>→ {targetScreen?.name ?? edge.target}</span>
                                    </button>
                                  )
                                })}
                              </div>
                            </div>
                          )}

                          <footer className="screens-card-footer">
                            {scr.file ? (
                              <button
                                type="button"
                                className="screens-link-btn"
                                title={`${scr.file}:${scr.line ?? 1}`}
                                onClick={() => onOpenCode(scr.file as string, scr.line ?? 1)}
                              >
                                {breakablePath(scr.file)}:{scr.line ?? 1}
                              </button>
                            ) : (
                              <span className="screens-muted">—</span>
                            )}
                            {(onCrossLink || onOpenTab) && (
                              <CrossLinkMenu
                                entity={{
                                  id: scr.id,
                                  label: scr.name,
                                  kind: 'screen',
                                  file: scr.file ?? undefined,
                                  line: scr.line ?? undefined
                                }}
                                targets={['api', 'flows', 'graph']}
                                onCrossLink={handleCrossLink}
                              />
                            )}
                          </footer>
                        </article>
                      )
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          {subView === 'components' && (
            componentTree.length === 0 && componentFlat.length === 0 ? (
              <p className="screens-empty-sub">{tr('Chưa phát hiện cây component hoặc widget trong dự án.')}</p>
            ) : (
              <div className="screens-comp-layout">
                <section className="screens-panel" aria-label={tr('Cây Component & Widget')}>
                  <header className="screens-section-head">
                    <h3 className="screens-section-title">{tr('Cây Component / Widget')}</h3>
                    <div className="screens-chips">
                      <button
                        type="button"
                        className="screens-pill"
                        onClick={handleExpandAllComps}
                      >
                        {tr('Mở hết')}
                      </button>
                      <button
                        type="button"
                        className="screens-pill"
                        onClick={handleCollapseAllComps}
                      >
                        {tr('Thu gọn')}
                      </button>
                    </div>
                  </header>
                  {filteredTree.length > 0 ? (
                    <ul className="screens-tree-list">
                      <ComponentTreeRows
                        nodes={filteredTree}
                        depth={0}
                        collapsedIds={collapsedCompIds}
                        selectedCompId={selectedComp?.id ?? null}
                        onToggle={handleToggleComp}
                        onSelect={setSelectedCompId}
                        onOpenCode={onOpenCode}
                      />
                    </ul>
                  ) : (
                    <p className="screens-empty-sub" style={{ margin: 10 }}>
                      {tr('Không có component nào khớp từ khoá tìm kiếm.')}
                    </p>
                  )}
                </section>

                <section className="screens-panel" aria-label={tr('Treemap theo số dòng mã (LOC)')}>
                  <header className="screens-section-head">
                    <h3 className="screens-section-title">{tr('Treemap kích thước LOC')}</h3>
                    <span className="screens-muted">
                      {tr('{n} LOC tổng', { n: formatNumber(totalLoc) })}
                    </span>
                  </header>
                  <div className="screens-treemap-body">
                    {treemapTiles.length > 0 ? (
                      <svg
                        className="screens-treemap-svg"
                        viewBox="0 0 640 340"
                        role="img"
                        aria-label={tr('Bản đồ nhiệt Treemap component theo LOC')}
                      >
                        {treemapTiles.map((tile) => {
                          const isSelected = selectedComp?.id === tile.id
                          const showTitle = tile.w >= 54 && tile.h >= 24
                          const showLoc = tile.w >= 64 && tile.h >= 40
                          return (
                            <g
                              key={`tile:${tile.id}`}
                              className="screens-treemap-tile"
                              role="button"
                              tabIndex={0}
                              aria-label={`${tile.name} (${tile.loc} LOC)`}
                              onClick={() => setSelectedCompId(tile.id)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault()
                                  setSelectedCompId(tile.id)
                                }
                              }}
                            >
                              <rect
                                x={tile.x + 1.5}
                                y={tile.y + 1.5}
                                width={Math.max(2, tile.w - 3)}
                                height={Math.max(2, tile.h - 3)}
                                rx={4}
                                fill={tile.color}
                                fillOpacity={isSelected ? 0.92 : 0.72}
                                stroke={isSelected ? 'var(--color-text)' : '#ffffff'}
                                strokeWidth={isSelected ? 2.2 : 1.2}
                              />
                              {showTitle && (
                                <text
                                  x={tile.x + 8}
                                  y={tile.y + 18}
                                  fontSize={11}
                                  fontWeight={700}
                                  fill="#ffffff"
                                >
                                  {tile.name.length > Math.floor(tile.w / 7.5)
                                    ? `${tile.name.slice(0, Math.max(4, Math.floor(tile.w / 7.5) - 1))}…`
                                    : tile.name}
                                </text>
                              )}
                              {showLoc && (
                                <text
                                  x={tile.x + 8}
                                  y={tile.y + 33}
                                  fontSize={10}
                                  fill="#eef4ff"
                                >
                                  {formatNumber(tile.loc)} LOC
                                </text>
                              )}
                            </g>
                          )
                        })}
                      </svg>
                    ) : (
                      <p className="screens-empty-sub">{tr('Chưa đủ dữ liệu LOC để vẽ Treemap.')}</p>
                    )}

                    {selectedComp && (
                      <div className="screens-treemap-detail">
                        <div className="screens-chips">
                          <strong>{selectedComp.name}</strong>
                          <span className="screens-chip">{formatNumber(selectedComp.loc)} LOC</span>
                          <span className="screens-chip">
                            {tr('{n} lần dùng', { n: formatNumber(selectedComp.usages) })}
                          </span>
                          {selectedComp.props.slice(0, 4).map((p) => (
                            <span key={`sel:${p}`} className="screens-chip is-param">
                              {p}
                            </span>
                          ))}
                        </div>
                        {selectedComp.file && (
                          <button
                            type="button"
                            className="screens-link-btn"
                            onClick={() => onOpenCode(selectedComp.file as string, selectedComp.line ?? 1)}
                          >
                            {breakablePath(selectedComp.file)}:{selectedComp.line ?? 1}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </section>
              </div>
            )
          )}

          {subView === 'state' && (
            stores.length === 0 && eventFlows.length === 0 ? (
              <p className="screens-empty-sub">{tr('Chưa phát hiện store quản lý trạng thái hay chuỗi sự kiện UI.')}</p>
            ) : (
              <div className="screens-state-layout">
                {filteredStores.length > 0 && (
                  <section className="screens-stores-grid" aria-label={tr('Danh sách State Store')}>
                    {filteredStores.map((st: StateStoreItem) => (
                      <article key={st.id} className="screens-store-card" aria-label={st.name}>
                        <div className="screens-card-head">
                          <div className="screens-card-title-wrap">
                            <strong style={{ fontSize: '13.5px' }}>{st.name}</strong>
                            <div className="screens-chips">
                              {st.framework && <span className="screens-chip is-state">{st.framework}</span>}
                              {st.kind && <span className="screens-chip">{st.kind}</span>}
                            </div>
                          </div>
                          {st.confidence && <ConfidenceBadge confidence={st.confidence} />}
                        </div>

                        {st.fields && st.fields.length > 0 && (
                          <div className="screens-card-meta-row">
                            <span className="screens-card-label">{tr('Trường dữ liệu')}</span>
                            <div className="screens-chips">
                              {st.fields.map((f) => (
                                <span key={`${st.id}:fld:${f}`} className="screens-chip">
                                  {f}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {st.actions && st.actions.length > 0 && (
                          <div className="screens-card-meta-row">
                            <span className="screens-card-label">Actions / Events</span>
                            <div className="screens-chips">
                              {st.actions.map((act) => (
                                <span key={`${st.id}:act:${act}`} className="screens-chip is-param">
                                  {act}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        <div className="screens-store-rw-grid">
                          <div className="screens-store-rw-col">
                            <span className="screens-card-label">
                              {tr('Readers ({n})', { n: (st.readers ?? []).length })}
                            </span>
                            {(st.readers ?? []).length > 0 ? (
                              <ul className="screens-rw-list">
                                {(() => {
                                  const counts = new Map<string, number>()
                                  return (st.readers ?? []).map((r) => {
                                    const lbl = rwLabel(r)
                                    const f = rwFile(r)
                                    const ln = rwLine(r)
                                    const base = `${st.id}:r:${lbl}:${f ?? ''}:${ln}`
                                    const seen = counts.get(base) ?? 0
                                    counts.set(base, seen + 1)
                                    const rowKey = seen === 0 ? base : `${base}#${seen}`
                                    return (
                                      <li key={rowKey} className="screens-rw-item">
                                        <span>{lbl}</span>
                                        {f && (
                                          <button
                                            type="button"
                                            className="screens-link-btn"
                                            onClick={() => onOpenCode(f, ln)}
                                          >
                                            {breakablePath(f)}:{ln}
                                          </button>
                                        )}
                                      </li>
                                    )
                                  })
                                })()}
                              </ul>
                            ) : (
                              <span className="screens-muted">—</span>
                            )}
                          </div>

                          <div className="screens-store-rw-col">
                            <span className="screens-card-label">
                              {tr('Writers ({n})', { n: (st.writers ?? []).length })}
                            </span>
                            {(st.writers ?? []).length > 0 ? (
                              <ul className="screens-rw-list">
                                {(() => {
                                  const counts = new Map<string, number>()
                                  return (st.writers ?? []).map((w) => {
                                    const lbl = rwLabel(w)
                                    const f = rwFile(w)
                                    const ln = rwLine(w)
                                    const base = `${st.id}:w:${lbl}:${f ?? ''}:${ln}`
                                    const seen = counts.get(base) ?? 0
                                    counts.set(base, seen + 1)
                                    const rowKey = seen === 0 ? base : `${base}#${seen}`
                                    return (
                                      <li key={rowKey} className="screens-rw-item">
                                        <span>{lbl}</span>
                                        {f && (
                                          <button
                                            type="button"
                                            className="screens-link-btn"
                                            onClick={() => onOpenCode(f, ln)}
                                          >
                                            {breakablePath(f)}:{ln}
                                          </button>
                                        )}
                                      </li>
                                    )
                                  })
                                })()}
                              </ul>
                            ) : (
                              <span className="screens-muted">—</span>
                            )}
                          </div>
                        </div>

                        {st.file && (
                          <footer className="screens-card-footer">
                            <button
                              type="button"
                              className="screens-link-btn"
                              onClick={() => onOpenCode(st.file as string, st.line ?? 1)}
                            >
                              {breakablePath(st.file)}:{st.line ?? 1}
                            </button>
                          </footer>
                        )}
                      </article>
                    ))}
                  </section>
                )}

                {filteredEventFlows.length > 0 && (
                  <section className="screens-event-flows" aria-label={tr('Luồng sự kiện UI')}>
                    <h3 className="screens-section-title">
                      {tr('Chuỗi sự kiện (Bấm → handler → state → API → re-render)')}
                    </h3>
                    {filteredEventFlows.map((ef: StateEventFlow) => {
                      const stages: { id: string; role: string; val: string; cls: string }[] = [
                        { id: 'trigger', role: tr('Sự kiện'), val: ef.trigger, cls: 'is-trigger' },
                        ...(ef.handler ? [{ id: 'handler', role: 'Handler', val: ef.handler, cls: 'is-handler' }] : []),
                        ...(ef.state_mutation || ef.state_store
                          ? [{
                              id: 'state',
                              role: 'State',
                              val: [ef.state_store, ef.state_mutation].filter(Boolean).join('.'),
                              cls: 'is-state'
                            }]
                          : []),
                        ...(ef.api_call ? [{ id: 'api', role: 'API', val: ef.api_call, cls: 'is-api' }] : []),
                        ...(ef.rerender_target
                          ? [{ id: 'render', role: 'Re-render', val: ef.rerender_target, cls: 'is-render' }]
                          : [])
                      ]

                      return (
                        <article key={ef.id} className="screens-event-card">
                          <div className="screens-journey-head">
                            <strong className="screens-journey-title">{ef.label || ef.trigger}</strong>
                            {ef.file && (
                              <button
                                type="button"
                                className="screens-link-btn"
                                onClick={() => onOpenCode(ef.file as string, ef.line ?? 1)}
                              >
                                {breakablePath(ef.file)}:{ef.line ?? 1}
                              </button>
                            )}
                          </div>
                          <div className="screens-pipeline">
                            {stages.map((stage, idx) => (
                              <Fragment key={`${ef.id}:${stage.id}`}>
                                {idx > 0 && (
                                  <span className="screens-pipeline-arrow" aria-hidden="true">
                                    →
                                  </span>
                                )}
                                <div className={`screens-pipeline-stage ${stage.cls}`}>
                                  <span className="screens-pipeline-role">{stage.role}</span>
                                  <span className="screens-pipeline-val">{stage.val}</span>
                                </div>
                              </Fragment>
                            ))}
                          </div>
                        </article>
                      )
                    })}
                  </section>
                )}
              </div>
            )
          )}

          {subView === 'journeys' && (
            filteredJourneys.length === 0 ? (
              <p className="screens-empty-sub">{tr('Chưa phát hiện luồng người dùng đầu-cuối (Screen → Action → API → DB).')}</p>
            ) : (
              <div className="screens-journeys-list">
                {filteredJourneys.map((j: UserJourneyItem) => (
                  <article key={j.id} className="screens-journey-card" aria-label={j.name}>
                    <header className="screens-journey-head">
                      <h3 className="screens-journey-title">{j.name}</h3>
                      <div className="screens-chips">
                        {j.framework && <span className="screens-chip">{j.framework}</span>}
                        {j.confidence && <ConfidenceBadge confidence={j.confidence} />}
                        {(onCrossLink || onOpenTab) && (
                          <CrossLinkMenu
                            entity={{
                              id: j.id,
                              label: j.name,
                              kind: 'journey'
                            }}
                            targets={['api', 'database', 'flows', 'graph']}
                            onCrossLink={handleCrossLink}
                          />
                        )}
                      </div>
                    </header>

                    <div className="screens-journey-chain">
                      {(() => {
                        const counts = new Map<string, number>()
                        return j.steps.map((step, idx) => {
                          const base = `${j.id}:step:${step.id ?? `${step.kind}:${step.label}`}`
                          const seen = counts.get(base) ?? 0
                          counts.set(base, seen + 1)
                          const stepKey = seen === 0 ? base : `${base}#${seen}`
                          return (
                            <Fragment key={stepKey}>
                              {idx > 0 && (
                                <span className="screens-pipeline-arrow" aria-hidden="true">
                                  →
                                </span>
                              )}
                              <div className={`screens-journey-step ${stepKindClass(step.kind)}`}>
                                <div className="screens-journey-step-head">
                                  <span className="screens-journey-kind">{stepKindLabel(step.kind)}</span>
                                  {step.method && (
                                    <span className="screens-chip is-api">{step.method.toUpperCase()}</span>
                                  )}
                                </div>
                                <span className="screens-journey-step-label">{step.label}</span>
                                {step.detail && <span className="screens-muted">{step.detail}</span>}
                                {step.table && step.table !== step.label && (
                                  <span className="screens-chip is-db">{step.table}</span>
                                )}
                                {step.file && (
                                  <button
                                    type="button"
                                    className="screens-link-btn"
                                    onClick={() => onOpenCode(step.file as string, step.line ?? 1)}
                                  >
                                    {breakablePath(step.file)}:{step.line ?? 1}
                                  </button>
                                )}
                              </div>
                            </Fragment>
                          )
                        })
                      })()}
                    </div>
                  </article>
                ))}
              </div>
            )
          )}
        </div>
      )}
    </ViewShell>
  )
}
