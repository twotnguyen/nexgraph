import type {
  GlobalContractItem,
  GlobalContractProtocol,
  GlobalContractsResult
} from '@nexgraph/contracts/m5-extensions'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber, useLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import { breakablePath, ConfidenceBadge } from '../../shared/ui/ViewShell'

export interface GlobalContractsQuery {
  projectIds: string[]
  protocol?: string
  repoId?: string
  cursor?: string | null
  limit?: number
  signal?: AbortSignal
}

export type GlobalContractsLoader = (query: GlobalContractsQuery) => Promise<GlobalContractsResult>

export interface GlobalContractsPanelProps {
  /** Danh sách project_id đang được phép xem trong Global View. */
  projectIds: string[]
  /** Ánh xạ tên hiển thị theo project_id. */
  projectNames?: Record<string, string> | Map<string, string>
  /** Loader tuỳ chọn (test hoặc M5.1-int); mặc định gọi `window.nexgraph?.globalGraph?.contracts`. */
  loadContracts?: GlobalContractsLoader
  /** Callback khi người dùng chọn một hợp đồng để xem/tô nổi. */
  onSelectContract?: (item: GlobalContractItem) => void
  /** Callback khi người dùng muốn hỏi trợ lý Nex về hợp đồng liên repo. */
  onAskContract?: (item: GlobalContractItem) => void
  /** Khoá đồng bộ làm mới từ ngoài (ví dụ sau relink hoặc index xong). */
  revision?: number
  /** Bố cục gọn 1 cột khi nhúng trong thanh bên hẹp. */
  embedded?: boolean
  /** Số mục tối đa mỗi trang (mặc định 25). */
  pageSize?: number
}

interface OptionalGlobalContractsBridge {
  globalGraph?: {
    contracts?: (query: {
      projectIds: string[]
      protocol?: string
      repoId?: string
      cursor?: string | null
      limit?: number
    }) => Promise<GlobalContractsResult>
  }
}

interface ContractsState {
  items: GlobalContractItem[]
  total: number | null
  nextCursor: string | null
  hasMore: boolean
  staleWarning: string | null
  loading: boolean
  loadingMore: boolean
  error: Message | null
  loadMoreError: Message | null
  leakedBlocked: boolean
}

const DEFAULT_PAGE_SIZE = 25

const KNOWN_PROTOCOLS: readonly GlobalContractProtocol[] = [
  'http',
  'grpc',
  'graphql',
  'websocket',
  'event',
  'rpc',
  'dto'
]

const EMPTY_STATE: ContractsState = {
  items: [],
  total: null,
  nextCursor: null,
  hasMore: false,
  staleWarning: null,
  loading: false,
  loadingMore: false,
  error: null,
  loadMoreError: null,
  leakedBlocked: false
}

