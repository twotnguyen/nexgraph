import { randomUUID } from 'node:crypto'
import type {
  DeliveryQueueItem,
  DeliveryQueueKind,
  SessionDeliveryState
} from '@nexgraph/contracts/agent-types'

export type DeliveryReconcileStatus =
  | 'none'
  | 'pending_reconcile'
  | 'confirmed_delivered'
  | 'confirmed_absent'

export interface DeliveryQueueEntry extends DeliveryQueueItem {
  ackUncertain?: boolean
  reconcileStatus?: DeliveryReconcileStatus
  reason?: string | null
  targetKey?: string
}

export interface EnqueueDeliveryInput {
  id?: string
  sessionId: string
  turnId?: string | null
  kind: DeliveryQueueKind
  text: string
  status?: 'composing' | 'queued'
  targetKey?: string
  now?: number
}

export interface ReconcileDeliveryResult {
  acknowledged: DeliveryQueueItem[]
  stillUncertain: DeliveryQueueItem[]
  provenAbsent: DeliveryQueueEntry[]
  /** An toàn mất ACK: tuyệt đối không tự phát lại mù quáng các yêu cầu đã gửi. */
  autoReplayCount: 0
}

function toPublicItem(entry: DeliveryQueueEntry): DeliveryQueueItem {
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
    kind: entry.kind,
    status: entry.status,
    text: entry.text,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.steerSupported !== undefined ? { steerSupported: entry.steerSupported } : {}),
    autoRetryAllowed: false
  }
}

export function resolveDeliveryKindForRuntime(
  requested: DeliveryQueueKind,
  steerSupported: boolean
): DeliveryQueueKind {
  if (requested === 'steer' && !steerSupported) {
    return 'queue_next'
  }
  return requested
}

/**
 * Hàng đợi điều phối tin nhắn theo từng phiên (`K02`):
 * - Phân tách chặt theo `sessionId` (chuyển nhánh/phiên không bao giờ gửi nhầm hàng đợi).
 * - Phân biệt `send_now`, `steer` (chỉ khi runtime hỗ trợ), `queue_next` và `side_question` (không đổi mục tiêu Q1).
 * - Bảo toàn bất biến `autoRetryAllowed: false`: mất ACK / đứt kênh đánh dấu `unknown_ack` (`pending_reconcile`),
 *   tuyệt đối không tự gửi lại mù quáng trước khi đối chiếu ID với server.
 */
export class SessionDeliveryQueue {
  private readonly queues = new Map<string, DeliveryQueueEntry[]>()
  private readonly steerCapability = new Map<string, boolean>()

  setSteerSupported(sessionId: string, supported: boolean): void {
    if (!sessionId) return
    this.steerCapability.set(sessionId, supported === true)
  }

  isSteerSupported(sessionId: string): boolean {
    return this.steerCapability.get(sessionId) === true
  }

  private bucket(sessionId: string): DeliveryQueueEntry[] {
    let list = this.queues.get(sessionId)
    if (!list) {
      list = []
      this.queues.set(sessionId, list)
    }
    return list
  }

  private find(sessionId: string, itemId: string): DeliveryQueueEntry | undefined {
    return this.queues.get(sessionId)?.find((item) => item.id === itemId)
  }

