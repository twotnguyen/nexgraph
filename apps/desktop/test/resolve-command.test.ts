import { join } from 'node:path'
import { expect, it } from 'vitest'
import { resolveEngineCommand } from '../src/main/platform/engine/resolve-command'

it('packaged darwin', () =>
  expect(resolveEngineCommand({ isPackaged: true, resourcesPath: '/R', repoRoot: '/X', platform: 'darwin' })).toEqual({
    command: join('/R', 'engine', 'nexgraph-engine'),
    args: [],
    env: { NEXGRAPH_WHISPER_DIR: join('/R', 'models', 'whisper') }
  }))

it('packaged win32', () => {
  const cmd = resolveEngineCommand({ isPackaged: true, resourcesPath: 'C:\\R', repoRoot: 'C:\\X', platform: 'win32' })
  expect(cmd.command).toBe(join('C:\\R', 'engine', 'nexgraph-engine.exe'))
  expect(cmd.env).toEqual({ NEXGRAPH_WHISPER_DIR: join('C:\\R', 'models', 'whisper') })
})

it('dev uses the Python module in the locked uv project', () =>
  expect(resolveEngineCommand({ isPackaged: false, resourcesPath: '', repoRoot: '/X' })).toEqual({
    command: 'uv',
    args: ['run', '--project', join('/X', 'engine'), '--locked', 'python', '-m', 'nexgraph_engine.cli']
  }))
