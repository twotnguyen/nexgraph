import { join } from 'node:path'
import type { EngineCommand } from './launcher'

export function resolveEngineCommand(o: {
  isPackaged: boolean
  resourcesPath: string
  repoRoot: string
  platform?: NodeJS.Platform
}): EngineCommand {
  if (o.isPackaged) {
    const exe = (o.platform ?? process.platform) === 'win32' ? 'nexgraph-engine.exe' : 'nexgraph-engine'
    return {
      command: join(o.resourcesPath, 'engine', exe),
      args: [],
      // H1: model Whisper small INT8 nằm ở <resources>/models/whisper (extraResources); engine PyInstaller
      // không tự dò được thư mục này nên launcher truyền tường minh. media.py xếp sau user models.
      env: { NEXGRAPH_WHISPER_DIR: join(o.resourcesPath, 'models', 'whisper') }
    }
  }
  // Chạy module Python trực tiếp để dev dùng cùng đường chạy trên Windows và macOS.
  return { command: 'uv', args: ['run', '--project', join(o.repoRoot, 'engine'), '--locked', 'python', '-m', 'nexgraph_engine.cli'] }
}
