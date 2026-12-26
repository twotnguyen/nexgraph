#!/usr/bin/env node
// Kiểm tra giấy phép phụ thuộc runtime (Python engine + Desktop) — chặn AGPL, GPL (không có linking exception),
// SSPL và PolyForm (C-01, ADR 0028). Chạy trong job `lint` của .github/workflows/ci.yml.
//
// Dùng:
//   node tools/ci/check-licenses.mjs [--root <repo-root>] [--skip-python] [--skip-desktop] [--json]
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** Extra của nexgraph-engine được đóng kèm bộ cài (H1: faster-whisper để chép lời offline) — phải quét giấy phép. */
export const PACKAGED_PYTHON_EXTRAS = ['media']

// Công cụ build/test/typing chỉ dùng lúc phát triển trong apps/desktop/package.json (không đóng gói vào app).
const DESKTOP_DEV_ONLY_PATTERNS = [
  /^@nexgraph\//,
  /^@playwright\//,
  /^@testing-library\//,
  /^@types\//,
  /^@vitejs\//,
  /^@biomejs\//,
  /^electron$/,
  /^electron-builder$/,
  /^electron-vite$/,
  /^jsdom$/,
  /^vite$/,
  /^vitest$/,
  /^eslint$/,
  /^prettier$/,
]

const EXCEPTION_RE =
  /\bWITH\s+[A-Za-z0-9._-]*exception[A-Za-z0-9._-]*\b|\b(?:classpath|linking|special|gcc|bison|autoconf|font|libtool)\s+exception\b/i

const BANNED_RULES = [
  {
    code: 'AGPL',
    re: /\bAGPL(?:[-_v.\s]?[0-9]|$|\b)|\bGNU\s+Affero\s+General\s+Public\s+License\b|\bAffero\s+GPL\b/i,
    allowException: false,
  },
  {
    code: 'SSPL',
    re: /\bSSPL(?:[-_v.\s]?[0-9]|$|\b)|\bServer\s+Side\s+Public\s+License\b/i,
    allowException: false,
  },
  {
    code: 'PolyForm',
    re: /\bPolyForm(?:[-_.\s]|$|\b)/i,
    allowException: false,
  },
  {
    code: 'GPL',
    // Chặn GPL nhưng không khớp nhầm LGPL / Lesser / Library GPL.
    re: /(?<![A-Za-z])GPL(?:[-_v.\s]?[0-9]|$|\b)|\bGNU\s+General\s+Public\s+License\b/i,
    allowException: true,
  },
]

export function normalizePythonName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, '-')
}

const UNSPECIFIED_LICENSE_RE = /^(?:UNSPECIFIED|UNKNOWN|NONE|UNLICENSED|SEE\s+LICENSE(?:\s+IN\s+.*)?)$/i

function checkAtomicLicense(atom) {
  const text = atom.trim()
  if (!text || UNSPECIFIED_LICENSE_RE.test(text)) {
    return { allowed: false, reasons: [`UNSPECIFIED (${text || 'trống'})`] }
  }
  // Không bắt nhầm LGPL khi kiểm tra GPL (chuỗi `Lesser General Public License` không khớp `\bGNU General Public License\b`,
  // nhưng kiểm tra rõ thêm cho chuỗi như `GNU LGPL` hoặc `Library GPL`).
  const cleaned = text.replace(/\b(?:GNU\s+)?(?:Lesser|Library)\s+General\s+Public\s+License\b/gi, '')
  const hasException = EXCEPTION_RE.test(cleaned)
  const reasons = []
  for (const rule of BANNED_RULES) {
    if (rule.re.test(cleaned)) {
      if (rule.allowException && hasException) continue
      reasons.push(`${rule.code} (${text})`)
    }
  }
  return { allowed: reasons.length === 0, reasons }
}

