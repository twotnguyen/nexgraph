import { join } from 'node:path'
import type { EngineCommand } from '../../../platform/engine/launcher'
import type { CrashLoopGuard, SseReconnectGuard } from '../loop-guard'
import { findLatestOpencodeDbBackup } from '../runtime-capabilities'
import type { SessionSpec } from '../session'
import type { AgentSession } from '../types'
import { NexClient } from './client'
import {
  nexAccountConfig, nexConfig, nexConfigFiles, nexProjectKey, nexProviderEnv,
  type NexProvider, type NexThreadOverrides
} from './config'
import { NexSession, type NexChildSessionEvent, type NexFormRuntimeHandler } from './session'
import { NEX_RUNTIME_VERSION, NexSidecar, resolveNexBinary } from './sidecar'

/** Env bổ sung của test/QA: bỏ giá trị undefined để khớp Record<string, string>. */
const extraEnv = (source: NodeJS.ProcessEnv = {}): Record<string, string> =>
  Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))

const coded = (code: string, message: string): Error => Object.assign(new Error(message), { name: 'AgentError', code })

export type NexRuntimeOptions = {
  /** `<userData>` của app; Nex dùng `<userData>/nex`. */
  dataDir: string
  isPackaged: boolean
  resourcesPath: string
  engineCommand: () => EngineCommand
  getProvider: () => Promise<NexProvider | null>
  /** Model mặc định đã chọn trong khối tài khoản Nex; null thì dùng nhà cung cấp tuỳ chỉnh của app. */
  getAccountModel?: () => Promise<{ provider: string; id: string } | null>
  /** Biến môi trường API key của nhà cung cấp built-in (từ Electron `safeStorage`, không ghi đĩa). */
  getBuiltinEnv?: () => Promise<Record<string, string>>
  /** Gốc dữ liệu Nex (mặc định `<dataDir>/nex`); tài khoản/token nằm trong `<userData>/nex`. */
  nexDataDir?: string
  env?: NodeJS.ProcessEnv
  /** Cho test/QA: bỏ qua tìm binary. */
  binPath?: string | null
  /** Cho test/QA: hạn chờ sidecar báo ready (mặc định 30 s). */
  startupTimeoutMs?: number
  /** Ghi đè phiên bản runtime dùng để sao lưu `opencode.db` khi nâng cấp (mặc định `NEX_RUNTIME_VERSION`). */
  runtimeVersion?: string
  /** Tuỳ chọn riêng cho thread hiện tại (`zed@168964ea32`), không ghi đè mặc định toàn cục. */
  threadOverrides?: NexThreadOverrides
  /** Bộ chống khởi động vòng lặp khi sidecar chết liên tục (`K11`). */
  crashLoopGuard?: CrashLoopGuard
  /** Bảo vệ phục hồi khi mất SSE (`K11`): thu hồi duyệt chờ và đối chiếu trạng thái khi nối lại. */
  sseReconnectGuard?: SseReconnectGuard
  /** Thông báo đường dẫn sao lưu `opencode.db` mới nhất sau khi khởi động/nâng cấp (`P0-18`). */
  onDbBackup?: (backupPath: string | null) => void
  /** G049: cầu nối `Form.Service` của runtime OpenCode 2.6.7 sang `FormBridge`. */
  onFormRequested?: NexFormRuntimeHandler
  /** G049: thông báo phiếu hỏi đã khép trên runtime. */
  onFormSettled?: (formId: string, status: 'replied' | 'cancelled') => void
  /** G050: theo dõi vòng đời phiên con subagent chỉ đọc tại Main (Tầng 3). */
  onChildSessionEvent?: (event: NexChildSessionEvent) => void
  log?: (line: string) => void
}

/** Binary Nex nếu máy có; dùng cho cài đặt runtime (Nex mặc định khi tìm thấy). */
export function nexAvailable(o: { isPackaged: boolean; resourcesPath: string; env?: NodeJS.ProcessEnv }): boolean {
  return resolveNexBinary({ env: o.env ?? process.env, isPackaged: o.isPackaged, resourcesPath: o.resourcesPath }) !== null
}

/**
 * Chọn model cho thread hiện tại theo nguyên tắc cô lập từng thread (`zed@168964ea32`):
 * nếu `spec.model` đã xác định rõ và khác model mặc định toàn cục của account, giữ nguyên lựa chọn
 * của thread đó mà không ghi đè mặc định của app.
 */
export function resolveThreadModelSelection(
  specModel: { provider: string; id: string },
  accountModel: { provider: string; id: string } | null
): { provider: string; id: string; providerId?: string } {
  if (!accountModel) {
    return { provider: specModel.provider, id: specModel.id }
  }
  if (specModel.provider && specModel.id && (specModel.provider !== accountModel.provider || specModel.id !== accountModel.id)) {
    return { provider: specModel.provider, id: specModel.id, providerId: specModel.provider }
  }
  return { provider: accountModel.provider, id: accountModel.id, providerId: accountModel.provider }
}

