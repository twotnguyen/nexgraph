import type { ProjectAiSettings, SemanticProvider, SemanticTarget } from '@nexgraph/contracts/graph-types'
import { AgentError } from '../agent/session'
import { directTransport, inferredDirectProvider, nexComplete, normalizeSemanticProvider, selectedModelLabel } from './semantic-models'
import { runSemanticJob } from './semantic-runner'
import { SemanticUsageStore } from './semantic-usage'
import type { IpcContext } from '../../platform/ipc-context'
import { prefsFile, readJson } from '../../platform/prefs'
import { writeJson } from '../../platform/settings'
import { aiAccounts } from '../agent/ipc'

const providerPrefKey = (pid: string): string => `semanticProvider:${pid}`
const trackCostPrefKey = (pid: string): string => `semanticTrackCost:${pid}`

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

const forgetSemanticPrefs = (pid: string): void => {
  const file = prefsFile()
  const prefs = readJson(file)
  if (!(providerPrefKey(pid) in prefs) && !(trackCostPrefKey(pid) in prefs)) return
  delete prefs[providerPrefKey(pid)]
  delete prefs[trackCostPrefKey(pid)]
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
    return {
      ...base,
      ...(provider ? { provider } : {}),
      ...(trackCost ? { trackCost: true } : {})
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
    const saved = await api().setAiSettings(pid, { enabled: settings?.enabled === true, transport, model })
    const effectiveTrackCost = trackCost ?? readSavedTrackCost(pid)
    return {
      ...saved,
      ...(provider ? { provider } : {}),
      ...(effectiveTrackCost ? { trackCost: true } : {})
    }
  })
  on('semantic:estimate', async (pid: string, target: SemanticTarget, noCache?: boolean) => {
    const estimate = await api().semanticEstimate(pid, target, noCache === true)
    let model: string | null = null
    try {
      const a = await acc()
      await a.ensureSelectionReady?.()
      model = selectedModelLabel(a)
    } catch { /* chưa chọn model: hộp thoại báo */ }
    return { ...estimate, model }
  })
  on('semantic:start', async (pid: string, target: SemanticTarget, budget?: number, noCache?: boolean) => {
    const settings = await api().aiSettings(pid)
    // `dedup` gộp khái niệm trùng ngay trên máy, không gửi gì: không cần bật AI, chọn model hay đồng ý.
    const local = target === 'dedup'
    if (!settings.enabled && !local) throw new AgentError('ai_disabled', 'Chưa bật phân tích bằng AI cho dự án này.')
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
        const direct = await directTransport(a, readSavedProvider(pid))
        const trackCost = readSavedTrackCost(pid)
        transport = trackCost ? { ...direct, track_cost: true } : direct
      } else {
        transport = { kind: 'app' as const, model_label: current }
      }
    }
    const max = typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? Math.floor(budget) : 1_000_000
    const jobId = (await api().startSemantic(pid, { targets: target, transport, max_tokens_budget: max, no_cache: noCache === true })).job_id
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
  // Chờ main ghi usage xong: engine có thể báo job done trước khi .finally của runSemanticJob chạy.
  on('semantic:usage', async (jobId: string) => semanticUsage.wait(jobId))
  on('semantic:cancel', async (jobId: string) => {
    semanticRuns.get(jobId)?.abort()
    await api().cancelJob(jobId)
  })
}
