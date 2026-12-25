import {
  buildActivityTimeline,
  createEmptyActivityTimeline,
  finalizeInterruptedActivity,
  reduceAgentActivity,
  type AgentActivityCall,
  type AgentActivityEventInput,
  type AgentActivityStats,
  type AgentActivityTimeline,
  type AgentActivityTurn
} from '@nexgraph/contracts/agent-types'

export {
  buildActivityTimeline,
  createEmptyActivityTimeline,
  finalizeInterruptedActivity,
  reduceAgentActivity,
  type AgentActivityCall,
  type AgentActivityEventInput,
  type AgentActivityStats,
  type AgentActivityTimeline,
  type AgentActivityTurn
}

export type PublicActivityReport = {
  sessionId: string | null
  stats: AgentActivityStats
  turns: AgentActivityTurn[]
  hasTurnLevelGroupingNote: boolean
}

/** Chiếu dòng thời gian chỉ gồm sự kiện công khai (đã khử suy luận riêng tư) để UI & `@session.activity` dùng chung. */
export function toPublicActivityReport(timeline: AgentActivityTimeline): PublicActivityReport {
  const turns = timeline.turns.map((turn) => ({
    ...turn,
    calls: turn.calls.map((call) => ({ ...call })),
    approvals: turn.approvals.map((ap) => ({ ...ap })),
    errors: [...turn.errors]
  }))
  return {
    sessionId: timeline.sessionId,
    stats: { ...timeline.stats },
    turns,
    hasTurnLevelGroupingNote: turns.some((turn) => turn.groupedWithoutCallId)
  }
}

/** Đồng hồ animation dùng chung cho spinner & shimmer để không trôi pha và không gây re-layout chéo tab. */
const SHARED_CLOCK_ORIGIN = typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? performance.now()
  : Date.now()

export function sharedAnimationDelayMs(periodMs = 750, now?: number): string {
  const current = now ?? (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())
  const phase = ((current - SHARED_CLOCK_ORIGIN) % periodMs + periodMs) % periodMs
  return `${-Math.round(phase)}ms`
}

export type TrackedMediaResource = {
  id: string
  url: string
  file?: string
  sessionId?: string | null
}

/** Quản lý tài nguyên URL ảnh/preview để giải phóng ngay khi đóng preview, đổi/cắt nhánh phiên hoặc thu hồi quyền tệp. */
export class PreviewMediaRegistry {
  private readonly items = new Map<string, TrackedMediaResource>()

  register(resource: TrackedMediaResource): void {
    const prev = this.items.get(resource.id)
    if (prev && prev.url !== resource.url) {
      this.safeRevoke(prev.url)
    }
    this.items.set(resource.id, resource)
  }

  revokeById(id: string): void {
    const item = this.items.get(id)
    if (!item) return
    this.items.delete(id)
    this.safeRevoke(item.url)
  }

  revokeByFile(file: string): void {
    for (const [id, item] of this.items) {
      if (item.file === file) {
        this.items.delete(id)
        this.safeRevoke(item.url)
      }
    }
  }

  revokeBySession(sessionId: string | null | undefined): void {
    for (const [id, item] of this.items) {
      if (sessionId === undefined || item.sessionId === sessionId) {
        this.items.delete(id)
        this.safeRevoke(item.url)
      }
    }
  }

  revokeAll(): void {
    for (const item of this.items.values()) {
      this.safeRevoke(item.url)
    }
    this.items.clear()
  }

  size(): number {
    return this.items.size
  }

  private safeRevoke(url: string): void {
    if (!url.startsWith('blob:')) return
    try {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url)
      }
    } catch {
      // Bỏ qua nếu môi trường test không hỗ trợ revokeObjectURL
    }
  }
}

export const sharedPreviewMedia = new PreviewMediaRegistry()
