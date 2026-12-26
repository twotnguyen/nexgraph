import { createHash, randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { setTimeout as delay } from 'node:timers/promises'
import {
  normalizeConsentTarget, sameConsentTarget,
  type AiConsentTarget, type AuthEventView, type AuthPromptView, type CustomProvider,
  type LocalModelInfo, type ModelInfo, type ProviderInfo
} from '@nexgraph/contracts/agent-types'
import type { SemanticProvider } from '@nexgraph/contracts/graph-types'
import { readJson, writeJson, type SecretStore } from '../../platform/settings'
import type { AccountDevHooks } from '../../platform/ipc-context'
import { contextTooSmall } from './context-window'
import { NexHttpError, type NexAttemptState, type NexIntegration, type NexModelEntry, type NexOAuthAttempt } from './nex/client'
import type { NexProvider } from './nex/config'
import { NEX_FREE_ACCOUNT_ID, NEX_FREE_ENDPOINT, nexAccountEndpoint } from './nex/destination'
import type { NexGenerateRequest, NexGenerateResult } from './nex/generate'
import { AgentError, classifyProviderError, rememberSecret, scrub } from './session'
import type { AgentModel, AgentModelLookup } from './types'

export type { AccountDevHooks }

/** Cầu nối tới OpenCode 2.4.1 sidecar cho AccountService (test có thể truyền bản giả). */
export type AccountNexBackend = {
  listIntegrations(): Promise<NexIntegration[]>
  listModels(): Promise<NexModelEntry[]>
  defaultModel(): Promise<{ providerID: string; id: string } | null>
  startOAuth(providerId: string, methodId: string, answers?: Record<string, unknown>): Promise<NexOAuthAttempt>
  oauthStatus(providerId: string, attemptId: string): Promise<NexAttemptState>
  completeOAuth(providerId: string, attemptId: string, code?: string): Promise<void>
  cancelOAuth(providerId: string, attemptId: string): Promise<void>
  removeCredential(credentialId: string): Promise<void>
  generate(req: NexGenerateRequest, customProvider?: NexProvider | null): Promise<NexGenerateResult>
  /** Thông báo khi API key trong safeStorage thay đổi để sidecar tài khoản khởi động lại với env mới. */
  onCredentialsChanged?(): Promise<void> | void
}

export type AccountDeps = {
  dataDir: string
  prefsFile: string
  secrets: SecretStore
  isPackaged?: boolean
  openExternal(url: string): void
  /** Sự kiện đăng nhập (auth_url, device_code…) gửi xuống renderer. */
  notify(event: AuthEventView): void
  /** Thông báo không thuộc luồng đăng nhập (ví dụ sau Đăng xuất). */
  notice(message: string): void
  /** Catalog model hoặc lựa chọn model đổi ở main: renderer tải lại danh sách. */
  modelsChanged(providerId: string): void
  /** Câu hỏi đăng nhập hiện ở renderer; trả về chuỗi nhập, `null` khi renderer huỷ. */
  ask(prompt: AuthPromptView): Promise<string | null>
  /** Gọi khi consent của một provider bị thu hồi (đăng xuất, đổi/xoá API key). */
  onConsentRevoked?(providerId: string): void
  /** Backend Nex (OpenCode 2.4.1 sidecar). */
  nex?: AccountNexBackend
  /** Hook kiểm thử do lớp khởi tạo truyền vào; vắng ở bản đóng gói. */
  devHooks?: AccountDevHooks
}

type BuiltinProviderDef = {
  id: string
  label: string
  baseUrl: string
  envVars: readonly string[]
  apiKey: boolean
  oauth: boolean
  oauthMethodId?: string
  freeTierCapable?: boolean
  local?: boolean
  openaiCompatible?: boolean
  /** 1B: giao thức REST đường B hỗ trợ gọi trực tiếp từ engine (0 SDK). */
  directProvider?: SemanticProvider
  description?: string
}

/**
 * Danh mục nhà cung cấp tích hợp đi qua OpenCode 2.4.1 (ADR 0029 — R2c).
 * API key luôn nằm mã hoá trong Electron `safeStorage`, chỉ bơm qua biến môi trường khi chạy sidecar,
 * không bao giờ ghi plaintext vào bảng `credential` của `opencode.db`.
 */
export const BUILTIN_PROVIDERS: readonly BuiltinProviderDef[] = [
  {
    id: 'opencode',
    label: 'OpenCode Console',
    baseUrl: 'https://opencode.ai/inference/openai/v1',
    envVars: ['OPENCODE_API_KEY'],
    apiKey: true,
    oauth: true,
    oauthMethodId: 'device',
    freeTierCapable: true,
    openaiCompatible: true,
    directProvider: 'openai_compat',
    description: 'OpenCode Console: model miễn phí không cần đăng nhập, tài khoản OpenCode hoặc API key'
  },
  {
    id: 'opencode-go',
    label: 'OpenCode Go',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    envVars: ['OPENCODE_API_KEY'],
    apiKey: true,
    oauth: false,
    openaiCompatible: true,
    directProvider: 'openai_compat',
    description: 'Gói OpenCode Go: dùng API key OpenCode, model lấy từ danh mục của OpenCode'
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    envVars: ['OPENAI_API_KEY'],
    apiKey: true,
    oauth: true,
    oauthMethodId: 'chatgpt-token-sharing',
    openaiCompatible: true,
    directProvider: 'openai_compat',
    description: 'API key hoặc tài khoản ChatGPT đủ điều kiện'
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    envVars: ['ANTHROPIC_API_KEY'],
    apiKey: true,
    oauth: false,
    directProvider: 'anthropic',
    description: 'Claude qua Anthropic API key'
  },
  {
    id: 'google',
    label: 'Google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    envVars: ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
    apiKey: true,
    oauth: false,
    directProvider: 'gemini',
    description: 'Gemini API key từ Google AI Studio; quota theo dự án'
  },
  {
    id: 'github-copilot',
    label: 'GitHub Copilot',
    baseUrl: 'https://api.githubcopilot.com',
    envVars: ['COPILOT_GITHUB_TOKEN'],
    apiKey: false,
    oauth: true,
    oauthMethodId: 'device',
    description: 'Đăng nhập tài khoản GitHub Copilot qua trình duyệt'
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    envVars: ['OPENROUTER_API_KEY'],
    apiKey: true,
    oauth: false,
    openaiCompatible: true,
    directProvider: 'openai_compat',
    description: 'Model miễn phí và trả phí theo tài khoản OpenRouter'
  },
  {
    id: 'xai',
    label: 'xAI',
    baseUrl: 'https://api.x.ai/v1',
    envVars: ['XAI_API_KEY'],
    apiKey: true,
    oauth: false,
    openaiCompatible: true,
    directProvider: 'openai_compat',
    description: 'Grok qua xAI API key'
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    envVars: ['LMSTUDIO_API_KEY'],
    apiKey: true,
    oauth: false,
    local: true,
    openaiCompatible: true,
    directProvider: 'openai_compat'
  },
  {
    id: 'ollama',
    label: 'Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    envVars: [],
    apiKey: false,
    oauth: false,
    local: true,
    openaiCompatible: true,
    directProvider: 'openai_compat'
  }
]

const BUILTIN_BY_ID = new Map(BUILTIN_PROVIDERS.map((p) => [p.id, p]))

/**
 * 1B [NEX-appkey-compat]: phân loại chính xác provider built-in (đặc biệt `anthropic` và `google`)
 * để Đường A (Nex/OpenCode) truyền đúng native provider + env API key, không ép về `openai-compatible`,
 * và Đường B (DirectTransport) chọn đúng 1 trong 3 adapter REST (`openai_compat` | `anthropic` | `gemini`).
 */
export function classifyProvider(providerId: string): {
  builtin: boolean
  nativeApi: string
  directProvider: SemanticProvider | null
  baseUrl: string | null
  usesCustomCompat: boolean
} {
  const def = BUILTIN_BY_ID.get(providerId)
  if (!def) {
    return { builtin: false, nativeApi: 'openai-completions', directProvider: 'openai_compat', baseUrl: null, usesCustomCompat: true }
  }
  return {
    builtin: true,
    nativeApi: def.openaiCompatible ? 'openai-completions' : def.id,
    directProvider: def.directProvider ?? null,
    baseUrl: def.baseUrl,
    usesCustomCompat: false
  }
}

/** Danh sách mọi tên biến môi trường chứa khoá nhà cung cấp mà NexGraph có thể bơm cho sidecar (dùng cho plugin lọc env H-01). */
export const ALL_PROVIDER_KEY_ENV_VARS: readonly string[] = [
  ...new Set(BUILTIN_PROVIDERS.flatMap((p) => p.envVars))
]

/** Mặc định cho provider OpenAI-compatible chưa khai báo: cửa sổ 128k, đầu ra 4096. */
export const CUSTOM_CONTEXT_WINDOW = 128_000
export const CUSTOM_MAX_TOKENS = 4096
export const CUSTOM_MODEL_SPEC = (id: string, limits?: { contextWindow?: number; maxTokens?: number }) => ({
  id, name: id, reasoning: false, input: ['text', 'image'] as ('text' | 'image')[],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: limits?.contextWindow ?? CUSTOM_CONTEXT_WINDOW,
  maxTokens: limits?.maxTokens ?? CUSTOM_MAX_TOKENS
})

const OLLAMA_ID = 'ollama-local'
const OLLAMA_DEFAULT = 'http://127.0.0.1:11434/v1'
const BLOCKED_INTEGRATIONS = new Set(['claude-agent'])
const BLOCKED_OAUTH = new Set(['anthropic', 'claude-agent'])
const PREFERRED_FREE_MODELS = ['big-pickle', 'deepseek-v4.1-flash-free', 'muse-spark-1.3-contributor-free', 'mimo-v2.6-flash-free']
const finitePositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0

/** Local provider chỉ dùng địa chỉ loopback tường minh, không đọc URL do mô hình cung cấp. */
export function localBaseUrl(raw = OLLAMA_DEFAULT): string {
  let url: URL
  try { url = new URL(raw.trim()) } catch { throw badUrl('Địa chỉ Ollama không hợp lệ') }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash || !['/', '/v1', '/v1/'].includes(url.pathname)) {
    throw badUrl('Ollama local cần địa chỉ localhost, 127.0.0.1 hoặc ::1 và đường dẫn /v1')
  }
  return `${url.origin}/v1`
}

