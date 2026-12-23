import { readJson, writeJson } from '../../../platform/settings'
import {
  NexClient, type NexAttemptState, type NexIntegration, type NexIntegrationMethod, type NexModelEntry
} from './client'
import type {
  NexAccountConnection, NexAccountMethod, NexAccountProvider, NexAccountsView, NexAuthStartView, NexAuthStatusView
} from '@nexgraph/contracts/agent-types'

/**
 * Nhà cung cấp hiện trong khối "Tài khoản AI cho Nex" (ADR 0029 — R2c).
 * Đã bổ sung `opencode-go` và `ollama` (hợp nhất từ `GET /api/model` khi plugin local gỡ `ollama` khỏi `/api/integration`).
 */
export const NEX_ACCOUNT_INTEGRATIONS = [
  'openai', 'anthropic', 'github-copilot', 'opencode', 'opencode-go', 'google', 'xai', 'openrouter', 'ollama', 'lmstudio'
] as const

/**
 * Host được phép mở bằng trình duyệt hệ thống khi đăng nhập. Chỉ https; so khớp chính xác hoặc
 * tên miền con của host trong danh sách (không nhận `github.com.evil`).
 */
export const NEX_AUTH_HOSTS = [
  'auth.openai.com', 'chatgpt.com', 'github.com', 'gitlab.com', 'opencode.ai',
  'accounts.google.com', 'console.anthropic.com', 'x.ai', 'accounts.x.ai', 'openrouter.ai'
] as const

const coded = (code: string, message: string): Error => Object.assign(new Error(message), { name: 'AgentError', code })

export type NexAuthUrlCheck =
  | { ok: true; url: string }
  | { ok: false; reason: 'invalid_url' | 'host_not_allowed' }

/** Cờ QA bỏ mở trình duyệt khi đăng nhập OAuth Nex (M-05): chỉ có hiệu lực ở bản chưa đóng gói. */
export function nexAuthNoOpenAllowed(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isPackaged) return false
  return /^(1|true)$/i.test(env.NEXGRAPH_NEX_AUTH_NO_OPEN ?? '')
}

/** Kiểm URL đăng nhập trước khi gọi `shell.openExternal`. Có thể cấp thêm host HTTPS tường minh do người dùng nhập (ví dụ GitHub Enterprise). */
export function checkNexAuthUrl(raw: unknown, extraAllowedHosts: readonly string[] = []): NexAuthUrlCheck {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'invalid_url' }
  let url: URL
  try { url = new URL(raw) } catch { return { ok: false, reason: 'invalid_url' } }
  if (url.protocol !== 'https:' || url.username || url.password) return { ok: false, reason: 'invalid_url' }
  const host = url.hostname.toLowerCase()
  const allowed = NEX_AUTH_HOSTS.some((item) => host === item || host.endsWith(`.${item}`))
    || extraAllowedHosts.some((item) => host === item.toLowerCase())
  return allowed ? { ok: true, url: url.href } : { ok: false, reason: 'host_not_allowed' }
}

/** Trích hostname HTTPS an toàn từ `enterpriseUrl` người dùng nhập ở form GitHub Copilot Enterprise. */
function enterpriseHostsFromAnswers(integrationId: string, answers?: Record<string, unknown>): string[] {
  if (integrationId !== 'github-copilot' || !answers || answers.deploymentType !== 'enterprise') return []
  const raw = typeof answers.enterpriseUrl === 'string' ? answers.enterpriseUrl.trim() : ''
  if (!raw) return []
  try {
    const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) return []
    return [parsed.hostname.toLowerCase()]
  } catch {
    return []
  }
}

/** Mã device flow nằm trong `instructions` của sidecar: "Enter code: 520C-1E7F". */
export function deviceCodeFromInstructions(instructions: string | undefined): string | undefined {
  if (!instructions) return undefined
  return /(?:code|mã)\s*[:]\s*([A-Za-z0-9][A-Za-z0-9-]{3,})/i.exec(instructions)?.[1]
}

