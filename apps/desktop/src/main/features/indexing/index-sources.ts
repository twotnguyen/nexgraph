import type { IndexOptions, IndexSources } from '@nexgraph/contracts/graph-types'
import { readJson, writeJson, type SecretStore } from '../../platform/settings'

/**
 * Nguồn bổ sung của lần index (W11), theo dự án.
 * Lựa chọn (không bí mật) nằm trong tệp JSON; DSN PostgreSQL nằm trong kho khoá và chỉ rời main trong thân request tới engine.
 */
export class IndexSourceStore {
  constructor(private readonly file: string, private readonly secrets: SecretStore) {}

  hasDsn(pid: string): boolean {
    return !!this.secrets.get(`pg:${pid}`)
  }

  saveDsn(pid: string, dsn: string | null): void {
    if (dsn?.trim()) this.secrets.set(`pg:${pid}`, dsn.trim())
    else this.secrets.remove(`pg:${pid}`)
  }

  /** Gỡ dự án: không để lại DSN hay lựa chọn của dự án không còn trong danh sách. */
  forget(pid: string): void {
    if (!pid || pid === '__proto__' || pid === 'constructor' || pid === 'prototype') return
    this.secrets.remove(`pg:${pid}`)
    const all = readJson(this.file)
    if (!Object.hasOwn(all, pid)) return
    delete all[pid]
    writeJson(this.file, all)
  }

  remembered(pid: string): IndexSources | null {
    if (!pid || pid === '__proto__' || pid === 'constructor' || pid === 'prototype') return null
    const all = readJson(this.file)
    return Object.hasOwn(all, pid) ? ((all[pid] as IndexSources | undefined) ?? null) : null
  }

  /** Hộp thoại gửi `sources` thì nhớ lại; nút "Index lại" không gửi thì dùng bản đã nhớ để nguồn không bị rơi. */
  resolve(pid: string, opts?: IndexOptions): { opts: IndexOptions | undefined; postgresDsn?: string } {
    if (opts?.sources) writeJson(this.file, { ...readJson(this.file), [pid]: opts.sources })
    const sources = opts?.sources ?? this.remembered(pid)
    if (!sources) return { opts }
    const dsn = sources.postgres ? this.secrets.get(`pg:${pid}`) : null
    return { opts: { ...opts, sources }, ...(dsn ? { postgresDsn: dsn } : {}) }
  }
}
