import type { WebContents } from 'electron'
import type { CollabHello } from '@nexgraph/contracts/api'
import { CollabHub } from './hub'
import { FsError } from '../../platform/project-fs'
import { type IpcContext, ownerIdOf, sendOwned } from '../../platform/ipc-context'

/** Mỗi cửa sổ giữ một CollabHub độc lập theo `webContents.id`, tránh đè phiên cộng tác LAN giữa các cửa sổ. */
const collabHubs = new Map<number, CollabHub>()

/** Đóng phiên cộng tác của MỘT cửa sổ khi reload/crash/đóng cửa sổ. */
export const stopCollabOwnedBy = (owner: WebContents): void => {
  const key = ownerIdOf(owner)
  const hub = collabHubs.get(key)
  collabHubs.delete(key)
  hub?.stop()
}

/** Đóng mọi phiên cộng tác khi thoát app. */
export const stopCollab = (): void => {
  for (const hub of collabHubs.values()) hub.stop()
  collabHubs.clear()
}

/** Cộng tác LAN: main chỉ mở/nối WebSocket và chuyển tiếp gói nhị phân giữa renderer và các máy khác. */
export function registerCollabIpc(ctx: IpcContext): void {
  const { onFrom } = ctx
  stopCollab()
  const hubFor = (owner: WebContents): CollabHub => {
    const key = ownerIdOf(owner)
    const existing = collabHubs.get(key)
    if (existing) return existing
    const created = new CollabHub((event) => sendOwned(owner, 'collab:event', event))
    collabHubs.set(key, created)
    return created
  }
  onFrom('collab:host', async (owner, hello: CollabHello) => {
    if (!hello || typeof hello.file !== 'string' || typeof hello.host !== 'string') throw new FsError('bad_param', 'Thiếu tên tệp chia sẻ')
    return hubFor(owner).host({ file: hello.file.slice(0, 500), host: hello.host.slice(0, 80) })
  })
  onFrom('collab:join', async (owner, address: string, code: string) => hubFor(owner).join(String(address), String(code)))
  onFrom('collab:send', async (owner, data: Uint8Array) => { if (data instanceof Uint8Array) collabHubs.get(ownerIdOf(owner))?.send(data) })
  onFrom('collab:stop', async (owner) => { collabHubs.get(ownerIdOf(owner))?.stop() })
}