const methodView = (method: NexIntegrationMethod): NexAccountMethod => ({
  id: method.id ?? method.type,
  type: method.type === 'env' ? 'key' : method.type,
  label: method.label ?? method.type,
  ...(method.form?.length
    ? {
        form: method.form.flatMap((field) => typeof field.key === 'string' && !field.hidden
          ? [{
              key: field.key,
              title: field.title ?? field.key,
              required: field.required !== false,
              ...(field.options?.length ? { options: field.options } : {}),
              ...(field.when?.length ? { when: field.when } : {})
            }]
          : [])
      }
    : {})
})

const connectionView = (connection: NexIntegration['connections'][number]): NexAccountConnection => ({
  id: String(connection.id ?? connection.name ?? ''),
  label: String(connection.label ?? connection.name ?? ''),
  method: connection.method ?? 'key',
  ...(connection.status ? { problem: { message: connection.status.message, ...(connection.status.url ? { url: connection.status.url } : {}) } } : {})
})

const isCredential = (connection: NexIntegration['connections'][number]): boolean =>
  connection.type === 'credential' && !!connection.id

/** Nhà cung cấp OpenAI-compatible tuỳ chỉnh của app (kho bí mật + env). */
export type NexCustomProviderInput = {
  id: string
  label: string
  hasKey: boolean
  models: { id: string; label: string }[]
}

/** Gộp nhà cung cấp tuỳ chỉnh của app vào cuối danh sách integration của sidecar. */
export function withCustomProviders(view: NexAccountsView, customs: NexCustomProviderInput[]): NexAccountsView {
  const providers = customs.map((custom): NexAccountProvider => ({
    id: custom.id,
    name: custom.label,
    connected: custom.hasKey,
    connections: custom.hasKey ? [{ id: custom.id, label: 'API key', method: 'key' }] : [],
    methods: [{ id: 'key', type: 'key', label: 'API key' }],
    models: custom.models
  }))
  return { ...view, providers: [...view.providers, ...providers] }
}

/**
 * Nhà cung cấp built-in có API key trong kho của app (`safeStorage`): key đi qua env tiến trình con
 * chứ không ghi plaintext vào `opencode.db`, nên đánh dấu connected khi app có key hợp lệ.
 */
export function withAppKeys(view: NexAccountsView, usable: (providerId: string) => boolean): NexAccountsView {
  return {
    ...view,
    providers: view.providers.map((provider) => provider.connected || !usable(provider.id) ? provider : {
      ...provider, connected: true, connections: [...provider.connections, { id: provider.id, label: 'API key', method: 'key' }]
    })
  }
}

export type NexAccountManagerOptions = {
  /** Khởi động (hoặc nối lại) sidecar tài khoản; ném lỗi khi máy không có runtime. */
  connect: () => Promise<{ baseUrl: string; password: string }>
  /** Mở URL sau khi đã kiểm; mặc định `shell.openExternal` do ipc.ts truyền vào. */
  openExternal: (url: string) => void | Promise<void>
  prefsFile: string
  /** Ghi log chẩn đoán — không bao giờ nhận token/key/nội dung phản hồi sidecar. */
  log?: (line: string) => void
  close?: () => Promise<void>
  onModelsChanged?: () => void
  clientFactory?: (options: { baseUrl: string; password: string }) => NexClient
}

/**
 * Quản lý tài khoản AI của Nex qua API integration/model của OpenCode 2.4.1.
 * Token OAuth do sidecar quản lý trong `<userData>/nex/`; API key ở `safeStorage` của Electron.
 * Lớp này tuyệt đối không đọc, không trả và không log token/key từ `/api/credential`, `/api/provider`, `/api/model`.
 */
export class NexAccountManager {
  private clientPromise: Promise<NexClient> | null = null
  private stopModelUpdates?: () => void

  constructor(private readonly o: NexAccountManagerOptions) {}

  async getClient(): Promise<NexClient> {
    return this.client()
  }

