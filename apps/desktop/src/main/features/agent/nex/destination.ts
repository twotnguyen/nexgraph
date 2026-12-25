import { realpathSync } from 'node:fs'
import type { AiConsentTarget, NexConsentTarget } from '@nexgraph/contracts/agent-types'
import type { AgentAccounts } from '../session'
import type { NexProvider } from './config'

/** [NEX-appkey-compat]: ánh xạ provider built-in không tương thích OpenAI sang loại API gốc của nó. */
const NATIVE_BUILTIN_API: Readonly<Record<string, string>> = {
  anthropic: 'anthropic',
  google: 'google'
}
const NATIVE_BUILTIN_BASE_URL: Readonly<Record<string, string>> = {
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta'
}

/** `baseUrl` ổn định cho tài khoản đăng nhập trong sidecar OpenCode. */
export const nexAccountEndpoint = (provider: string): string => `nex-account:${provider}`
/** `baseUrl` ổn định cho tầng model miễn phí OpenCode chưa đăng nhập. */
export const NEX_FREE_ENDPOINT = 'nex-free:opencode'
/** Định danh tài khoản cho tầng miễn phí OpenCode (tách biệt với mọi tài khoản OpenCode đã đăng nhập). */
export const NEX_FREE_ACCOUNT_ID = 'opencode-free'

export type NexDestinationSource = {
  readonly modelRuntime: AgentAccounts['modelRuntime']
  nexSelectedModel(): { provider: string; id: string } | null
  nexProviderFor(selected: { provider: string; id: string } | null): NexProvider | null
  nexProvider(): NexProvider | null
  isFreeOpencodeModel?(selected: { provider: string; id: string } | null): boolean
  hasUsableBuiltinKey?(providerId: string): boolean
  isUsingOAuth?(providerId: string): boolean
  accountIdentityFor?(provider: string): string | undefined
} & Pick<AgentAccounts, 'getSelectedModel' | 'hasConsent'> & Partial<AgentAccounts>

export type NexDestination = NexConsentTarget & { model: string; account: boolean }

export function nexDestination(a: NexDestinationSource): NexDestination | null {
  const selected = a.nexSelectedModel()
  if (!selected || selected.provider === 'claude-agent') return null
  const provider = a.nexProviderFor(selected)
  const accountId = a.accountIdentityFor?.(selected.provider)
  if (provider) {
    return {
      runtime: 'nex',
      provider: provider.id,
      baseUrl: provider.baseUrl,
      model: selected.id,
      account: false,
      ...(accountId ? { accountId } : {})
    }
  }
  if (a.isFreeOpencodeModel?.(selected)) {
    return {
      runtime: 'nex',
      provider: selected.provider,
      baseUrl: NEX_FREE_ENDPOINT,
      accountId: NEX_FREE_ACCOUNT_ID,
      freeTier: true,
      model: selected.id,
      account: true
    }
  }
  const known = a.modelRuntime?.getModel?.(selected.provider, selected.id)
  if (known && typeof known.baseUrl === 'string' && /^https?:\/\//i.test(known.baseUrl)) {
    return {
      runtime: 'nex',
      provider: selected.provider,
      baseUrl: known.baseUrl,
      model: selected.id,
      account: false,
      ...(accountId ? { accountId } : {})
    }
  }
  // [NEX-appkey-compat]: built-in Anthropic/Google có API key trong safeStorage (không OAuth) đi qua
  // endpoint gốc của provider đó ngay cả khi danh mục sidecar chưa nạp xong.
  const nativeUrl = NATIVE_BUILTIN_BASE_URL[selected.provider]
  if (nativeUrl && a.hasUsableBuiltinKey?.(selected.provider) && !a.isUsingOAuth?.(selected.provider)) {
    return {
      runtime: 'nex',
      provider: selected.provider,
      baseUrl: nativeUrl,
      model: selected.id,
      account: false,
      ...(accountId ? { accountId } : {})
    }
  }
  return {
    runtime: 'nex',
    provider: selected.provider,
    baseUrl: nexAccountEndpoint(selected.provider),
    model: selected.id,
    account: true,
    ...(accountId ? { accountId } : {})
  }
}

/** Nex sẵn sàng khi có model đang chọn (kể cả model miễn phí mặc định OpenCode) hoặc nhà cung cấp tuỳ chỉnh. */
export const nexReady = (a: NexDestinationSource | null): boolean =>
  !!a && (!!a.nexSelectedModel() || !!a.nexProvider())

const changed = (): Error => Object.assign(
  new Error('Tài khoản AI của Nex đã thay đổi. Hãy kiểm tra và xác nhận lại trước khi gửi mã nguồn.'),
  { code: 'ai_provider_changed' }
)