async function ollamaRequest(baseUrl: string, path: string, body?: object): Promise<Record<string, unknown>> {
  const response = await fetch(`${new URL(baseUrl).origin}/api/${path}`, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(12_000),
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
  })
  if (!response.ok) throw new AgentError('ai_unreachable', `Ollama trả về HTTP ${response.status}`)
  const text = await response.text()
  if (text.length > 2_000_000) throw new AgentError('too_large', 'Danh sách Ollama vượt giới hạn')
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badUrl('Ollama trả về dữ liệu không hợp lệ')
  return value as Record<string, unknown>
}

/**
 * `context_length` từ `GET {baseUrl}/models` (OpenRouter, vLLM, LM Studio…) khi người dùng để trống ô context window.
 */
export async function discoverContextWindow(baseUrl: string, model: string, apiKey?: string, isPackaged = false): Promise<number | undefined> {
  let url: URL
  try { url = new URL('models', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`) } catch { return undefined }
  const local = isLocalHost(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && devHttpAllowed(isPackaged))) return undefined
  if (!apiKey && !local) return undefined
  try {
    const response = await fetch(url, {
      redirect: 'error', signal: AbortSignal.timeout(2500),
      ...(apiKey ? { headers: { authorization: `Bearer ${apiKey}` } } : {})
    })
    if (!response.ok) return undefined
    const text = (await response.text()).slice(0, 2_000_000)
    const value: unknown = JSON.parse(text)
    const data = value && typeof value === 'object' ? (value as { data?: unknown }).data : undefined
    if (!Array.isArray(data)) return undefined
    const entry = data.find((item) => !!item && typeof item === 'object' && (item as { id?: unknown }).id === model) as Record<string, unknown> | undefined
    for (const field of ['context_length', 'context_window'] as const) {
      const found = entry?.[field]
      if (finitePositive(found) && Number.isInteger(found) && found <= 10_000_000) return found
    }
    return undefined
  } catch { return undefined }
}

const isCustom = (v: unknown): v is CustomProvider =>
  !!v && typeof v === 'object' && typeof (v as CustomProvider).id === 'string' &&
  typeof (v as CustomProvider).label === 'string' && typeof (v as CustomProvider).baseUrl === 'string' &&
  typeof (v as CustomProvider).model === 'string'

const BASE_URL = /^https:\/\/[^\s/]+/i
const PROVIDER_ID = /^[\w.-]{1,64}$/
/** SEC-09 / M-05: cờ cho phép HTTP loopback chỉ hiệu lực ở bản chưa đóng gói (`isPackaged === false`); không mở lại qua `NEXGRAPH_SMOKE`. */
export function devHttpAllowed(isPackaged = false, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isPackaged) return false
  return /^(1|true)$/i.test(env.NEXGRAPH_ALLOW_HTTP_PROVIDER ?? '')
}
let smokeLoopbackOrigin: string | null = null
/** Chỉ dùng nội bộ cho harness `smoke()` trong `main/index.ts`: cấp phép đúng 1 origin `http://127.0.0.1:<port>` của máy chủ giả lập. */
export function registerSmokeLoopbackOrigin(rawUrl: string | null): void {
  if (!rawUrl) {
    smokeLoopbackOrigin = null
    return
  }
  try {
    const parsed = new URL(rawUrl.trim())
    smokeLoopbackOrigin = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' ? parsed.origin : null
  } catch {
    smokeLoopbackOrigin = null
  }
}
const badUrl = (message: string): AgentError => new AgentError('bad_param', message)

const isLocalHost = (host: string): boolean => {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '::1'
}

function isBlockedIp(address: string): boolean {
  const a = address.toLowerCase().split('%')[0]
  if (a.startsWith('::ffff:')) return isBlockedIp(a.slice(7))
  if (a.includes(':')) {
    if (a === '::' || a === '::1') return true
    if (/^f[cd][0-9a-f]{2}:/.test(a)) return true
    if (/^fe[89ab][0-9a-f]:/.test(a)) return true
    return false
  }
  const v4 = a.split('.').map(Number)
  if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [x, y] = v4
  return x === 0 || x === 10 || x === 127 || x === 169 && y === 254 || x === 172 && y >= 16 && y <= 31 || x === 192 && y === 168 || x === 100 && y >= 64 && y <= 127
}

export async function validateBaseUrl(raw: string, isPackaged = false): Promise<string> {
  let url: URL
  try { url = new URL(raw.trim()) } catch { throw badUrl('Base URL không hợp lệ') }
  if (url.username || url.password) throw badUrl('Base URL không được chứa thông tin đăng nhập')
  const local = isLocalHost(url.hostname)
  const smokeExact = url.protocol === 'http:' && smokeLoopbackOrigin !== null && url.origin === smokeLoopbackOrigin
  const allowHttp = devHttpAllowed(isPackaged) || smokeExact
  if (url.protocol === 'http:') {
    if (!allowHttp || !local) throw badUrl('Base URL phải dùng HTTPS (HTTP chỉ cho localhost khi bật cờ dev)')
  } else if (url.protocol !== 'https:') throw badUrl('Base URL phải bắt đầu bằng https://')
  if (local && allowHttp) return url.origin
  let addresses: { address: string }[]
  try { addresses = await lookup(url.hostname, { all: true }) } catch { throw badUrl('Không phân giải được tên máy chủ của Base URL') }
  if (addresses.length === 0 || addresses.some((a) => isBlockedIp(a.address)))
    throw badUrl('Base URL trỏ tới địa chỉ IP riêng hoặc link-local nên bị từ chối')
  return url.origin
}

const cancelled = (): AgentError => new AgentError('ai_cancelled', 'Đã huỷ đăng nhập')

const toAgentError = (e: unknown): AgentError => {
  if (e instanceof AgentError) return e
  const msg = e instanceof Error ? e.message : String(e)
  if (/\babort|cancel|huỷ/i.test(msg)) return cancelled()
  return new AgentError('ai_error', `Đăng nhập thất bại (${scrub(msg)})`)
}

function normalizeInputModalities(raw: readonly string[] | undefined): ('text' | 'image')[] {
  if (!raw || raw.length === 0) return ['text']
  const out: ('text' | 'image')[] = ['text']
  if (raw.some((item) => item === 'image' || item.startsWith('image/'))) out.push('image')
  return out
}

function isFreeOpencodeEntry(entry: NexModelEntry): boolean {
  if (entry.providerID !== 'opencode') return false
  if (entry.cost && entry.cost.input === 0 && entry.cost.output === 0) return true
  return entry.id === 'big-pickle' || entry.id.endsWith('-free')
}

function parseDeviceCode(instructions?: string): string | undefined {
  if (!instructions) return undefined
  return /(?:code|mã)\s*[:]\s*([A-Za-z0-9][A-Za-z0-9-]{3,})/i.exec(instructions)?.[1]
}

/**
 * Tài khoản AI của NexGraph chạy hoàn toàn trên OpenCode 2.6.7 (Nex, ADR 0029 — R2c).
 * - API key luôn lưu mã hoá trong Electron `safeStorage`, chỉ truyền cho sidecar qua biến môi trường.
 * - OAuth (ChatGPT, GitHub Copilot, OpenCode Console…) đi qua integration API của OpenCode.
 * - Model miễn phí OpenCode (`opencode/big-pickle`, `*-free`) là mặc định khi người dùng chưa cấu hình tài khoản.
 * - Consent gắn chặt theo `(projectId, provider, baseUrl, accountId, freeTier)` và tự xoá khi đăng xuất (`[NEX-consent-identity]`).
 */
export class AccountService {
  readonly modelRuntime: AgentModelLookup
  private readonly safeCustoms = new Map<string, CustomProvider>()
  private nexIntegrations: NexIntegration[] = []
  private nexModels: NexModelEntry[] = []
  private nexDefaultModel: { providerID: string; id: string } | null = null
  private catalogLoaded = false
  private catalogRefresh: Promise<void> | null = null
  private loginAbort: AbortController | null = null
  private loginProvider: string | null = null
  private loginAttempt: { providerId: string; attemptId: string } | null = null

  private constructor(private readonly deps: AccountDeps) {
    this.modelRuntime = {
      getModel: (provider: string, id: string) => this.resolveAgentModel(provider, id)
    }
  }

  static async create(deps: AccountDeps): Promise<AccountService> {
    const svc = new AccountService(deps)
    svc.migrate()
    svc.installationId()
    // Cấu hình cũ từng lưu http công khai/IP riêng: bỏ qua, không đăng ký và không gắn key.
    for (const c of svc.customs()) {
      try {
        if (c.kind === 'ollama') localBaseUrl(c.baseUrl)
        else await validateBaseUrl(c.baseUrl, deps.isPackaged ?? false)
        svc.safeCustoms.set(c.id, c)
      } catch { /* provider không an toàn */ }
    }
    // Ghi nhận mọi khoá đã lưu để che khi scrub lỗi.
    for (const id of deps.secrets.ids()) {
      const key = deps.secrets.get(id)
      if (key) rememberSecret(key)
    }
    return svc
  }

  /**
   * Nạp lại danh mục integration, model và model mặc định từ OpenCode sidecar (best-effort).
   * Thường được gọi ngay sau khi đổi credential/cấu hình, nên lượt đang chạy (đọc trạng thái cũ) không
   * được tính: chờ nó xong rồi nạp lượt mới, các lời gọi cùng chờ dùng chung lượt mới đó.
   */
  async refreshCatalog(): Promise<void> {
    if (this.catalogRefresh) await this.catalogRefresh
    await this.loadCatalog()
  }

  /** Single-flight: chỉ cần "có danh mục" thì bám vào lượt đang chạy. */
  private loadCatalog(): Promise<void> {
    this.catalogRefresh ??= this.refreshCatalogOnce().finally(() => { this.catalogRefresh = null })
    return this.catalogRefresh
  }

  private async refreshCatalogOnce(): Promise<void> {
    const nex = this.deps.nex
    if (!nex) return
    try {
      const integrations = await nex.listIntegrations().catch(() => null)
      let models: NexModelEntry[]
      let defaultModel: typeof this.nexDefaultModel
      // `/api/model` có thể trả snapshot trước khi plugin nhà cung cấp nạp xong.
      for (let retries = 0; ; retries++) {
        const snapshot = await Promise.all([
          nex.listModels().catch(() => []),
          nex.defaultModel().catch(() => null)
        ])
        models = snapshot[0]
        defaultModel = snapshot[1]
        if (!integrations || models.length || defaultModel || retries === 3) break
        await delay(250)
      }
      if (integrations) {
        this.nexIntegrations = integrations
        this.syncPersistedOAuthProviders()
      }
      this.nexModels = models
      this.nexDefaultModel = defaultModel
      this.catalogLoaded = integrations !== null || models.length > 0
    } catch { /* sidecar chưa sẵn sàng: giữ cache hiện tại */ }
  }

  private persistedOAuthProviders(): string[] {
    const raw = readJson(this.deps.prefsFile).aiOAuthProviders
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string' && !BLOCKED_OAUTH.has(item)) : []
  }

  private syncPersistedOAuthProviders(): void {
    const live = [...new Set(
      this.nexIntegrations
        .filter((item) => !BLOCKED_OAUTH.has(item.id) && item.connections.some((c) => c.type === 'credential' && typeof c.id === 'string' && !!c.id))
        .map((item) => item.id)
    )].sort()
    const prev = [...new Set(this.persistedOAuthProviders())].sort()
    if (live.length === prev.length && live.every((id, idx) => id === prev[idx])) return
    const prefs = readJson(this.deps.prefsFile)
    if (live.length > 0) writeJson(this.deps.prefsFile, { ...prefs, aiOAuthProviders: live })
    else {
      delete prefs.aiOAuthProviders
      writeJson(this.deps.prefsFile, prefs)
    }
  }

  // ----- nhà cung cấp tuỳ chỉnh (prefs.json, không bí mật) -----

  private customs(): CustomProvider[] {
    const list = readJson(this.deps.prefsFile).aiCustomProviders
    return Array.isArray(list) ? list.filter(isCustom) : []
  }

  private saveCustoms(list: CustomProvider[]): void {
    writeJson(this.deps.prefsFile, { ...readJson(this.deps.prefsFile), aiCustomProviders: list })
  }

  private installationId(): string {
    const prefs = readJson(this.deps.prefsFile)
    if (typeof prefs.aiInstallationId === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(prefs.aiInstallationId))
      return prefs.aiInstallationId
    const id = randomUUID()
    writeJson(this.deps.prefsFile, { ...prefs, aiInstallationId: id })
    return id
  }

  async forgetOpenAiRegistration(): Promise<void> {
    if (this.loginAbort) throw new AgentError('bad_param', 'Hãy hủy đăng nhập đang chờ trước')
    if (this.isUsingOAuth('openai')) throw new AgentError('bad_param', 'Hãy đăng xuất ChatGPT trước khi chọn tài khoản hoặc workspace khác')
    this.revokeConsent('openai')
  }

  private accountGeneration(provider: string, rotate = false): string {
    const prefs = readJson(this.deps.prefsFile)
    const ids = prefs.aiAccountIds && typeof prefs.aiAccountIds === 'object' && !Array.isArray(prefs.aiAccountIds)
      ? prefs.aiAccountIds as Record<string, unknown> : {}
    if (!rotate && typeof ids[provider] === 'string') return ids[provider] as string
    const id = randomUUID()
    writeJson(this.deps.prefsFile, { ...prefs, aiAccountIds: { ...ids, [provider]: id } })
    return id
  }

  private activeOAuthConnection(providerId: string): { id: string; label: string } | null {
    const integration = this.nexIntegrations.find((item) => item.id === providerId)
    const conn = integration?.connections.find((c) => c.type === 'credential' && typeof c.id === 'string' && !!c.id)
    if (!conn?.id) return null
    return { id: String(conn.id), label: String(conn.label ?? conn.name ?? '') }
  }

  isUsingOAuth(providerId: string): boolean {
    if (BLOCKED_OAUTH.has(providerId)) return false
    if (this.catalogLoaded) return this.activeOAuthConnection(providerId) !== null
    return this.activeOAuthConnection(providerId) !== null || this.persistedOAuthProviders().includes(providerId)
  }

  /** true khi model là model miễn phí OpenCode chưa đăng nhập (không có API key và không có tài khoản OAuth OpenCode). */
  isFreeOpencodeModel(selected: { provider: string; id: string } | null): boolean {
    if (!selected || selected.provider !== 'opencode') return false
    if (this.isUsingOAuth('opencode') || this.deps.secrets.get('opencode') != null) return false
    const entry = this.nexModels.find((m) => m.providerID === 'opencode' && m.id === selected.id)
    if (entry) return isFreeOpencodeEntry(entry)
    return selected.id === 'big-pickle' || selected.id.endsWith('-free')
  }

  /** Định danh tài khoản ổn định cho `[NEX-consent-identity]`: tách biệt hai tài khoản cùng provider và tầng miễn phí vs trả phí. */
  accountIdentityFor(provider: string): string {
    const oauth = this.activeOAuthConnection(provider)
    if (oauth && !BLOCKED_OAUTH.has(provider)) {
      return createHash('sha256')
        .update(this.accountGeneration(provider))
        .update('\0oauth:')
        .update(oauth.id)
        .update(':')
        .update(oauth.label)
        .digest('hex')
    }
    const key = this.deps.secrets.get(provider)
    if (provider === 'opencode' && !key) return NEX_FREE_ACCOUNT_ID
    return createHash('sha256')
      .update(this.accountGeneration(provider))
      .update('\0key:')
      .update(key ?? '')
      .digest('hex')
  }

  /** Xoá sạch toàn bộ consent đã cấp cho `provider` (cả trên prefs đĩa lẫn trong bộ nhớ) và xoay thế hệ tài khoản. */
  revokeConsent(provider: string): void {
    this.accountGeneration(provider, true)
    const prefs = readJson(this.deps.prefsFile)
    if (Array.isArray(prefs.aiConsent)) {
      const kept = (prefs.aiConsent as unknown[]).filter((raw) => {
        if (typeof raw !== 'string') return false
        try {
          const parsed = JSON.parse(raw) as unknown
          return !(Array.isArray(parsed) && parsed[1] === provider)
        } catch {
          return true
        }
      })
      writeJson(this.deps.prefsFile, { ...prefs, aiConsent: kept })
    }
    this.deps.onConsentRevoked?.(provider)
  }

  sessionIdentity(): string {
    const selected = this.getSelectedModel()
    return selected ? JSON.stringify([selected.provider, this.accountIdentityFor(selected.provider), this.isUsingOAuth(selected.provider)]) : ''
  }

  /**
   * Biến môi trường API key cho các nhà cung cấp built-in (lấy từ Electron `safeStorage`, chỉ truyền cho sidecar lúc chạy).
   * Bỏ qua provider không hỗ trợ API key (`apiKey: false`), provider đang đăng nhập bằng OAuth,
   * và tránh `opencode-go` ghi đè hoặc che khuất phiên OAuth / key của `opencode`.
   */
  builtinProviderEnv(): Record<string, string> {
    const env: Record<string, string> = {}
    const selectedProvider = this.getSelectedModel()?.provider ?? null
    const ordered = [...BUILTIN_PROVIDERS].sort((a, b) => {
      if (a.id === selectedProvider) return 1
      if (b.id === selectedProvider) return -1
      return 0
    })
    for (const def of ordered) {
      if (!def.apiKey || !def.envVars.length || this.isUsingOAuth(def.id)) continue
      // Tránh `opencode-go` (dùng chung OPENCODE_API_KEY) che khuất phiên OAuth của `opencode`.
      if (def.id === 'opencode-go' && this.isUsingOAuth('opencode') && selectedProvider !== 'opencode-go') continue
      const key = this.deps.secrets.get(def.id)
      if (!key) continue
      rememberSecret(key)
      for (const name of def.envVars) {
        if (env[name] !== undefined && def.id !== selectedProvider) continue
        env[name] = key
      }
    }
    return env
  }

  /** Danh sách provider built-in hiện sẽ được bơm API key qua `builtinProviderEnv()`. */
  builtinEnvProviderIds(): string[] {
    const ids: string[] = []
    const selectedProvider = this.getSelectedModel()?.provider ?? null
    for (const def of BUILTIN_PROVIDERS) {
      if (!def.apiKey || !def.envVars.length || this.isUsingOAuth(def.id)) continue
      if (def.id === 'opencode-go' && this.isUsingOAuth('opencode') && selectedProvider !== 'opencode-go') continue
      if (this.deps.secrets.get(def.id)) ids.push(def.id)
    }
    return ids
  }

  isCustomProvider(providerId: string): boolean {
    return this.safeCustoms.has(providerId) || this.customs().some((c) => c.id === providerId)
  }

  hasStoredApiKey(providerId: string): boolean {
    return this.deps.secrets.get(providerId) != null
  }

  /** Xoá lựa chọn model mặc định trong prefs nếu đang trỏ tới `providerId` (hoặc mọi provider khi không truyền). */
  clearSelectedModel(providerId?: string): void {
    const sel = this.explicitSelectedModel()
    if (!sel) return
    if (providerId && sel.provider !== providerId) return
    const prefs = readJson(this.deps.prefsFile)
    delete prefs.aiSelectedModel
    delete prefs.nexSelectedModel
    writeJson(this.deps.prefsFile, prefs)
  }

  notifyModelsChanged(providerId: string): void {
    this.deps.modelsChanged(providerId)
  }

  /** Model miễn phí mặc định của OpenCode (đọc động từ `/api/model/default` và `/api/model`). */
  defaultFreeModel(): { provider: string; id: string } | null {
    const defaultModel = this.nexDefaultModel
    if (defaultModel && defaultModel.providerID === 'opencode') {
      const entry = this.nexModels.find((m) => m.providerID === 'opencode' && m.id === defaultModel.id)
      if (!entry || isFreeOpencodeEntry(entry)) {
        return { provider: 'opencode', id: defaultModel.id }
      }
    }
    const freeEntries = this.nexModels.filter(isFreeOpencodeEntry)
    if (freeEntries.length === 0) return null
    for (const preferred of PREFERRED_FREE_MODELS) {
      const hit = freeEntries.find((m) => m.id === preferred)
      if (hit) return { provider: 'opencode', id: hit.id }
    }
    return { provider: 'opencode', id: freeEntries[0].id }
  }

  /** Đảm bảo có model đang chọn (nạp danh mục từ sidecar nếu chưa có lựa chọn tường minh để lấy model miễn phí mặc định). */
  async ensureSelectionReady(): Promise<{ provider: string; id: string } | null> {
    const explicit = this.explicitSelectedModel()
    if (explicit) {
      if (!this.catalogLoaded && !this.safeCustoms.has(explicit.provider)) await this.refreshCatalog()
      return explicit
    }
    if (this.catalogLoaded) {
      const selected = this.defaultFreeModel()
      if (selected) return selected
    }
    await this.refreshCatalog()
    return this.defaultFreeModel()
  }

  private explicitSelectedModel(): { provider: string; id: string } | null {
    const prefs = readJson(this.deps.prefsFile)
    const s = prefs.nexSelectedModel ?? prefs.aiSelectedModel
    if (!s || typeof s !== 'object') return null
    const { provider, id } = s as { provider?: unknown; id?: unknown }
    if (typeof provider !== 'string' || typeof id !== 'string') return null
    if (BLOCKED_INTEGRATIONS.has(provider)) return null
    return { provider, id }
  }

  getSelectedModel(): { provider: string; id: string } | null {
    return this.explicitSelectedModel() ?? this.defaultFreeModel()
  }

  /** Cùng nguồn sự thật với `getSelectedModel()` sau khi hợp nhất về runtime Nex duy nhất. */
  nexSelectedModel(): { provider: string; id: string } | null {
    return this.getSelectedModel()
  }

  private resolveAgentModel(provider: string, id: string): AgentModel | undefined {
    if (BLOCKED_INTEGRATIONS.has(provider)) return undefined
    const custom = this.safeCustoms.get(provider)
    if (custom) {
      if (custom.model !== id) return undefined
      return {
        provider: custom.id,
        id: custom.model,
        name: custom.model,
        baseUrl: custom.baseUrl,
        api: 'openai-completions',
        reasoning: false,
        input: ['text', 'image'],
        cost: { input: custom.cost?.input ?? 0, output: custom.cost?.output ?? 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: custom.contextWindow ?? CUSTOM_CONTEXT_WINDOW,
        maxTokens: custom.maxTokens ?? CUSTOM_MAX_TOKENS
      }
    }
    const entry = this.nexModels.find((m) => m.providerID === provider && m.id === id)
    const def = BUILTIN_BY_ID.get(provider)
    if (!entry && !def) return undefined
    const free = this.isFreeOpencodeModel({ provider, id })
    const oauth = this.isUsingOAuth(provider)
    const baseUrl = free ? NEX_FREE_ENDPOINT : oauth ? nexAccountEndpoint(provider) : (def?.baseUrl ?? nexAccountEndpoint(provider))
    if (entry) {
      return {
        provider,
        id: entry.id,
        name: entry.name ?? entry.id,
        baseUrl,
        api: def?.openaiCompatible ? 'openai-completions' : provider,
        reasoning: entry.capabilities?.reasoning ?? false,
        input: normalizeInputModalities(entry.capabilities?.input),
        cost: { input: entry.cost?.input ?? 0, output: entry.cost?.output ?? 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: entry.limit?.context ?? CUSTOM_CONTEXT_WINDOW,
        maxTokens: entry.limit?.output ?? CUSTOM_MAX_TOKENS
      }
    }
    // Sidecar chưa nạp danh mục nhưng người dùng đã chọn sẵn model của provider built-in (hoặc đã lưu API key built-in):
    // trả bản tối thiểu với `api` đúng chuẩn (vd `anthropic`, `google`) để mở phiên Đường A không bị phân loại sai ([NEX-appkey-compat]).
    const explicit = this.explicitSelectedModel()
    if ((explicit?.provider === provider && explicit.id === id) || (def && this.hasUsableBuiltinKey(provider))) {
      return {
        provider,
        id,
        name: id,
        baseUrl,
        api: def?.openaiCompatible ? 'openai-completions' : provider,
        reasoning: false,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: CUSTOM_CONTEXT_WINDOW,
        maxTokens: CUSTOM_MAX_TOKENS
      }
    }
    return undefined
  }

  selectedModelPricing(): NonNullable<ModelInfo['pricing']> {
    const selected = this.getSelectedModel()
    if (!selected) return 'unknown'
    if (this.isFreeOpencodeModel(selected)) return 'free'
    const custom = this.safeCustoms.get(selected.provider)
    if (custom?.kind === 'ollama' || selected.provider === 'ollama') return 'local'
    if (this.isUsingOAuth(selected.provider)) return 'subscription'
    const entry = this.nexModels.find((m) => m.providerID === selected.provider && m.id === selected.id)
    const cost = custom ? custom.cost : entry?.cost
    return !cost ? 'unknown' : cost.input === 0 && cost.output === 0 ? 'free' : 'known'
  }

  selectedModelWindowKnown(): boolean {
    const selected = this.getSelectedModel()
    if (!selected) return false
    const custom = this.safeCustoms.get(selected.provider)
    if (custom) return !!custom.contextWindow
    const entry = this.nexModels.find((m) => m.providerID === selected.provider && m.id === selected.id)
    return !!entry?.limit?.context
  }

  /**
   * Provider OpenAI-compatible tuỳ chỉnh cho runtime Nex (chỉ custom provider / ollama-local).
   * Built-in provider dùng env native (`builtinProviderEnv()`) hoặc OAuth trực tiếp trong sidecar.
   */
  nexProvider(): NexProvider | null {
    return this.nexProviderFor(this.getSelectedModel())
  }

  nexProviderFor(selected: { provider: string; id: string } | null): NexProvider | null {
    if (!selected) return null
    const custom = this.safeCustoms.get(selected.provider)
    if (!custom) return null
    const apiKey = this.deps.secrets.get(custom.id) ?? ''
    return {
      id: custom.id,
      label: custom.label,
      baseUrl: custom.baseUrl,
      apiKey: apiKey || 'unused',
      model: selected.id || custom.model,
      ...(custom.contextWindow ? { contextWindow: custom.contextWindow } : {}),
      ...(custom.maxTokens ? { maxTokens: custom.maxTokens } : {}),
      ...(typeof custom.supportsTools === 'boolean' ? { supportsTools: custom.supportsTools } : {})
    }
  }

  /** Kiểm tra một provider built-in có thể chạy qua API key đã lưu hay không. */
  hasUsableBuiltinKey(providerId: string): boolean {
    const def = BUILTIN_BY_ID.get(providerId)
    return !!def && def.apiKey && this.deps.secrets.get(providerId) != null
  }

  async saveCustomProvider(p: CustomProvider, apiKey?: string): Promise<void> {
    if (!PROVIDER_ID.test(p.id)) throw badUrl('ID nhà cung cấp không hợp lệ')
    if (!p.label.trim() || !p.model.trim()) throw badUrl('Thiếu tên hoặc model')
    if (p.kind !== undefined && p.kind !== 'compatible' && p.kind !== 'ollama') throw badUrl('Loại nhà cung cấp không hợp lệ')
    if (p.kind === 'ollama' && p.id !== OLLAMA_ID) throw badUrl('Dùng kết nối Ollama để đăng ký model local')
    for (const field of ['contextWindow', 'maxTokens'] as const) {
      const limit = p[field]
      if (limit !== undefined && (!finitePositive(limit) || !Number.isInteger(limit) || limit > 10_000_000))
        throw badUrl('Giới hạn token không hợp lệ')
    }
    if (p.cost && (![p.cost.input, p.cost.output].every((v) => Number.isFinite(v) && v >= 0))) throw badUrl('Đơn giá không hợp lệ')
    const baseUrl = p.kind === 'ollama' ? localBaseUrl(p.baseUrl) : p.baseUrl.trim()
    const origin = p.kind === 'ollama' ? new URL(baseUrl).origin : await validateBaseUrl(baseUrl, this.deps.isPackaged ?? false)
    const previous = this.customs().find((c) => c.id === p.id)
    if (!previous && BUILTIN_BY_ID.has(p.id)) throw new AgentError('bad_param', 'ID đã thuộc nhà cung cấp có sẵn')
    if (previous && new URL(previous.baseUrl).origin !== origin) await this.removeApiKey(p.id)
    const discovered = p.contextWindow !== undefined ? undefined
      : p.kind === 'ollama' ? undefined
        : await discoverContextWindow(baseUrl, p.model.trim(), apiKey?.trim() || (this.deps.secrets.get(p.id) ?? undefined), this.deps.isPackaged ?? false)
    const contextWindow = p.contextWindow ?? discovered ?? (previous?.model === p.model.trim() ? previous?.contextWindow : undefined)
    const custom: CustomProvider = {
      id: p.id, label: p.label.trim(), baseUrl, model: p.model.trim(),
      ...(p.kind ? { kind: p.kind } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(p.maxTokens ? { maxTokens: p.maxTokens } : {}),
      ...(typeof p.supportsTools === 'boolean' ? { supportsTools: p.supportsTools } : {}),
      ...(p.cost ? { cost: p.cost } : {})
    }
    this.saveCustoms([...this.customs().filter((c) => c.id !== p.id), custom])
    this.safeCustoms.set(custom.id, custom)
    if (apiKey !== undefined) {
      const key = apiKey.trim()
      if (key) {
        rememberSecret(key)
        this.deps.secrets.set(p.id, key)
        this.revokeConsent(p.id)
      } else await this.removeApiKey(p.id)
    } else if (previous && previous.baseUrl !== custom.baseUrl) {
      this.revokeConsent(p.id)
    }
    this.deps.modelsChanged(p.id)
  }

  async removeCustomProvider(id: string): Promise<void> {
    if (!this.customs().some((c) => c.id === id)) throw new AgentError('bad_param', 'Không có nhà cung cấp tuỳ chỉnh này')
    this.saveCustoms(this.customs().filter((c) => c.id !== id))
    this.safeCustoms.delete(id)
    this.deps.secrets.remove(id)
    this.revokeConsent(id)
    const sel = this.explicitSelectedModel()
    if (sel?.provider === id) {
      const prefs = readJson(this.deps.prefsFile)
      delete prefs.aiSelectedModel
      delete prefs.nexSelectedModel
      writeJson(this.deps.prefsFile, prefs)
    }
    this.deps.modelsChanged(id)
  }

  // ----- API key (mã hoá trong Electron safeStorage, không ghi plaintext vào opencode.db) -----

  hasKey(providerId: string): boolean {
    return this.deps.secrets.get(providerId) != null || this.isUsingOAuth(providerId)
  }

  private hasProvider(providerId: string): boolean {
    if (BLOCKED_INTEGRATIONS.has(providerId)) return false
    return this.safeCustoms.has(providerId) || BUILTIN_BY_ID.has(providerId)
      || this.nexIntegrations.some((i) => i.id === providerId)
  }

  async setApiKey(providerId: string, key: string): Promise<void> {
    if (!this.hasProvider(providerId)) throw new AgentError('bad_param', 'Không có nhà cung cấp này')
    const builtin = BUILTIN_BY_ID.get(providerId)
    if (builtin && !builtin.apiKey) {
      throw new AgentError('bad_param', 'Nhà cung cấp này không hỗ trợ nhập API key')
    }
    const trimmed = key.trim()
    if (!trimmed) throw new AgentError('bad_param', 'API key trống')
    rememberSecret(trimmed)
    this.deps.secrets.set(providerId, trimmed)
    this.revokeConsent(providerId)
    await this.deps.nex?.onCredentialsChanged?.()
    await this.refreshCatalog()
    this.deps.modelsChanged(providerId)
  }

  async removeApiKey(providerId: string): Promise<void> {
    this.deps.secrets.remove(providerId)
    this.revokeConsent(providerId)
    await this.deps.nex?.onCredentialsChanged?.()
    await this.refreshCatalog()
    this.deps.modelsChanged(providerId)
  }

  /** Provider báo key hết hạn: xoá key đã lưu (và consent liên quan) để lượt sau không kẹt 401 vô thời hạn. */
  async clearExpiredApiKey(providerId: string): Promise<void> {
    if (!this.deps.secrets.get(providerId)) return
    await this.removeApiKey(providerId)
  }

  async discoverLocal(baseUrl = OLLAMA_DEFAULT): Promise<LocalModelInfo[]> {
    const url = localBaseUrl(baseUrl)
    try {
      const body = await ollamaRequest(url, 'tags')
      if (!Array.isArray(body.models)) throw badUrl('Ollama chưa trả về danh sách model')
      return body.models.slice(0, 200).flatMap((raw) => {
        if (!raw || typeof raw !== 'object') return []
        const model = raw as Record<string, unknown>
        const id = typeof model.name === 'string' ? model.name : model.model
        if (typeof id !== 'string' || !id) return []
        return [{ id, label: id, ...(finitePositive(model.size) ? { sizeBytes: model.size } : {}) }]
      })
    } catch (error) {
      if (error instanceof AgentError) throw error
      throw new AgentError('ai_unreachable', 'Không kết nối được Ollama. Hãy mở Ollama và tải một model.')
    }
  }

  async connectLocal(baseUrl: string, modelId: string): Promise<void> {
    const url = localBaseUrl(baseUrl)
    const models = await this.discoverLocal(url)
    if (!models.some((m) => m.id === modelId)) throw badUrl('Model chưa có trong Ollama local')
    const details = await ollamaRequest(url, 'show', { model: modelId })
    const info = details.model_info && typeof details.model_info === 'object' ? details.model_info as Record<string, unknown> : {}
    const maximumContext = Object.entries(info).find(([key, value]) => key.endsWith('.context_length') && finitePositive(value))?.[1]
    const parameters = typeof details.parameters === 'string' ? details.parameters : ''
    const configuredContext = Number(/(?:^|\n)\s*num_ctx\s+(\d+)/.exec(parameters)?.[1]) || 4096
    const contextWindow = Math.min(configuredContext, finitePositive(maximumContext) ? maximumContext : configuredContext)
    const supportsTools = Array.isArray(details.capabilities) ? details.capabilities.includes('tools') : undefined
    await this.saveCustomProvider({
      id: OLLAMA_ID, label: 'Ollama local', kind: 'ollama', baseUrl: url, model: modelId,
      ...(finitePositive(contextWindow) ? { contextWindow, maxTokens: Math.min(8192, Math.floor(contextWindow / 4)) } : {}),
      ...(typeof supportsTools === 'boolean' ? { supportsTools } : {})
    })
    this.selectModel(OLLAMA_ID, modelId)
  }

  // ----- danh sách provider / model / chọn model -----

  async listProviders(): Promise<ProviderInfo[]> {
    await this.refreshCatalog()
    const out: ProviderInfo[] = []
    const seen = new Set<string>()
    for (const def of BUILTIN_PROVIDERS) {
      if (def.id === 'ollama' && !this.nexModels.some((m) => m.providerID === 'ollama')) continue
      seen.add(def.id)
      const oauth = def.oauth && !BLOCKED_OAUTH.has(def.id)
      const loggedIn = oauth && this.isUsingOAuth(def.id)
      out.push({
        id: def.id,
        label: def.label,
        hasKey: this.deps.secrets.get(def.id) != null,
        oauth,
        loggedIn,
        custom: false,
        authMethods: def.local ? ['none']
          : [...(def.apiKey ? ['api_key' as const] : []), ...(oauth ? ['oauth' as const] : [])],
        kind: def.local ? 'local' : loggedIn ? 'subscription' : 'api',
        ...(def.description ? { description: def.description } : {})
      })
    }
    for (const custom of this.safeCustoms.values()) {
      if (seen.has(custom.id)) continue
      seen.add(custom.id)
      const isOllama = custom.kind === 'ollama'
      out.push({
        id: custom.id,
        label: custom.label,
        hasKey: this.deps.secrets.get(custom.id) != null,
        oauth: false,
        loggedIn: false,
        custom: true,
        authMethods: isOllama ? ['none'] : ['api_key'],
        kind: isOllama ? 'local' : 'api'
      })
    }
    return out
  }

  async listModels(): Promise<ModelInfo[]> {
    // Đã có model thì dùng lại cache: gọi lại backend mỗi lần panel refresh sẽ khởi động
    // sidecar tài khoản trùng với sidecar phiên chat (cùng HOME/SQLite) và có thể làm nó chết lúc khởi động.
    // Chưa lấy được model nào (backend lỗi lúc trước) thì nạp lại.
    if (!this.catalogLoaded || this.nexModels.length === 0) await this.loadCatalog()
    const out: ModelInfo[] = []
    const seen = new Set<string>()
    for (const custom of this.safeCustoms.values()) {
      const key = `${custom.id}\0${custom.model}`
      seen.add(key)
      const local = custom.kind === 'ollama'
      const cost = custom.cost
      out.push({
        runtime: 'nex',
        provider: custom.id,
        id: custom.model,
        label: custom.model,
        ...(custom.contextWindow ? { contextWindow: custom.contextWindow } : {}),
        ...(custom.maxTokens ? { maxTokens: custom.maxTokens } : {}),
        ...(typeof custom.supportsTools === 'boolean' ? { supportsTools: custom.supportsTools } : {}),
        supportsImages: true,
        cost: { input: cost?.input ?? null, output: cost?.output ?? null },
        pricing: local ? 'local' : !cost ? 'unknown' : cost.input === 0 && cost.output === 0 ? 'free' : 'known'
      })
    }
    for (const m of this.nexModels) {
      if (BLOCKED_INTEGRATIONS.has(m.providerID)) continue
      if (BLOCKED_OAUTH.has(m.providerID) && this.isUsingOAuth(m.providerID)) continue
      const key = `${m.providerID}\0${m.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const local = m.providerID === 'ollama' || m.providerID === 'lmstudio'
      const subscription = this.isUsingOAuth(m.providerID)
      const free = isFreeOpencodeEntry(m) && !subscription && this.deps.secrets.get('opencode') == null
      const inputModalities = normalizeInputModalities(m.capabilities?.input)
      out.push({
        runtime: 'nex',
        provider: m.providerID,
        id: m.id,
        label: m.name && m.name !== m.id ? m.name : m.id,
        ...(m.limit?.context ? { contextWindow: m.limit.context } : {}),
        ...(m.limit?.output ? { maxTokens: m.limit.output } : {}),
        supportsTools: m.capabilities?.tools ?? true,
        supportsImages: inputModalities.includes('image'),
        cost: { input: m.cost?.input ?? null, output: m.cost?.output ?? null },
        pricing: local ? 'local' : free ? 'free' : subscription ? 'subscription'
          : !m.cost ? 'unknown' : m.cost.input === 0 && m.cost.output === 0 ? 'free' : 'known'
      })
    }
    return out
  }

  selectModel(provider: string, id: string): void {
    if (BLOCKED_INTEGRATIONS.has(provider)) throw new AgentError('bad_param', 'Không có model này')
    const custom = this.safeCustoms.get(provider)
    const valid = custom ? custom.model === id
      : this.nexModels.some((m) => m.providerID === provider && m.id === id)
    if (!valid) throw new AgentError('bad_param', 'Không có model này')
    const selection = { provider, id }
    writeJson(this.deps.prefsFile, {
      ...readJson(this.deps.prefsFile),
      aiSelectedModel: selection,
      nexSelectedModel: selection
    })
    this.deps.modelsChanged(provider)
  }

  // ----- OAuth qua OpenCode sidecar -----

  async loginOAuth(providerId: string): Promise<void> {
    if (this.loginAbort) throw new AgentError('bad_param', 'Đang có đăng nhập khác đang chạy')
    const def = BUILTIN_BY_ID.get(providerId)
    if (!def?.oauth || BLOCKED_OAUTH.has(providerId)) throw new AgentError('bad_param', 'Nhà cung cấp này dùng API key trong NexGraph')
    if (!this.deps.nex) throw new AgentError('ai_not_configured', 'Runtime Nex chưa sẵn sàng để đăng nhập OAuth')
    await this.refreshCatalog()
    const integration = this.nexIntegrations.find((item) => item.id === providerId)
    const oauthMethod = integration?.methods.find((m) => m.type === 'oauth' && m.id === def.oauthMethodId)
      ?? integration?.methods.find((m) => m.type === 'oauth' && !/legacy/i.test(m.label ?? ''))
      ?? integration?.methods.find((m) => m.type === 'oauth')
    const methodId = oauthMethod?.id ?? def.oauthMethodId ?? 'oauth'

    const ac = new AbortController()
    this.loginAbort = ac
    this.loginProvider = providerId
    try {
      const attempt = await this.deps.nex.startOAuth(providerId, methodId)
      this.loginAttempt = { providerId, attemptId: attempt.attemptID }
      const userCode = parseDeviceCode(attempt.instructions)
      if (attempt.url) this.deps.openExternal(attempt.url)
      if (userCode && attempt.url) {
        this.deps.notify({ type: 'device_code', userCode, verificationUri: attempt.url })
      } else if (attempt.url) {
        this.deps.notify({ type: 'auth_url', url: attempt.url, instructions: attempt.instructions })
      }
      if (attempt.paste || attempt.mode === 'code') {
        const promptId = randomUUID()
        void this.deps.ask({
          id: promptId,
          kind: 'manual_code',
          message: attempt.instructions ?? 'Dán mã hoặc URL xác nhận sau khi đăng nhập trong trình duyệt (bỏ trống nếu trình duyệt tự hoàn tất).'
        }).then(async (code) => {
          if (ac.signal.aborted || !code || !code.trim()) return
          await this.deps.nex?.completeOAuth(providerId, attempt.attemptID, code.trim()).catch(() => {})
        })
      }
      // Chờ sidecar xác nhận hoàn tất OAuth (tối đa 5 phút).
      const deadline = Date.now() + 5 * 60_000
      while (!ac.signal.aborted) {
        const state = await this.deps.nex.oauthStatus(providerId, attempt.attemptID)
        if (state.status === 'complete') {
          this.revokeConsent(providerId)
          await this.deps.nex.onCredentialsChanged?.()
          await this.refreshCatalog()
          this.deps.modelsChanged(providerId)
          return
        }
        if (state.status === 'failed' || state.status === 'expired') {
          throw new AgentError('ai_error', state.message ?? 'Đăng nhập OAuth thất bại hoặc đã hết hạn')
        }
        if (Date.now() >= deadline) throw new AgentError('ai_error', 'Hết thời gian chờ đăng nhập OAuth')
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000)
          ac.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
        })
      }
      throw cancelled()
    } catch (e) {
      if (this.loginAttempt) {
        await this.deps.nex.cancelOAuth(this.loginAttempt.providerId, this.loginAttempt.attemptId).catch(() => {})
      }
      throw toAgentError(e)
    } finally {
      this.loginAbort = null
      this.loginProvider = null
      this.loginAttempt = null
    }
  }

  cancelLogin(): void {
    this.loginAbort?.abort()
    if (this.loginAttempt) {
      void this.deps.nex?.cancelOAuth(this.loginAttempt.providerId, this.loginAttempt.attemptId).catch(() => {})
    }
  }

  async logout(providerId: string): Promise<void> {
    const def = BUILTIN_BY_ID.get(providerId)
    if (!def?.oauth) throw new AgentError('bad_param', 'Nhà cung cấp này không đăng nhập bằng gói đăng ký')
    if (this.loginProvider === providerId) throw new AgentError('bad_param', 'Hãy hủy đăng nhập đang chạy trước khi đăng xuất')
    if (this.deps.nex) {
      await this.refreshCatalog()
      const integration = this.nexIntegrations.find((item) => item.id === providerId)
      const credentials = (integration?.connections ?? []).filter((c) => c.type === 'credential' && !!c.id)
      for (const cred of credentials) {
        await this.deps.nex.removeCredential(String(cred.id))
      }
    }
    this.revokeConsent(providerId)
    const explicit = this.explicitSelectedModel()
    if (explicit?.provider === providerId && !this.deps.secrets.get(providerId)) {
      const prefs = readJson(this.deps.prefsFile)
      delete prefs.aiSelectedModel
      delete prefs.nexSelectedModel
      writeJson(this.deps.prefsFile, prefs)
    }
    await this.deps.nex?.onCredentialsChanged?.()
    await this.refreshCatalog()
    this.deps.modelsChanged(providerId)
  }

  // ----- Gọi mô hình không tool (Kiểm tra kết nối, W9 phân tích ngữ nghĩa, gợi ý commit) -----

  async generateOneShot(req: Omit<NexGenerateRequest, 'model' | 'freeOpencode'>): Promise<NexGenerateResult> {
    if (!this.deps.nex) throw new AgentError('ai_not_configured', 'Runtime Nex chưa sẵn sàng.')
    const sel = await this.ensureSelectionReady()
    if (!sel) throw new AgentError('ai_not_configured', 'Chưa chọn model AI. Hãy chọn trong Cài đặt.')
    const custom = this.nexProviderFor(sel)
    const freeOpencode = !custom && this.isFreeOpencodeModel(sel)
    try {
      return await this.deps.nex.generate({
        ...req,
        model: { providerID: custom ? 'nexgraph' : sel.provider, id: sel.id },
        freeOpencode
      }, custom)
    } catch (error) {
      // Key hết hạn: dọn ngay để lượt sau rơi về model miễn phí/đăng nhập thay vì kẹt 401.
      if (error instanceof NexHttpError && (error.status === 401 || error.status === 403)
        && /expired|hết hạn/i.test(error.body ?? '')) {
        await this.clearExpiredApiKey(sel.provider)
      }
      throw error
    }
  }

  /**
   * Đường B (W9 / 1B): base_url/key/model/provider cho engine gọi trực tiếp qua 3 REST adapters thuần urllib
   * (`openai_compat`, `anthropic`, `gemini`). Không dùng với OAuth hoặc model miễn phí OpenCode.
   */
  async directTransportConfig(
    preferredProvider?: SemanticProvider | null
  ): Promise<{ kind: 'direct'; base_url: string; api_key: string; model: string; provider: SemanticProvider }> {
    const sel = await this.ensureSelectionReady()
    if (!sel) throw new AgentError('ai_not_configured', 'Chưa chọn model AI. Hãy chọn trong Cài đặt.')
    const custom = this.safeCustoms.get(sel.provider)
    if (custom) {
      return {
        kind: 'direct',
        base_url: custom.baseUrl,
        api_key: this.deps.secrets.get(custom.id) ?? '',
        model: sel.id,
        provider: preferredProvider ?? 'openai_compat'
      }
    }
    const def = BUILTIN_BY_ID.get(sel.provider)
    const protocol = def?.directProvider ?? null
    if (!def || !protocol || this.isUsingOAuth(sel.provider) || this.isFreeOpencodeModel(sel)) {
      throw new AgentError(
        'ai_not_configured',
        'Đường "engine gọi trực tiếp" cần nhà cung cấp dùng API key (OpenAI-compatible, Anthropic, Gemini hoặc Ollama/tuỳ chỉnh).'
      )
    }
    const apiKey = this.deps.secrets.get(sel.provider) ?? ''
    if (!apiKey && !def.local) {
      throw new AgentError('ai_not_configured', 'Đường "engine gọi trực tiếp" cần API key đã lưu cho nhà cung cấp đang chọn.')
    }
    return {
      kind: 'direct',
      base_url: def.baseUrl,
      api_key: apiKey,
      model: sel.id,
      provider: preferredProvider ?? protocol
    }
  }

  /** Kiểm tra kết nối đi hoàn toàn qua Nex (hỗ trợ model miễn phí OpenCode, API key, OAuth, tuỳ chỉnh, Ollama). */
  async test(): Promise<{ ok: boolean; message: string; detail?: string; capabilities?: { streaming: boolean; tools: boolean }; contextWarning?: number }> {
    const sel = await this.ensureSelectionReady()
    const model = sel && this.resolveAgentModel(sel.provider, sel.id)
    if (!sel || !model) return { ok: false, message: 'Chưa chọn model hoặc model không còn' }
    const window = model.contextWindow
    const selection = this.consentSelection()
    try {
      if (BLOCKED_OAUTH.has(model.provider) && this.isUsingOAuth(model.provider)) {
        throw new AgentError('ai_not_configured', 'Hãy kết nối Claude bằng Anthropic API key')
      }
      const res = await this.generateOneShot({
        user: 'Reply with exactly one word: pong',
        signal: AbortSignal.timeout(25_000)
      })
      this.ensureSelection(selection)
      const entry = this.nexModels.find((m) => m.providerID === sel.provider && m.id === sel.id)
      const custom = this.safeCustoms.get(sel.provider)
      const tools = custom ? custom.supportsTools !== false : (entry?.capabilities?.tools ?? true)
      return {
        ok: true,
        message: res.text.trim() ? 'Kết nối được qua Nex' : 'Kết nối được; model trả về rỗng',
        capabilities: { streaming: true, tools },
        ...(contextTooSmall(window) ? { contextWarning: window } : {})
      }
    } catch (e) {
      const raw = e instanceof Error ? e.message : String(e)
      const failure = classifyProviderError(raw)
      return failure.code === 'ai_error'
        ? { ok: false, message: scrub(raw) }
        : { ok: false, message: failure.message, ...(failure.detail ? { detail: failure.detail } : {}) }
    }
  }

  // ----- Consent gắn theo provider + định danh tài khoản (`[NEX-consent-identity]`) -----

  private consentSelection(): string {
    const sel = this.getSelectedModel()
    const model = sel && this.resolveAgentModel(sel.provider, sel.id)
    return model ? JSON.stringify([model.provider, model.id, model.baseUrl, this.sessionIdentity()]) : ''
  }

  async getConsentTarget(): Promise<AiConsentTarget | null> {
    const sel = await this.ensureSelectionReady()
    if (!sel) return null
    if (BLOCKED_INTEGRATIONS.has(sel.provider)) return null
    const model = this.resolveAgentModel(sel.provider, sel.id)
    if (!model) return null
    if (BLOCKED_OAUTH.has(model.provider) && this.isUsingOAuth(model.provider)) {
      throw new AgentError('ai_not_configured', 'Hãy kết nối Claude bằng Anthropic API key')
    }
    if (this.isFreeOpencodeModel(sel)) {
      return { runtime: 'nex', provider: 'opencode', baseUrl: NEX_FREE_ENDPOINT, accountId: NEX_FREE_ACCOUNT_ID, freeTier: true }
    }
    const accountId = this.accountIdentityFor(model.provider)
    if (model.baseUrl.startsWith('nex-account:')) {
      return { runtime: 'nex', provider: model.provider, baseUrl: model.baseUrl, accountId }
    }
    return normalizeConsentTarget(model.provider, model.baseUrl, accountId)
  }

  private ensureSelection(selection: string): void {
    if (this.consentSelection() !== selection) {
      throw new AgentError('ai_provider_changed', 'Nhà cung cấp AI đã thay đổi. Hãy kiểm tra lại trước khi gửi.')
    }
  }

  private consentKey(projectId: string, selected: string, requested: AiConsentTarget, active: AiConsentTarget | null): string {
    this.ensureSelection(selected)
    if (!sameConsentTarget(requested, active)) {
      throw new AgentError('ai_provider_changed', 'Nhà cung cấp AI đã thay đổi. Hãy kiểm tra lại trước khi gửi.')
    }
    return JSON.stringify([projectId, requested.provider, requested.baseUrl, requested.accountId ?? null, Boolean(requested.freeTier)])
  }

  async hasConsent(projectId: string, target: AiConsentTarget): Promise<boolean> {
    const active = await this.getConsentTarget()
    const selection = this.consentSelection()
    const entry = this.consentKey(projectId, selection, target, active)
    const list = readJson(this.deps.prefsFile).aiConsent
    return Array.isArray(list) && list.includes(entry)
  }

  async grantConsent(projectId: string, target: AiConsentTarget): Promise<void> {
    const active = await this.getConsentTarget()
    const selection = this.consentSelection()
    const entry = this.consentKey(projectId, selection, target, active)
    const prefs = readJson(this.deps.prefsFile)
    const list = Array.isArray(prefs.aiConsent) ? (prefs.aiConsent as string[]) : []
    if (!list.includes(entry)) writeJson(this.deps.prefsFile, { ...prefs, aiConsent: [...list, entry] })
  }

  // ----- di trú cấu hình cũ (một lần) -----

  private migrate(): void {
    const prefs = readJson(this.deps.prefsFile)
    if (prefs.aiMigrated) return
    const baseUrl = typeof prefs.aiBaseUrl === 'string' ? prefs.aiBaseUrl : ''
    const model = typeof prefs.aiModel === 'string' ? prefs.aiModel : ''
    const next: Record<string, unknown> = { ...prefs, aiMigrated: true }
    if (BASE_URL.test(baseUrl) && model) {
      const custom = { id: 'custom-1', label: 'Nhà cung cấp cũ', baseUrl, model }
      const current = Array.isArray(prefs.aiCustomProviders) ? prefs.aiCustomProviders.filter(isCustom) : []
      next.aiCustomProviders = current.some((p) => p.id === custom.id) ? current : [...current, custom]
      if (!this.explicitSelectedModel()) {
        next.aiSelectedModel = { provider: custom.id, id: custom.model }
        next.nexSelectedModel = { provider: custom.id, id: custom.model }
      }
      this.deps.secrets.migrateLegacyKey(custom.id)
    }
    writeJson(this.deps.prefsFile, next)
  }
}
