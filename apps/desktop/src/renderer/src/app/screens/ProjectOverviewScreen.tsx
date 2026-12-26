import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { GraphFreshness, GraphStats, IndexOptions, ProjectAiSettings, ProjectSummary } from '@nexgraph/contracts/graph-types'
import { ExportDialog } from '../../features/export/ExportDialog'
import { FreshnessStatus, collectStaleReasons } from '../../features/changes/FreshnessStatus'
import { emitGraphRefreshed, skippedRefreshMessage } from '../../features/changes/coverageHelpers'
import { IndexOptionsDialog } from '../../features/overview/IndexOptionsDialog'
import { Icon, VIEW_TONE, type IconName, type Tone } from '../../shared/ui/icons'
import { AnimatedNumber } from '../../shared/ui/AnimatedNumber'
import { shortPath } from '../../shared/lib/formatPath'
import { HookCard } from '../../features/overview/HookCard'
import { IntegrationsDialog } from '../../features/overview/IntegrationsDialog'
import { McpCard } from '../../features/overview/McpCard'
import { SourcesPanel } from '../../features/overview/SourcesPanel'
import { SemanticDialog } from '../../features/overview/SemanticDialog'
import { ArchPatternCard } from '../../features/architecture/ArchPatternCard'
import { NarrativeCard } from '../../shared/ui/NarrativeCard'
import { formatDate, formatNumber } from '../../shared/lib/locale'
import { useCommand } from '../../shared/lib/commands'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { vi, tr } from '../../i18n/strings'
import './welcome.css'
import './overview.css'
import { errorMsg } from '../../shared/lib/errorText'
import type { WorkspaceTab } from '../../shared/lib/workspaceTab'

export type { WorkspaceTab }

interface Props {
  project: ProjectSummary
  onOpenWorkspace: (tab?: WorkspaceTab, layerId?: string) => void
  onOpenCode?: (file: string, line?: number) => void
  onReindex: (opts: IndexOptions) => void
  onBack: () => void
  onOpenSettings?: () => void
}

const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0)

function Card({ title, desc, status, onClick, disabled, icon, tone = 'blue' }: { title: string; desc: string; status?: ReactNode; onClick?: () => void; disabled?: boolean; icon: IconName; tone?: Tone }) {
  return (
    <button type="button" className="card" data-tone={tone} onClick={onClick} disabled={disabled} title={desc}>
      <span className="card-icon"><Icon name={icon} /></span>
      <b>{title}</b>
      <span className="muted" title={desc}>{desc}</span>
      {status && <small className="card-status">{status}</small>}
    </button>
  )
}

