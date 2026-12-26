import { useSyncExternalStore } from 'react'
import type { AgentMode } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'

/** Hồ sơ trợ lý kiểu Wu: chế độ nền (Hỏi/Kế hoạch/Sửa) cộng danh sách tool bị tắt. */
export interface AgentProfile {
  id: string
  name: string
  mode: AgentMode
  disabledTools: string[]
}

const STORE = 'nexgraph.agent.profiles'
const CHANGED = 'nexgraph:agent-profiles'

const valid = (p: unknown): p is AgentProfile => !!p && typeof p === 'object' && 'id' in p && typeof p.id === 'string' && 'name' in p && typeof p.name === 'string' &&
  'mode' in p && (p.mode === 'ask' || p.mode === 'plan' || p.mode === 'edit') && 'disabledTools' in p && Array.isArray(p.disabledTools) && p.disabledTools.every((t) => typeof t === 'string')

let profiles: AgentProfile[] = (() => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORE) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter(valid) : []
  } catch {
    return []
  }
})()

const save = (next: AgentProfile[]) => {
  profiles = next
  try { localStorage.setItem(STORE, JSON.stringify(next)) } catch { /* vẫn dùng trong phiên */ }
  window.dispatchEvent(new Event(CHANGED))
}

export function saveProfile(profile: AgentProfile): void {
  save(profiles.some((p) => p.id === profile.id) ? profiles.map((p) => (p.id === profile.id ? profile : p)) : [...profiles, profile])
}
export const deleteProfile = (id: string): void => save(profiles.filter((p) => p.id !== id))

const subscribe = (notify: () => void) => {
  window.addEventListener(CHANGED, notify)
  return () => window.removeEventListener(CHANGED, notify)
}
/** Hồ sơ tự tạo (ba hồ sơ dựng sẵn là ba chế độ Hỏi / Kế hoạch / Sửa). */
export const useAgentProfiles = (): AgentProfile[] => useSyncExternalStore(subscribe, () => profiles)

/** Hồ sơ tự tạo đang khớp trạng thái của dự án (cùng chế độ, cùng tập tool tắt); không khớp thì null. */
export function matchProfile(list: readonly AgentProfile[], mode: AgentMode | null, disabled: readonly string[]): AgentProfile | null {
  if (!mode || disabled.length === 0) return null
  const key = [...disabled].sort().join('\n')
  return list.find((p) => p.mode === mode && [...p.disabledTools].sort().join('\n') === key) ?? null
}

/** Nhãn dễ đọc cho mọi tool trong Hồ sơ trợ lý. */
export const TOOL_LABELS: Record<string, string> = {
  get read() { return tr('Đọc tệp') },
  get grep() { return tr('Tìm trong tệp') },
  get find() { return tr('Tìm tệp') },
  get ls() { return tr('Liệt kê thư mục') },
  get edit() { return tr('Sửa tệp') },
  get write() { return tr('Ghi tệp mới') },
  get run_process() { return tr('Chạy lệnh (test, build)') },
  get get_context() { return tr('Lấy ngữ cảnh đồ thị') },
  get search() { return tr('Tìm ký hiệu đồ thị') },
  get get_node() { return tr('Xem chi tiết nút') },
  get get_neighbors() { return tr('Xem nút láng giềng') },
  get get_callers() { return tr('Xem nơi gọi hàm') },
  get get_impact() { return tr('Phân tích vùng ảnh hưởng') },
  get trace_flow() { return tr('Truy vết luồng thực thi') },
  get tests_for() { return tr('Tìm kiểm thử liên quan') },
  get get_architecture() { return tr('Xem kiến trúc hệ thống') },
  get list_routes() { return tr('Liệt kê route API') },
  get list_screens() { return tr('Liệt kê màn hình') },
  get recall() { return tr('Tra bộ nhớ dự án') },
  get remember() { return tr('Ghi bộ nhớ dự án') },
  get explore() { return tr('Khám phá mã nguồn tổng hợp') },
  get search_tools() { return tr('Tìm kiếm công cụ') },
  get batch_query() { return tr('Truy vấn đồ thị theo lô') }
}
