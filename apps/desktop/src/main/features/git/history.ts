import { relative, sep } from 'node:path'
import type { GitCommit, GitFileChange } from '@nexgraph/contracts/api'
import { isProtectedRel, resolveInside } from '../../platform/project-fs'
import { fail, git, gitBytes, gitFilterDisableArgs, isBinaryBuffer, safePaths, settleAll } from './repo'

export function parseGitLog(raw: string): GitCommit[] {
  if (!raw) return []
  const fields = raw.split('\0')
  if (fields.length % 6 !== 0 && fields.at(-1) === '') fields.pop()
  if (fields.length % 6 !== 0) throw fail('git_failed', 'Không đọc được lịch sử Git')
  const commits: GitCommit[] = []
  for (let i = 0; i < fields.length; i += 6) {
    const [sha, parentField, author, timestamp, subject, refs] = fields.slice(i, i + 6)
    const parents = parentField ? parentField.split(' ') : []
    const time = Number(timestamp)
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha) ||
        parents.some((parent) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(parent)) ||
        !timestamp || !Number.isSafeInteger(time)) throw fail('git_failed', 'Không đọc được lịch sử Git')
    commits.push({ sha, parents, author, time, subject, refs })
  }
  return commits
}

export async function gitHistory(root: string, all: boolean): Promise<GitCommit[]> {
  if (typeof all !== 'boolean') throw fail('bad_param', 'Tuỳ chọn lịch sử không hợp lệ')
  if (!all && !(await git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { okCodes: [1] })).trim()) return []
  const raw = await git(root, [
    'log', '-z', '--topo-order', '--decorate=short', '-n', '200',
    '--format=tformat:%H%x00%P%x00%an%x00%at%x00%s%x00%D', ...(all ? ['--all'] : ['HEAD'])
  ])
  return parseGitLog(raw)
}

async function commitAndParent(root: string, sha: string): Promise<{ commit: string; parent: string | null }> {
  if (typeof sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(sha)) throw fail('bad_param', 'Mã commit không hợp lệ')
  const ids = (await git(root, ['rev-list', '--parents', '-n', '1', sha, '--'])).trim().split(/\s+/)
  return { commit: ids[0], parent: ids[1] || null }
}

export async function gitCommitFiles(root: string, sha: string): Promise<GitFileChange[]> {
  const { commit, parent } = await commitAndParent(root, sha)
  const common = ['--name-status', '-z', '--find-renames', '--relative', '--no-ext-diff', '--no-textconv']
  const args = parent
    ? ['diff', ...common, parent, commit, '--', '.']
    : ['diff-tree', '--root', '--no-commit-id', '-r', ...common, commit, '--', '.']
  const fields = (await git(root, ['--literal-pathspecs', ...args])).split('\0')
  const changes: GitFileChange[] = []
  for (let i = 0; i < fields.length && fields[i];) {
    const status = fields[i++][0]
    const first = fields[i++]
    if (!first) throw fail('git_failed', 'Không đọc được danh sách tệp của commit')
    if (status === 'R' || status === 'C') {
      const path = fields[i++]
      if (!path) throw fail('git_failed', 'Không đọc được danh sách tệp của commit')
      changes.push({ path, status, from: first })
    } else {
      changes.push({ path: first, status })
    }
  }
  return changes
}

type CommitBlobResult =
  | { kind: 'missing'; bytes: null }
  | { kind: 'blob' | 'commit'; bytes: Buffer }

function isMissingObjectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  if (code === 'no_git' || code === 'bad_param' || code === 'outside_project' || code === 'protected_path') return false
  const msg = error.message
  return (
    /^fatal:\s*path\s+.+\s+(?:does not exist in|exists on disk, but not in)\s+/im.test(msg) ||
    /^fatal:\s*Path\s+.+\s+does not exist/im.test(msg)
  )
}

async function blobAt(
  root: string,
  revision: string,
  prefix: string,
  projectPath: string,
  filterArgs: string[]
): Promise<CommitBlobResult> {
  const relativePath = relative(resolveInside(root, '.'), resolveInside(root, projectPath)).split(sep).join('/')
  const spec = `${revision}:${prefix}${relativePath}`
  let type: string
  try {
    type = (await git(root, [...filterArgs, 'cat-file', '-t', spec])).trim()
  } catch (error) {
    if (isMissingObjectError(error)) return { kind: 'missing', bytes: null }
    throw error
  }
  if (type === 'blob') {
    const bytes = await gitBytes(root, [...filterArgs, 'cat-file', 'blob', spec])
    return { kind: 'blob', bytes }
  }
  if (type === 'commit') {
    const subSha = (await git(root, [...filterArgs, 'rev-parse', spec])).trim()
    return { kind: 'commit', bytes: Buffer.from(`Subproject commit ${subSha}\n`, 'utf8') }
  }
  return { kind: 'missing', bytes: null }
}

export async function gitCommitDiff(
  root: string,
  sha: string,
  file: string,
  from?: string
): Promise<{ before: string; after: string; binary?: boolean; deleted?: boolean }> {
  const [path, oldPath] = safePaths(root, [file, from === undefined ? file : from])
  if (isProtectedRel(path) || isProtectedRel(oldPath)) throw fail('protected_path', 'Tệp hoặc thư mục được bảo vệ')
  const [{ commit, parent }, prefixRaw, filterArgs] = await settleAll([
    commitAndParent(root, sha),
    git(root, ['rev-parse', '--show-prefix']),
    gitFilterDisableArgs(root)
  ])
  const prefix = prefixRaw.replace(/\r?\n$/, '')
  const [beforeEntry, afterEntry] = await settleAll([
    parent ? blobAt(root, parent, prefix, oldPath, filterArgs) : Promise.resolve<CommitBlobResult>({ kind: 'missing', bytes: null }),
    blobAt(root, commit, prefix, path, filterArgs)
  ])
  const isDeleted = afterEntry.kind === 'missing' && beforeEntry.kind !== 'missing'
  const isBinary =
    (beforeEntry.bytes !== null && isBinaryBuffer(beforeEntry.bytes)) ||
    (afterEntry.bytes !== null && isBinaryBuffer(afterEntry.bytes))
  if (isBinary) {
    return {
      before: '',
      after: '',
      binary: true,
      ...(isDeleted ? { deleted: true } : {})
    }
  }
  const before = beforeEntry.bytes ? beforeEntry.bytes.toString('utf8') : ''
  const after = afterEntry.bytes ? afterEntry.bytes.toString('utf8') : ''
  return { before, after }
}