/**
 * Consent cho điểm đến Nex (`[NEX-consent-identity]`, ADR 0029):
 * Gắn chặt theo `(projectId, realRoot, provider, baseUrl, accountId, freeTier)` để hai tài khoản
 * khác nhau của cùng nhà cung cấp (hoặc tầng miễn phí vs tài khoản trả phí) không dùng chung consent,
 * và tự xoá sạch khi đăng xuất (`revokeProvider`).
 */
export class NexConsentStore {
  private readonly approved = new Map<string, { provider: string; accountId: string | null }>()
  constructor(private readonly rootOf: (projectId: string) => Promise<string>) {}

  private async key(projectId: string, target: AiConsentTarget): Promise<string> {
    if (!target || target.runtime !== 'nex' ||
        typeof target.provider !== 'string' || !target.provider ||
        typeof target.baseUrl !== 'string' || !target.baseUrl) {
      throw changed()
    }
    const root = realpathSync.native(await this.rootOf(projectId))
    return JSON.stringify([projectId, root, target.provider, target.baseUrl, target.accountId ?? null, Boolean(target.freeTier)])
  }

  async hasConsent(projectId: string, target: AiConsentTarget): Promise<boolean> {
    return this.approved.has(await this.key(projectId, target))
  }

  async grantConsent(projectId: string, target: AiConsentTarget): Promise<void> {
    const k = await this.key(projectId, target)
    this.approved.set(k, { provider: target.provider, accountId: target.accountId ?? null })
  }

  /** Xoá mọi consent của một nhà cung cấp (và tuỳ chọn một accountId cụ thể) khi đăng xuất hoặc đổi/xoá khoá. */
  revokeProvider(provider: string, accountId?: string): void {
    for (const [k, meta] of this.approved) {
      if (meta.provider !== provider) continue
      if (accountId !== undefined && meta.accountId !== accountId) continue
      this.approved.delete(k)
    }
  }

  /** Xoá toàn bộ consent trong bộ nhớ. */
  clear(): void {
    this.approved.clear()
  }
}

const DEFAULT_WINDOW = 200_000

/**
 * `AgentAccounts` cho AgentService của Nex.
 */
export function nexAgentAccounts<T extends NexDestinationSource>(a: T, consent: NexConsentStore): T | AgentAccounts {
  if (!nexDestination(a)) return a
  const current = (): NexDestination | null => nexDestination(a)
  const base = a.modelRuntime
  const known = (dest: NexDestination) => base.getModel(dest.provider, dest.model)
  const modelOf = (dest: NexDestination) => {
    const info = known(dest)
    return {
      api: NATIVE_BUILTIN_API[dest.provider] ?? 'openai-completions',
      reasoning: false,
      input: ['text', 'image'] as ('text' | 'image')[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: DEFAULT_WINDOW,
      maxTokens: 16_384,
      ...(info ?? {}),
      id: dest.model,
      name: info?.name ?? dest.model,
      provider: dest.provider,
      baseUrl: dest.baseUrl
    }
  }
  return {
    modelRuntime: {
      getModel: (provider: string, id: string) => {
        const dest = current()
        return dest && provider === dest.provider && id === dest.model ? modelOf(dest) : undefined
      }
    },
    getSelectedModel: () => {
      const dest = current()
      return dest ? { provider: dest.provider, id: dest.model } : null
    },
    getConsentTarget: async () => {
      const dest = current()
      if (!dest) return null
      return {
        runtime: 'nex',
        provider: dest.provider,
        baseUrl: dest.baseUrl,
        ...(dest.accountId ? { accountId: dest.accountId } : {}),
        ...(dest.freeTier ? { freeTier: true } : {})
      } satisfies NexConsentTarget
    },
    hasConsent: (projectId, t) => consent.hasConsent(projectId, t),
    sessionIdentity: () => {
      const dest = current()
      return dest ? JSON.stringify(['nex', dest.provider, dest.baseUrl, dest.accountId ?? null, Boolean(dest.freeTier)]) : ''
    },
    selectedModelPricing: () => {
      const dest = current()
      if (!dest) return 'unknown'
      if (dest.freeTier) return 'free'
      if (dest.provider === 'ollama' || dest.provider === 'ollama-local') return 'local'
      if (dest.account) return 'subscription'
      return a.selectedModelPricing?.() ?? 'unknown'
    },
    selectedModelWindowKnown: () => {
      const dest = current()
      return !!dest && !!known(dest)
    },
    nexProvider: () => {
      const dest = current()
      return dest ? a.nexProviderFor({ provider: dest.provider, id: dest.model }) : null
    },
    clearExpiredApiKey: async (providerId: string) => { await a.clearExpiredApiKey?.(providerId) }
  }
}
