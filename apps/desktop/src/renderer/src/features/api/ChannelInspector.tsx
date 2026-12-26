import type {
  ChannelEndpointRef,
  CrossServiceChannelItem,
  CrossServiceChannelProtocolStatus,
  CrossServiceChannelType,
  CrossServiceTraceView
} from '@nexgraph/contracts/m3-screens'
import { useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'
import { CanvasState } from '../../shared/ui/CanvasState'
import { breakablePath, ConfidenceBadge } from '../../shared/ui/ViewShell'

export const CROSS_SERVICE_CHANNEL_TYPES: readonly CrossServiceChannelType[] = [
  'ipc_invoke',
  'ipc_event',
  'graphql',
  'grpc',
  'queue_topic',
  'websocket'
] as const

export interface ChannelTypeMeta {
  type: CrossServiceChannelType
  label: string
  mechanismHint: string
  defaultOneWay: boolean
}

export const CHANNEL_TYPE_META: Record<CrossServiceChannelType, ChannelTypeMeta> = {
  ipc_invoke: {
    type: 'ipc_invoke',
    label: 'IPC Invoke',
    mechanismHint: 'Request → Response qua channel IPC',
    defaultOneWay: false
  },
  ipc_event: {
    type: 'ipc_event',
    label: 'IPC Event',
    mechanismHint: 'Phát sự kiện một chiều (emit / on)',
    defaultOneWay: true
  },
  graphql: {
    type: 'graphql',
    label: 'GraphQL',
    mechanismHint: 'Operation + Field (Query / Mutation / Subscription)',
    defaultOneWay: false
  },
  grpc: {
    type: 'grpc',
    label: 'gRPC',
    mechanismHint: 'Package / Service / Method',
    defaultOneWay: false
  },
  queue_topic: {
    type: 'queue_topic',
    label: 'Queue / Topic',
    mechanismHint: 'Hệ thống hàng đợi + Namespace + Topic',
    defaultOneWay: true
  },
  websocket: {
    type: 'websocket',
    label: 'WebSocket',
    mechanismHint: 'Kết nối + Tên sự kiện',
    defaultOneWay: false
  }
}

export interface ChannelFlowEdge {
  id: string
  kind: 'send' | 'receive' | 'response'
  fromLabel: string
  toLabel: string
  namespace: string | null
}

export interface ChannelFlowModel {
  channelId: string
  scopedKey: string
  channelType: CrossServiceChannelType
  namespace: string | null
  oneWay: boolean
  hasResponseEdge: boolean
  edges: ChannelFlowEdge[]
}

/**
 * Chuẩn hoá khoá định danh kênh có gắn namespace để hai namespace khác nhau trùng tên topic
 * (vd `billing/orders` vs `shipping/orders`) không bao giờ bị ghép chéo.
 */
export function scopedChannelKey(channel: CrossServiceChannelItem): string {
  const ns = (channel.namespace || channel.queue_system || channel.grpc_package || 'default').trim()
  return `${channel.channel_type}::${ns}::${channel.key_label}`
}

/**
 * Dựng danh sách cạnh hiển thị của một kênh xuyên tiến trình:
 * - Luôn giữ tách biệt namespace.
 * - Với event một chiều (`one_way: true`), TUYỆT ĐỐI không sinh cạnh trả về (`response`).
 */
export function buildChannelFlowModel(channel: CrossServiceChannelItem): ChannelFlowModel {
  const isOneWay = Boolean(channel.one_way)
  const allowResponse = !isOneWay && Boolean(channel.has_response_edge)
  const ns = channel.namespace ?? channel.queue_system ?? channel.grpc_package ?? null
  const edges: ChannelFlowEdge[] = []

  for (const sender of channel.senders) {
    edges.push({
      id: `${channel.id}:send:${sender.id}`,
      kind: 'send',
      fromLabel: sender.label,
      toLabel: channel.key_label,
      namespace: sender.service_namespace ?? ns
    })
  }

  for (const receiver of channel.receivers) {
    edges.push({
      id: `${channel.id}:receive:${receiver.id}`,
      kind: 'receive',
      fromLabel: channel.key_label,
      toLabel: receiver.label,
      namespace: receiver.service_namespace ?? ns
    })
  }

  if (allowResponse) {
    const responder =
      channel.receivers.find((r) => r.role === 'responder') ?? channel.receivers[0]
    const requester = channel.senders[0]
    if (responder && requester) {
      edges.push({
        id: `${channel.id}:response:${responder.id}->${requester.id}`,
        kind: 'response',
        fromLabel: responder.label,
        toLabel: requester.label,
        namespace: ns
      })
    }
  }

  return {
    channelId: channel.id,
    scopedKey: scopedChannelKey(channel),
    channelType: channel.channel_type,
    namespace: ns,
    oneWay: isOneWay,
    hasResponseEdge: allowResponse,
    edges
  }
}

export function buildProtocolStatusRows(
  data: CrossServiceTraceView | null | undefined
): CrossServiceChannelProtocolStatus[] {
  const byType = new Map<CrossServiceChannelType, CrossServiceChannelProtocolStatus>()
  for (const status of data?.protocol_status ?? []) {
    byType.set(status.channel_type, status)
  }

  const linkedCounts = new Map<CrossServiceChannelType, number>()
  const unlinkedCounts = new Map<CrossServiceChannelType, number>()
  for (const ch of data?.channels ?? []) {
    linkedCounts.set(ch.channel_type, (linkedCounts.get(ch.channel_type) ?? 0) + 1)
  }
  for (const ch of data?.unlinked_channels ?? []) {
    unlinkedCounts.set(ch.channel_type, (unlinkedCounts.get(ch.channel_type) ?? 0) + 1)
  }

  return CROSS_SERVICE_CHANNEL_TYPES.map((channelType) => {
    const existing = byType.get(channelType)
    const detected = existing?.detected_count ?? (linkedCounts.get(channelType) ?? 0)
    const unlinked = existing?.unlinked_count ?? (unlinkedCounts.get(channelType) ?? 0)
    if (existing) {
      return existing
    }
    const hasData = detected > 0 || unlinked > 0
    return {
      channel_type: channelType,
      supported: hasData,
      detected_count: detected,
      unlinked_count: unlinked,
      missing_adapter_reason: hasData ? null : tr('Chưa phát hiện adapter hoặc điểm nối trong dự án')
    }
  })
}

function protocolSpecificDetails(ch: CrossServiceChannelItem): string[] {
  const parts: string[] = []
  if (ch.ipc_channel) parts.push(`channel: ${ch.ipc_channel}`)
  if (ch.graphql_operation_type || ch.graphql_operation || ch.graphql_field) {
    const op = [ch.graphql_operation_type, ch.graphql_operation, ch.graphql_field].filter(Boolean).join(' · ')
    if (op) parts.push(`GraphQL: ${op}`)
  }
  if (ch.grpc_package || ch.grpc_service || ch.grpc_method) {
    const grpcId = [ch.grpc_package, ch.grpc_service, ch.grpc_method].filter(Boolean).join('.')
    if (grpcId) parts.push(`gRPC: ${grpcId}`)
  }
  if (ch.queue_system || ch.queue_topic) {
    const q = [ch.queue_system, ch.queue_topic].filter(Boolean).join(' / ')
    if (q) parts.push(`Queue: ${q}`)
  }
  if (ch.ws_connection || ch.ws_event) {
    const ws = [ch.ws_connection, ch.ws_event].filter(Boolean).join(' → ')
    if (ws) parts.push(`WS: ${ws}`)
  }
  return parts
}

function EndpointRow({
  ep,
  onOpenCode
}: {
  ep: ChannelEndpointRef
  onOpenCode: (file: string, line?: number, endLine?: number) => void
}) {
  return (
    <li className="api-diag-item">
      <div className="api-diag-item-main">
        <span className="api-chip">{ep.role}</span>
        <strong>{ep.label}</strong>
        {ep.service_namespace && (
          <span className="api-chip is-global" title={tr('Namespace dịch vụ')}>
            {ep.service_namespace}
          </span>
        )}
        {ep.file && (
          <button
            type="button"
            className="api-link-btn"
            onClick={() => onOpenCode(ep.file as string, ep.line ?? 1)}
          >
            {breakablePath(ep.file)}:{ep.line ?? 1}
          </button>
        )}
      </div>
      <ConfidenceBadge confidence={ep.confidence} />
    </li>
  )
}

function ChannelCard({
  channel,
  onOpenCode
}: {
  channel: CrossServiceChannelItem
  onOpenCode: (file: string, line?: number, endLine?: number) => void
}) {
  const flow = useMemo(() => buildChannelFlowModel(channel), [channel])
  const meta = CHANNEL_TYPE_META[channel.channel_type]
  const details = protocolSpecificDetails(channel)

  return (
    <article
      className="api-diag-card"
      data-channel-type={channel.channel_type}
      data-scoped-key={flow.scopedKey}
      data-one-way={String(flow.oneWay)}
      aria-label={`${meta.label}: ${channel.key_label}${flow.namespace ? ` (${flow.namespace})` : ''}`}
    >
      <header className="api-diag-title" style={{ flexWrap: 'wrap' }}>
        <div className="api-diag-item-main">
          <span className="api-method is-post">{meta.label}</span>
          <span className="api-chip" style={{ fontWeight: 700 }}>{channel.channel_type}</span>
          <strong className="api-path">{channel.key_label}</strong>
          {flow.namespace && (
            <span className="api-chip is-db" title={tr('Phạm vi namespace tách biệt')}>
              ns: {flow.namespace}
            </span>
          )}
          <span className={`api-chip${flow.oneWay ? ' is-orphan' : ''}`}>
            {flow.oneWay
              ? tr('Một chiều (không trả về)')
              : flow.hasResponseEdge
                ? tr('Hai chiều (Send → Receive → Response)')
                : tr('Send → Receive')}
          </span>
        </div>
        <ConfidenceBadge confidence={channel.confidence} />
      </header>

      {(details.length > 0 || channel.schema_ref) && (
        <div className="api-chips">
          {details.map((d) => (
            <span key={`${channel.id}:det:${d}`} className="api-chip">
              {d}
            </span>
          ))}
          {channel.schema_ref && (
            <span className="api-chip is-global">
              schema: {channel.schema_ref}
            </span>
          )}
        </div>
      )}

      {/* Sơ đồ luồng kênh (SVG): chỉ vẽ cạnh trả về khi !one_way && has_response_edge */}
      <div
        className="api-channel-flow"
        data-response-edge={String(flow.hasResponseEdge)}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          padding: '8px 10px',
          border: '1px solid var(--color-border)',
          borderRadius: 6,
          background: 'var(--panel)'
        }}
      >
        <svg
          width="100%"
          height={flow.hasResponseEdge ? 82 : 52}
          viewBox={`0 0 560 ${flow.hasResponseEdge ? 82 : 52}`}
          role="img"
          aria-label={
            flow.oneWay
              ? tr('Luồng một chiều {label}: gửi tới nhận, không có cạnh trả về', { label: channel.key_label })
              : tr('Luồng kênh {label}', { label: channel.key_label })
          }
        >
          <rect x="8" y="8" width="140" height="32" rx="5" fill="var(--color-surface)" stroke="var(--color-border)" />
          <text x="78" y="28" textAnchor="middle" fontSize="11" fill="var(--color-text)">
            {`Send (${channel.senders.length})`}
          </text>

          <line x1="148" y1="24" x2="210" y2="24" stroke="var(--blue)" strokeWidth="1.8" className="channel-edge-send" />
          <text x="179" y="18" textAnchor="middle" fontSize="9.5" fill="var(--blue)">send</text>

          <rect x="210" y="8" width="140" height="32" rx="5" fill="var(--accent-soft)" stroke="var(--blue)" />
          <text x="280" y="28" textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--color-text)">
            {channel.key_label.slice(0, 18)}
          </text>

          <line x1="350" y1="24" x2="412" y2="24" stroke="var(--teal)" strokeWidth="1.8" className="channel-edge-receive" />
          <text x="381" y="18" textAnchor="middle" fontSize="9.5" fill="var(--teal)">receive</text>

          <rect x="412" y="8" width="140" height="32" rx="5" fill="var(--color-surface)" stroke="var(--color-border)" />
          <text x="482" y="28" textAnchor="middle" fontSize="11" fill="var(--color-text)">
            {`Receive (${channel.receivers.length})`}
          </text>

          {flow.hasResponseEdge && !flow.oneWay && (
            <g className="channel-edge-response" data-testid="channel-response-edge">
              <path
                d="M 482 40 L 482 64 L 78 64 L 78 40"
                fill="none"
                stroke="var(--green)"
                strokeWidth="1.6"
                strokeDasharray="4 3"
              />
              <text x="280" y="76" textAnchor="middle" fontSize="10" fill="var(--green)">
                response
              </text>
            </g>
          )}
        </svg>

        {flow.oneWay && (
          <span className="api-muted">
            {tr('Sự kiện một chiều — không vẽ cạnh trả về.')}
          </span>
        )}
      </div>

      <div className="api-matrix-grid">
        <div>
          <span className="api-muted">{tr('Đầu gửi (Senders: {n})', { n: channel.senders.length })}</span>
          {channel.senders.length > 0 ? (
            <ul className="api-diag-list" style={{ marginTop: 4 }}>
              {channel.senders.map((ep) => (
                <EndpointRow key={`${channel.id}:s:${ep.id}`} ep={ep} onOpenCode={onOpenCode} />
              ))}
            </ul>
          ) : (
            <p className="api-muted">{tr('Chưa phát hiện đầu gửi.')}</p>
          )}
        </div>

        <div>
          <span className="api-muted">{tr('Đầu nhận (Receivers: {n})', { n: channel.receivers.length })}</span>
          {channel.receivers.length > 0 ? (
            <ul className="api-diag-list" style={{ marginTop: 4 }}>
              {channel.receivers.map((ep) => (
                <EndpointRow key={`${channel.id}:r:${ep.id}`} ep={ep} onOpenCode={onOpenCode} />
              ))}
            </ul>
          ) : (
            <p className="api-muted">{tr('Chưa phát hiện đầu nhận.')}</p>
          )}
        </div>
      </div>

      {channel.missing_consumers && channel.missing_consumers.length > 0 && (
        <div className="api-note is-warn">
          <strong>{tr('Consumer còn thiếu:')}</strong> {channel.missing_consumers.join(', ')}
        </div>
      )}

      {channel.blocking_points && channel.blocking_points.length > 0 && (
        <div className="api-note">
          <strong>{tr('Điểm chặn / đồng bộ:')}</strong> {channel.blocking_points.join(', ')}
        </div>
      )}
    </article>
  )
}