const GLOBAL_CONTRACTS_CSS = `
.gcp-root {
  container-type: inline-size;
  container-name: global-contracts;
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  overflow-x: hidden;
  color: var(--color-text);
  font-family: var(--font-sans);
}

.gcp-root.is-standalone {
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--panel);
}

.gcp-root *,
.gcp-root *::before,
.gcp-root *::after {
  box-sizing: border-box;
}

.gcp-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  min-width: 0;
}

.gcp-title-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 200px;
}

.gcp-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 650;
  color: var(--color-text);
  line-height: 1.3;
}

.gcp-count-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.gcp-header-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.gcp-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 28px;
  padding: 4px 10px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.gcp-btn:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--blue) 50%, var(--color-border));
  background: var(--panel-raised);
}

.gcp-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.gcp-btn.is-primary {
  border-color: var(--blue);
  background: var(--accent-soft);
  color: var(--blue);
  font-weight: 600;
}

.gcp-btn:focus-visible,
.gcp-select:focus-visible,
.gcp-search:focus-visible {
  outline: 2px solid var(--focus-ring, var(--blue));
  outline-offset: 1px;
}

.gcp-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.gcp-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 140px;
}

.gcp-field-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--color-muted);
}

.gcp-select,
.gcp-search {
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 12px;
  font-family: inherit;
}

.gcp-search-wrap {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1.4 1 180px;
}

.gcp-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 11px;
  border: 1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border));
  border-radius: 8px;
  background: var(--error-soft);
  color: var(--color-error-red);
  font-size: 12px;
  line-height: 1.45;
  min-width: 0;
}

.gcp-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, var(--amber) 45%, var(--color-border));
  border-radius: 8px;
  background: var(--amber-soft);
  color: var(--amber);
  font-size: 12px;
  line-height: 1.4;
  min-width: 0;
}

.gcp-state-box {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px;
  border: 1px dashed var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-muted);
  font-size: 12px;
  line-height: 1.45;
  min-width: 0;
}

.gcp-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr));
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
}

.gcp-root.is-embedded .gcp-list {
  grid-template-columns: minmax(0, 1fr);
}

.gcp-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-surface);
  min-width: 0;
  max-width: 100%;
  transition: border-color 0.15s ease;
}

.gcp-card.is-selected {
  border-color: var(--blue);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--blue) 30%, transparent);
}

.gcp-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.gcp-endpoint {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 200px;
}

.gcp-proto {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--teal) 40%, var(--color-border));
  background: color-mix(in srgb, var(--teal) 14%, var(--color-surface));
  color: var(--teal);
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.gcp-method {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--blue) 40%, var(--color-border));
  background: var(--accent-soft);
  color: var(--blue);
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
}

.gcp-path {
  min-width: 0;
  max-width: 100%;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text);
  overflow-wrap: anywhere;
  word-break: normal;
}

.gcp-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.gcp-version {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border: 1px solid color-mix(in srgb, var(--violet) 42%, var(--color-border));
  border-radius: 999px;
  background: color-mix(in srgb, var(--violet) 12%, var(--color-surface));
  color: var(--violet);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 650;
  white-space: nowrap;
}

.gcp-status {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--panel);
  color: var(--color-muted);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.gcp-status[data-status='matched'] {
  border-color: color-mix(in srgb, var(--green) 45%, var(--color-border));
  background: var(--success-soft);
  color: var(--green);
}

.gcp-status[data-status='candidate'] {
  border-color: color-mix(in srgb, var(--blue) 45%, var(--color-border));
  background: var(--accent-soft);
  color: var(--blue);
}

.gcp-status[data-status='version_mismatch'] {
  border-color: color-mix(in srgb, var(--amber) 50%, var(--color-border));
  background: var(--amber-soft);
  color: var(--amber);
}

.gcp-meta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  min-width: 0;
  font-size: 11.5px;
  color: var(--color-muted);
}

.gcp-ns {
  min-width: 0;
  max-width: 100%;
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}

.gcp-ns b {
  color: var(--color-text);
  font-weight: 600;
}

.gcp-evidence-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--panel);
  border: 1px solid var(--color-border);
  font-size: 10.5px;
  color: var(--color-muted);
  white-space: nowrap;
}

.gcp-repos {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--color-border);
  font-size: 11.5px;
  min-width: 0;
}

.gcp-repo-role {
  color: var(--color-muted);
  font-size: 11px;
}

.gcp-repo-chip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 2px 7px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--panel);
  color: var(--color-text);
  font-size: 11px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gcp-repo-chip.is-provider {
  border-color: color-mix(in srgb, var(--blue) 35%, var(--color-border));
  background: var(--accent-soft);
  color: var(--blue);
  font-weight: 600;
}

.gcp-card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  min-width: 0;
}

.gcp-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 2px;
  min-width: 0;
}

.gcp-footer-meta {
  font-size: 11.5px;
  color: var(--color-muted);
  font-variant-numeric: tabular-nums;
}

@container global-contracts (max-width: 480px) {
  .gcp-filters {
    flex-direction: column;
    align-items: stretch;
  }
  .gcp-field,
  .gcp-search-wrap {
    flex: 1 1 auto;
  }
}
`

function resolveLoader(override?: GlobalContractsLoader): GlobalContractsLoader | null {
  if (typeof override === 'function') return override
  if (typeof window === 'undefined') return null
  const bridge = (window as unknown as { nexgraph?: OptionalGlobalContractsBridge }).nexgraph
  const contractsFn = bridge?.globalGraph?.contracts
  if (typeof contractsFn !== 'function') return null
  // Không truyền AbortSignal qua Electron IPC contextBridge (không structured-clone được).
  return (query) =>
    contractsFn({
      projectIds: query.projectIds,
      ...(query.protocol ? { protocol: query.protocol } : {}),
      ...(query.repoId ? { repoId: query.repoId } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {})
    })
}

function isAbortError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      (('name' in err && (err as { name?: unknown }).name === 'AbortError') ||
        ('code' in err && (err as { code?: unknown }).code === 'ABORT_ERR'))
  )
}