function tokenizeSpdx(expr) {
  const tokens = []
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: ch, value: ch })
      i++
      continue
    }
    let start = i
    while (i < expr.length && !/[\s()]/.test(expr[i])) i++
    const word = expr.slice(start, i)
    if (word === 'OR' || word === 'AND') {
      tokens.push({ type: word, value: word })
    } else {
      tokens.push({ type: 'WORD', value: word })
    }
  }
  // Gộp các WORD liên tiếp (vd. `GPL-2.0-only WITH Classpath-exception-2.0` hoặc `Apache License 2.0`) thành một ATOM.
  const merged = []
  for (const tok of tokens) {
    if (tok.type === 'WORD' && merged.length > 0 && merged[merged.length - 1].type === 'ATOM') {
      merged[merged.length - 1].value += ` ${tok.value}`
    } else if (tok.type === 'WORD') {
      merged.push({ type: 'ATOM', value: tok.value })
    } else {
      merged.push(tok)
    }
  }
  return merged
}

/**
 * Đánh giá biểu thức giấy phép SPDX (hỗ trợ OR, AND, ngoặc đơn, WITH ...exception).
 * - `A OR B`: hợp lệ nếu ít nhất một nhánh hợp lệ (vd. `EPL-2.0 OR GPL-3.0-or-later` của elkjs → dùng EPL-2.0).
 * - `A AND B`: hợp lệ chỉ khi cả hai nhánh đều hợp lệ (vd. `MIT AND AGPL-3.0-only` → bị chặn).
 */
export function evaluateLicenseExpression(raw) {
  const expr = String(raw || '').trim()
  if (!expr) return { allowed: false, reasons: ['UNSPECIFIED (trống)'] }

  const tokens = tokenizeSpdx(expr)
  let pos = 0

  function parseOr() {
    let left = parseAnd()
    while (pos < tokens.length && tokens[pos].type === 'OR') {
      pos++
      const right = parseAnd()
      if (left.allowed || right.allowed) {
        left = { allowed: true, reasons: [] }
      } else {
        left = { allowed: false, reasons: [...left.reasons, ...right.reasons] }
      }
    }
    return left
  }

  function parseAnd() {
    let left = parsePrimary()
    while (pos < tokens.length && tokens[pos].type === 'AND') {
      pos++
      const right = parsePrimary()
      if (left.allowed && right.allowed) {
        left = { allowed: true, reasons: [] }
      } else {
        left = { allowed: false, reasons: [...left.reasons, ...right.reasons] }
      }
    }
    return left
  }

  function parsePrimary() {
    if (pos >= tokens.length) return { allowed: true, reasons: [] }
    const tok = tokens[pos]
    if (tok.type === '(') {
      pos++
      const inner = parseOr()
      if (pos < tokens.length && tokens[pos].type === ')') pos++
      return inner
    }
    if (tok.type === 'ATOM') {
      pos++
      return checkAtomicLicense(tok.value)
    }
    // Token không mong đợi (dư ngoặc / toán tử): bỏ qua an toàn thay vì vòng lặp vô hạn.
    pos++
    return { allowed: true, reasons: [] }
  }

  // Biểu thức có thể bị vỡ ngoặc ở dữ liệu bẩn → rơi về kiểm tra nguyên chuỗi nếu chưa duyệt hết.
  const result = parseOr()
  if (pos < tokens.length) {
    return checkAtomicLicense(expr)
  }
  return result
}

/** Trích các trường header RFC 822 từ `.dist-info/METADATA`. */
export function parsePythonMetadata(content) {
  const lines = content.split(/\r?\n/)
  const headers = []
  for (const line of lines) {
    if (line === '') break
    if (/^[ \t]/.test(line) && headers.length > 0) {
      headers[headers.length - 1].value += '\n' + line.replace(/^[ \t]+/, '')
    } else {
      const idx = line.indexOf(':')
      if (idx > 0) {
        headers.push({
          key: line.slice(0, idx).trim().toLowerCase(),
          value: line.slice(idx + 1).trim(),
        })
      }
    }
  }
  let name = ''
  let version = ''
  let licenseExpression = ''
  let license = ''
  const classifiers = []
  for (const h of headers) {
    if (h.key === 'name' && !name) name = h.value
    else if (h.key === 'version' && !version) version = h.value
    else if (h.key === 'license-expression' && !licenseExpression) licenseExpression = h.value
    else if (h.key === 'license' && !license) license = h.value
    else if (h.key === 'classifier' && h.value.startsWith('License ::')) classifiers.push(h.value)
  }
  return { name, version, licenseExpression, license, classifiers }
}

