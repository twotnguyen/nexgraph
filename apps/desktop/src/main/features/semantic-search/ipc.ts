/** IPC H2: tìm kiếm ngữ nghĩa cục bộ — proxy trạng thái/cấu hình/tải model sang engine. */
import { BrowserWindow } from 'electron'
import type { SemanticSearchStatus } from '@nexgraph/contracts/semantic-search-types'
import type { IpcContext } from '../../platform/ipc-context'

function broadcastChanged(projectId: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('semantic-search:changed', projectId)
  }
}

/** Đăng ký các kênh `semantic-search:*`; đường dẫn dự án chỉ suy từ projectId engine đã biết. */
export function registerSemanticSearchIpc(ctx: IpcContext): void {
  const { on, api } = ctx
  const changed = (pid: string, result: SemanticSearchStatus): SemanticSearchStatus => {
    broadcastChanged(pid)
    return result
  }
  on('semantic-search:status', (pid: string) => api().semanticSearchStatus(pid))
  on('semantic-search:configure', async (pid: string, enabled: boolean, weight?: number) =>
    changed(pid, await api().semanticSearchConfigure(pid, enabled === true, typeof weight === 'number' ? weight : undefined)))
  on('semantic-search:start-index', async (pid: string, force?: boolean) =>
    changed(pid, await api().semanticSearchStartIndex(pid, force === true)))
  on('semantic-search:cancel-index', async (pid: string) => changed(pid, await api().semanticSearchCancelIndex(pid)))
  on('semantic-search:start-download', async (pid: string) => changed(pid, await api().semanticSearchStartDownload(pid)))
  on('semantic-search:cancel-download', async (pid: string) => changed(pid, await api().semanticSearchCancelDownload(pid)))
}
