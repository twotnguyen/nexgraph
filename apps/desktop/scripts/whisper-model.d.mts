export type WhisperModelFile = { url: string; sha256: string; bytes: number }
export type WhisperSmallConfig = { model: string; source: string; revision: string; license: string; files: Record<string, WhisperModelFile> }
export const WHISPER_SMALL_CONFIG: string
export const DOWNLOAD_TIMEOUT_MS: number
export function loadWhisperSmall(file?: string): WhisperSmallConfig
export function sha256File(path: string): Promise<string>
export function missingOrBadWhisperFiles(dir: string, files: Record<string, WhisperModelFile>): Promise<string[]>
export function isWhisperModelCurrent(dir: string, files: Record<string, WhisperModelFile>): Promise<boolean>
export function packagedWhisperModelDir(appDir: string, platform?: NodeJS.Platform, model?: string): string
export function fetchWhisperModel(o: {
  config?: WhisperSmallConfig
  out: string
  log?: (line: string) => void
  fetchImpl?: typeof fetch
  timeoutMs?: number
}): Promise<{ status: 'current' | 'fetched'; dest: string; fetched: number }>
export function assertPackagedWhisperModel(o: {
  appDir: string
  platform?: NodeJS.Platform
  config?: WhisperSmallConfig
  log?: (line: string) => void
}): Promise<string>
