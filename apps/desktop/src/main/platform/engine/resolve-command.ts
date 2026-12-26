import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { EngineCommand } from './launcher'

/** Kiểm tra `.venv` của engine đã dựng sẵn chưa để bỏ bước `uv` quét lại 140+ gói mỗi lần khởi động dev. */
export function hasEngineVenv(engineDir: string, platform: NodeJS.Platform = process.platform): boolean {
  const pythonBin = platform === 'win32'
    ? join(engineDir, '.venv', 'Scripts', 'python.exe')
    : join(engineDir, '.venv', 'bin', 'python')
  return existsSync(pythonBin)
}

export function resolveEngineCommand(o: {
  isPackaged: boolean
  resourcesPath: string
  repoRoot: string
  platform?: NodeJS.Platform
  /** Ghi đè kiểm tra tồn tại `.venv` cho test đơn vị. */
  hasVenv?: boolean
}): EngineCommand {
  const platform = o.platform ?? process.platform
  if (o.isPackaged) {
    const exe = platform === 'win32' ? 'nexgraph-engine.exe' : 'nexgraph-engine'
    return {
      command: join(o.resourcesPath, 'engine', exe),
      args: [],
      // H1: model Whisper small INT8 nằm ở <resources>/models/whisper (extraResources); engine PyInstaller
      // không tự dò được thư mục này nên launcher truyền tường minh. media.py xếp sau user models.
      env: { NEXGRAPH_WHISPER_DIR: join(o.resourcesPath, 'models', 'whisper') }
    }
  }
  const engineDir = join(o.repoRoot, 'engine')
  const venvReady = o.hasVenv ?? hasEngineVenv(engineDir, platform)
  // Chạy module Python trực tiếp để dev dùng cùng đường chạy trên Windows và macOS.
  // Khi `.venv` đã tồn tại, truyền `--no-sync` để tránh `uv` kiểm tra lại toàn bộ lockfile khi máy bận.
  const args = venvReady
    ? ['run', '--project', engineDir, '--locked', '--no-sync', 'python', '-m', 'nexgraph_engine.cli']
    : ['run', '--project', engineDir, '--locked', 'python', '-m', 'nexgraph_engine.cli']
  return { command: 'uv', args }
}