  enqueue(input: EnqueueDeliveryInput): DeliveryQueueItem {
    const sessionId = input.sessionId.trim()
    if (!sessionId) throw new Error('Thiếu sessionId cho hàng đợi điều phối')
    const text = input.text.trim()
    if (!text) throw new Error('Nội dung yêu cầu trống')
    const now = input.now ?? Date.now()
    const steerSupported = this.isSteerSupported(sessionId)
    const effectiveKind = resolveDeliveryKindForRuntime(input.kind, steerSupported)
    const entry: DeliveryQueueEntry = {
      id: input.id?.trim() || randomUUID(),
      sessionId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : { turnId: null }),
      kind: effectiveKind,
      status: input.status ?? 'queued',
      text,
      createdAt: now,
      updatedAt: now,
      steerSupported,
      autoRetryAllowed: false,
      reconcileStatus: 'none',
      ...(input.targetKey ? { targetKey: input.targetKey } : {})
    }
    const list = this.bucket(sessionId)
    list.push(entry)
    return toPublicItem(entry)
  }

  updateText(sessionId: string, itemId: string, text: string, now = Date.now()): DeliveryQueueItem {
    const item = this.find(sessionId, itemId)
    if (!item) throw new Error('Không tìm thấy yêu cầu trong hàng đợi của phiên')
    if (item.status !== 'composing' && item.status !== 'queued') {
      throw new Error('Chỉ có thể sửa yêu cầu đang soạn hoặc đang chờ')
    }
    const clean = text.trim()
    if (!clean) throw new Error('Nội dung yêu cầu trống')
    item.text = clean
    item.updatedAt = now
    return toPublicItem(item)
  }

  markQueued(sessionId: string, itemId: string, now = Date.now()): DeliveryQueueItem {
    const item = this.find(sessionId, itemId)
    if (!item) throw new Error('Không tìm thấy yêu cầu trong hàng đợi của phiên')
    if (item.status !== 'composing' && item.status !== 'queued') {
      throw new Error('Không thể xếp hàng yêu cầu đã gửi hoặc đã huỷ')
    }
    item.status = 'queued'
    item.updatedAt = now
    return toPublicItem(item)
  }

  beginSending(sessionId: string, itemId: string, turnId: string, now = Date.now()): DeliveryQueueItem {
    const item = this.find(sessionId, itemId)
    if (!item) {
      throw new Error('Yêu cầu không thuộc phiên hiện tại (không gửi chéo phiên)')
    }
    if (item.status === 'unknown_ack') {
      throw new Error('Yêu cầu đang ở trạng thái chưa rõ ACK (pending_reconcile); không được tự gửi lại trước khi đối chiếu ID.')
    }
    if (item.status !== 'queued' && item.status !== 'composing') {
      throw new Error(`Không thể gửi yêu cầu từ trạng thái ${item.status}`)
    }
    item.status = 'sending'
    item.turnId = turnId
    item.updatedAt = now
    item.ackUncertain = false
    item.reconcileStatus = 'none'
    return toPublicItem(item)
  }

  acknowledge(sessionId: string, itemId: string, serverTurnId?: string | null, now = Date.now()): DeliveryQueueItem {
    const item = this.find(sessionId, itemId)
    if (!item) throw new Error('Không tìm thấy yêu cầu trong hàng đợi của phiên')
    if (item.status !== 'sending' && item.status !== 'unknown_ack' && item.status !== 'queued') {
      throw new Error(`Không thể xác nhận yêu cầu ở trạng thái ${item.status}`)
    }
    item.status = 'acknowledged'
    if (serverTurnId !== undefined) item.turnId = serverTurnId
    item.ackUncertain = false
    item.reconcileStatus = 'confirmed_delivered'
    item.reason = null
    item.updatedAt = now
    return toPublicItem(item)
  }

  markAckLost(sessionId: string, itemId: string, reason?: string, now = Date.now()): DeliveryQueueEntry {
    const item = this.find(sessionId, itemId)
    if (!item) throw new Error('Không tìm thấy yêu cầu trong hàng đợi của phiên')
    item.status = 'unknown_ack'
    item.ackUncertain = true
    item.reconcileStatus = 'pending_reconcile'
    item.autoRetryAllowed = false
    item.reason = reason ?? 'Mất xác nhận (ACK) từ runtime sau khi gửi yêu cầu.'
    item.updatedAt = now
    return { ...item }
  }

  markSessionSendingAckLost(sessionId: string, reason?: string, now = Date.now()): DeliveryQueueEntry[] {
    const list = this.queues.get(sessionId) ?? []
    const marked: DeliveryQueueEntry[] = []
    for (const item of list) {
      if (item.status === 'sending') {
        item.status = 'unknown_ack'
        item.ackUncertain = true
        item.reconcileStatus = 'pending_reconcile'
        item.autoRetryAllowed = false
        item.reason = reason ?? 'Đứt kênh trước khi nhận ACK; cần đối chiếu ID trước khi gửi lại.'
        item.updatedAt = now
        marked.push({ ...item })
      }
    }
    return marked
  }

  canAutoRetry(sessionId: string, itemId: string): boolean {
    const item = this.find(sessionId, itemId)
    if (!item) return false
    // Mọi mục trong hàng đợi đều giữ autoRetryAllowed = false để chống gửi trùng mù quáng.
    void item
    return false
  }

  /**
   * Đối chiếu ID với danh sách lượt/tin nhắn thực tế trên server sau khi nối lại:
   * - Nếu tìm thấy `id` hoặc `turnId` trong `serverDeliveredIds`: chuyển `unknown_ack` -> `acknowledged`.
   * - Nếu chưa chứng minh được chưa giao (`completeAuthoritativeList !== true`), giữ nguyên `unknown_ack`.
   * - Ngay cả khi chứng minh chưa giao, `autoReplayCount` luôn bằng `0` (không tự gửi lại mù quáng).
   */
  reconcileWithServer(
    sessionId: string,
    serverDeliveredIds: readonly string[],
    opts: { completeAuthoritativeList?: boolean; now?: number } = {}
  ): ReconcileDeliveryResult {
    const now = opts.now ?? Date.now()
    const delivered = new Set(serverDeliveredIds.filter((s) => typeof s === 'string' && s.length > 0))
    const list = this.queues.get(sessionId) ?? []
    const acknowledged: DeliveryQueueItem[] = []
    const stillUncertain: DeliveryQueueItem[] = []
    const provenAbsent: DeliveryQueueEntry[] = []

    for (const item of list) {
      if (item.status !== 'unknown_ack') continue
      const matched = delivered.has(item.id) || (typeof item.turnId === 'string' && item.turnId.length > 0 && delivered.has(item.turnId))
      if (matched) {
        item.status = 'acknowledged'
        item.ackUncertain = false
        item.reconcileStatus = 'confirmed_delivered'
        item.reason = null
        item.updatedAt = now
        acknowledged.push(toPublicItem(item))
      } else if (opts.completeAuthoritativeList === true) {
        item.reconcileStatus = 'confirmed_absent'
        item.updatedAt = now
        provenAbsent.push({ ...item })
      } else {
        item.reconcileStatus = 'pending_reconcile'
        item.ackUncertain = true
        item.autoRetryAllowed = false
        stillUncertain.push(toPublicItem(item))
      }
    }

    return {
      acknowledged,
      stillUncertain,
      provenAbsent,
      autoReplayCount: 0
    }
  }

  withdraw(sessionId: string, itemId: string): { item: DeliveryQueueItem; remaining: DeliveryQueueItem[] } | null {
    const list = this.queues.get(sessionId)
    if (!list) return null
    const index = list.findIndex((entry) => entry.id === itemId)
    if (index < 0) return null
    const target = list[index]
    if (target.status !== 'queued' && target.status !== 'composing') {
      return null
    }
    const [removed] = list.splice(index, 1)
    return {
      item: toPublicItem(removed),
      remaining: list.map(toPublicItem)
    }
  }

  cancel(sessionId: string, itemId: string, now = Date.now()): DeliveryQueueItem | null {
    const item = this.find(sessionId, itemId)
    if (!item) return null
    if (item.status === 'acknowledged' || item.status === 'cancelled') return toPublicItem(item)
    if (item.status === 'sending' || item.status === 'unknown_ack') {
      // Đã gửi qua mạng: chỉ huỷ trạng thái hiển thị nếu chưa biết, không xoá vết unknown_ack.
      if (item.status === 'unknown_ack') return toPublicItem(item)
    }
    item.status = 'cancelled'
    item.updatedAt = now
    return toPublicItem(item)
  }

  reorder(sessionId: string, orderedQueuedIds: readonly string[], now = Date.now()): DeliveryQueueItem[] {
    const list = this.queues.get(sessionId)
    if (!list || list.length === 0) return []
    const queued = list.filter((item) => item.status === 'queued')
    const byId = new Map(queued.map((item) => [item.id, item]))
    const reorderedQueued: DeliveryQueueEntry[] = []
    const seen = new Set<string>()
    for (const id of orderedQueuedIds) {
      const hit = byId.get(id)
      if (hit && !seen.has(id)) {
        seen.add(id)
        hit.updatedAt = now
        reorderedQueued.push(hit)
      }
    }
    for (const item of queued) {
      if (!seen.has(item.id)) reorderedQueued.push(item)
    }
    let qIdx = 0
    const merged = list.map((item) => (item.status === 'queued' ? reorderedQueued[qIdx++] : item))
    this.queues.set(sessionId, merged)
    return merged.map(toPublicItem)
  }

  /**
   * Lấy yêu cầu tiếp theo hợp lệ để gửi tuần tự trong đúng `sessionId`:
   * - Bỏ qua `unknown_ack`, `sending`, `composing`, `cancelled`, `acknowledged`.
   * - Bỏ qua `side_question` (Q3 bên lề không chiếm chỗ và không thay mục tiêu Q1) trừ khi `includeSideQuestions=true`.
   */
  takeNextForDispatch(
    sessionId: string,
    opts: { targetKey?: string; includeSideQuestions?: boolean } = {}
  ): DeliveryQueueItem | null {
    const list = this.queues.get(sessionId)
    if (!list) return null
    const index = list.findIndex((item) => {
      if (item.status !== 'queued') return false
      if (item.sessionId !== sessionId) return false
      if (opts.targetKey && item.targetKey && item.targetKey !== opts.targetKey) return false
      if (!opts.includeSideQuestions && item.kind === 'side_question') return false
      return true
    })
    if (index < 0) return null
    return toPublicItem(list[index])
  }

  listEntries(sessionId: string): DeliveryQueueEntry[] {
    return (this.queues.get(sessionId) ?? []).map((entry) => ({ ...entry }))
  }

  getState(sessionId: string): SessionDeliveryState {
    return {
      sessionId,
      steerSupported: this.isSteerSupported(sessionId),
      items: (this.queues.get(sessionId) ?? []).map(toPublicItem)
    }
  }

  clearSession(sessionId: string): void {
    this.queues.delete(sessionId)
    this.steerCapability.delete(sessionId)
  }

  clearAll(): void {
    this.queues.clear()
    this.steerCapability.clear()
  }
}