  private client(): Promise<NexClient> {
    if (!this.clientPromise) {
      const pending = this.o.connect()
        .then((ready) => {
          const client = this.o.clientFactory?.(ready) ?? new NexClient({ baseUrl: ready.baseUrl, secret: ready.password })
          if (this.clientPromise === pending && this.o.onModelsChanged) {
            this.stopModelUpdates = client.subscribe((event) => {
              if (event.type === 'model.updated' || event.type === 'server.connected') this.o.onModelsChanged?.()
            })
          }
          return client
        })
        .catch((error: unknown) => {
          if (this.clientPromise === pending) this.clientPromise = null
          const reason = (error as { code?: string }).code === 'nex_not_available' ? 'no_runtime' : 'sidecar_error'
          throw coded(`nex_${reason}`, reason === 'no_runtime'
            ? 'Chưa tìm thấy runtime Nex trên máy này.'
            : 'Không khởi động được dịch vụ tài khoản Nex.')
        })
      this.clientPromise = pending
    }
    return this.clientPromise
  }

  /** Dùng cho IPC: báo lỗi có mã để renderer dịch câu. */
  private static noRuntime(error: unknown): boolean {
    return (error as { code?: string }).code === 'nex_no_runtime' || (error as { code?: string }).code === 'nex_not_available'
  }

  /** Lấy danh sách integration và danh mục model chi tiết (đã lọc bỏ secret) từ sidecar. */
  async snapshot(): Promise<{ integrations: NexIntegration[]; models: NexModelEntry[] }> {
    const client = await this.client()
    const models = await client.models().catch(() => [])
    const pluginsReady = (list: NexIntegration[]): boolean =>
      list.find((item) => item.id === 'openai')?.methods.some((method) => method.type === 'oauth') ?? false
    let integrations = await client.integrations()
    for (let attempt = 0; attempt < 8 && !pluginsReady(integrations); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      integrations = await client.integrations()
    }
    const freshModels = models.length > 0 ? models : await client.models().catch(() => [])
    return { integrations, models: freshModels }
  }

  /** Danh sách model chi tiết từ `GET /api/model` (đã loại bỏ `settings`/`headers`/`body`). */
  async listModelsDetailed(): Promise<NexModelEntry[]> {
    const client = await this.client()
    return client.models()
  }

  /** Model mặc định do sidecar đề xuất (`GET /api/model/default`). */
  async defaultModel(): Promise<{ providerID: string; id: string } | null> {
    try {
      const client = await this.client()
      return await client.defaultModel()
    } catch {
      return null
    }
  }

  /** Định danh credential OAuth đang hoạt động của một integration (phục vụ `[NEX-consent-identity]`). */
  async activeCredentialIdentity(integrationId: string): Promise<string | null> {
    try {
      const client = await this.client()
      const integration = (await client.integrations()).find((item) => item.id === integrationId)
      const cred = integration?.connections.find(isCredential)
      if (!cred?.id) return null
      return `${cred.id}:${cred.label ?? ''}`
    } catch {
      return null
    }
  }

  async list(): Promise<NexAccountsView> {
    try {
      const { integrations, models } = await this.snapshot()
      const providers = NEX_ACCOUNT_INTEGRATIONS.flatMap((id): NexAccountProvider[] => {
        const providerModels = models.filter((model) => model.providerID === id).map((model) => ({
          id: model.id, label: model.name && model.name !== model.id ? `${model.name}` : model.id
        }))
        const integration = integrations.find((item) => item.id === id)
        if (!integration) {
          // R0 §2.3: plugin local.ts gỡ `ollama` khỏi `/api/integration` khi khám phá local không cần key → hợp nhất từ `/api/model`.
          if (id === 'ollama' && providerModels.length > 0) {
            return [{
              id: 'ollama',
              name: 'Ollama',
              connected: true,
              connections: [{ id: 'ollama-local', label: 'Ollama local', method: 'external' }],
              methods: [],
              models: providerModels
            }]
          }
          return []
        }
        const connections = integration.connections.map(connectionView)
        const methods = integration.methods
          .filter((method) => method.type !== 'env')
          .map(methodView)
        return [{
          id,
          name: integration.name,
          connected: integration.connections.some(isCredential),
          connections,
          methods,
          models: providerModels
        }]
      })
      return { available: true, providers, selected: this.selected() }
    } catch (error) {
      this.o.log?.(`nex accounts list lỗi: ${(error as Error).name}`)
      return {
        available: false,
        reason: NexAccountManager.noRuntime(error) ? 'no_runtime' : 'sidecar_error',
        providers: [], selected: this.selected()
      }
    }
  }

