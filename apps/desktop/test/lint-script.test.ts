import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// DSK-03: cờ lint chỉ được nằm trong ci.yml trước đây nên không ai chạy lại được bằng một lệnh.
// Test này đọc ci.yml và package.json gốc, bóc lệnh thành token rồi so **tập** cờ hai chiều — không
// bám chuỗi nguyên văn để CI đổi định dạng YAML (folded scalar, xuống dòng) vẫn đọc đúng nghĩa.
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const read = (path: string) => readFileSync(join(repoRoot, path), 'utf8')
const scripts = (): Record<string, string> => (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts
const ci = read('.github/workflows/ci.yml')

const flat = (text: string): string => text.replace(/\s+/g, ' ')
const tokens = (text: string): string[] => text.split(/\s+/).filter(Boolean)

/** Khối `run:` của một bước CI: từ dòng chứa `marker` tới bước/job kế tiếp. */
function stepAfter(marker: string): string {
  const lines = ci.split(/\r?\n/)
  const start = lines.findIndex((line) => line.includes(marker))
  if (start < 0) return ''
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^\s{0,6}-\s/.test(line) || /^\s{0,2}\S/.test(line))
  return [lines[start], ...(end < 0 ? rest : rest.slice(0, end))].join('\n')
}

/** Lệnh ruff bóc thành token: CI viết nhiều dòng, script nối bằng `&&` — cả hai về cùng dạng. */
function ruffCommand(text: string): { version: string; config: string | null; paths: string[] } | null {
  const match = /uvx ruff@(\S+) check([^&|]*)/.exec(flat(text))
  if (!match) return null
  const tail = match[2]
  const config = /--config\s+([^\s]+)/.exec(tail)?.[1] ?? null
  const paths = tokens(tail)
    .filter((token, idx, all) => token.startsWith('engine/') && all[idx - 1] !== '--config')
    .sort()
  return { version: match[1], config, paths }
}

/** Lệnh Biome: phiên bản, mức chẩn đoán, cờ `--error-on-warnings`, tập `--skip` và đường dẫn lint. */
function biomeCommand(text: string): {
  version: string
  diagnosticLevel: string | null
  errorOnWarnings: boolean
  skips: string[]
  paths: string[]
} | null {
  const match = /@biomejs\/biome@(\S+) lint([^&|]*)/.exec(flat(text))
  if (!match) return null
  const tail = match[2]
  return {
    version: match[1],
    diagnosticLevel: /--diagnostic-level=([^\s&|]+)/.exec(tail)?.[1] ?? null,
    errorOnWarnings: tokens(tail).includes('--error-on-warnings'),
    skips: [...tail.matchAll(/--skip=([^\s&|]+)/g)].map((item) => item[1]).sort(),
    paths: tokens(tail).filter((token) => /^(?:apps\/desktop|packages\/contracts)\/[\w/-]+$/.test(token)).sort()
  }
}

describe('script lint ở gốc chạy đúng như CI', () => {
  it('có lint, lint:engine và lint:desktop', () => {
    const names = Object.keys(scripts())
    expect(names).toEqual(expect.arrayContaining(['lint', 'lint:engine', 'lint:desktop']))
    expect(scripts().lint).toContain('lint:engine')
    expect(scripts().lint).toContain('lint:desktop')
  })

  it('lint:engine khớp CI theo token: phiên bản ruff, cấu hình engine/pyproject.toml, đường dẫn và mypy', () => {
    const fromCi = ruffCommand(stepAfter('Ruff (engine)'))
    const fromScript = ruffCommand(scripts()['lint:engine'])
    expect(fromCi).not.toBeNull()
    expect(fromScript).toEqual(fromCi)
    expect(fromScript?.config).toBe('engine/pyproject.toml')
    const pyproject = read('engine/pyproject.toml')
    expect(pyproject).toContain('max-complexity = 20')
    expect(pyproject).toContain('[tool.mypy]')
    expect(stepAfter('Mypy (engine)')).toContain('uvx mypy --config-file engine/pyproject.toml engine/src/nexgraph_engine')
    expect(scripts()['lint:engine']).toContain('uvx mypy --config-file engine/pyproject.toml engine/src/nexgraph_engine')
  })

  it('lint:desktop khớp CI cả hai chiều, bật --error-on-warnings và gom cấu hình về biome.json (bật luật security)', () => {
    const fromCi = biomeCommand(stepAfter('@biomejs/biome'))
    const fromScript = biomeCommand(scripts()['lint:desktop'])
    expect(fromCi).not.toBeNull()
    expect(fromScript?.version).toBe(fromCi?.version)
    expect(fromScript?.diagnosticLevel).toBeNull()
    expect(fromScript?.diagnosticLevel).toBe(fromCi?.diagnosticLevel)
    expect(fromScript?.errorOnWarnings).toBe(true)
    expect(fromScript?.errorOnWarnings).toBe(fromCi?.errorOnWarnings)
    // So tập bằng nhau: không còn --skip=security/noDangerouslySetInnerHtml ở CLI cả hai bên.
    expect(fromScript?.skips).toEqual(fromCi?.skips)
    expect(fromScript?.skips).not.toContain('security/noDangerouslySetInnerHtml')
    const biomeConfig = JSON.parse(read('biome.json')) as {
      formatter?: { enabled?: boolean }
      linter?: { enabled?: boolean; rules?: { security?: { noDangerouslySetInnerHtml?: string } } }
    }
    expect(biomeConfig.formatter?.enabled).toBe(false)
    expect(biomeConfig.linter?.enabled).toBe(true)
    expect(biomeConfig.linter?.rules?.security?.noDangerouslySetInnerHtml).toBe('error')
  })

  it('bóc lệnh không phụ thuộc định dạng YAML: folded scalar và xuống dòng vẫn cùng token', () => {
    const folded = 'run: >-\n  uvx ruff@0.14.0 check --config engine/pyproject.toml\n  engine/src/nexgraph_engine engine/tests'
    expect(ruffCommand(folded)).toEqual(ruffCommand(scripts()['lint:engine']))
    expect(biomeCommand('@biomejs/biome@2.3.0 lint\n  --skip=a11y\n  apps/desktop/src')?.skips).toEqual(['a11y'])
  })

  it('lint:desktop phủ e2e/, scripts/ và mọi đường dẫn Biome của CI', () => {
    expect(scripts()['lint:desktop']).toContain('apps/desktop/e2e')
    expect(scripts()['lint:desktop']).toContain('apps/desktop/scripts')
    const fromCi = biomeCommand(stepAfter('@biomejs/biome'))
    const fromScript = biomeCommand(scripts()['lint:desktop'])
    expect(fromCi?.paths.length).toBeGreaterThan(0)
    for (const path of fromCi?.paths ?? []) expect(fromScript?.paths).toContain(path)
  })

  it('không bật format khi Biome format sẽ đổi hàng loạt tệp', () => {
    const names = Object.keys(scripts())
    expect(names).not.toContain('format')
    expect(names).not.toContain('format:check')
  })
})
