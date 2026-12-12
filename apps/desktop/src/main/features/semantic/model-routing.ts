import type {
  CodeSemanticMode, ModelRoutingConfig, SemanticRunOptions
} from '@nexgraph/contracts/graph-types'
import { MIN_CONTEXT_WINDOW } from '../agent/context-window'

const CODE_MODES = new Set<CodeSemanticMode>(['off', 'local_full', 'cloud_skeleton'])

export function normalizeCodeSemanticMode(raw: unknown): CodeSemanticMode | null {
  return typeof raw === 'string' && CODE_MODES.has(raw as CodeSemanticMode) ? (raw as CodeSemanticMode) : null
}

/**
 * Chế độ ngữ nghĩa mã nguồn hiệu lực: tuỳ chọn theo lệnh thắng giá trị đã lưu theo dự án;
 * mặc định `off` + chưa đồng ý khi cả hai đều vắng (W3.6: opt-in cứng).
 */
export function resolveCodeSemantic(
  savedMode: unknown,
  savedConsent: unknown,
  opts?: SemanticRunOptions
): { mode: CodeSemanticMode; consent: boolean } {
  const mode = normalizeCodeSemanticMode(opts?.codeSemanticMode) ?? normalizeCodeSemanticMode(savedMode) ?? 'off'
  const consent = typeof opts?.codeSemanticConsent === 'boolean'
    ? opts.codeSemanticConsent
    : savedConsent === true || savedConsent === '1'
  return { mode, consent }
}

/** Cổng opt-in phía main (engine kiểm lại độc lập): thiếu đồng ý hoặc mode=off là chặn. */
export const isCodeSemanticAllowed = (mode: CodeSemanticMode, consent: boolean): boolean =>
  consent && mode !== 'off'

const strOrNull = (v: unknown): string | null => {
  if (typeof v !== 'string') return null
  const s = v.trim().slice(0, 256)
  return s ? s : null
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** Chuẩn hoá cấu hình định tuyến từ prefs/renderer không tin cậy: chỉ giữ trường đã biết, sai kiểu thành mặc định. */
export function normalizeModelRouting(raw: unknown): ModelRoutingConfig {
  const out: ModelRoutingConfig = { chatModel: null, backgroundModel: null }
  if (!isRecord(raw)) return out
  out.chatModel = strOrNull(raw.chatModel)
  out.backgroundModel = strOrNull(raw.backgroundModel)
  if (isRecord(raw.projectOverrides)) {
    const overrides: Record<string, { provider: string; model: string }> = {}
    for (const [pid, v] of Object.entries(raw.projectOverrides)) {
      if (Object.keys(overrides).length >= 50) break
      if (!isRecord(v)) continue
      const provider = strOrNull(v.provider)
      const model = strOrNull(v.model)
      const key = pid.trim().slice(0, 128)
      if (key && provider && model) overrides[key] = { provider, model }
    }
    if (Object.keys(overrides).length) out.projectOverrides = overrides
  }
  const warn = raw.ollamaContextWarningTokens
  if (typeof warn === 'number' && Number.isFinite(warn)) {
    out.ollamaContextWarningTokens = Math.min(1_000_000, Math.max(1_000, Math.floor(warn)))
  }
  return out
}

export interface SelectedModelRef { provider: string; id: string }

/**
 * Model nền hiệu lực cho tác vụ nền (W3.6): ghi đè theo dự án (chỉ khi khớp nhà cung cấp đang chọn) thắng
 * `backgroundModel`; không có cả hai thì dùng model đang chọn. Không chọn được nhà cung cấp thì ghi đè
 * đầy đủ (provider+model) vẫn dùng được cho đường B.
 */
export function resolveBackgroundModel(
  cfg: ModelRoutingConfig,
  projectId: string,
  selected: SelectedModelRef | null
): SelectedModelRef | null {
  const override = cfg.projectOverrides?.[projectId]
  if (override && (!selected || override.provider === selected.provider)) {
    return { provider: override.provider, id: override.model }
  }
  if (!selected) return null
  return cfg.backgroundModel ? { provider: selected.provider, id: cfg.backgroundModel } : selected
}

/** Cảnh báo vượt cửa sổ ngữ cảnh cho model đang chọn; ngưỡng đặt riêng thắng ngưỡng tối thiểu mặc định. */
export function ollamaContextWarning(cfg: ModelRoutingConfig, windowTokens: number | null | undefined): string | null {
  const threshold = cfg.ollamaContextWarningTokens ?? MIN_CONTEXT_WINDOW
  if (windowTokens == null || !Number.isFinite(windowTokens) || windowTokens >= threshold) return null
  return `Mô hình đang chọn có cửa sổ ngữ cảnh ${Math.floor(windowTokens)} token, dưới ngưỡng cảnh báo ${threshold} — tác vụ nền có thể bị cắt. Hãy chọn model nền có cửa sổ lớn hơn.`
}

export const MODEL_ROUTING_PREF_KEY = 'modelRouting'

export function parseModelRoutingPref(raw: string | undefined): ModelRoutingConfig {
  if (!raw) return normalizeModelRouting(null)
  try {
    return normalizeModelRouting(JSON.parse(raw))
  } catch {
    return normalizeModelRouting(null)
  }
}

export const serializeModelRouting = (cfg: ModelRoutingConfig): string =>
  JSON.stringify(normalizeModelRouting(cfg))
