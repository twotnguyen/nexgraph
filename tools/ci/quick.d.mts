/** Khai báo kiểu cho quick.mjs (script chạy bằng Node; test desktop import qua đường này). */

export const root: string

export interface ShortCmd {
  label: string
  cmd: string
  args: string[]
  cwd: string
}

export function resolveBase(cwd?: string): { base: string | null; ok: boolean }
export function collectChangedFiles(options?: {
  base?: string | null
  cwd?: string
}): { files: string[]; ok: boolean; error: string | null }
export function buildCommands(needs: import('./changes.mjs').CiNeeds): ShortCmd[]
export function cleanEnv(): Record<string, string | undefined>
export function main(argv?: string[]): number