export interface ChannelInspectorProps {
  data: CrossServiceTraceView | null | undefined
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  loading?: boolean
  error?: Message | null
  onRetry?: () => void
}

/**
 * Thanh tra kênh xuyên tiến trình (M3 G025 E03):
 * - Phân biệt đủ 6 loại kênh (`ipc_invoke`, `ipc_event`, `graphql`, `grpc`, `queue_topic`, `websocket`).
 * - Giữ tách biệt từng namespace, không ghép chéo topic trùng tên.
 * - Không vẽ cạnh trả về cho event một chiều (`one_way: true`).
 * - Tách riêng danh sách kênh chưa nối.
 */
export function ChannelInspector({
  data,
  onOpenCode,
  loading = false,
  error = null,
  onRetry
}: ChannelInspectorProps) {
  const [typeFilter, setTypeFilter] = useState<'ALL' | CrossServiceChannelType>('ALL')
  const [query, setQuery] = useState('')

  const protocolRows = useMemo(() => buildProtocolStatusRows(data), [data])
  const needle = query.trim().toLowerCase()

  const filterChannel = (ch: CrossServiceChannelItem): boolean => {
    if (typeFilter !== 'ALL' && ch.channel_type !== typeFilter) return false
    if (!needle) return true
    const hay = [
      ch.channel_type,
      ch.key_label,
      ch.namespace ?? '',
      ch.ipc_channel ?? '',
      ch.graphql_operation ?? '',
      ch.graphql_field ?? '',
      ch.grpc_package ?? '',
      ch.grpc_service ?? '',
      ch.grpc_method ?? '',
      ch.queue_system ?? '',
      ch.queue_topic ?? '',
      ch.ws_connection ?? '',
      ch.ws_event ?? '',
      ...ch.senders.map((s) => `${s.label} ${s.service_namespace ?? ''} ${s.file ?? ''}`),
      ...ch.receivers.map((r) => `${r.label} ${r.service_namespace ?? ''} ${r.file ?? ''}`)
    ]
    return hay.some((item) => item.toLowerCase().includes(needle))
  }

  const linkedChannels = (data?.channels ?? []).filter(filterChannel)
  const unlinkedChannels = (data?.unlinked_channels ?? []).filter(filterChannel)

  if (loading) {
    return <CanvasState kind="loading" message={tr('Đang phân tích kênh giao tiếp xuyên tiến trình…')} />
  }

  if (error) {
    return <CanvasState kind="error" message={msgText(error)} onRetry={onRetry} />
  }

  return (
    <div className="api-root">
      <div className="api-toolbar">
        <div className="api-method-pills" role="group" aria-label={tr('Lọc theo loại kênh xuyên tiến trình')}>
          <button
            type="button"
            className="api-pill-btn"
            aria-pressed={typeFilter === 'ALL'}
            onClick={() => setTypeFilter('ALL')}
          >
            {tr('Tất cả (6)')}
          </button>
          {CROSS_SERVICE_CHANNEL_TYPES.map((ctype) => (
            <button
              key={ctype}
              type="button"
              className="api-pill-btn"
              aria-pressed={typeFilter === ctype}
              onClick={() => setTypeFilter(ctype)}
            >
              {CHANNEL_TYPE_META[ctype].label}
            </button>
          ))}
        </div>
        <input
          type="search"
          className="api-search"
          aria-label={tr('Tìm kênh, namespace, topic hoặc dịch vụ')}
          placeholder={tr('Tìm topic, namespace, channel, service…')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {/* Bảng trạng thái cả 6 giao thức (kể cả khi chưa có adapter) */}
      <section className="api-group api-channel-status-group" aria-label={tr('Danh mục 6 loại kênh xuyên tiến trình')}>
        <header className="api-group-head">
          <h3 className="api-group-title">{tr('Trạng thái 6 loại kênh xuyên tiến trình')}</h3>
          <span className="api-muted">
            {tr('{n} kênh đã nối · {u} kênh chưa nối', {
              n: formatNumber(data?.channels.length ?? 0),
              u: formatNumber(data?.unlinked_channels.length ?? 0)
            })}
          </span>
        </header>
        <div className="api-table-wrap">
          <table className="api-table api-channel-status-table">
            <thead>
              <tr>
                <th>{tr('Loại kênh')}</th>
                <th>{tr('Khoá nhận diện')}</th>
                <th>{tr('Đã nối')}</th>
                <th>{tr('Chưa nối')}</th>
                <th>{tr('Trạng thái adapter')}</th>
              </tr>
            </thead>
            <tbody>
              {protocolRows.map((row) => {
                const meta = CHANNEL_TYPE_META[row.channel_type]
                const linkedCount = Math.max(0, row.detected_count - row.unlinked_count)
                return (
                  <tr key={row.channel_type}>
                    <td>
                      <span className="api-chip" style={{ fontWeight: 700 }}>{row.channel_type}</span>
                      <span className="api-muted" style={{ marginLeft: 6 }}>{meta.label}</span>
                    </td>
                    <td>{meta.mechanismHint}</td>
                    <td>{formatNumber(linkedCount)}</td>
                    <td>{formatNumber(row.unlinked_count)}</td>
                    <td>
                      {row.supported ? (
                        <span className="api-chip is-db">{tr('Hỗ trợ')}</span>
                      ) : (
                        <span className="api-chip is-orphan">
                          {row.missing_adapter_reason || tr('Thiếu adapter')}
                        </span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="api-root" aria-label={tr('Kênh xuyên tiến trình đã nối')}>
        {linkedChannels.length > 0 ? (
          linkedChannels.map((ch) => (
            <ChannelCard key={`${scopedChannelKey(ch)}:${ch.id}`} channel={ch} onOpenCode={onOpenCode} />
          ))
        ) : (
          <p className="api-note">
            {tr('Chưa phát hiện kênh giao tiếp xuyên tiến trình đã nối khớp bộ lọc hiện tại.')}
          </p>
        )}
      </section>

      <section className="api-diag-card is-orphan" aria-label={tr('Kênh chưa nối')}>
        <h3 className="api-diag-title">
          <span>{tr('Kênh chưa nối (tách riêng, không ghép chéo namespace)')}</span>
          <span className="api-chip is-orphan">{unlinkedChannels.length}</span>
        </h3>
        {unlinkedChannels.length > 0 ? (
          <div className="api-root">
            {unlinkedChannels.map((ch) => (
              <ChannelCard key={`unlinked:${scopedChannelKey(ch)}:${ch.id}`} channel={ch} onOpenCode={onOpenCode} />
            ))}
          </div>
        ) : (
          <p className="api-muted">{tr('Không có kênh chưa nối nào trong phạm vi lọc.')}</p>
        )}
      </section>
    </div>
  )
}
