/** Khai báo kiểu cho quick.mjs (script chạy bằng Node; test desktop import qua đường này). */

export const root: string

export interface ShortCmd {
  label: string
  kind: 'uv' | 'pnpm' | 'node'
  args: string[]
  cwd: string
}

export function resolveBase(cwd?: string): { base: string | null; ok: boolean }
export function collectChangedFiles(options?: {
  base?: string | null
  cwd?: string
}): { files: string[]; ok: boolean; error: string | null }
export function isDesktopTestFile(f: string): boolean
export function siblingTestFor(f: string): string | null
export function desktopVitestTargets(files: string[]): { targets: string[]; full: boolean; relevant: boolean }
export function enginePytestTargets(files: string[]): { targets: string[]; full: boolean; relevant: boolean }
export function buildCommands(needs: import('./changes.mjs').CiNeeds, files?: string[]): ShortCmd[]
export function fullCommands(): ShortCmd[]
export function cleanEnv(): Record<string, string | undefined>
export function pnpmBin(): { node: string; pnpm: string }
export function main(argv?: string[]): number
