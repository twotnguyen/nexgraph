import type { AccountDevHooks } from '../features/agent/accounts'
export { nexAuthNoOpenAllowed } from '../features/agent/nex/accounts'

/**
 * Hook kiểm thử của luồng tài khoản AI. Chỉ nối khi app chạy từ mã nguồn: bản đóng gói luôn trả
 * `undefined` để cờ môi trường không thể đổi hành vi sản phẩm (bản cài không đọc `process.env` cho
 * các nhánh lỗi giả lập).
 */
export function accountDevHooks(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): AccountDevHooks | undefined {
  if (isPackaged) return undefined
  return env.NEXGRAPH_DEV_FAIL_RESTORE_KEY === '1' ? { failRestoreKey: true } : undefined
}

/**
 * URL dev server của electron-vite (M-05): bản đóng gói luôn nạp tệp cục bộ trong asar,
 * bỏ qua `ELECTRON_RENDERER_URL` để không thể ép cửa sổ chính (có đủ preload IPC) nạp URL lạ.
 */
export function devRendererUrl(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (isPackaged) return undefined
  return env.ELECTRON_RENDERER_URL || undefined
}
