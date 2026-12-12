import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_GRAPH_JSON_REL_PATH,
  MERGE_DRIVER_ATTR,
  MERGE_DRIVER_MARKER,
  MERGE_DRIVER_NAME,
  MERGE_DRIVER_SECTION,
  detectTrackedGraphJson,
  installJsonMergeDriver,
  mergeDriverCommand,
  mergeDriverStatus,
  uninstallJsonMergeDriver
} from '../src/main/features/integrations/git-hook'

const cmd = { command: '/Apps/NexGraph/nexgraph-engine', args: [] as string[] }

function git(dir: string, args: string[], extraEnv: Record<string, string> = {}): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      ...extraEnv
    }
  })
}

function newRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ng-md-')))
  git(dir, ['init', '-q'])
  return dir
}

describe('git 3-way json merge-driver', () => {
  let root: string

  beforeEach(() => {
    root = newRepo()
  })

  it('không phải kho git: status no_git, install ném no_git, uninstall trả no_git', () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'ng-md-nogit-')))
    expect(mergeDriverStatus(plain, cmd)).toEqual({
      status: 'no_git',
      trackedPaths: [],
      configuredPaths: [],
      driver: null
    })
    expect(() => installJsonMergeDriver(plain, cmd)).toThrow(expect.objectContaining({ code: 'no_git' }))
    expect(uninstallJsonMergeDriver(plain, cmd).status).toBe('no_git')
  })

  it('phát hiện đúng tệp graph.json đang được git theo dõi qua git ls-files', () => {
    mkdirSync(join(root, 'graphify-out'), { recursive: true })
    mkdirSync(join(root, 'docs', 'sub'), { recursive: true })
    writeFileSync(join(root, 'graphify-out', 'graph.json'), '{"nodes":[]}\n')
    writeFileSync(join(root, 'docs', 'sub', 'graph.json'), '{"nodes":[]}\n')
    writeFileSync(join(root, 'untracked-graph.json'), '{}\n')
    writeFileSync(join(root, 'package.json'), '{}\n')
    git(root, ['add', 'graphify-out/graph.json', 'docs/sub/graph.json', 'package.json'])
    git(root, ['commit', '-q', '-m', 'track graphs'])

    expect(detectTrackedGraphJson(root)).toEqual(['docs/sub/graph.json', 'graphify-out/graph.json'])
    const st = mergeDriverStatus(root, cmd)
    expect(st.status).toBe('off')
    expect(st.trackedPaths).toEqual(['docs/sub/graph.json', 'graphify-out/graph.json'])
    expect(st.configuredPaths).toEqual([])
    expect(st.driver).toBeNull()
  })

  it('cài vào .git/config cục bộ (không đụng global) và .gitattributes có đánh dấu, git check-attr nhận đúng', () => {
    const fakeGlobal = join(realpathSync(mkdtempSync(join(tmpdir(), 'ng-md-global-'))), 'gitconfig')
    writeFileSync(fakeGlobal, '# global config\n')
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_GLOBAL = fakeGlobal
    try {
      mkdirSync(join(root, 'graphify-out'), { recursive: true })
      writeFileSync(join(root, 'graphify-out', 'graph.json'), '{"nodes":[]}\n')
      git(root, ['add', 'graphify-out/graph.json'])
      git(root, ['commit', '-q', '-m', 'add graph'])

      const status = installJsonMergeDriver(root, cmd)
      expect(status.status).toBe('on')
      expect(status.trackedPaths).toEqual(['graphify-out/graph.json'])
      expect(status.configuredPaths).toEqual(['graphify-out/graph.json'])
      expect(status.driver).toBe(`'/Apps/NexGraph/nexgraph-engine' merge-driver %O %A %B`)

      // Kiểm tra ghi vào local .git/config và tuyệt đối không ghi vào global config.
      expect(git(root, ['config', '--local', '--get', `${MERGE_DRIVER_SECTION}.name`]).trim()).toBe(MERGE_DRIVER_NAME)
      expect(git(root, ['config', '--local', '--get', `${MERGE_DRIVER_SECTION}.driver`]).trim()).toBe(status.driver)
      expect(readFileSync(fakeGlobal, 'utf8')).toBe('# global config\n')

      // Kiểm tra .gitattributes và xác minh Git thật nhận thuộc tính merge=nexgraph-json.
      const attrs = readFileSync(join(root, '.gitattributes'), 'utf8')
      expect(attrs).toContain(MERGE_DRIVER_MARKER)
      expect(attrs).toContain(`graphify-out/graph.json ${MERGE_DRIVER_ATTR}`)
      expect(git(root, ['check-attr', 'merge', 'graphify-out/graph.json']).trim()).toBe(
        'graphify-out/graph.json: merge: nexgraph-json'
      )
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal
    }
  })

  it('cài hai lần không nhân đôi; đổi đường dẫn engine báo outdated và cài lại về on', () => {
    installJsonMergeDriver(root, cmd)
    installJsonMergeDriver(root, cmd)
    const attrs = readFileSync(join(root, '.gitattributes'), 'utf8')
    expect(attrs.split(MERGE_DRIVER_MARKER).length - 1).toBe(1)
    expect(attrs).toContain(`${DEFAULT_GRAPH_JSON_REL_PATH} ${MERGE_DRIVER_ATTR}`)

    const moved = { command: '/Moved/nexgraph-engine', args: ['--flag'] }
    expect(mergeDriverStatus(root, moved).status).toBe('outdated')

    const updated = installJsonMergeDriver(root, moved)
    expect(updated.status).toBe('on')
    expect(updated.driver).toBe(`'/Moved/nexgraph-engine' '--flag' merge-driver %O %A %B`)
  })

  it('gỡ sạch cấu hình cục bộ & dòng # nexgraph-merge-driver, giữ nguyên dòng .gitattributes khác của người dùng', () => {
    writeFileSync(join(root, '.gitattributes'), '* text=auto\n*.png binary\n')
    installJsonMergeDriver(root, cmd, 'out/graph.json')

    const afterInstall = readFileSync(join(root, '.gitattributes'), 'utf8')
    expect(afterInstall).toContain('* text=auto')
    expect(afterInstall).toContain('*.png binary')
    expect(afterInstall).toContain('out/graph.json merge=nexgraph-json')

    const afterUninstall = uninstallJsonMergeDriver(root, cmd)
    expect(afterUninstall.status).toBe('off')
    expect(afterUninstall.configuredPaths).toEqual([])
    expect(afterUninstall.driver).toBeNull()

    expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe('* text=auto\n*.png binary\n')
    expect(() => git(root, ['config', '--local', '--get', `${MERGE_DRIVER_SECTION}.driver`])).toThrow()
  })

  it('gỡ khỏi .gitattributes chỉ chứa khối NexGraph thì xoá sạch tệp .gitattributes', () => {
    installJsonMergeDriver(root, cmd)
    expect(existsSync(join(root, '.gitattributes'))).toBe(true)
    uninstallJsonMergeDriver(root, cmd)
    expect(existsSync(join(root, '.gitattributes'))).toBe(false)
  })

  it('chống injection ở relPath, ký tự đặc biệt .gitattributes, đường dẫn bảo vệ và symlink', () => {
    // Path traversal & absolute path
    expect(() => installJsonMergeDriver(root, cmd, '../outside/graph.json')).toThrow(expect.objectContaining({ code: 'outside_project' }))
    expect(() => installJsonMergeDriver(root, cmd, '/etc/graph.json')).toThrow(expect.objectContaining({ code: 'outside_project' }))
    // Protected paths
    expect(() => installJsonMergeDriver(root, cmd, '.git/graph.json')).toThrow(expect.objectContaining({ code: 'protected_path' }))
    expect(() => installJsonMergeDriver(root, cmd, '.nexgraph/graph.json')).toThrow(expect.objectContaining({ code: 'protected_path' }))
    // Attribute injection / non-graph.json
    expect(() => installJsonMergeDriver(root, cmd, 'graphify-out/graph.json\n* filter=evil')).toThrow(expect.objectContaining({ code: 'bad_param' }))
    expect(() => installJsonMergeDriver(root, cmd, 'dir with space/graph.json')).toThrow(expect.objectContaining({ code: 'bad_param' }))
    expect(() => installJsonMergeDriver(root, cmd, '#comment/graph.json')).toThrow(expect.objectContaining({ code: 'bad_param' }))
    expect(() => installJsonMergeDriver(root, cmd, '**/graph.json')).toThrow(expect.objectContaining({ code: 'bad_param' }))
    expect(() => installJsonMergeDriver(root, cmd, 'package.json')).toThrow(expect.objectContaining({ code: 'bad_param' }))

    if (process.platform !== 'win32') {
      const outside = join(realpathSync(mkdtempSync(join(tmpdir(), 'ng-md-sym-'))), 'outside-attrs')
      writeFileSync(outside, 'keep\n')
      symlinkSync(outside, join(root, '.gitattributes'))
      expect(() => installJsonMergeDriver(root, cmd)).toThrow()
      expect(readFileSync(outside, 'utf8')).toBe('keep\n')
    }
  })

  it('mergeDriverCommand bọc an toàn nháy đơn, metacharacter shell, % placeholder và chặn ký tự điều khiển', () => {
    const driver = mergeDriverCommand({
      command: `/tmp/it's 100%safe $(touch /tmp/pwn)/engine`,
      args: ['--tag=%A', '`id`;echo']
    })
    expect(driver).toBe(
      `'/tmp/it'\\''s 100%%safe $(touch /tmp/pwn)/engine' '--tag=%%A' '\`id\`;echo' merge-driver %O %A %B`
    )
    expect(() => mergeDriverCommand({ command: '/bin/sh\necho pwn', args: [] })).toThrow(expect.objectContaining({ code: 'bad_param' }))
    expect(() => mergeDriverCommand({ command: '/bin/sh', args: ['a\0b'] })).toThrow(expect.objectContaining({ code: 'bad_param' }))
  })

  it.skipIf(process.platform === 'win32')(
    'git merge thật kích hoạt merge-driver với %O %A %B và không thực thi chuỗi shell injection trong đường dẫn binary',
    () => {
      const pwnFile = join(root, 'SHOULD_NOT_EXIST')
      const weirdDir = join(realpathSync(mkdtempSync(join(tmpdir(), 'ng-md-bin-'))), `bin '100%' $(touch ${pwnFile})`)
      mkdirSync(weirdDir, { recursive: true })
      const fakeBin = join(weirdDir, 'fake-engine')
      // Driver giả: ghi kết quả hợp nhất gồm cả 2 khóa vào %A ($3) nếu $1 == 'merge-driver'.
      writeFileSync(
        fakeBin,
        `#!/bin/sh\nset -e\nif [ "$1" != "merge-driver" ]; then exit 2; fi\nprintf '{"merged":true,"base":"%s","ours":"%s","theirs":"%s"}\\n' "$2" "$3" "$4" > "$3"\nexit 0\n`
      )
      chmodSync(fakeBin, 0o755)

      mkdirSync(join(root, 'graphify-out'), { recursive: true })
      writeFileSync(join(root, 'graphify-out', 'graph.json'), '{"v":"base"}\n')
      git(root, ['add', 'graphify-out/graph.json'])
      git(root, ['commit', '-q', '-m', 'base'])

      installJsonMergeDriver(root, { command: fakeBin, args: [] }, 'graphify-out/graph.json')
      git(root, ['add', '.gitattributes'])
      git(root, ['commit', '-q', '-m', 'attrs'])

      git(root, ['checkout', '-q', '-b', 'branch-b'])
      writeFileSync(join(root, 'graphify-out', 'graph.json'), '{"v":"theirs"}\n')
      git(root, ['commit', '-q', '-am', 'theirs'])

      git(root, ['checkout', '-q', '-'])
      writeFileSync(join(root, 'graphify-out', 'graph.json'), '{"v":"ours"}\n')
      git(root, ['commit', '-q', '-am', 'ours'])

      git(root, ['merge', '--no-edit', 'branch-b'])

      const merged = JSON.parse(readFileSync(join(root, 'graphify-out', 'graph.json'), 'utf8')) as {
        merged: boolean
        base: string
        ours: string
        theirs: string
      }
      expect(merged.merged).toBe(true)
      expect(merged.base).toBeTruthy()
      expect(merged.ours).toBeTruthy()
      expect(merged.theirs).toBeTruthy()
      expect(existsSync(pwnFile)).toBe(false)
    }
  )
})