function statusLabel(status: GlobalContractItem['status']): string {
  switch (status) {
    case 'matched':
      return tr('Khớp hợp đồng')
    case 'candidate':
      return tr('Ứng viên')
    case 'version_mismatch':
      return tr('Lệch phiên bản')
    case 'unmatched':
      return tr('Chưa ghép')
  }
}

function evidenceLabel(kind: GlobalContractItem['evidence_kind']): string {
  switch (kind) {
    case 'project_reference':
      return 'Project Reference'
    case 'external_import':
      return tr('Import ngoài')
    case 'scip_global':
      return 'SCIP Global'
    case 'http_contract':
      return 'HTTP Contract'
  }
}

function formatIndexAge(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs < 0) return tr('không rõ')
  const seconds = Math.floor(ageMs / 1000)
  if (seconds < 60) return tr('{n} giây trước', { n: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return tr('{n} phút trước', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return tr('{n} giờ trước', { n: hours })
  const days = Math.floor(hours / 24)
  return tr('{n} ngày trước', { n: days })
}

function sanitizeResponse(
  res: GlobalContractsResult,
  allowedSet: ReadonlySet<string>
): {
  items: GlobalContractItem[]
  total: number | null
  nextCursor: string | null
  hasMore: boolean
  staleWarning: string | null
  leakedBlocked: boolean
} {
  const activeLeak =
    Array.isArray(res.active_project_ids) &&
    res.active_project_ids.some((pid) => !allowedSet.has(pid))

  const rawItems = Array.isArray(res.items) ? res.items : []
  let itemLeak = false
  const items: GlobalContractItem[] = []

  for (const item of rawItems) {
    if (!allowedSet.has(item.provider_project_id)) {
      itemLeak = true
      continue
    }
    const rawConsumers = Array.isArray(item.consumer_project_ids) ? item.consumer_project_ids : []
    const consumers = rawConsumers.filter((cid) => allowedSet.has(cid))
    if (consumers.length !== rawConsumers.length) {
      itemLeak = true
    }
    items.push({
      ...item,
      consumer_project_ids: consumers
    })
  }

  const leakedBlocked = activeLeak || itemLeak
  const total =
    !leakedBlocked && typeof res.total === 'number' && Number.isFinite(res.total) && res.total >= 0
      ? res.total
      : null
  const nextCursor = !leakedBlocked && typeof res.next_cursor === 'string' && res.next_cursor ? res.next_cursor : null
  const hasMore = !leakedBlocked && Boolean(res.has_more && nextCursor)
  const staleWarning =
    typeof res.stale_warning === 'string' && res.stale_warning.trim()
      ? res.stale_warning.trim()
      : null

  return { items, total, nextCursor, hasMore, staleWarning, leakedBlocked }
}

function mergeContracts(prev: GlobalContractItem[], incoming: GlobalContractItem[]): GlobalContractItem[] {
  const map = new Map<string, GlobalContractItem>()
  for (const item of prev) map.set(item.id, item)
  for (const item of incoming) map.set(item.id, item)
  return [...map.values()]
}

/** Bảng hợp đồng liên repo (G042 / E07): khóa theo `(protocol, namespace, method, path, version)`, lọc, phân trang & thu hồi an toàn. */
export function GlobalContractsPanel({
  projectIds,
  projectNames,
  loadContracts,
  onSelectContract,
  onAskContract,
  revision = 0,
  embedded = false,
  pageSize = DEFAULT_PAGE_SIZE
}: GlobalContractsPanelProps) {
  useLocale()

  const activeProjectIds = useMemo(() => {
    const seen = new Set<string>()
    const list: string[] = []
    for (const raw of projectIds) {
      const id = raw.trim()
      if (id && !seen.has(id)) {
        seen.add(id)
        list.push(id)
      }
    }
    return list
  }, [projectIds])

  const membershipKey = useMemo(() => [...activeProjectIds].sort().join('\0'), [activeProjectIds])
  const allowedProjectSet = useMemo(() => new Set(activeProjectIds), [activeProjectIds])

  const [protocolFilter, setProtocolFilter] = useState<string>('all')
  const [repoFilter, setRepoFilter] = useState<string>('all')
  const [searchText, setSearchText] = useState<string>('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [state, setState] = useState<ContractsState>(EMPTY_STATE)

  const reqSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  const membershipKeyRef = useRef(membershipKey)
  membershipKeyRef.current = membershipKey
  const activeProjectIdsRef = useRef(activeProjectIds)
  activeProjectIdsRef.current = activeProjectIds
  const allowedProjectSetRef = useRef(allowedProjectSet)
  allowedProjectSetRef.current = allowedProjectSet

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  // Nếu thành viên đang lọc bị thu hồi, đưa bộ lọc repo về 'all' ngay lập tức để không giữ ID/tên đã thu hồi.
  const effectiveRepoFilter = repoFilter !== 'all' && allowedProjectSet.has(repoFilter) ? repoFilter : 'all'

  useEffect(() => {
    if (repoFilter !== 'all' && !allowedProjectSet.has(repoFilter)) {
      setRepoFilter('all')
    }
  }, [repoFilter, allowedProjectSet])

  // Mỗi khi tập thành viên thay đổi: xoá ngay hợp đồng cũ, tổng cũ và lựa chọn cũ.
  useEffect(() => {
    void membershipKey
    setSelectedId(null)
  }, [membershipKey])

  useEffect(() => {
    void membershipKey
    void revision
    void reloadNonce

    reqSeqRef.current += 1
    const seq = reqSeqRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    const currentProjectIds = activeProjectIdsRef.current
    const currentAllowedSet = allowedProjectSetRef.current

    if (currentProjectIds.length === 0) {
      setState(EMPTY_STATE)
      return () => {
        controller.abort()
      }
    }

    const loader = resolveLoader(loadContracts)
    if (!loader) {
      setState({
        ...EMPTY_STATE,
        error: msg('Kênh đọc hợp đồng liên repo chưa sẵn sàng. Hãy thử lại hoặc kiểm tra kết nối Engine.')
      })
      return () => {
        controller.abort()
      }
    }

    // Xoá sạch dữ liệu và tổng cũ ngay lập tức trước khi gọi truy vấn mới.
    setState({
      ...EMPTY_STATE,
      loading: true
    })

    void loader({
      projectIds: currentProjectIds,
      ...(protocolFilter !== 'all' ? { protocol: protocolFilter } : {}),
      ...(effectiveRepoFilter !== 'all' ? { repoId: effectiveRepoFilter } : {}),
      cursor: null,
      limit: pageSize,
      signal: controller.signal
    })
      .then((res) => {
        if (!mountedRef.current || seq !== reqSeqRef.current || controller.signal.aborted) return
        const sanitized = sanitizeResponse(res, currentAllowedSet)
        setState({
          items: sanitized.items,
          total: sanitized.total,
          nextCursor: sanitized.nextCursor,
          hasMore: sanitized.hasMore,
          staleWarning: sanitized.staleWarning,
          loading: false,
          loadingMore: false,
          error: null,
          loadMoreError: null,
          leakedBlocked: sanitized.leakedBlocked
        })
      })
      .catch((err: unknown) => {
        if (!mountedRef.current || seq !== reqSeqRef.current || controller.signal.aborted || isAbortError(err)) return
        setState({
          ...EMPTY_STATE,
          error: errorMsg(err)
        })
      })

    return () => {
      controller.abort()
    }
  }, [membershipKey, protocolFilter, effectiveRepoFilter, revision, reloadNonce, pageSize, loadContracts])

  const resolveProjectName = useCallback(
    (projectId: string): string => {
      if (!allowedProjectSet.has(projectId)) return ''
      if (projectNames instanceof Map) return projectNames.get(projectId) ?? projectId
      if (projectNames && typeof projectNames === 'object') return projectNames[projectId] ?? projectId
      return projectId
    },
    [allowedProjectSet, projectNames]
  )

  const handleLoadMore = useCallback(() => {
    if (state.loading || state.loadingMore || !state.hasMore || !state.nextCursor) return
    const currentProjectIds = activeProjectIdsRef.current
    if (currentProjectIds.length === 0) return
    const loader = resolveLoader(loadContracts)
    if (!loader) {
      setState((prev) => ({
        ...prev,
        loadingMore: false,
        loadMoreError: msg('Kênh đọc hợp đồng liên repo chưa sẵn sàng. Hãy thử lại hoặc kiểm tra kết nối Engine.')
      }))
      return
    }

    const seq = reqSeqRef.current
    const expectedMembership = membershipKeyRef.current
    const currentAllowedSet = allowedProjectSetRef.current

    setState((prev) => ({
      ...prev,
      loadingMore: true,
      loadMoreError: null
    }))

    void loader({
      projectIds: currentProjectIds,
      ...(protocolFilter !== 'all' ? { protocol: protocolFilter } : {}),
      ...(effectiveRepoFilter !== 'all' ? { repoId: effectiveRepoFilter } : {}),
      cursor: state.nextCursor,
      limit: pageSize,
      signal: abortRef.current?.signal
    })
      .then((res) => {
        if (
          !mountedRef.current ||
          seq !== reqSeqRef.current ||
          expectedMembership !== membershipKeyRef.current
        ) {
          return
        }
        const sanitized = sanitizeResponse(res, currentAllowedSet)
        setState((prev) => {
          const merged = mergeContracts(prev.items, sanitized.items)
          const leakedBlocked = prev.leakedBlocked || sanitized.leakedBlocked
          return {
            ...prev,
            items: merged,
            total: leakedBlocked ? null : sanitized.total,
            nextCursor: leakedBlocked ? null : sanitized.nextCursor,
            hasMore: leakedBlocked ? false : sanitized.hasMore,
            staleWarning: sanitized.staleWarning ?? prev.staleWarning,
            loadingMore: false,
            loadMoreError: null,
            leakedBlocked
          }
        })
      })
      .catch((err: unknown) => {
        if (
          !mountedRef.current ||
          seq !== reqSeqRef.current ||
          expectedMembership !== membershipKeyRef.current ||
          isAbortError(err)
        ) {
          return
        }
        setState((prev) => ({
          ...prev,
          loadingMore: false,
          loadMoreError: errorMsg(err)
        }))
      })
  }, [
    state.loading,
    state.loadingMore,
    state.hasMore,
    state.nextCursor,
    loadContracts,
    protocolFilter,
    effectiveRepoFilter,
    pageSize
  ])

  const protocolOptions = useMemo(() => {
    const set = new Set<string>(KNOWN_PROTOCOLS)
    for (const item of state.items) {
      if (item.protocol) set.add(item.protocol)
    }
    if (protocolFilter !== 'all') set.add(protocolFilter)
    return [...set]
  }, [state.items, protocolFilter])

  const visibleItems = useMemo(() => {
    const q = searchText.trim().toLowerCase()
    return state.items.filter((item) => {
      if (!allowedProjectSet.has(item.provider_project_id)) return false
      if (protocolFilter !== 'all' && item.protocol !== protocolFilter) return false
      if (
        effectiveRepoFilter !== 'all' &&
        item.provider_project_id !== effectiveRepoFilter &&
        !item.consumer_project_ids.includes(effectiveRepoFilter)
      ) {
        return false
      }
      if (q) {
        const providerName = resolveProjectName(item.provider_project_id).toLowerCase()
        const consumerNames = item.consumer_project_ids.map((cid) => resolveProjectName(cid).toLowerCase()).join(' ')
        const hay = `${item.protocol} ${item.namespace} ${item.method} ${item.path} ${item.version} ${providerName} ${consumerNames}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [state.items, allowedProjectSet, protocolFilter, effectiveRepoFilter, searchText, resolveProjectName])

  const hasLocalSearch = searchText.trim().length > 0
  const hasServerFilterMismatch = visibleItems.length !== state.items.length
  const displayTotal = useMemo(() => {
    if (state.loading || state.error || state.leakedBlocked || activeProjectIds.length === 0) return null
    if (hasLocalSearch || hasServerFilterMismatch) {
      return state.hasMore ? null : visibleItems.length
    }
    return state.total
  }, [
    state.loading,
    state.error,
    state.leakedBlocked,
    state.hasMore,
    state.total,
    activeProjectIds.length,
    hasLocalSearch,
    hasServerFilterMismatch,
    visibleItems.length
  ])

  const hasActiveFilter = protocolFilter !== 'all' || effectiveRepoFilter !== 'all' || hasLocalSearch

  const resetFilters = () => {
    setProtocolFilter('all')
    setRepoFilter('all')
    setSearchText('')
  }

  return (
    <section
      className={`gcp-root${embedded ? ' is-embedded' : ' is-standalone'}`}
      aria-label={tr('Hợp đồng liên repo')}
      data-testid="global-contracts-panel"
    >
      <style>{GLOBAL_CONTRACTS_CSS}</style>

      <header className="gcp-header">
        <div className="gcp-title-group">
          <Icon name="plug" size={15} />
          <h2 className="gcp-title">{tr('Hợp đồng liên repo')}</h2>
          {displayTotal !== null && (
            <span className="gcp-count-pill" data-testid="global-contracts-total">
              {tr('{n} hợp đồng', { n: formatNumber(displayTotal) })}
            </span>
          )}
        </div>
        <div className="gcp-header-actions">
          <button
            type="button"
            className="gcp-btn"
            disabled={state.loading || activeProjectIds.length === 0}
            onClick={() => setReloadNonce((n) => n + 1)}
            aria-label={tr('Làm mới hợp đồng liên repo')}
          >
            <Icon name="refresh" size={13} />
            {tr('Làm mới')}
          </button>
        </div>
      </header>

      <div className="gcp-filters" role="group" aria-label={tr('Bộ lọc hợp đồng liên repo')}>
        <label className="gcp-field">
          <span className="gcp-field-label">{tr('Giao thức')}</span>
          <select
            className="gcp-select"
            aria-label={tr('Lọc theo giao thức')}
            value={protocolFilter}
            onChange={(e) => setProtocolFilter(e.target.value)}
            disabled={activeProjectIds.length === 0}
          >
            <option value="all">{tr('Tất cả giao thức')}</option>
            {protocolOptions.map((proto) => (
              <option key={proto} value={proto}>
                {proto.toUpperCase()}
              </option>
            ))}
          </select>
        </label>

        <label className="gcp-field">
          <span className="gcp-field-label">{tr('Kho mã nguồn')}</span>
          <select
            className="gcp-select"
            aria-label={tr('Lọc theo kho')}
            value={effectiveRepoFilter}
            onChange={(e) => setRepoFilter(e.target.value)}
            disabled={activeProjectIds.length === 0}
          >
            <option value="all">{tr('Tất cả kho')}</option>
            {activeProjectIds.map((pid) => (
              <option key={pid} value={pid}>
                {resolveProjectName(pid)}
              </option>
            ))}
          </select>
        </label>

        <label className="gcp-search-wrap">
          <span className="gcp-field-label">{tr('Tìm nhanh')}</span>
          <input
            type="search"
            className="gcp-search"
            aria-label={tr('Tìm hợp đồng theo path, namespace hoặc phiên bản')}
            placeholder={tr('Path, namespace, version…')}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            disabled={activeProjectIds.length === 0}
          />
        </label>
      </div>

      {state.leakedBlocked && (
        <div className="gcp-banner" role="status" data-testid="global-contracts-blocked-warning">
          <Icon name="shield" size={14} />
          <span>{tr('Đã chặn dữ liệu ngoài phạm vi kho đang chọn và ẩn tổng số lượng để tránh rò rỉ thông tin.')}</span>
        </div>
      )}

      {state.staleWarning && (
        <div className="gcp-banner" role="status">
          <Icon name="info" size={14} />
          <span>{state.staleWarning}</span>
        </div>
      )}

      {state.error && (
        <div className="gcp-alert" role="alert">
          <span>{msgText(state.error)}</span>
          <button type="button" className="gcp-btn" onClick={() => setReloadNonce((n) => n + 1)}>
            {tr('Thử lại')}
          </button>
        </div>
      )}

      {activeProjectIds.length === 0 && (
        <div className="gcp-state-box" role="status">
          <span>{tr('Chọn ít nhất một kho mã nguồn để xem hợp đồng liên repo.')}</span>
        </div>
      )}

      {activeProjectIds.length > 0 && state.loading && state.items.length === 0 && !state.error && (
        <div className="gcp-state-box" role="status">
          <span>{tr('Đang tải danh sách hợp đồng liên repo…')}</span>
        </div>
      )}

      {activeProjectIds.length > 0 && !state.loading && !state.error && visibleItems.length === 0 && (
        <div className="gcp-state-box" role="status">
          <span>
            {state.leakedBlocked
              ? tr('Dữ liệu trả về chứa mục ngoài phạm vi kho đang chọn và đã bị chặn. Hãy làm mới lại.')
              : hasActiveFilter
                ? tr('Không có hợp đồng nào khớp bộ lọc hiện tại.')
                : tr('Chưa phát hiện hợp đồng liên repo nào trong phạm vi đã chọn.')}
          </span>
          {hasActiveFilter && (
            <button type="button" className="gcp-btn" onClick={resetFilters}>
              {tr('Xoá bộ lọc')}
            </button>
          )}
        </div>
      )}

      {visibleItems.length > 0 && (
        <ul className="gcp-list" aria-label={tr('Danh sách hợp đồng liên repo')}>
          {visibleItems.map((item) => {
            const selected = selectedId === item.id
            const providerLabel = resolveProjectName(item.provider_project_id)
            return (
              <li
                key={item.id}
                className={`gcp-card${selected ? ' is-selected' : ''}`}
                data-contract-id={item.id}
              >
                <div className="gcp-card-head">
                  <div className="gcp-endpoint">
                    <span className="gcp-proto">{item.protocol.toUpperCase()}</span>
                    {item.method && <span className="gcp-method">{item.method}</span>}
                    <code className="gcp-path" title={item.path}>
                      {breakablePath(item.path)}
                    </code>
                  </div>
                  <div className="gcp-badges">
                    <span className="gcp-version" title={tr('Phiên bản hợp đồng')}>
                      {item.version || '—'}
                    </span>
                    <span className="gcp-status" data-status={item.status}>
                      {statusLabel(item.status)}
                    </span>
                    <ConfidenceBadge confidence={item.confidence} />
                  </div>
                </div>

                <div className="gcp-meta-row">
                  <span className="gcp-ns">
                    {tr('Namespace')}: <b>{item.namespace || '—'}</b>
                  </span>
                  <span className="gcp-evidence-tag">{evidenceLabel(item.evidence_kind)}</span>
                  {typeof item.provider_index_age_ms === 'number' && (
                    <span>
                      {tr('Chỉ mục')}: {formatIndexAge(item.provider_index_age_ms)}
                    </span>
                  )}
                </div>

                <div className="gcp-repos">
                  <span className="gcp-repo-role">{tr('Cung cấp')}:</span>
                  <span className="gcp-repo-chip is-provider" title={providerLabel}>
                    {providerLabel}
                  </span>
                  <span className="gcp-repo-role" aria-hidden="true">
                    →
                  </span>
                  <span className="gcp-repo-role">{tr('Sử dụng')}:</span>
                  {item.consumer_project_ids.length > 0 ? (
                    item.consumer_project_ids.map((cid) => {
                      const cname = resolveProjectName(cid)
                      return (
                        <span key={`${item.id}:consumer:${cid}`} className="gcp-repo-chip" title={cname}>
                          {cname}
                        </span>
                      )
                    })
                  ) : (
                    <span className="gcp-repo-role">{tr('Chưa có bên sử dụng')}</span>
                  )}
                </div>

                {(onSelectContract || onAskContract) && (
                  <div className="gcp-card-actions">
                    {onSelectContract && (
                      <button
                        type="button"
                        className={`gcp-btn${selected ? ' is-primary' : ''}`}
                        aria-pressed={selected}
                        onClick={() => {
                          setSelectedId(item.id)
                          onSelectContract(item)
                        }}
                      >
                        {tr('Xem liên kết')}
                      </button>
                    )}
                    {onAskContract && (
                      <button
                        type="button"
                        className="gcp-btn"
                        onClick={() => onAskContract(item)}
                      >
                        <Icon name="chat" size={12} />
                        {tr('Hỏi Nex')}
                      </button>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {state.loadMoreError && (
        <div className="gcp-alert" role="alert">
          <span>{msgText(state.loadMoreError)}</span>
          <button type="button" className="gcp-btn" onClick={handleLoadMore}>
            {tr('Thử lại')}
          </button>
        </div>
      )}

      {activeProjectIds.length > 0 && state.hasMore && state.nextCursor && !state.error && (
        <footer className="gcp-footer">
          <span className="gcp-footer-meta">
            {displayTotal !== null
              ? tr('Đang hiện {shown}/{total} hợp đồng', {
                  shown: formatNumber(visibleItems.length),
                  total: formatNumber(displayTotal)
                })
              : tr('Đang hiện {shown} hợp đồng', { shown: formatNumber(visibleItems.length) })}
          </span>
          <button
            type="button"
            className="gcp-btn is-primary"
            disabled={state.loading || state.loadingMore}
            onClick={handleLoadMore}
          >
            {state.loadingMore ? tr('Đang tải thêm…') : tr('Tải trang tiếp theo')}
          </button>
        </footer>
      )}
    </section>
  )
}