export function ProjectOverviewScreen({ project, onOpenWorkspace, onOpenCode, onReindex, onBack, onOpenSettings }: Props) {
  const pid = project.project_id
  const instanceId = useId()
  const [stats, setStats] = useState<GraphStats | null>(null)
  const [clusters, setClusters] = useState<Message | null>(null)
  const [statsError, setStatsError] = useState<Message | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<Message | null>(null)
  const refreshSeqRef = useRef(0)
  const [reclustering, setReclustering] = useState(false)
  const [clusterError, setClusterError] = useState<Message | null>(null)
  const [options, setOptions] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [integrating, setIntegrating] = useState(false)
  const [semantic, setSemantic] = useState<'run' | 'labels' | null>(null)
  const [ai, setAi] = useState<ProjectAiSettings | null>(null)
  const [hasPages, setHasPages] = useState<boolean>(true)
  const [dbTableCount, setDbTableCount] = useState<number | null>(null)
  const [unreadablePaths, setUnreadablePaths] = useState<string[]>([])
  useEffect(() => {
    void window.nexgraph.semantic.getSettings(pid).then(setAi, () => setAi(null))
  }, [pid])
  useEffect(() => {
    void refresh
    let alive = true
    const readDb = window.nexgraph?.database?.schema
    if (!readDb) { setDbTableCount(null); return }
    void readDb(pid).then(
      (s) => { if (alive) setDbTableCount(s.status === 'ready' ? s.stats.tables + s.stats.views : null) },
      () => { if (alive) setDbTableCount(null) }
    )
    return () => { alive = false }
  }, [pid, refresh])
  useEffect(() => {
    void refresh
    let alive = true
    const checkPages = window.nexgraph?.graphPages?.status
    if (!checkPages) { setHasPages(true); return }
    void checkPages(pid).then(
      (s) => { if (alive) setHasPages(Boolean(s && (s.graph || s.tree || s.callflow || s.stale || (s.nexDiagrams?.length ?? 0) > 0))) },
      () => { if (alive) setHasPages(false) }
    )
    return () => { alive = false }
  }, [pid, refresh])

  useEffect(() => {
    void pid
    setStats(null)
    setStatsError(null)
    setRefreshing(false)
    setRefreshError(null)
    setUnreadablePaths([])
    return () => {
      refreshSeqRef.current++
    }
  }, [pid])

  useEffect(() => {
    void refresh
    let alive = true
    let newest = 0
    const read = () => {
      const request = ++newest
      setStatsError(null)
      void window.nexgraph.graph.stats(pid).then(
        (value) => { if (alive && request === newest) setStats(value) },
        (error: unknown) => { if (alive && request === newest) setStatsError(errorMsg(error)) }
      )
    }
    read()
    const off = window.nexgraph.index.onEvent((event) => {
      if (event.project_id !== pid) return
      if (event.type === 'job_progress') {
        if (event.state === 'queued' || event.state === 'structure' || event.state === 'resolve' || event.state === 'running' || event.state === 'waiting_llm') {
          setRefreshing(true)
          setRefreshError(null)
        } else if (event.state === 'cancelled') {
          refreshSeqRef.current++
          setRefreshing(false)
          // Hủy job: giữ nguyên snapshot đã công bố và trạng thái stale.
        } else if (event.state === 'error') {
          refreshSeqRef.current++
          setRefreshing(false)
          setRefreshError(event.message ? errorMsg(event.message) : msg('Lập chỉ mục thất bại'))
          // Lỗi job: giữ nguyên snapshot đã công bố và trạng thái stale.
        } else if (event.state === 'done') {
          refreshSeqRef.current++
          setRefreshing(false)
          setRefreshError(null)
          const paths = Array.isArray(event.result?.unreadable_paths)
            ? event.result.unreadable_paths.filter((item): item is string => typeof item === 'string')
            : []
          if (paths.length > 0) setUnreadablePaths(paths)
          read()
        }
      }
      if (event.type === 'graph_updated') {
        refreshSeqRef.current++
        setRefreshing(false)
        setRefreshError(null)
        read()
      }
    })
    return () => {
      alive = false
      off()
    }
  }, [pid, refresh])

  const handleRefresh = useCallback(async () => {
    const refreshFn = window.nexgraph.index?.refresh
    if (!refreshFn) {
      onReindex({})
      return
    }
    const req = ++refreshSeqRef.current
    setRefreshing(true)
    setRefreshError(null)
    try {
      const res = await refreshFn(pid)
      if (req !== refreshSeqRef.current) return
      if (res?.status === 'ok') {
        setRefresh((n) => n + 1)
        emitGraphRefreshed(pid, instanceId)
      } else if (res?.status === 'skipped') {
        setRefreshError(skippedRefreshMessage(res.reason))
      }
    } catch (err: unknown) {
      if (req !== refreshSeqRef.current) return
      setRefreshError(errorMsg(err))
    } finally {
      if (req === refreshSeqRef.current) setRefreshing(false)
    }
  }, [pid, onReindex, instanceId])

  const recluster = async () => {
    if (reclustering) return
    setReclustering(true)
    setClusters(null)
    setClusterError(null)
    try {
      const r = await window.nexgraph.graph.recluster(pid)
      setClusters(msg('Đã chia {n} cụm', { n: r.communities }))
    } catch (e) {
      setClusterError(errorMsg(e))
    } finally {
      setReclustering(false)
    }
  }

  const indexedAt = stats?.indexed_at ?? project.last_indexed_at
  const when = indexedAt == null ? null : formatDate(indexedAt * 1000)
  const nodeCount = stats ? sum(stats.nodes_by_kind) : 0
  const edgeCount = stats ? sum(stats.edges_by_type) : 0
  const hasNonCodeNodes = Boolean(stats && ((stats.nodes_by_kind.document ?? 0) > 0 || (stats.nodes_by_kind.concept ?? 0) > 0))
  const noGraph = Boolean(stats && stats.files === 0 && (nodeCount === 0 || (nodeCount <= 1 && edgeCount === 0 && !hasNonCodeNodes)))
  const freshness: GraphFreshness | null = useMemo(() => {
    if (!stats || noGraph) return null
    return {
      indexed_at: stats.indexed_at ?? project.last_indexed_at ?? null,
      index_commit: stats.index_commit ?? project.last_index_commit ?? null,
      head_commit: stats.head_commit ?? null,
      changed_files: stats.changed_files ?? null,
      stale: Boolean(stats.stale),
      pipeline_mismatch: stats.pipeline_mismatch,
      resolution_config_changed: stats.resolution_config_changed,
      stale_reasons: stats.stale_reasons,
      changed_file_paths: stats.changed_file_paths
    }
  }, [stats, noGraph, project.last_indexed_at, project.last_index_commit])
  const staleReasons = useMemo(() => (freshness ? collectStaleReasons(freshness) : []), [freshness])

  useCommand('graph.reindex', () => onReindex({}))
  useCommand('graph.index_options', () => setOptions(true))
  useCommand('graph.recluster', () => { void recluster() }, !reclustering && !noGraph)
  useCommand('graph.export', () => setExporting(true))
  useCommand('graph.integrations', () => setIntegrating(true))
  useCommand('view.overview', () => onOpenWorkspace('overview'))
  useCommand('view.arch', () => onOpenWorkspace('arch'))
  useCommand('view.c4', () => onOpenWorkspace('c4'))
  useCommand('view.pages', () => onOpenWorkspace('pages'), hasPages)
  useCommand('view.api', () => onOpenWorkspace('api'))
  useCommand('view.stack', () => onOpenWorkspace('stack'))
  useCommand('view.infra', () => onOpenWorkspace('infra'))
  useCommand('view.screens', () => onOpenWorkspace('screens'))
  useCommand('view.map', () => onOpenWorkspace('map'))
  useCommand('view.flows', () => onOpenWorkspace('flows'))
  useCommand('view.database', () => onOpenWorkspace('database'))
  useCommand('view.graph', () => onOpenWorkspace('graph'))
  useCommand('view.report', () => onOpenWorkspace('report'))
  useCommand('view.history', () => onOpenWorkspace('history'))
  useCommand('view.study', () => onOpenWorkspace('study'))
  useCommand('view.upgrades', () => onOpenWorkspace('upgrades'))

  return (
    <main className="screen overview welcome-page">
      <div className="welcome welcome-wide">
      <button type="button" className="welcome-back" onClick={onBack}>{vi.overview.back}</button>
      <header className="welcome-head">
        <span className="welcome-icon"><Icon name="folder" size={22} /></span>
        <div><h1>{project.name}</h1><p className="mono" title={project.path}>{shortPath(project.path, 64)}</p></div>
      </header>
      <section className="workbench-panel overview-metrics" aria-label={vi.overview.statusLabel} aria-busy={!stats && !statsError}>
        <header className="panel-title">
          <h2>{tr('Tình trạng đồ thị')}</h2>
          {freshness && (
            <FreshnessStatus
              freshness={freshness}
              lastIndexedFallback={project.last_indexed_at}
              refreshing={refreshing}
              refreshError={refreshError}
              onRefresh={handleRefresh}
              onReindex={() => onReindex({})}
            />
          )}
          {when && <span className="muted">{vi.overview.lastIndexed(when)}</span>}
        </header>
        {stats ? (
          <div className="graph-metrics" aria-label={vi.overview.stats(stats.files, noGraph ? 0 : nodeCount, edgeCount)}>
            <div className="metric-tile" style={{ '--metric-tone': 'var(--blue)' } as CSSProperties}>
              <strong><AnimatedNumber value={stats.files} /></strong>
              <span>{tr('Tệp đã lập chỉ mục')}</span>
            </div>
            <div className="metric-tile" style={{ '--metric-tone': 'var(--teal)' } as CSSProperties}>
              <strong><AnimatedNumber value={noGraph ? 0 : nodeCount} /></strong>
              <span>{tr('Nút')}</span>
            </div>
            <div className="metric-tile" style={{ '--metric-tone': 'var(--violet)' } as CSSProperties}>
              <strong><AnimatedNumber value={edgeCount} /></strong>
              <span>{tr('Quan hệ')}</span>
            </div>
            {!noGraph && stats.call_resolution_rate != null && (
              <div className="metric-tile" style={{ '--metric-tone': 'var(--green)' } as CSSProperties}>
                <strong>{Math.round(stats.call_resolution_rate * 100)}%</strong>
                <span>
                  {tr('Phân giải lời gọi')}
                  {stats.unresolved_ref_count != null ? ` (${formatNumber(stats.unresolved_ref_count)} ${tr('chưa nối')})` : ''}
                </span>
              </div>
            )}
          </div>
        ) : !statsError && <div className="panel-empty"><p className="muted">{vi.overview.loading}</p><div className="skeleton-line" /></div>}
        {statsError && <div className="inline-message error" role="alert">
          {msgText(statsError)} <button type="button" onClick={() => setRefresh((value) => value + 1)}>{tr('Tải lại số liệu')}</button>
        </div>}
        {noGraph ? <div className="inline-message" role="status">{tr('Chưa có dữ liệu đồ thị. Chọn')} <strong>{vi.overview.reindex}</strong> {tr('để đọc lại thư mục này.')}</div>
          : stats?.stale ? (
            <div className="inline-message warning" role="status">
              <strong>{vi.overview.stale}</strong>
              <span>
                {stats.pipeline_mismatch
                  ? vi.overview.stalePipelineHint
                  : staleReasons.length > 0
                    ? `${staleReasons.join(' · ')}. ${vi.overview.staleHint}`
                    : vi.overview.staleHint}
              </span>
            </div>
          )
          : stats?.changed_files === null && <div className="inline-message">{tr('Chưa xác minh được đồ thị có khớp với mã nguồn hiện tại.')}</div>}
        {unreadablePaths.length > 0 && (
          <div className="inline-message warning" role="status">
            <strong>{tr('{n} mục không đọc được trong lần lập chỉ mục gần nhất.', { n: unreadablePaths.length })}</strong>
            <details>
              <summary>{tr('Xem danh sách đường dẫn bị bỏ qua')}</summary>
              <ul className="mono small">
                {unreadablePaths.map((p) => <li key={p}>{p}</li>)}
              </ul>
            </details>
          </div>
        )}
      </section>
      <ArchPatternCard
        projectId={pid}
        refreshKey={refresh}
        disabled={noGraph}
        onSelectLayer={(layerId) => (layerId ? onOpenWorkspace('arch', layerId) : onOpenWorkspace('arch'))}
      />
      {!noGraph && (
        <NarrativeCard
          projectId={pid}
          target="overview_narrative"
          title={tr('Tóm tắt bằng AI')}
          triggerLabel={tr('Giải thích bằng AI')}
          compact
        />
      )}
      {stats?.generic_languages?.length ? <p className="muted" role="note">{vi.overview.genericLanguages(stats.generic_languages.join(', '))}</p> : null}

      <h2>{vi.overview.build}</h2>
      <div className="cards">
        <Card title={vi.overview.reindex} icon="refresh" desc={vi.overview.reindexDesc} onClick={() => onReindex({})} />
        <Card title={vi.overview.options} icon="sliders" desc={vi.overview.optionsDesc} onClick={() => setOptions(true)} />
        <Card title={vi.overview.recluster} icon="cluster" desc={vi.overview.reclusterDesc}
          status={reclustering ? vi.overview.reclustering : msgText(clusters)} disabled={reclustering || noGraph} onClick={() => void recluster()} />
        <Card title={vi.semantic.labelsCard} icon="spark" tone="violet" desc={vi.semantic.labelsDesc} disabled={noGraph} onClick={() => setSemantic('labels')} />
      </div>
      {clusterError && <p role="alert" className="inline-message error">{msgText(clusterError)}</p>}
      <SourcesPanel projectId={pid} />

      <h2>{vi.overview.view}</h2>
      <div className="cards view-cards">
        <Card title={vi.workspace.overviewTab} icon="overview" tone={VIEW_TONE.overview} desc={vi.overview.overviewDesc} onClick={() => onOpenWorkspace('overview')} />
        <Card title={vi.workspace.archTab} icon="arch" tone={VIEW_TONE.arch} desc={vi.overview.archDesc} onClick={() => onOpenWorkspace('arch')} />
        <Card title={vi.workspace.c4Tab} icon="c4" tone={VIEW_TONE.c4} desc={vi.overview.c4Desc} onClick={() => onOpenWorkspace('c4')} />
        {hasPages && <Card title={vi.workspace.pagesTab} icon="pages" tone={VIEW_TONE.pages} desc={vi.overview.pagesDesc} onClick={() => onOpenWorkspace('pages')} />}
        <Card title={vi.workspace.apiTab} icon="api" tone={VIEW_TONE.api} desc={vi.overview.apiDesc} onClick={() => onOpenWorkspace('api')} />
        <Card title={vi.workspace.stackTab} icon="stack" tone={VIEW_TONE.stack} desc={vi.overview.stackDesc} onClick={() => onOpenWorkspace('stack')} />
        <Card title={vi.workspace.infraTab} icon="infra" tone={VIEW_TONE.infra} desc={vi.overview.infraDesc} onClick={() => onOpenWorkspace('infra')} />
        <Card title={vi.workspace.screensTab} icon="screens" tone={VIEW_TONE.screens} desc={vi.overview.screensDesc} onClick={() => onOpenWorkspace('screens')} />
        <Card title={vi.workspace.mapTab} icon="map" tone={VIEW_TONE.map} desc={vi.overview.mapDesc} onClick={() => onOpenWorkspace('map')} />
        <Card title={vi.workspace.flowsTab} icon="flows" tone={VIEW_TONE.flows} desc={vi.overview.flowsDesc} onClick={() => onOpenWorkspace('flows')} />
        <Card
          title={vi.workspace.databaseTab}
          icon="database"
          tone={VIEW_TONE.database}
          desc={vi.overview.databaseDesc}
          status={dbTableCount && dbTableCount > 0 ? tr('{count} bảng', { count: dbTableCount }) : undefined}
          onClick={() => onOpenWorkspace('database')}
        />
        <Card title={vi.workspace.graphTab} icon="graph" tone={VIEW_TONE.graph} desc={vi.overview.graphDesc} onClick={() => onOpenWorkspace('graph')} />
        <Card title={vi.workspace.reportTab} icon="report" tone={VIEW_TONE.report} desc={vi.overview.reportDesc} onClick={() => onOpenWorkspace('report')} />
        <Card title={vi.workspace.historyTab} icon="history" tone={VIEW_TONE.history} desc={vi.overview.historyDesc} onClick={() => onOpenWorkspace('history')} />
        <Card title={vi.workspace.studyTab} icon="study" tone={VIEW_TONE.study} desc={vi.overview.studyDesc} onClick={() => onOpenWorkspace('study')} />
        <Card title={vi.workspace.upgradesTab} icon="upgrades" tone={VIEW_TONE.upgrades} desc={vi.overview.upgradesDesc} onClick={() => onOpenWorkspace('upgrades')} />
      </div>

      <h2>{vi.overview.exportGroup}</h2>
      <div className="cards">
        <Card title={vi.overview.exportCard} icon="export" tone="teal" desc={vi.overview.exportDesc} onClick={() => setExporting(true)} />
      </div>

      <h2>{vi.overview.integrate}</h2>
      <div className="cards">
        <McpCard project={project} />
        <HookCard project={project} />
        <Card title={vi.integrate.card} icon="plug" tone="green" desc={vi.integrate.cardDesc} onClick={() => setIntegrating(true)} />
      </div>

      <h2>{vi.overview.ai}</h2>
      <div className="cards">
        <Card title={vi.overview.aiSettings} icon="spark" tone="violet" desc={vi.overview.aiSettingsDesc} onClick={onOpenSettings} />
        <Card title={vi.overview.semantic} icon="spark" tone="violet" desc={vi.semantic.cardDesc} disabled={noGraph}
          status={ai?.enabled ? vi.semantic.on(ai.model ?? '') : vi.semantic.off} onClick={() => setSemantic('run')} />
      </div>

      {options && (
        <IndexOptionsDialog projectId={pid} unreadablePaths={unreadablePaths} onClose={() => setOptions(false)} onSubmit={(o) => { setOptions(false); onReindex(o) }} />
      )}
      {semantic && <SemanticDialog projectId={pid} target={semantic === 'labels' ? 'labels' : undefined} onSettings={setAi} onClose={() => setSemantic(null)} />}
      {integrating && <IntegrationsDialog project={project} onClose={() => setIntegrating(false)} />}
      {exporting && (
        <ExportDialog
          projectId={pid}
          projectName={project.name}
          scope={{ kind: 'all' }}
          onJumpToIssue={(issue) => {
            setExporting(false)
            if (issue.file && onOpenCode) {
              onOpenCode(issue.file, issue.line ?? 1)
              return
            }
            onOpenWorkspace(issue.file ? 'overview' : 'graph')
          }}
          onClose={() => setExporting(false)}
        />
      )}
      </div>
    </main>
  )
}