/**
 * Kiểm tra metadata một gói Python.
 * Ưu tiên PEP 639 `License-Expression`, sau đó `Classifier: License :: ...` và `License:`.
 */
export function checkPythonPackageMetadata(meta) {
  if (meta.licenseExpression) {
    const res = evaluateLicenseExpression(meta.licenseExpression)
    return { ...res, declared: meta.licenseExpression }
  }

  // Kiểm tra trường License (nếu là toàn văn nhiều dòng, chỉ đọc 3 dòng đầu tiêu đề để tránh khớp nhầm mục
  // "Secondary License" bên trong toàn văn MPL-2.0 / EPL-2.0).
  const licLines = (meta.license || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const licSample = licLines.length <= 2 ? licLines.join(' ') : licLines.slice(0, 3).join(' ')
  // Python packaging cũ hay ghi `License: UNKNOWN` rồi khai giấy phép thật qua `Classifier: License :: ...`.
  const effectiveLicSample = UNSPECIFIED_LICENSE_RE.test(licSample) ? '' : licSample
  const licResult = effectiveLicSample ? evaluateLicenseExpression(effectiveLicSample) : { allowed: true, reasons: [] }

  if (meta.classifiers.length > 0) {
    const clsResults = meta.classifiers.map((c) => {
      const label = c.split('::').pop().trim()
      return { classifier: label, ...checkAtomicLicense(label) }
    })
    const hasHardBan = clsResults.some(
      (r) => !r.allowed && r.reasons.some((reason) => !reason.startsWith('GPL ')),
    )
    if (hasHardBan) {
      const reasons = clsResults.flatMap((r) => r.reasons)
      return { allowed: false, reasons, declared: meta.classifiers.join('; ') }
    }
    const gplClassifiers = clsResults.filter((r) => !r.allowed)
    if (gplClassifiers.length > 0) {
      const hasPermissiveClassifier = clsResults.some((r) => r.allowed)
      const isDualDeclared = /\b(?:dual|or)\b/i.test(effectiveLicSample)
      const hasLicException = EXCEPTION_RE.test(effectiveLicSample)
      if (!hasLicException && !(hasPermissiveClassifier && isDualDeclared)) {
        const reasons = gplClassifiers.flatMap((r) => r.reasons)
        return { allowed: false, reasons, declared: meta.classifiers.join('; ') }
      }
    }
  }

  if (!licResult.allowed) {
    return { ...licResult, declared: effectiveLicSample }
  }

  const declared = effectiveLicSample || meta.classifiers.map((c) => c.split('::').pop().trim()).join('; ') || 'UNSPECIFIED'
  if (declared === 'UNSPECIFIED' || UNSPECIFIED_LICENSE_RE.test(declared)) {
    return {
      allowed: false,
      reasons: [`UNSPECIFIED (${licSample || declared})`],
      declared: licSample || declared,
    }
  }

  return {
    allowed: true,
    reasons: [],
    declared,
  }
}

function parseDependencyEntries(arrayBody) {
  const entries = []
  for (const line of arrayBody.split(/\r?\n/)) {
    const nameMatch = line.match(/name\s*=\s*"([^"]+)"/)
    if (!nameMatch) continue
    const extras = []
    const extraMatch = line.match(/extra\s*=\s*\[([^\]]*)\]/)
    if (extraMatch) {
      for (const em of extraMatch[1].matchAll(/"([^"]+)"/g)) {
        extras.push(em[1].trim().toLowerCase())
      }
    }
    entries.push({ name: normalizePythonName(nameMatch[1]), extras })
  }
  return entries
}

