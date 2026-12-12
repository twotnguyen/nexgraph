import type {
  CodeSemanticMode, ModelRoutingConfig, ModelRoutingView, NarrativeOptions, NarrativeTarget, ProjectAiSettings,
  SemanticProvider, SemanticRunOptions, SemanticTarget
} from '@nexgraph/contracts/graph-types'
import { AgentError } from '../agent/session'
import { directTransport, inferredDirectProvider, nexComplete, normalizeSemanticProvider, selectedModelLabel } from './semantic-models'
import { runSemanticJob } from './semantic-runner'
import {
  MODEL_ROUTING_PREF_KEY, isCodeSemanticAllowed, normalizeCodeSemanticMode, normalizeModelRouting,
  ollamaContextWarning, parseModelRoutingPref, resolveBackgroundModel, resolveCodeSemantic, serializeModelRouting
} from './model-routing'
import { sanitizeNarrativeResult } from './narrative-guard'
import { SemanticUsageStore } from './semantic-usage'
import type { IpcContext } from '../../platform/ipc-context'
import { prefsFile, readJson } from '../../platform/prefs'
import { writeJson } from '../../platform/settings'
import { aiAccounts } from '../agent/ipc'

const providerPrefKey = (pid: string): string => `semanticProvider:${pid}`
const trackCostPrefKey = (pid: string): string => `semanticTrackCost:${pid}`
const codeModePrefKey = (pid: string): string => `semanticCodeMode:${pid}`
const codeConsentPrefKey = (pid: string): string => `semanticCodeConsent:${pid}`
const NARRATIVE_TARGETS = new Set<NarrativeTarget>(['tour_narrative', 'overview_narrative', 'arch_labels'])

const readSavedProvider = (pid: string): SemanticProvider | null =>
  normalizeSemanticProvider(readJson(prefsFile())[providerPrefKey(pid)])

const readSavedTrackCost = (pid: string): boolean =>
  readJson(prefsFile())[trackCostPrefKey(pid)] === '1'

const writeSemanticPrefs = (pid: string, provider: SemanticProvider | null, trackCost?: boolean): void => {
  const file = prefsFile()
  const prefs = readJson(file)
  if (provider) prefs[providerPrefKey(pid)] = provider
  else delete prefs[providerPrefKey(pid)]
  if (trackCost !== undefined) {
    if (trackCost) prefs[trackCostPrefKey(pid)] = '1'
    else delete prefs[trackCostPrefKey(pid)]
  }
  writeJson(file, prefs)
}

const readSavedCodeSemantic = (pid: string): { mode: CodeSemanticMode | null; consent: boolean } => {
  const prefs = readJson(prefsFile())
  return { mode: normalizeCodeSemanticMode(prefs[codeModePrefKey(pid)]), consent: prefs[codeConsentPrefKey(pid)] === '1' }
}

const writeCodeSemanticPrefs = (pid: string, mode: CodeSemanticMode | null, consent?: boolean): void => {
  const file = prefsFile()
  const prefs = readJson(file)
  if (mode) prefs[codeModePrefKey(pid)] = mode
  if (consent !== undefined) {
    if (consent) prefs[codeConsentPrefKey(pid)] = '1'
    else delete prefs[codeConsentPrefKey(pid)]
  }
  writeJson(file, prefs)
}

const readModelRouting = (): ModelRoutingConfig =>
  parseModelRoutingPref(readJson(prefsFile())[MODEL_ROUTING_PREF_KEY])

/** Model nền (W3.6) chỉ thay model id trên đường B cùng nhà cung cấp đang chọn; đường A giữ model đã đồng ý. */
const withBackgroundModel = (
  direct: { kind: 'direct'; base_url: string; api_key: string; model: string; provider: SemanticProvider },
  pid: string,
  selected: { provider: string; id: string } | null
): typeof direct => {
  const bg = resolveBackgroundModel(readModelRouting(), pid, selected)
  return bg && selected && bg.provider === selected.provider ? { ...direct, model: bg.id } : direct
}

const forgetSemanticPrefs = (pid: string): void => {
  const file = prefsFile()
  const prefs = readJson(file)
  const keys = [providerPrefKey(pid), trackCostPrefKey(pid), codeModePrefKey(pid), codeConsentPrefKey(pid)]
  if (!keys.some((k) => k in prefs)) return
  for (const k of keys) delete prefs[k]
  writeJson(file, prefs)
}

