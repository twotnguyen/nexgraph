#!/usr/bin/env node
// Dựng PyAV LGPL-only (không x264/x265/libpostproc) từ FFmpeg 8.1.3 mã nguồn:
//  - macOS arm64: build FFmpeg LGPL-2.1+ native rồi build PyAV 18.1.1 từ sdist + delocate.
//  - Windows x64: cross-build FFmpeg LGPL-2.1+ bằng mingw-w64 rồi thay bộ DLL FFmpeg trong wheel PyAV chính thức
//    (extension .pyd giữ nguyên ABI; mọi import trong .pyd đã được kiểm khớp bởi test/ssh Windows).
// Dùng: node tools/ci/build-av-lgpl.mjs [--targets macos-arm64,windows-x64] [--out-dir <dir>]
//       node tools/ci/build-av-lgpl.mjs --install <engine-venv> [--out-dir <dir>]
// Yêu cầu mac (native + cross): Xcode CLT, make, curl, tar, zip, nasm, pkg-config, mingw-w64, uv (/opt/homebrew/bin).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const FFMPEG = { version: '8.1.3', url: 'https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz', sha: '7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3' }
const PYAV = {
  version: '18.1.1',
  sdistUrl: 'https://files.pythonhosted.org/packages/d8/d0/879cbd987c085e3c0d45e1bb2e30445f8f5d9265603e3580c71c28687002/av-18.1.1.tar.gz',
  sdistSha: '2e364c39521e10a1599c3cffad3f1039999fe727f56bd8545746beb311a060a2',
  winUrl: 'https://files.pythonhosted.org/packages/a7/7a/0fbac30a189599d32a9cb8439b38b95521c091e041c3736d2a0c947c7f10/av-18.1.1-cp311-abi3-win_amd64.whl',
  winSha: '2f93f859e0705abe2958889ef08699db44a3ff11964e1bbe2a6beb95a680e248',
  macName: 'av-18.1.1-cp311-abi3-macosx_14_0_arm64.whl',
  winName: 'av-18.1.1-cp311-abi3-win_amd64.whl'
}
const FF_LIBS = ['libavcodec', 'libavdevice', 'libavfilter', 'libavformat', 'libavutil', 'libswresample', 'libswscale']
const MAC_LIBS = { libavcodec: 'libavcodec.62.28.103.dylib', libavdevice: 'libavdevice.62.3.103.dylib', libavfilter: 'libavfilter.11.14.103.dylib', libavformat: 'libavformat.62.12.103.dylib', libavutil: 'libavutil.60.26.103.dylib', libswresample: 'libswresample.6.3.103.dylib', libswscale: 'libswscale.9.5.103.dylib' }
const WIN_PREFIX = { libavcodec: 'avcodec-62', libavdevice: 'avdevice-62', libavfilter: 'avfilter-11', libavformat: 'avformat-62', libavutil: 'avutil-60', libswresample: 'swresample-6', libswscale: 'swscale-9' }

function parseArgs(argv) {
  const o = { targets: null, outDir: join(ROOT, 'engine/build/av-lgpl/wheels'), install: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--targets') o.targets = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--out-dir') o.outDir = resolve(argv[++i])
    else if (a === '--install') o.install = resolve(argv[++i] ?? join(ROOT, 'engine/.venv'))
    else if (a === '--help' || a === '-h') { console.log('node tools/ci/build-av-lgpl.mjs [--targets macos-arm64,windows-x64] [--out-dir DIR] | --install <venv>'); process.exit(0) }
    else throw new Error(`Tham số lạ: ${a}`)
  }
  return o
}
const opts = parseArgs(process.argv.slice(2))
const logDir = join(ROOT, 'engine/build/av-lgpl/logs')
mkdirSync(logDir, { recursive: true })
mkdirSync(opts.outDir, { recursive: true })