/**
 * Đọc `engine/uv.lock` để lấy tập gói runtime (bắt đầu từ `dependencies` của `nexgraph-engine`,
 * theo cả `extra = [...]` sang `[package.optional-dependencies]` của gói con; không lấy
 * `dev-dependencies` như pyinstaller/pytest. Riêng extra đóng kèm bộ cài (`PACKAGED_PYTHON_EXTRAS`, H1)
 * cũng được tính vì nó nằm trong binary engine gửi tới người dùng).
 */
export function resolvePythonRuntimeNames(uvLockPath) {
  if (!existsSync(uvLockPath)) return null
  const text = readFileSync(uvLockPath, 'utf8')
  const blocks = text.split(/^\[\[package\]\]\s*$/m).slice(1)
  const graph = new Map()
  const optionalGraph = new Map()
  for (const block of blocks) {
    const nameMatch = block.match(/^name\s*=\s*"([^"]+)"/m)
    if (!nameMatch) continue
    const pkgName = normalizePythonName(nameMatch[1])
    const sections = block.split(/^(?=\[package\.)/m)
    const mainSection = sections[0]
    const depsMatch = mainSection.match(/^dependencies\s*=\s*\[([\s\S]*?)\n\]/m)
    if (!graph.has(pkgName)) graph.set(pkgName, [])
    if (depsMatch) {
      graph.get(pkgName).push(...parseDependencyEntries(depsMatch[1]))
    }
    for (const sec of sections.slice(1)) {
      if (!sec.startsWith('[package.optional-dependencies]')) continue
      if (!optionalGraph.has(pkgName)) optionalGraph.set(pkgName, new Map())
      const optMap = optionalGraph.get(pkgName)
      for (const m of sec.matchAll(/^([A-Za-z0-9_.-]+)\s*=\s*\[([\s\S]*?)\n\]/gm)) {
        const extraName = m[1].trim().toLowerCase()
        const existing = optMap.get(extraName) || []
        existing.push(...parseDependencyEntries(m[2]))
        optMap.set(extraName, existing)
      }
    }
  }
  if (!graph.has('nexgraph-engine')) return null
  const runtime = new Set()
  const visitedExtras = new Set()
  const queue = [...graph.get('nexgraph-engine')]
  for (const extra of PACKAGED_PYTHON_EXTRAS) {
    for (const dep of optionalGraph.get('nexgraph-engine')?.get(extra) || []) queue.push(dep)
  }
  while (queue.length > 0) {
    const { name, extras } = queue.pop()
    if (!runtime.has(name)) {
      runtime.add(name)
      for (const dep of graph.get(name) || []) queue.push(dep)
    }
    for (const ex of extras || []) {
      const key = `${name}[${ex}]`
      if (visitedExtras.has(key)) continue
      visitedExtras.add(key)
      const optDeps = optionalGraph.get(name)?.get(ex) || []
      for (const dep of optDeps) queue.push(dep)
    }
  }
  return runtime
}

function findPythonSitePackages(venvDir) {
  const candidates = [join(venvDir, 'Lib', 'site-packages')]
  const libDir = join(venvDir, 'lib')
  if (existsSync(libDir)) {
    for (const entry of readdirSync(libDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('python')) {
        candidates.push(join(libDir, entry.name, 'site-packages'))
      }
    }
  }
  return candidates.find((p) => existsSync(p)) || null
}

