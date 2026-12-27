import type { BrowserWindow, WebContents } from 'electron'
import { join } from 'node:path'
import type { EngineStatus } from '@nexgraph/contracts/engine-status'
import type { AccountDevHooks } from './platform/ipc-context'
import { registerAppIpc, type UpdateLifecycle } from './app/ipc'
import type { EngineCommand, EngineHandle } from './platform/engine/launcher'
import { registerAdvisorIpc } from './features/advisor/ipc'
import { registerApiRoutesIpc } from './features/api/ipc'
import { registerC4Ipc } from './features/c4/ipc'
import { closeAgentsOwnedBy, registerAgentIpc } from './features/agent/ipc'
import { registerCollabIpc, stopCollab, stopCollabOwnedBy } from './features/collab/ipc'
import { registerDatabaseIpc } from './features/database/ipc'
import { registerDebugIpc, stopDebugger, stopDebuggerOwnedBy } from './features/debug/ipc'
import { registerExportIpc } from './features/export/ipc'
import { registerExtensionsIpc } from './features/extensions/ipc'
import { registerFilesIpc } from './features/files/ipc'
import { registerGitIpc } from './features/git/ipc'
import { registerGraphIpc } from './features/graph/ipc'
import { registerGraphPagesIpc } from './features/graph-pages/ipc'
import { registerIndexingIpc, stopWatchersOwnedBy } from './features/indexing/ipc'
import { registerInfraIpc } from './features/infra/ipc'
import { registerIntegrationsIpc } from './features/integrations/ipc'
import { registerLspIpc, stopLanguageServers, stopLanguageServersOwnedBy } from './features/lsp/ipc'
import { registerOverviewIpc } from './features/overview/ipc'
import { registerProjectsIpc } from './features/projects/ipc'
import { registerScreensIpc } from './features/screens/ipc'
import { registerSemanticIpc } from './features/semantic/ipc'
import { registerSemanticSearchIpc } from './features/semantic-search/ipc'
import { registerStackIpc } from './features/stack/ipc'
import { registerStudyIpc } from './features/study/ipc'
import { registerWorkspaceIpc } from './features/workspace/ipc'
import { killAllTerminals, killTerminalsOwnedBy, registerTerminalIpc } from './features/terminal/ipc'
import { createIpcContext } from './platform/ipc-context'

// Vòng đời app (index.ts, extension Code-OSS ở labs/) gọi các hàm này; mỗi tính năng giữ trạng thái của nó.
export { closeAllAgents, stopNexAccounts } from './features/agent/ipc'
export { registerSmokeLoopbackOrigin } from './features/agent/accounts'
export { stopAllWatchers } from './features/indexing/ipc'
export { stopAllMcpHttp } from './features/integrations/ipc'

/**
 * Dọn toàn bộ tài nguyên thuộc MỘT cửa sổ theo `webContents.id`: reload, renderer chết hoặc đóng cửa sổ
 * chỉ dừng agent, terminal, watcher, debugger, collab và language server của chính cửa sổ đó.
 */
export const closeWindowResources = (owner: WebContents): void => {
  closeAgentsOwnedBy(owner)
  killTerminalsOwnedBy(owner)
  stopWatchersOwnedBy(owner)
  stopDebuggerOwnedBy(owner)
  stopCollabOwnedBy(owner)
  stopLanguageServersOwnedBy(owner)
}

export interface EngineLifecycle {
  getStatus: () => EngineStatus
  restart: () => Promise<void>
}

/** Dừng language server, terminal, phiên gỡ lỗi và cộng tác khi thoát app. */
export const stopEditorProcesses = async (): Promise<void> => {
  stopLanguageServers()
  killAllTerminals()
  stopCollab()
  await stopDebugger()
}

/**
 * Đăng ký mọi kênh IPC: mỗi tính năng có `register<Tính năng>Ipc(ctx)` trong `features/<tính năng>/ipc.ts`.
 * `getHandle()` trả engine hiện tại hoặc null khi chưa sẵn sàng.
 */
export function registerIpc(
  getHandle: () => EngineHandle | null,
  getWindow: () => BrowserWindow | null,
  getCommand: () => EngineCommand,
  dataDir: string,
  devHooks?: AccountDevHooks,
  openWindow?: () => void,
  /** Dựng lại menu hệ thống sau khi đổi ngôn ngữ (index.ts nối vào appMenu). */
  rebuildMenu?: (locale: 'vi' | 'en') => void,
  /** Vòng đời engine (trạng thái & khởi động lại), đăng ký qua `ctx.onTrusted` để xác thực `mainFrame`. */
  engineLifecycle?: EngineLifecycle,
  /** Vòng đời cập nhật ứng dụng (kiểm tra, tải, cài đè & khởi động lại). */
  updateLifecycle?: UpdateLifecycle
): { approveProjectPath: (dirPath: string) => void } {
  const ctx = createIpcContext({ getHandle, getWindow, getCommand, dataDir, devHooks, openWindow, rebuildMenu })
  if (engineLifecycle) {
    ctx.onTrusted('engine:status', async () => engineLifecycle.getStatus())
    ctx.onTrusted('engine:restart', async () => engineLifecycle.restart())
  }
  registerAppIpc(ctx, updateLifecycle)
  // Thứ tự đăng ký cũng là thứ tự dọn khi gỡ dự án (`onProjectRemove`).
  registerProjectsIpc(ctx)
  registerGraphPagesIpc(ctx, join(__dirname, '../preload'))
  registerIndexingIpc(ctx)
  registerAgentIpc(ctx)
  registerIntegrationsIpc(ctx)
  registerLspIpc(ctx)
  registerFilesIpc(ctx)
  registerTerminalIpc(ctx)
  registerGitIpc(ctx)
  registerDebugIpc(ctx)
  registerCollabIpc(ctx)
  registerExtensionsIpc(ctx)
  registerGraphIpc(ctx)
  registerDatabaseIpc(ctx)
  registerAdvisorIpc(ctx)
  registerExportIpc(ctx)
  registerSemanticIpc(ctx)
  registerSemanticSearchIpc(ctx)
  registerWorkspaceIpc(ctx)
  registerOverviewIpc(ctx)
  registerApiRoutesIpc(ctx)
  registerC4Ipc(ctx)
  registerStackIpc(ctx)
  registerInfraIpc(ctx)
  registerScreensIpc(ctx)
  registerStudyIpc(ctx)
  return { approveProjectPath: ctx.approveProjectPath }
}
