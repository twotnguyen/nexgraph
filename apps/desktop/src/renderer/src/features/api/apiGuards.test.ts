import type { CrossServiceChannelItem } from '@nexgraph/contracts/m3-screens'
import { describe, expect, it } from 'vitest'
import { collectGlobalGuards, splitRouteMiddlewares } from './apiGuards'
import {
  buildChannelFlowModel,
  buildProtocolStatusRows,
  CROSS_SERVICE_CHANNEL_TYPES,
  scopedChannelKey
} from './ChannelInspector'

describe('apiGuards', () => {
  it('gom guard toàn cục theo thứ tự gặp đầu tiên, không lặp', () => {
    const routes = [
      { middlewares: ['ThrottlerGuard (global)', 'AuthGuard (global)', 'JwtGuard'] },
      { middlewares: ['AuthGuard (global)', 'RolesGuard (global)'] },
      { middlewares: [] }
    ]
    expect(collectGlobalGuards(routes)).toEqual(['ThrottlerGuard', 'AuthGuard', 'RolesGuard'])
  })

  it('tách middleware riêng khỏi guard toàn cục', () => {
    expect(splitRouteMiddlewares(['AuthGuard (global)', 'JwtGuard', 'RolesGuard (global)'])).toEqual({
      own: ['JwtGuard'],
      globalCount: 2
    })
    expect(splitRouteMiddlewares([])).toEqual({ own: [], globalCount: 0 })
  })
})

describe('ChannelInspector model (G025 E03)', () => {
  it('khẳng định đủ 6 loại kênh và không vẽ cạnh trả về khi one_way: true ngay cả khi has_response_edge bị đặt nhầm', () => {
    expect(CROSS_SERVICE_CHANNEL_TYPES).toEqual([
      'ipc_invoke',
      'ipc_event',
      'graphql',
      'grpc',
      'queue_topic',
      'websocket'
    ])

    const oneWayChannel: CrossServiceChannelItem = {
      id: 'ch:1',
      channel_type: 'ipc_event',
      key_label: 'scan:tick',
      namespace: 'main',
      one_way: true,
      has_response_edge: true,
      senders: [{ id: 's1', role: 'sender', label: 'emitter', file: 'a.ts', line: 1, confidence: 'EXTRACTED' }],
      receivers: [{ id: 'r1', role: 'receiver', label: 'listener', file: 'b.ts', line: 2, confidence: 'EXTRACTED' }],
      confidence: 'EXTRACTED'
    }

    const flow = buildChannelFlowModel(oneWayChannel)
    expect(flow.oneWay).toBe(true)
    expect(flow.hasResponseEdge).toBe(false)
    expect(flow.edges.some((e) => e.kind === 'response')).toBe(false)

    const invokeChannel: CrossServiceChannelItem = {
      ...oneWayChannel,
      id: 'ch:2',
      channel_type: 'ipc_invoke',
      one_way: false,
      has_response_edge: true
    }
    const invokeFlow = buildChannelFlowModel(invokeChannel)
    expect(invokeFlow.hasResponseEdge).toBe(true)
    expect(invokeFlow.edges.some((e) => e.kind === 'response')).toBe(true)
  })

  it('giữ khoá tách biệt giữa 2 namespace trùng tên topic và luôn liệt kê đủ 6 dòng trạng thái giao thức', () => {
    const topicBilling: CrossServiceChannelItem = {
      id: 'ch:b',
      channel_type: 'queue_topic',
      key_label: 'orders',
      namespace: 'billing',
      one_way: true,
      has_response_edge: false,
      senders: [],
      receivers: [],
      confidence: 'EXTRACTED'
    }
    const topicShipping: CrossServiceChannelItem = {
      ...topicBilling,
      id: 'ch:s',
      namespace: 'shipping'
    }

    expect(scopedChannelKey(topicBilling)).not.toBe(scopedChannelKey(topicShipping))
    const rows = buildProtocolStatusRows(null)
    expect(rows.map((r) => r.channel_type)).toEqual([...CROSS_SERVICE_CHANNEL_TYPES])
    expect(rows.every((r) => r.supported === false && Boolean(r.missing_adapter_reason))).toBe(true)
  })
})