export function scanPythonLicenses(repoRoot) {
  const engineDir = join(repoRoot, 'engine')
  const venvDir = join(engineDir, '.venv')
  const sitePackages = findPythonSitePackages(venvDir)
  if (!sitePackages) {
    throw new Error(
      `Không tìm thấy site-packages trong ${venvDir}. Hãy chạy 'uv sync --locked --no-dev' trong engine/ trước.`,
    )
  }

  const runtimeSet = resolvePythonRuntimeNames(join(engineDir, 'uv.lock'))
  const violations = []
  const scanned = []

  for (const entry of readdirSync(sitePackages, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.dist-info')) continue
    const metaPath = join(sitePackages, entry.name, 'METADATA')
    if (!existsSync(metaPath)) continue
    const meta = parsePythonMetadata(readFileSync(metaPath, 'utf8'))
    const norm = normalizePythonName(meta.name || entry.name.replace(/\.dist-info$/, ''))
    if (norm === 'nexgraph-engine') continue
    if (runtimeSet && !runtimeSet.has(norm)) continue
    const res = checkPythonPackageMetadata(meta)
    scanned.push({ name: meta.name || norm, version: meta.version, license: res.declared })
    if (!res.allowed) {
      violations.push({
        ecosystem: 'python',
        name: meta.name || norm,
        version: meta.version,
        license: res.declared,
        reasons: res.reasons,
      })
    }
  }

  if (scanned.length === 0) {
    throw new Error(`Không quét được gói Python runtime nào trong ${sitePackages}.`)
  }
  return { scanned, violations }
}

function extractNpmLicense(pkgJson, pkgDir) {
  if (typeof pkgJson.license === 'string' && pkgJson.license.trim()) {
    return pkgJson.license.trim()
  }
  if (pkgJson.license && typeof pkgJson.license === 'object' && typeof pkgJson.license.type === 'string') {
    return pkgJson.license.type.trim()
  }
  if (Array.isArray(pkgJson.licenses) && pkgJson.licenses.length > 0) {
    const types = pkgJson.licenses
      .map((item) => (typeof item === 'string' ? item : item?.type))
      .filter(Boolean)
    if (types.length > 0) return types.join(' OR ')
  }
  // Dự phòng: đọc 5 dòng đầu tệp LICENSE nếu package.json bỏ trống trường license.
  for (const fname of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'license.md']) {
    const lp = join(pkgDir, fname)
    if (existsSync(lp)) {
      const lines = readFileSync(lp, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 5)
      if (lines.length > 0) return lines.join(' ')
    }
  }
  return 'UNSPECIFIED'
}

function resolveNpmPackageDir(depName, searchRoots) {
  for (const nmDir of searchRoots) {
    const candidate = join(nmDir, depName)
    if (existsSync(join(candidate, 'package.json'))) {
      return candidate
    }
  }
  return null
}

function enclosingNodeModules(realPkgDir, pkgName) {
  // Với `@scope/pkg`, thư mục `node_modules` cha là hai cấp trên; với `pkg` là một cấp trên.
  return pkgName.startsWith('@') ? dirname(dirname(realPkgDir)) : dirname(realPkgDir)
}

