import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { hasEngineVenv, resolveEngineCommand } from '../src/main/platform/engine/resolve-command'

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

it('dev uses the Python module in the locked uv project when venv is absent', () =>
  expect(resolveEngineCommand({ isPackaged: false, resourcesPath: '', repoRoot: '/X', hasVenv: false })).toEqual({
    command: 'uv',
    args: ['run', '--project', join('/X', 'engine'), '--locked', 'python', '-m', 'nexgraph_engine.cli']
  }))

it('dev adds --no-sync when engine .venv already exists (Windows & POSIX)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ng-resolve-cmd-'))
  try {
    const winDir = join(tmp, 'win')
    mkdirSync(join(winDir, 'engine', '.venv', 'Scripts'), { recursive: true })
    writeFileSync(join(winDir, 'engine', '.venv', 'Scripts', 'python.exe'), '')
    expect(hasEngineVenv(join(winDir, 'engine'), 'win32')).toBe(true)
    expect(resolveEngineCommand({ isPackaged: false, resourcesPath: '', repoRoot: winDir, platform: 'win32' })).toEqual({
      command: 'uv',
      args: ['run', '--project', join(winDir, 'engine'), '--locked', '--no-sync', 'python', '-m', 'nexgraph_engine.cli']
    })

    const macDir = join(tmp, 'mac')
    mkdirSync(join(macDir, 'engine', '.venv', 'bin'), { recursive: true })
    writeFileSync(join(macDir, 'engine', '.venv', 'bin', 'python'), '')
    expect(hasEngineVenv(join(macDir, 'engine'), 'darwin')).toBe(true)
    expect(resolveEngineCommand({ isPackaged: false, resourcesPath: '', repoRoot: macDir, platform: 'darwin' })).toEqual({
      command: 'uv',
      args: ['run', '--project', join(macDir, 'engine'), '--locked', '--no-sync', 'python', '-m', 'nexgraph_engine.cli']
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