/** Một tiến trình Nex cho mỗi dự án; phiên đóng thì tiến trình dừng theo. */
export async function createNexSession(spec: SessionSpec, o: NexRuntimeOptions): Promise<AgentSession> {
  const account = await o.getAccountModel?.() ?? null
  const provider = account ? null : await o.getProvider()
  if (!account && !provider) {
    throw coded('ai_not_configured', 'Chưa chọn model AI. Hãy chọn model miễn phí OpenCode hoặc kết nối nhà cung cấp trong Cài đặt.')
  }
  const bin = o.binPath === null ? null : o.binPath ?? resolveNexBinary({
    env: o.env ?? process.env, isPackaged: o.isPackaged, resourcesPath: o.resourcesPath
  })
  if (!bin) throw coded('ai_runtime_missing', 'Chưa tìm thấy runtime Nex trên máy này. Bản dev: đặt NEX_OPENCODE_BIN tới opencode.exe, hoặc cài runtime vào ~/.opencode/bin, rồi khởi động lại ứng dụng.')
  const builtinEnv = account ? (await o.getBuiltinEnv?.() ?? {}) : {}
  const root = spec.cwd
  const dataRoot = o.nexDataDir ?? join(o.dataDir, 'nex')
  const projectKey = nexProjectKey(spec.projectId ?? root)
  const homeDir = join(dataRoot, 'home')
  const configDir = join(dataRoot, 'projects', projectKey, 'config')

  if (o.crashLoopGuard) {
    const check = o.crashLoopGuard.canStart(projectKey)
    if (!check.allowed) {
      throw coded('ai_crash_loop', check.reason ?? 'Phát hiện khởi động lại liên tục; tạm dừng mở runtime Nex.')
    }
  }

  const threadModel = resolveThreadModelSelection(spec.model, account)
  const sidecar = new NexSidecar({
    bin,
    dataDir: dataRoot,
    projectKey,
    // HOME dùng chung để đăng nhập một lần dùng được cho mọi dự án; cấu hình (MCP, quyền, chỉ dẫn) theo dự án.
    homeDir,
    configDir,
    cwd: root,
    runtimeVersion: o.runtimeVersion ?? NEX_RUNTIME_VERSION,
    config: () => {
      if (account) {
        return nexAccountConfig({
          root,
          engine: o.engineCommand(),
          dataDir: o.dataDir,
          configDir,
          providerID: threadModel.provider,
          model: threadModel.id,
          ...(o.threadOverrides ? { threadOverrides: o.threadOverrides } : {})
        })
      }
      if (!provider) throw coded('ai_not_configured', 'Chưa chọn model AI.')
      return nexConfig({
        root,
        engine: o.engineCommand(),
        dataDir: o.dataDir,
        configDir,
        provider: { ...provider, model: threadModel.id || provider.model },
        ...(o.threadOverrides ? { threadOverrides: o.threadOverrides } : {})
      })
    },
    files: nexConfigFiles,
    env: { ...builtinEnv, ...(provider ? nexProviderEnv(provider) : {}), ...extraEnv(o.env) },
    envSource: process.env,
    startupTimeoutMs: o.startupTimeoutMs,
    log: o.log
  })
  const unwatchCrash = o.crashLoopGuard
    ? sidecar.onUnexpectedExit(() => { o.crashLoopGuard?.recordCrash(projectKey) })
    : null
  const onAbort = () => { void sidecar.stop().catch(() => {}) }
  spec.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (spec.signal?.aborted) throw coded('ai_cancelled', 'Phiên Nex đã đóng')
    await sidecar.start()
    if (spec.signal?.aborted) throw coded('ai_cancelled', 'Phiên Nex đã đóng')
    o.onDbBackup?.(findLatestOpencodeDbBackup(homeDir))
    // Getter, không chép URL/mật khẩu: sidecar khởi động lại thì client + SSE dùng cổng/mật khẩu mới.
    const client = new NexClient({ baseUrl: () => sidecar.url, secret: () => sidecar.secret })
    return new NexSession({
      root, client,
      model: { provider: threadModel.provider, id: threadModel.id },
      contextWindow: spec.model.contextWindow,
      ...(threadModel.providerId ? { providerId: threadModel.providerId } : {}),
      initialTools: spec.tools,
      gate: spec.gate, isEdit: () => (spec.getMode?.() ?? 'edit') === 'edit',
      getPolicy: spec.getPolicy,
      getCheckpoints: () => spec.getTask?.()?.checkpoints ?? null,
      assertEditable: spec.assertEditable,
      sourceExcludes: spec.sourceExcludes,
      sseReconnectGuard: o.sseReconnectGuard,
      sessionKey: spec.projectId ?? root,
      onCheckpoint: spec.onCheckpoint,
      stopSidecar: async () => {
        unwatchCrash?.()
        await sidecar.stop()
      },
      watchSidecar: (listener) => sidecar.onUnexpectedExit(listener),
      onProviderFailure: spec.onProviderFailure,
      onTurn: spec.beforeModelTurn,
      initialOcId: spec.ocId,
      forkFromOcId: spec.forkFromOcId,
      onOcId: spec.onOcId,
      replayHistory: spec.replayHistory,
      expectMcp: true,
      ...(o.onFormRequested ? { onFormRequested: o.onFormRequested } : {}),
      ...(o.onFormSettled ? { onFormSettled: o.onFormSettled } : {}),
      ...(o.onChildSessionEvent ? { onChildSessionEvent: o.onChildSessionEvent } : {})
    })
  } catch (error) {
    unwatchCrash?.()
    // Không để tiến trình mồ côi khi dựng client/phiên hỏng sau khi sidecar đã lên.
    await sidecar.stop().catch(() => {})
    throw error
  } finally {
    spec.signal?.removeEventListener('abort', onAbort)
  }
}