function tail(path, n = 3500) { try { return readFileSync(path, 'utf8').slice(-n) } catch { return '' } }
function run(cmd, args, { cwd = ROOT, env = process.env, log = null, quiet = false } = {}) {
  if (log) mkdirSync(dirname(log), { recursive: true })
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (log) writeFileSync(log, `${cmd} ${args.join(' ')}\n${r.stdout ?? ''}${r.stderr ?? ''}`, { flag: 'a' })
  if (!quiet) console.log(`$ ${cmd} ${args.slice(0, 5).join(' ')}${args.length > 5 ? ' …' : ''}`)
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} thất bại (exit ${r.status}):\n${(r.stderr || r.stdout || '').slice(-3500)}`)
  return r.stdout ?? ''
}
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
function download(url, dest, expectedSha) {
  if (existsSync(dest) && sha256(readFileSync(dest)) === expectedSha) return dest
  mkdirSync(dirname(dest), { recursive: true })
  run('curl', ['-fsSL', '--retry', '3', '--max-time', '240', '-o', dest, url], { quiet: true })
  const got = sha256(readFileSync(dest))
  if (got !== expectedSha) throw new Error(`SHA-256 sai cho ${url}: ${got} != ${expectedSha}`)
  console.log(`đã tải ${dest} (${statSync(dest).size} B, sha256 khớp)`)
  return dest
}
function ensureSrc(archive, outDir, expectedName) {
  const dir = join(outDir, expectedName)
  if (existsSync(join(dir, 'configure')) || existsSync(join(dir, 'setup.py'))) return dir
  run('tar', ['-xf', archive, '-C', outDir])
  if (!existsSync(dir)) throw new Error(`Không thấy ${dir} sau khi giải nén ${archive}`)
  return dir
}
function patchFfmpeg(src) {
  const refs = join(src, 'libavcodec/nexgraph_refs.c')
  writeFileSync(refs, '#include "libavutil/frame.h"\n#include "libavutil/hwcontext.h"\nvoid *const nexgraph_ffmpeg_refs[] = { (void *)av_frame_make_writable, (void *)av_hwdevice_get_type_name };\n')
  const mk = join(src, 'libavcodec/Makefile')
  const text = readFileSync(mk, 'utf8')
  if (!text.includes('nexgraph_refs.o')) writeFileSync(mk, text + '\n# NexGraph: giữ re-export libavutil cho extension PyAV đã biên dịch sẵn (macOS ld_classic)\nOBJS-$(CONFIG_AVCODEC) += nexgraph_refs.o\n')
}
function buildFfmpeg(target, work) {
  const outDir = join(work, 'src')
  mkdirSync(outDir, { recursive: true })
  const tar = download(FFMPEG.url, join(work, 'cache/ffmpeg-8.1.3.tar.xz'), FFMPEG.sha)
  const src = ensureSrc(tar, outDir, 'ffmpeg-8.1.3')
  patchFfmpeg(src)
  const prefix = join(work, `ffmpeg-${target}/prefix`)
  const build = join(work, `ffmpeg-${target}/build`)
  rmSync(build, { recursive: true, force: true })
  mkdirSync(build, { recursive: true })
  const common = ['--enable-shared', '--disable-static', '--disable-programs', '--disable-doc', '--disable-debug', '--disable-network', '--disable-autodetect', '--disable-gpl', '--disable-nonfree', '--disable-version3', '--disable-libx264', '--disable-libx265', '--disable-videotoolbox', '--disable-audiotoolbox']
  let args
  const env = { ...process.env, LC_ALL: 'C' }
  if (target === 'macos-arm64') {
    if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('macos-arm64 phải build trên macOS arm64')
    args = [`--prefix=${prefix}`, ...common, '--extra-cflags=-fPIC -mmacosx-version-min=14.0', '--extra-ldflags=-mmacosx-version-min=14.0 -Wl,-ld_classic']
  } else if (target === 'windows-x64') {
    if (process.platform !== 'darwin') throw new Error('windows-x64 cross-build hiện hỗ trợ host macOS')
    const brew = spawnSync('brew', ['--prefix'], { encoding: 'utf8' })
    if (brew.status !== 0) throw new Error('Cần Homebrew để lấy prefix mingw-w64')
    const brewPrefix = brew.stdout.trim()
    for (const tool of ['x86_64-w64-mingw32-gcc', 'nasm']) if (spawnSync('which', [tool]).status !== 0) throw new Error(`Thiếu ${tool}: brew install nasm mingw-w64`)
    args = [`--prefix=${prefix}`, ...common, '--disable-mediafoundation', '--target-os=mingw32', '--arch=x86_64', '--enable-cross-compile', '--cross-prefix=x86_64-w64-mingw32-', `--extra-cflags=-I${brewPrefix}/include`, `--extra-ldflags=-L${brewPrefix}/lib -static-libgcc`]
  } else throw new Error(`Target không hỗ trợ: ${target}`)
  const log = join(logDir, `ffmpeg-${target}.log`)
  const started = Date.now()
  run(src + '/configure', args, { cwd: build, env, log })
  const jobs = Math.max(1, Number(spawnSync('sysctl', ['-n', 'hw.ncpu'], { encoding: 'utf8' }).stdout) || 4)
  run('make', [`-j${jobs}`], { cwd: build, env, log })
  run('make', ['install'], { cwd: build, env, log })
  console.log(`FFmpeg ${FFMPEG.version} ${target}: ${((Date.now() - started) / 1000).toFixed(0)} s → ${prefix}`)
  return prefix
}
function assertLgplDylib(file, label) {
  const text = readFileSync(file).toString('latin1')
  const m = text.match(/libavcodec license:\s*([^\x00\r\n]{0,80})/i)
  if (!m || /\bGPL\b/i.test(m[1].replace(/\bLGPL\b/gi, ' '))) throw new Error(`${label}: license không đạt LGPL: ${m?.[1] ?? 'thiếu chuỗi'}`)
  return m[1].trim()
}
function buildMacPyAv(work, ffPrefix) {
  const outP = join(work, 'out-src')
  mkdirSync(outP, { recursive: true })
  const tar = download(PYAV.sdistUrl, join(work, 'cache/av-18.1.1.tar.gz'), PYAV.sdistSha)
  rmSync(join(outP, 'av-18.1.1'), { recursive: true, force: true })
  run('tar', ['-xf', tar, '-C', outP])
  const src = join(outP, 'av-18.1.1')
  const venv = join(work, 'venv-pyav')
  rmSync(venv, { recursive: true, force: true })
  run('uv', ['venv', venv, '--python', '3.12', '--seed', '-q'])
  const py = join(venv, 'bin/python')
  run('uv', ['pip', 'install', '--python', py, '-q', 'cython>=3.1.0,<4', 'setuptools>=77', 'wheel', 'delocate'])
  const env = { ...process.env, PKG_CONFIG_PATH: join(ffPrefix, 'lib/pkgconfig'), MACOSX_DEPLOYMENT_TARGET: '14.0' }
  const brew = spawnSync('brew', ['--prefix'], { encoding: 'utf8' }).stdout.trim()
  env.PATH = `${brew}/bin:${env.PATH ?? ''}`
  const log = join(logDir, 'pyav-macos-arm64.log')
  run(py, ['setup.py', 'bdist_wheel'], { cwd: src, env, log })
  const dist = join(src, 'dist')
  const built = readdirSync(dist).find((n) => n.startsWith(`av-${PYAV.version}-`) && n.endsWith('.whl'))
  if (!built) throw new Error('Không thấy wheel PyAV sau bdist_wheel')
  const deloc = join(src, 'dist-deloc')
  rmSync(deloc, { recursive: true, force: true })
  run(join(venv, 'bin/delocate-wheel'), ['-w', deloc, join(dist, built)], { cwd: src, env, log, quiet: true })
  const out = join(opts.outDir, PYAV.macName)
  copyFileSync(join(deloc, built), out)
  // Kiểm wheel: chỉ 7 dylib FFmpeg của ta, license LGPL-2.1+, không x264/x265/libpostproc.
  const unpack = join(work, 'verify-mac')
  rmSync(unpack, { recursive: true, force: true }); mkdirSync(unpack, { recursive: true })
  run('unzip', ['-q', out, '-d', unpack], { quiet: true })
  const dylibs = readdirSync(join(unpack, 'av/.dylibs')).filter((n) => n.endsWith('.dylib'))
  if (dylibs.length !== 7) throw new Error(`Wheel mac có ${dylibs.length} dylib, cần 7: ${dylibs.join(', ')}`)
  for (const n of dylibs) {
    if (/(?:^|[-_.])(?:x264|x265|postproc)(?:[-_.]|$)/i.test(n)) throw new Error(`Wheel còn thư viện GPL: ${n}`)
    if (n.includes('avcodec')) assertLgplDylib(join(unpack, 'av/.dylibs', n), 'mac')
  }
  console.log(`PyAV mac: ${out} (${statSync(out).size} B) · dylibs=${dylibs.join(', ')}`)
}
function buildWinAv(work, ffPrefix) {
  const whl = download(PYAV.winUrl, join(work, 'cache', PYAV.winName), PYAV.winSha)
  const stage = join(work, 'stage-win')
  rmSync(stage, { recursive: true, force: true }); mkdirSync(stage, { recursive: true })
  run('unzip', ['-q', whl, '-d', stage], { quiet: true })
  const libsDir = join(stage, 'av.libs')
  const old = readdirSync(libsDir).filter((n) => n.endsWith('.dll'))
  const hashed = {}
  for (const n of old) {
    const m = n.match(/^(avcodec-62|avdevice-62|avfilter-11|avformat-62|avutil-60|swresample-6|swscale-9)-[0-9a-f]{32}\.dll$/)
    if (m) hashed[m[1]] = n
  }
  for (const prefix of Object.values(WIN_PREFIX)) if (!hashed[prefix]) throw new Error(`Wheel win thiếu tên hashed cho ${prefix}`)
  rmSync(libsDir, { recursive: true, force: true }); mkdirSync(libsDir, { recursive: true })
  const binDir = join(ffPrefix, 'bin')
  for (const [lib, prefix] of Object.entries(WIN_PREFIX)) {
    const src = join(binDir, `${prefix}.dll`)
    if (!existsSync(src)) throw new Error(`Thiếu DLL ${src}`)
    copyFileSync(src, join(libsDir, hashed[prefix]))
    copyFileSync(src, join(libsDir, `${prefix}.dll`))
    if (lib === 'libavcodec') assertLgplDylib(join(libsDir, hashed[prefix]), 'win')
  }
  const mingwPrefix = realpathSync(spawnSync('brew', ['--prefix', 'mingw-w64'], { encoding: 'utf8' }).stdout.trim())
  const findPthread = spawnSync('find', [mingwPrefix, '-name', 'libwinpthread-1.dll'], { encoding: 'utf8' }).stdout.split('\n')
  const pthreadPath = findPthread.find((p) => p.includes('x86_64-w64-mingw32/bin/libwinpthread-1.dll')) || ''
  if (!existsSync(pthreadPath)) throw new Error(`Không thấy libwinpthread-1.dll trong ${mingwPrefix}`)
  copyFileSync(pthreadPath, join(libsDir, 'libwinpthread-1.dll'))
  // Ghi lại RECORD
  const distInfo = readdirSync(stage).find((n) => /^av-.*\.dist-info$/.test(n))
  const rec = join(stage, distInfo, 'RECORD')
  const entries = []
  const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) walk(p); else entries.push(p) } }
  walk(stage)
  const rels = entries.map((p) => p.slice(stage.length + 1).replaceAll('\\', '/')).sort()
  const outLines = []
  for (const rel of rels) {
    if (rel === `${distInfo}/RECORD`) continue
    const data = readFileSync(join(stage, rel))
    const digest = createHash('sha256').update(data).digest('base64url')
    outLines.push(`${rel},sha256=${digest},${data.length}`)
  }
  outLines.push(`${distInfo}/RECORD,,`)
  writeFileSync(rec, outLines.join('\n') + '\n')
  const out = join(opts.outDir, PYAV.winName)
  rmSync(out, { force: true })
  run('zip', ['-qr', '-X', out, '.'], { cwd: stage, quiet: true })
  console.log(`PyAV win: ${out} (${statSync(out).size} B) · libs=${readdirSync(libsDir).sort().join(', ')}`)
}
function installWheel(venv) {
  const hostTarget = process.platform === 'darwin' && process.arch === 'arm64' ? 'macos-arm64' : process.platform === 'win32' && process.arch === 'x64' ? 'windows-x64' : null
  if (!hostTarget) throw new Error(`Host không hỗ trợ: ${process.platform}/${process.arch}`)
  const name = hostTarget === 'macos-arm64' ? PYAV.macName : PYAV.winName
  const whl = join(opts.outDir, name)
  if (!existsSync(whl)) throw new Error(`Chưa có ${whl}; chạy build trước`);
  const py = process.platform === 'win32' ? join(venv, 'Scripts/python.exe') : join(venv, 'bin/python')
  if (!existsSync(py)) throw new Error(`Không thấy python trong venv ${venv}: ${py}`)
  run('uv', ['pip', 'install', '--python', py, '--no-deps', '--force-reinstall', whl])
  const ver = run(py, ['-c', 'import av; print(av.__version__, av.ffmpeg_version_info)'], { quiet: true }).trim()
  console.log(`Đã cài ${name} vào ${venv}: av ${ver}`)
}

try {
  const started = Date.now()
  if (opts.install) {
    installWheel(opts.install)
  } else {
    const host = process.platform === 'darwin' && process.arch === 'arm64' ? ['macos-arm64'] : process.platform === 'win32' && process.arch === 'x64' ? ['windows-x64'] : []
    const targets = opts.targets ?? host
    if (targets.length === 0) throw new Error('Không xác định target; truyền --targets macos-arm64,windows-x64')
    if (process.platform !== 'darwin') throw new Error('Script build hiện chạy trên macOS (native mac + cross mingw cho Windows)')
    const work = join(ROOT, 'engine/build/av-lgpl/work')
    mkdirSync(work, { recursive: true })
    for (const target of targets) {
      const ffPrefix = buildFfmpeg(target, work)
      if (target === 'macos-arm64') buildMacPyAv(work, ffPrefix)
      else if (target === 'windows-x64') buildWinAv(work, ffPrefix)
      else throw new Error(`Target lạ: ${target}`)
    }
    console.log(`XONG ${targets.join(', ')} trong ${((Date.now() - started) / 1000).toFixed(0)} s → ${opts.outDir}`)
  }
} catch (err) {
  console.error(`build-av-lgpl: ${err.message}`)
  process.exit(1)
}