/** Phân tích ngữ nghĩa bằng AI (W9 / 1B). Mặc định tắt theo dự án; key chỉ đọc ở đây và chỉ đi xuống engine ở đường B. */
export function registerSemanticIpc(ctx: IpcContext): void {
  const { on, api, rootOf } = ctx
  const acc = () => aiAccounts(ctx)
  const semanticRuns = new Map<string, AbortController>()
  const semanticUsage = new SemanticUsageStore()
  ctx.onProjectRemove((pid) => forgetSemanticPrefs(pid))
  on('semantic:get-settings', async (pid: string) => {
    const base = await api().aiSettings(pid)
    const provider = readSavedProvider(pid)
    const trackCost = readSavedTrackCost(pid)
    const code = readSavedCodeSemantic(pid)
    return {
      ...base,
      ...(provider ? { provider } : {}),
      ...(trackCost ? { trackCost: true } : {}),
      ...(code.mode ? { codeSemanticMode: code.mode } : {}),
      ...(code.consent ? { codeSemanticConsent: true } : {})
    }
  })
  on('semantic:set-settings', async (pid: string, settings: ProjectAiSettings) => {
    await rootOf(pid)
    const transport = settings?.transport === 'direct' || settings?.transport === 'app' ? settings.transport : null
    const a = await acc()
    if (transport) await a.ensureSelectionReady?.()
    const model = transport ? selectedModelLabel(a) : null
    const explicitProvider = normalizeSemanticProvider(settings?.provider)
    const provider = transport === 'direct' ? (explicitProvider ?? inferredDirectProvider(a)) : null
    const trackCost = typeof settings?.trackCost === 'boolean' ? settings.trackCost : undefined
    writeSemanticPrefs(pid, provider, trackCost)
    const codeMode = normalizeCodeSemanticMode(settings?.codeSemanticMode)
    const codeConsent = typeof settings?.codeSemanticConsent === 'boolean' ? settings.codeSemanticConsent : undefined
    if (codeMode || codeConsent !== undefined) writeCodeSemanticPrefs(pid, codeMode, codeConsent)
    const saved = await api().setAiSettings(pid, { enabled: settings?.enabled === true, transport, model })
    const effectiveTrackCost = trackCost ?? readSavedTrackCost(pid)
    const code = readSavedCodeSemantic(pid)
    return {
      ...saved,
      ...(provider ? { provider } : {}),
      ...(effectiveTrackCost ? { trackCost: true } : {}),
      ...(code.mode ? { codeSemanticMode: code.mode } : {}),
      ...(code.consent ? { codeSemanticConsent: true } : {})
    }
  })
  on('semantic:estimate', async (pid: string, target: SemanticTarget, noCache?: boolean, opts?: SemanticRunOptions) => {
    const codeBody = (() => {
      if (target !== 'code_semantic') return undefined
      const saved = readSavedCodeSemantic(pid)
      const gate = resolveCodeSemantic(saved.mode, saved.consent, opts)
      if (!isCodeSemanticAllowed(gate.mode, gate.consent)) {
        throw new AgentError('code_semantic_consent_required', 'Phân tích ngữ nghĩa mã nguồn tắt mặc định; cần đồng ý và chọn chế độ local_full hoặc cloud_skeleton.')
      }
      return { code_semantic_mode: gate.mode, code_semantic_consent: gate.consent }
    })()
    const estimate = await api().semanticEstimate(pid, target, noCache === true, codeBody)
    let model: string | null = null
    try {
      const a = await acc()
      await a.ensureSelectionReady?.()
      model = selectedModelLabel(a)
      const st = await api().aiSettings(pid).catch(() => null)
      if (st?.transport === 'direct') {
        const bg = resolveBackgroundModel(readModelRouting(), pid, a.getSelectedModel())
        if (bg) model = `${bg.provider} / ${bg.id}`
      }
    } catch { /* chưa chọn model: hộp thoại báo */ }
    return { ...estimate, model }
  })
  on('semantic:start', async (pid: string, target: SemanticTarget, budget?: number, noCache?: boolean, opts?: SemanticRunOptions) => {
    const settings = await api().aiSettings(pid)
    // `dedup` gộp khái niệm trùng ngay trên máy, không gửi gì: không cần bật AI, chọn model hay đồng ý.
    const local = target === 'dedup'
    if (!settings.enabled && !local) throw new AgentError('ai_disabled', 'Chưa bật phân tích bằng AI cho dự án này.')
    const savedCode = readSavedCodeSemantic(pid)
    const codeGate = target === 'code_semantic' ? resolveCodeSemantic(savedCode.mode, savedCode.consent, opts) : null
    if (codeGate && !isCodeSemanticAllowed(codeGate.mode, codeGate.consent)) {
      throw new AgentError('code_semantic_consent_required', 'Phân tích ngữ nghĩa mã nguồn tắt mặc định; cần đồng ý và chọn chế độ local_full hoặc cloud_skeleton.')
    }
    const a = await acc()
    if (!local) await a.ensureSelectionReady?.()
    let transport:
      | { kind: 'app'; model_label: string }
      | { kind: 'direct'; base_url: string; api_key: string; model: string; provider?: SemanticProvider; track_cost?: boolean }
    if (local) {
      transport = { kind: 'app', model_label: settings.model ?? '' }
    } else {
      // Người dùng đồng ý với một model cụ thể lúc bật AI: model đang chọn đã đổi thì phải đồng ý lại.
      const current = selectedModelLabel(a)
      if (settings.model !== current)
        throw new AgentError('ai_provider_changed', `Model AI đã đổi (${settings.model ?? 'chưa có'} → ${current}). Hãy đồng ý lại trước khi gửi.`)
      if (settings.transport === 'direct') {
        const routed = withBackgroundModel(await directTransport(a, readSavedProvider(pid)), pid, a.getSelectedModel())
        const trackCost = readSavedTrackCost(pid)
        transport = trackCost ? { ...routed, track_cost: true } : routed
      } else {
        transport = { kind: 'app' as const, model_label: current }
      }
    }
    const max = typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 1_000_000
    const jobId = (await api().startSemantic(pid, {
      targets: target,
      transport,
      max_tokens_budget: max,
      no_cache: noCache === true,
      ...(codeGate ? { code_semantic_mode: codeGate.mode, code_semantic_consent: codeGate.consent } : {})
    })).job_id
    if (!local && transport.kind === 'app') {
      const ac = new AbortController()
      semanticRuns.set(jobId, ac)
      const used = { input: 0, output: 0 }
      void runSemanticJob(jobId, {
        jobState: async (id) => (await api().getJob(id)).state,
        next: (id) => api().llmNext(id),
        answer: (id, chunkId, body) => api().llmAnswer(id, chunkId, body)
      }, nexComplete(a), {
        signal: ac.signal, budget: max,
        onUsage: (usage) => { used.input += usage.inputTokens; used.output += usage.outputTokens }
      })
        .catch((e) => console.warn(`[semantic] ${jobId}: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          semanticUsage.set(jobId, used.input, used.output)
          semanticRuns.delete(jobId)
        })
    }
    return { jobId }
  })
  const routingView = async (): Promise<ModelRoutingView> => {
    const cfg = readModelRouting()
    let warning: string | null = null
    try {
      const a = await acc()
      const sel = a.getSelectedModel()
      const win = sel ? a.modelRuntime.getModel(sel.provider, sel.id)?.contextWindow : undefined
      warning = ollamaContextWarning(cfg, win)
    } catch { /* chưa có model: không cảnh báo */ }
    return { ...cfg, ollamaWarning: warning }
  }
  on('semantic:get-model-routing', async () => routingView())
  on('semantic:set-model-routing', async (cfg: ModelRoutingConfig) => {
    writeJson(prefsFile(), { ...readJson(prefsFile()), [MODEL_ROUTING_PREF_KEY]: serializeModelRouting(normalizeModelRouting(cfg)) })
    return routingView()
  })
  on('semantic:narrative', async (pid: string, target: NarrativeTarget, opts?: NarrativeOptions) => {
    if (!NARRATIVE_TARGETS.has(target)) throw new AgentError('bad_param', 'Mục tiêu tường thuật không hợp lệ.')
    await rootOf(pid)
    const settings = await api().aiSettings(pid)
    if (!settings.enabled) throw new AgentError('ai_disabled', 'Chưa bật phân tích bằng AI cho dự án này.')
    const lang = opts?.lang === 'en' ? 'en' as const : 'vi' as const
    if (opts?.noCache !== true) {
      const hit = await api().narrativeCached(pid, target, lang)
      if (hit.narrative) return sanitizeNarrativeResult(hit.narrative)
    }
    if (settings.transport !== 'direct') {
      throw new AgentError('ai_transport_unavailable', 'Tường thuật AI cần đường kết nối trực tiếp để sinh bản mới; hãy đổi đường kết nối trong cài đặt AI (bản đã lưu vẫn xem được).')
    }
    const a = await acc()
    await a.ensureSelectionReady?.()
    const current = selectedModelLabel(a)
    if (settings.model !== current) {
      throw new AgentError('ai_provider_changed', `Model AI đã đổi (${settings.model ?? 'chưa có'} → ${current}). Hãy đồng ý lại trước khi gửi.`)
    }
    const routed = withBackgroundModel(await directTransport(a, readSavedProvider(pid)), pid, a.getSelectedModel())
    const trackCost = readSavedTrackCost(pid)
    const budgetRaw = opts?.maxTokensBudget
    const budget = typeof budgetRaw === 'number' && Number.isFinite(budgetRaw)
      ? Math.min(200_000, Math.max(512, Math.floor(budgetRaw)))
      : 16_000
    const res = await api().narrativeGenerate(pid, {
      target,
      transport: trackCost ? { ...routed, track_cost: true } : routed,
      lang,
      no_cache: true,
      max_tokens_budget: budget
    })
    return sanitizeNarrativeResult(res)
  })
  // Chờ main ghi usage xong: engine có thể báo job done trước khi .finally của runSemanticJob chạy.
  on('semantic:usage', async (jobId: string) => semanticUsage.wait(jobId))
  on('semantic:cancel', async (jobId: string) => {
    semanticRuns.get(jobId)?.abort()
    await api().cancelJob(jobId)
  })
}