export function scanDesktopLicenses(repoRoot) {
  const desktopDir = join(repoRoot, 'apps', 'desktop')
  const desktopPkgPath = join(desktopDir, 'package.json')
  if (!existsSync(desktopPkgPath)) {
    throw new Error(`Không tìm thấy ${desktopPkgPath}.`)
  }
  const desktopNm = join(desktopDir, 'node_modules')
  const rootNm = join(repoRoot, 'node_modules')
  if (!existsSync(desktopNm) && !existsSync(rootNm)) {
    throw new Error(
      `Không tìm thấy node_modules trong ${desktopDir} hoặc ${repoRoot}. Hãy chạy 'pnpm install --frozen-lockfile --ignore-scripts' trước.`,
    )
  }

  const desktopPkg = JSON.parse(readFileSync(desktopPkgPath, 'utf8'))
  const seedDeps = new Set(Object.keys(desktopPkg.dependencies || {}))
  // Các gói renderer nằm ở devDependencies nhưng được Vite đóng gói vào bản cài (trừ công cụ test/build).
  for (const dep of Object.keys(desktopPkg.devDependencies || {})) {
    if (!DESKTOP_DEV_ONLY_PATTERNS.some((re) => re.test(dep))) {
      seedDeps.add(dep)
    }
  }

  const visitedDirs = new Set()
  const scanned = []
  const violations = []
  const queue = [...seedDeps].map((name) => ({ name, searchRoots: [desktopNm, rootNm] }))

  while (queue.length > 0) {
    const { name, searchRoots } = queue.pop()
    const resolvedDir = resolveNpmPackageDir(name, searchRoots)
    if (!resolvedDir) continue
    let realDir
    try {
      realDir = realpathSync(resolvedDir)
    } catch {
      continue
    }
    if (visitedDirs.has(realDir)) continue
    visitedDirs.add(realDir)

    const pkgJson = JSON.parse(readFileSync(join(realDir, 'package.json'), 'utf8'))
    const license = extractNpmLicense(pkgJson, realDir)
    const res = evaluateLicenseExpression(license)
    const entry = {
      name: pkgJson.name || name,
      version: pkgJson.version || '0.0.0',
      license,
    }
    scanned.push(entry)
    if (!res.allowed) {
      violations.push({ ecosystem: 'desktop', ...entry, reasons: res.reasons })
    }

    const parentNm = enclosingNodeModules(realDir, pkgJson.name || name)
    const childNm = join(realDir, 'node_modules')
    const nextSearchRoots = [childNm, parentNm, desktopNm, rootNm]
    const nextDeps = {
      ...(pkgJson.dependencies || {}),
      ...(pkgJson.optionalDependencies || {}),
    }
    for (const childName of Object.keys(nextDeps)) {
      queue.push({ name: childName, searchRoots: nextSearchRoots })
    }
  }

  if (scanned.length === 0) {
    throw new Error(`Không quét được gói phụ thuộc Desktop nào từ ${desktopPkgPath}.`)
  }
  return { scanned, violations }
}

export function runLicenseCheck({ repoRoot = REPO_ROOT, skipPython = false, skipDesktop = false } = {}) {
  const python = skipPython ? { scanned: [], violations: [] } : scanPythonLicenses(repoRoot)
  const desktop = skipDesktop ? { scanned: [], violations: [] } : scanDesktopLicenses(repoRoot)
  const violations = [...python.violations, ...desktop.violations]
  return {
    ok: violations.length === 0,
    pythonCount: python.scanned.length,
    desktopCount: desktop.scanned.length,
    violations,
  }
}

function parseCliArgs(argv) {
  let repoRoot = REPO_ROOT
  let skipPython = false
  let skipDesktop = false
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--root' && argv[i + 1]) {
      repoRoot = resolve(argv[++i])
    } else if (arg === '--skip-python') {
      skipPython = true
    } else if (arg === '--skip-desktop') {
      skipDesktop = true
    } else if (arg === '--json') {
      json = true
    } else {
      throw new Error(`Tham số không hợp lệ: ${arg}`)
    }
  }
  return { repoRoot, skipPython, skipDesktop, json }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    const report = runLicenseCheck(opts)
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2))
    } else if (report.ok) {
      console.log(
        `OK: đã kiểm tra ${report.pythonCount} gói Python runtime và ${report.desktopCount} gói Desktop; 0 vi phạm AGPL/GPL/SSPL/PolyForm.`,
      )
    } else {
      console.error(`FAIL: phát hiện ${report.violations.length} gói vi phạm chính sách giấy phép:`)
      for (const v of report.violations) {
        console.error(`  - [${v.ecosystem}] ${v.name}@${v.version}: ${v.license} -> ${v.reasons.join(', ')}`)
      }
    }
    process.exit(report.ok ? 0 : 1)
  } catch (err) {
    console.error(`ERROR: ${err.message}`)
    process.exit(2)
  }
}