  private rawSelected(): { provider: string; id: string } | null {
    const prefs = readJson(this.o.prefsFile)
    const value = prefs.nexSelectedModel ?? prefs.aiSelectedModel
    if (!value || typeof value !== 'object') return null
    const { provider, id } = value as { provider?: unknown; id?: unknown }
    return typeof provider === 'string' && typeof id === 'string' ? { provider, id } : null
  }

  selected(): { provider: string; id: string } | null {
    const sel = this.rawSelected()
    if (!sel || sel.provider === 'claude-agent') return null
    return sel
  }

  /** Lưu lựa chọn model mặc định (đồng bộ cả `nexSelectedModel` và `aiSelectedModel`). */
  saveSelection(selection: { provider: string; id: string } | null): void {
    const prefs = readJson(this.o.prefsFile)
    if (selection) {
      const next = { provider: selection.provider, id: selection.id }
      writeJson(this.o.prefsFile, { ...prefs, nexSelectedModel: next, aiSelectedModel: next })
    } else {
      delete prefs.nexSelectedModel
      delete prefs.aiSelectedModel
      writeJson(this.o.prefsFile, prefs)
    }
  }

  /** Chọn hoặc bỏ chọn (`id === ''`) model của một integration. */
  async selectModel(provider: string, id: string): Promise<void> {
    if (id === '') {
      if (this.rawSelected()?.provider === provider) this.saveSelection(null)
      return
    }
    if (!(NEX_ACCOUNT_INTEGRATIONS as readonly string[]).includes(provider)) {
      throw coded('bad_param', 'Không có nhà cung cấp này trong runtime Nex')
    }
    const client = await this.client()
    const models = await client.models()
    if (!models.some((model) => model.providerID === provider && model.id === id))
      throw coded('bad_param', 'Không có model này trong runtime Nex')
    this.saveSelection({ provider, id })
  }

  /**
   * Bắt đầu đăng nhập. OAuth/device: sidecar trả URL + mã; URL chỉ được mở sau khi kiểm https và
   * host. `key`: không gửi key qua sidecar — renderer nhập key vào kho bí mật của app (`safeStorage`).
   */
  async startAuth(integrationId: string, methodId: string, answers?: Record<string, unknown>): Promise<NexAuthStartView> {
    if (!(NEX_ACCOUNT_INTEGRATIONS as readonly string[]).includes(integrationId)) {
      throw coded('bad_param', 'Không có nhà cung cấp này trong runtime Nex')
    }
    const client = await this.client()
    const integration = (await client.integrations()).find((item) => item.id === integrationId)
    if (!integration) throw coded('bad_param', 'Không có nhà cung cấp này trong runtime Nex')
    const method = integration.methods.find((item) => (item.id ?? item.type) === methodId)
    if (!method) throw coded('bad_param', 'Nhà cung cấp không hỗ trợ cách đăng nhập này')

    if (method.type === 'key') return { kind: 'key', integrationId }
    if (method.type === 'external') {
      await client.connectExternal(integrationId, methodId)
      return {
        kind: 'external', integrationId,
        instructions: method.label ?? 'Đăng nhập bằng công cụ chính thức của nhà cung cấp, rồi bấm Kiểm tra lại.'
      }
    }
    if (method.type === 'command') {
      const attempt = await client.connectCommand(integrationId, methodId)
      return {
        kind: 'command', integrationId, attemptId: attempt.attemptID,
        ...(method.command?.length ? { instructions: method.command.join(' ') } : {})
      }
    }

    const extraHosts = enterpriseHostsFromAnswers(integrationId, answers)
    const attempt = await client.connectOAuth(integrationId, methodId, answers)
    const check = checkNexAuthUrl(attempt.url, extraHosts)
    const blockedUrl = !check.ok && typeof attempt.url === 'string' && !!attempt.url.trim()
    let opened = false
    if (check.ok) {
      try { await this.o.openExternal(check.url); opened = true } catch { opened = false }
    }
    return {
      kind: 'oauth', integrationId, attemptId: attempt.attemptID,
      // Chỉ trả URL đã qua kiểm tra: renderer hiện nó thành liên kết.
      ...(check.ok ? { url: check.url } : {}),
      // URL bị chặn thì hướng dẫn đi kèm cũng dẫn tới host đó: không hiện.
      ...(attempt.instructions && !blockedUrl ? { instructions: attempt.instructions } : {}),
      ...(!blockedUrl && deviceCodeFromInstructions(attempt.instructions)
        ? { userCode: deviceCodeFromInstructions(attempt.instructions) } : {}),
      ...(attempt.mode ? { mode: attempt.mode } : {}),
      ...(attempt.paste ? { paste: true } : {}),
      opened,
      ...(!check.ok ? { blockedReason: check.reason } : {})
    }
  }

