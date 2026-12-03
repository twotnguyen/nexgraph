import { app } from 'electron'
import { join } from 'node:path'

/** Thư viện 3 trang Graphify đóng gói kèm app (electron-builder extraResources). */
export const graphPagesLibsDir = (): string => app.isPackaged
  ? join(process.resourcesPath, 'graph-pages')
  : join(app.getAppPath(), 'resources', 'graph-pages')
