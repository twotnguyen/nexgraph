import type { Changes, GraphEdge, GraphNode, IndexOptions, NodeImpact, ProjectSummary } from '@nexgraph/contracts/graph-types'
import type { HostCommand } from '@nexgraph/contracts/api'
import { vi } from '../../../i18n/strings'

export type Tab =
  | 'overview'
  | 'arch'
  | 'c4'
  | 'pages'
  | 'api'
  | 'stack'
  | 'infra'
  | 'screens'
  | 'map'
  | 'flows'
  | 'database'
  | 'graph'
  | 'report'
  | 'history'
  | 'study'
  | 'upgrades'
  | 'prs'
  | 'collab'
  | `file:${string}`
  | `preview:${string}`
  | `task:${string}`
  | `diff:${string}`
  | `multi:${string}`

export type InitialTab = Tab | 'tree'
export type SplitSide = 'right' | 'left' | 'up' | 'down'

/** Thẻ diff có thể xem working tree, stage hoặc một commit lịch sử. */
export type DiffTab = { file: string; staged: boolean; rev?: string; from?: string }
export const diffKey = (d: DiffTab): Tab => `diff:${d.rev ?? (d.staged ? 's' : 'u')}:${d.from ?? ''}:${d.file}`

export const MAIN_TABS = ['overview', 'arch', 'c4', 'pages', 'api', 'stack', 'infra', 'screens', 'map', 'flows', 'database', 'graph', 'report', 'history', 'study', 'upgrades'] as const
export type MainTab = (typeof MAIN_TABS)[number]

/** Nhãn thẻ đọc tại chỗ render: đổi ngôn ngữ phải áp dụng ngay, không giữ bản dịch lúc nạp module. */
export const tabLabels = (): Record<MainTab, string> => ({
  overview: vi.workspace.overviewTab,
  arch: vi.workspace.archTab,
  c4: vi.workspace.c4Tab,
  pages: vi.workspace.pagesTab,
  api: vi.workspace.apiTab,
  stack: vi.workspace.stackTab,
  infra: vi.workspace.infraTab,
  screens: vi.workspace.screensTab,
  map: vi.workspace.mapTab,
  flows: vi.workspace.flowsTab,
  database: vi.workspace.databaseTab,
  graph: vi.workspace.graphTab,
  report: vi.workspace.reportTab,
  history: vi.workspace.historyTab,
  study: vi.workspace.studyTab,
  upgrades: vi.workspace.upgradesTab
})

/** `seq`: mỗi lần mở một số mới, để mở lại đúng dòng cũ (đã cuộn đi chỗ khác) vẫn cuộn về. */
export interface OpenFile {
  file: string
  line: number
  lineEnd?: number
  column?: number
  seq: number
}

export const baseName = (p: string): string => p.split(/[/\\]/).pop() ?? p
export const isMarkdownFile = (file: string) => /\.(?:md|markdown|mdown|mkd)$/i.test(file)

/** Khoá câu cảnh báo refresh nền; ở cấp module để lúc lỗi và lúc khôi phục dùng đúng một khoá (M3). */
export const WATCH_ERROR_KEY = 'Cập nhật đồ thị sau khi tệp thay đổi bị lỗi: {error}. Đồ thị có thể cũ hơn mã nguồn.'
export const containsPath = (parent: string, file: string) => file === parent || file.startsWith(`${parent}/`)

export const readRecentFiles = (projectId: string): string[] => {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(`nexgraph.recentFiles:${projectId}`) ?? '[]')
    return Array.isArray(data) ? [...new Set(data.filter((item): item is string => typeof item === 'string'))].slice(0, 100) : []
  } catch {
    return []
  }
}

export type Overlay = { nodes: GraphNode[]; edges: GraphEdge[] }
export type Panel = 'explorer' | 'find' | 'git' | 'debug' | 'search' | 'changes' | 'tour' | 'outline' | 'diagnostics'
export type TerminalState = 'closed' | 'open' | 'hidden'

/** Ảnh hưởng của một nút hiển thị bằng chính ChangesPanel (nút nguồn đứng ở mục "đã đổi"). */
export const impactAsChanges = (i: NodeImpact): Changes => ({
  base: 'last_index',
  base_commit: null,
  note: vi.impact.title(i.node?.label ?? i.cursor?.file ?? ''),
  changed_files: [],
  changed_nodes: i.node ? [i.node] : [],
  impacted: i.impacted,
  tests: i.tests,
  test_gaps: [],
  truncated: i.truncated
})

export interface WorkspaceProps {
  project: ProjectSummary
  initialTab?: InitialTab
  initialFlowId?: number
  initialLayerId?: string | null
  onBack?: () => void
  onOpenSettings?: (page?: string) => void
  /** Mở một thư mục khác làm dự án (App chuyển màn hình); chỉ khi có thì mở được worktree. */
  onOpenProject?: (project: ProjectSummary) => void
  /** Về danh sách dự án (nút "Dự án" ở đường dẫn khối); không có thì nút đó chỉ hiện ở mức gốc và khoá. */
  onOpenProjects?: () => void
  /** Chạy lập chỉ mục lại dự án từ bảng lệnh nhanh trong Không gian làm việc. */
  onReindex?: (opts: IndexOptions) => void
  backLabel?: string
  indexNotice?: string
  initialCommand?: HostCommand
  hidden?: boolean
}