  /** Hoàn tất luồng OAuth thủ công (`paste: true`, ví dụ `chatgpt-token-sharing`). */
  async completeOAuth(integrationId: string, attemptId: string, code?: string): Promise<void> {
    if (!(NEX_ACCOUNT_INTEGRATIONS as readonly string[]).includes(integrationId)) {
      throw coded('bad_param', 'Không có nhà cung cấp này trong runtime Nex')
    }
    const client = await this.client()
    await client.completeOAuth(integrationId, attemptId, code)
  }

  async authStatus(kind: 'oauth' | 'command', integrationId: string, attemptId: string): Promise<NexAuthStatusView> {
    if (!(NEX_ACCOUNT_INTEGRATIONS as readonly string[]).includes(integrationId)) {
      throw coded('bad_param', 'Không có nhà cung cấp này trong runtime Nex')
    }
    const client = await this.client()
    const state: NexAttemptState = kind === 'command'
      ? await client.commandStatus(integrationId, attemptId)
      : await client.oauthStatus(integrationId, attemptId)
    const status = state.status === 'pending' || state.status === 'complete' || state.status === 'failed' || state.status === 'expired'
      ? state.status : 'failed'
    return { status, ...(state.message ? { message: state.message } : {}) }
  }

  async cancelAuth(kind: 'oauth' | 'command', integrationId: string, attemptId: string): Promise<void> {
    if (!(NEX_ACCOUNT_INTEGRATIONS as readonly string[]).includes(integrationId)) {
      throw coded('bad_param', 'Không có nhà cung cấp này trong runtime Nex')
    }
    const client = await this.client()
    if (kind === 'command') await client.cancelCommand(integrationId, attemptId)
    else await client.cancelOAuth(integrationId, attemptId)
  }

  /** Đăng xuất: xoá mọi credential của integration trong sidecar và bỏ model đang chọn của provider đó. */
  async logout(integrationId: string, opts?: { ignoreMissing?: boolean }): Promise<void> {
    const client = await this.client()
    const integration = (await client.integrations()).find((item) => item.id === integrationId)
    if (!integration) {
      if (!opts?.ignoreMissing) throw coded('bad_param', 'Không có nhà cung cấp này trong runtime Nex')
    } else {
      const credentials = integration.connections.filter(isCredential)
      for (const connection of credentials) await client.removeCredential(String(connection.id))
    }
    if (this.rawSelected()?.provider === integrationId) this.saveSelection(null)
  }

  /** Sidecar khởi động lại (mật khẩu/cổng mới): bỏ client cũ, lần gọi sau nối lại. */
  resetClient(): void {
    this.stopModelUpdates?.()
    this.stopModelUpdates = undefined
    this.clientPromise = null
  }

  async stop(): Promise<void> {
    this.resetClient()
    await this.o.close?.()
  }
}
