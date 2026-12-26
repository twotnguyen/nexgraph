/** Dò AI agent đã cài trên máy (W4.3): chỉ kiểm PATH/thư mục cấu hình và tệp MCP NexGraph tự ghi. */
import { accessSync, constants, lstatSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { AgentId } from '@nexgraph/contracts/integration-types'
import type { DetectedAgent, RuntimeAgentDef, RuntimeAgentPlatform } from '@nexgraph/contracts/runtime-agents'
import type { EngineCommand } from '../../platform/engine/launcher'
import { isMcpConfigured } from './integrations'
import { RUNTIME_AGENT_DEFS } from './runtime-agents'

export interface DetectAgentsOptions {
  projectRoot: string
  cmd: EngineCommand
  dataDir: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** Bỏ qua cache ngắn 30 s (nút "Dò lại" / sau khi nối NexGraph). */
  refresh?: boolean
  timeoutMs?: number
  cacheTtlMs?: number
  now?: () => number
  defs?: readonly RuntimeAgentDef[]
}

export const DETECT_CACHE_TTL_MS = 30_000
const DEFAULT_TIMEOUT_MS = 1_500
const _cache = new Map<string, { expiresAt: number; value: DetectedAgent[] }>()

/** Xoá cache dò agent (dùng trong test hoặc khi cần dò tươi toàn cục). */
export function clearAgentDetectionCache(): void {
  _cache.clear()
}

function platformKey(platform: NodeJS.Platform): RuntimeAgentPlatform {
  return platform === 'win32' ? 'win32' : platform === 'darwin' ? 'darwin' : 'linux'
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined) return value
  }
  return undefined
}

function expandConfigDir(template: string, env: NodeJS.ProcessEnv, homeDir: string): string[] {
  const norm = template.replace(/\\/g, '/').trim()
  if (norm === '~') return [homeDir]
  if (norm.startsWith('~/')) return [join(homeDir, ...norm.slice(2).split('/').filter(Boolean))]
  const match = /^%([A-Za-z_][A-Za-z0-9_]*)%(?:\/(.*))?$/.exec(norm)
  if (!match) return []
  const varName = match[1].toUpperCase()
  const base = envValue(env, varName) ?? (varName === 'USERPROFILE' ? homeDir : undefined)
  if (!base) return []
  return [join(base, ...(match[2] ?? '').split('/').filter(Boolean))]
}

function findConfigDir(def: RuntimeAgentDef, opts: {
  env: NodeJS.ProcessEnv
  homeDir: string
  platform: NodeJS.Platform
}): { dir?: string; unknown: boolean } {
  let unknown = false
  for (const template of def.configDirs[platformKey(opts.platform)] ?? []) {
    for (const dir of expandConfigDir(template, opts.env, opts.homeDir)) {
      try {
        const info = lstatSync(dir)
        // Thư mục cấu hình là symlink: không đi theo (có thể trỏ ra ngoài thư mục người dùng), không lỗi.
        if (info.isSymbolicLink()) continue
        if (info.isDirectory()) return { dir, unknown: false }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EACCES' || code === 'EPERM') unknown = true
      }
    }
  }
  return { unknown }
}

function findBinary(def: RuntimeAgentDef, opts: {
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
}): { path?: string; unknown: boolean } {
  const sep = opts.platform === 'win32' ? ';' : delimiter
  const rawPath = envValue(opts.env, 'PATH') ?? ''
  const dirs = rawPath.split(sep).map((part) => part.trim().replace(/^"|"$/g, '')).filter(Boolean)
  const pathext = opts.platform === 'win32'
    ? (envValue(opts.env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').map((ext) => ext.trim()).filter(Boolean)
    : ['']
  let unknown = false
  for (const dir of dirs) {
    for (const name of def.cli) {
      const names = opts.platform === 'win32' && !/\.[A-Za-z0-9]+$/.test(name)
        ? pathext.map((ext) => name + (ext.startsWith('.') ? ext : `.${ext}`))
        : [name]
      for (const candidate of names) {
        const full = join(dir, candidate)
        try {
          // stat (không phải lstat): binary CLI cài qua Homebrew/npm thường là symlink hợp lệ (claude, codex).
          if (!statSync(full).isFile()) continue
          if (opts.platform !== 'win32') accessSync(full, constants.X_OK)
          return { path: full, unknown: false }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'EACCES' || code === 'EPERM') unknown = true
        }
      }
    }
  }
  return { unknown }
}

function cacheKey(opts: DetectAgentsOptions, env: NodeJS.ProcessEnv, homeDir: string, platform: NodeJS.Platform): string {
  return JSON.stringify([
    opts.projectRoot, opts.dataDir, homeDir, platform,
    envValue(env, 'PATH') ?? '', envValue(env, 'PATHEXT') ?? '', envValue(env, 'APPDATA') ?? '',
    envValue(env, 'LOCALAPPDATA') ?? '', envValue(env, 'USERPROFILE') ?? ''
  ])
}

/**
 * Dò các agent đã cài: không chạy binary, không đọc token/cấu hình bí mật.
 * Chỉ đọc tệp cấu hình MCP mà NexGraph tự ghi để xác định `nexgraphConfigured`.
 */
export async function detectAgents(opts: DetectAgentsOptions): Promise<DetectedAgent[]> {
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const homeDir = opts.homeDir ?? (
    platform === 'win32'
      ? (envValue(env, 'USERPROFILE') ?? homedir() ?? envValue(env, 'HOME'))
      : (envValue(env, 'HOME') ?? envValue(env, 'USERPROFILE') ?? homedir())
  )
  const now = opts.now ?? Date.now
  const ttl = opts.cacheTtlMs ?? DETECT_CACHE_TTL_MS
  const key = cacheKey(opts, env, homeDir, platform)
  if (!opts.refresh) {
    const hit = _cache.get(key)
    if (hit && hit.expiresAt > now()) return hit.value.map((item) => ({ ...item }))
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const deadline = now() + Math.max(0, timeoutMs)
  const defs = opts.defs ?? RUNTIME_AGENT_DEFS
  const result: DetectedAgent[] = []
  for (const def of defs) {
    if (now() >= deadline) {
      result.push({ id: def.id, ten: def.ten, installed: false, nexgraphConfigured: false, unknown: true })
      continue
    }
    const binary = findBinary(def, { env, platform })
    const config = findConfigDir(def, { env, homeDir, platform })
    const installed = binary.path !== undefined || config.dir !== undefined
    let configured = false
    if (def.supports.includes('mcp')) {
      configured = isMcpConfigured(def.id as AgentId, opts.projectRoot, opts.cmd, opts.dataDir, { scope: 'project' }, homeDir)
        || isMcpConfigured(def.id as AgentId, opts.projectRoot, opts.cmd, opts.dataDir, { scope: 'user' }, homeDir)
    }
    const entry: DetectedAgent = {
      id: def.id,
      ten: def.ten,
      installed,
      nexgraphConfigured: configured
    }
    if (binary.path !== undefined) entry.binaryPath = binary.path
    if (config.dir !== undefined) entry.configDir = config.dir
    if (!installed && (binary.unknown || config.unknown)) entry.unknown = true
    result.push(entry)
  }
  _cache.set(key, { expiresAt: now() + ttl, value: result.map((item) => ({ ...item })) })
  return result
}