/**
 * Bảo vệ hồi quy steer giữa lượt (`wu@0df3a5c9`):
 * Khi một thông điệp `steer` được chèn vào giữa lượt đang chạy (`Q1`), sự kiện kết thúc bước
 * trung gian (`step.ended` / `steer_ack`) KHÔNG được làm trạng thái của `Q1` tưởng là đã kết thúc sớm
 * cho tới khi có sự kiện kết thúc thực thi cuối cùng của `Q1`.
 */
export class MidTurnSteerTracker {
  private readonly activeMainTurn = new Map<string, { turnId: string; steerIds: Set<string>; pendingSteps: number }>()

  beginMainTurn(sessionId: string, turnId: string): void {
    if (!sessionId || !turnId) return
    this.activeMainTurn.set(sessionId, { turnId, steerIds: new Set(), pendingSteps: 0 })
  }

  recordMidTurnSteer(sessionId: string, steerId: string): { mainTurnId: string; steerCount: number } | null {
    const active = this.activeMainTurn.get(sessionId)
    if (!active) return null
    active.steerIds.add(steerId)
    active.pendingSteps += 1
    return { mainTurnId: active.turnId, steerCount: active.steerIds.size }
  }

  /**
   * Trả `true` nếu lượt chính `Q1` PHẢI tiếp tục giữ trạng thái `running` (không được đánh dấu `completed` sớm).
   */
  shouldKeepTurnRunning(
    sessionId: string,
    event: { kind: 'step_end' | 'steer_ack' | 'execution_terminal'; turnId?: string }
  ): boolean {
    const active = this.activeMainTurn.get(sessionId)
    if (!active) return false
    if (event.kind === 'execution_terminal') {
      return false
    }
    if (event.kind === 'steer_ack') {
      if (active.pendingSteps > 0) active.pendingSteps -= 1
      return true
    }
    // `step_end`: trong lượt có chèn steer, step_end chỉ kết thúc một bước con, không kết thúc cả Q1.
    return active.steerIds.size > 0 || active.pendingSteps > 0
  }

  completeMainTurn(sessionId: string, turnId?: string): void {
    const active = this.activeMainTurn.get(sessionId)
    if (!active) return
    if (turnId && active.turnId !== turnId) return
    this.activeMainTurn.delete(sessionId)
  }

  isMainTurnActive(sessionId: string): boolean {
    return this.activeMainTurn.has(sessionId)
  }

  clearSession(sessionId: string): void {
    this.activeMainTurn.delete(sessionId)
  }
}

/** Định dạng trạng thái hàng đợi giao nhận thành ngữ cảnh chỉ đọc `@session.delivery` cho Nex (`K02`). */
export function formatDeliveryStateForNex(state: SessionDeliveryState): string {
  const lines = [
    `## @session.delivery (${state.sessionId})`,
    `- Hỗ trợ steer trực tiếp: ${state.steerSupported ? 'có' : 'không (chỉ xếp lượt tiếp)'}`,
    `- Số yêu cầu theo dõi: ${state.items.length}`
  ]
  for (const item of state.items) {
    lines.push(`- [${item.status}] (${item.kind}) id=${item.id}${item.turnId ? ` turn=${item.turnId}` : ''}: ${item.text.slice(0, 120)}`)
  }
  return lines.join('\n')
}
