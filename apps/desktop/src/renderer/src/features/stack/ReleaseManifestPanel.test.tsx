// @vitest-environment jsdom
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import type { InfraConfigData, TechStackData } from '@nexgraph/contracts/m2-views'
import type { ReleaseManifestPayload } from '@nexgraph/contracts/m5-extensions'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  buildReleaseManifestPayload,
  decodeInlineSourceMapFromBundle,
  inspectArchiveMetadata
} from '../../../../main/features/files/inspect-archive'
import { InfraView } from '../infra/InfraView'
import { ReleaseManifestPanel } from './ReleaseManifestPanel'
import { TechStackView } from './TechStackView'

function buildSyntheticAsar(
  filesTree: Record<string, unknown>,
  payloadChunks: Buffer[] = []
): Buffer {
  const jsonBytes = Buffer.from(JSON.stringify({ files: filesTree }), 'utf8')
  const paddedJsonLen = Math.ceil(jsonBytes.length / 4) * 4
  const headerPayloadLen = 4 + paddedJsonLen
  const headerPickleLen = 4 + headerPayloadLen
  const body = Buffer.concat(payloadChunks)
  const out = Buffer.alloc(8 + headerPickleLen + body.length)
  out.writeUInt32LE(4, 0)
  out.writeUInt32LE(headerPickleLen, 4)
  out.writeUInt32LE(headerPayloadLen, 8)
  out.writeUInt32LE(jsonBytes.length, 12)
  jsonBytes.copy(out, 16)
  body.copy(out, 8 + headerPickleLen)
  return out
}

function buildSyntheticZip(
  entries: Array<{ name: string; content: Buffer; deflate?: boolean; unixMode?: number }>
): Buffer {
  const localParts: Buffer[] = []
  const cdParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const method = entry.deflate ? 8 : 0
    const compressed = entry.deflate ? deflateRawSync(entry.content) : entry.content

    const lfh = Buffer.alloc(30 + nameBuf.length)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0, 10)
    lfh.writeUInt16LE(0, 12)
    lfh.writeUInt32LE(0, 14)
    lfh.writeUInt32LE(compressed.length, 18)
    lfh.writeUInt32LE(entry.content.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)
    nameBuf.copy(lfh, 30)

    localParts.push(lfh, compressed)

    const cdh = Buffer.alloc(46 + nameBuf.length)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE((3 << 8) | 20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(0, 8)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt16LE(0, 12)
    cdh.writeUInt16LE(0, 14)
    cdh.writeUInt32LE(0, 16)
    cdh.writeUInt32LE(compressed.length, 20)
    cdh.writeUInt32LE(entry.content.length, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt16LE(0, 30)
    cdh.writeUInt16LE(0, 32)
    cdh.writeUInt16LE(0, 34)
    cdh.writeUInt16LE(0, 36)
    const extAttrs = entry.unixMode !== undefined ? ((entry.unixMode << 16) >>> 0) : 0
    cdh.writeUInt32LE(extAttrs, 38)
    cdh.writeUInt32LE(offset, 42)
    nameBuf.copy(cdh, 46)

    cdParts.push(cdh)
    offset += lfh.length + compressed.length
  }

  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

function sampleReleasePayload(): ReleaseManifestPayload {
  return {
    revision: 'abc1234',
    unmapped_count: 1,
    unreadable_count: 2,
    cancelled: false,
    redacted_sources_content: true,
    entries: [
      {
        bundle_path: 'dist/web/app.js',
        format: 'source_map',
        package_name: 'web-client',
        version: '1.2.0',
        status: 'mapped',
        source_files: ['src/web.ts', 'src/shared/utils.ts'],
        warning: null
      },
      {
        bundle_path: 'dist/admin/app.js',
        format: 'source_map',
        package_name: 'admin-client',
        version: '1.2.0',
        status: 'unmapped',
        source_files: [],
        warning: null
      },
      {
        bundle_path: 'oci://ghcr.io/acme/app:v1.2.0',
        format: 'oci',
        package_name: 'ghcr.io/acme/app',
        version: 'v1.2.0',
        status: 'declared_only',
        source_files: [],
        warning: null
      },
      {
        bundle_path: 'build.gradle.kts',
        format: 'gradle',
        package_name: 'com.acme:core',
        version: '2.4.0',
        status: 'declared_only',
        source_files: [],
        warning: null
      },
      {
        bundle_path: 'Cargo.lock',
        format: 'cargo',
        package_name: 'acme-worker',
        version: '0.8.1 (registry+https://github.com/rust-lang/crates.io-index)',
        status: 'declared_only',
        source_files: [],
        warning: null
      },
      {
        bundle_path: 'dist/pkg-1.0.0-cp312-cp312-manylinux_2_17_x86_64.whl',
        format: 'python_wheel',
        package_name: 'pkg',
        version: '1.0.0 (cp312-cp312-manylinux_2_17_x86_64)',
        status: 'declared_only',
        source_files: [],
        warning: null
      },
      {
        bundle_path: 'dist/huge-bundle.asar',
        format: 'asar',
        package_name: 'desktop-app',
        version: '3.0.0',
        status: 'exceeds_limit',
        source_files: [],
        warning: 'Header ASAR vượt trần 4194304 bytes.'
      },
      {
        bundle_path: 'dist/bad.asar',
        format: 'asar',
        package_name: null,
        version: null,
        status: 'unreadable',
        source_files: [],
        warning: 'Đã chặn đường dẫn traversal ../outside-secret trong ASAR.'
      }
    ]
  }
}

describe('inspectArchiveMetadata (main/features/files/inspect-archive)', () => {
  it('đọc tĩnh header ASAR, chặn traversal/symlink/isProtectedRel, không lộ sourcesContent và hỗ trợ hủy AbortSignal ở nested ASAR', async () => {
    const base = mkdtempSync(join(tmpdir(), 'ng-g047-'))
    const root = join(base, 'proj')
    const outside = join(base, 'outside')
    mkdirSync(join(root, 'dist'), { recursive: true })
    mkdirSync(outside, { recursive: true })

    const pkgBuf = Buffer.from(JSON.stringify({ name: 'poseclub-app', version: '0.9.0' }), 'utf8')
    const mapBuf = Buffer.from(
      JSON.stringify({
        version: 3,
        sources: ['src/web.ts', '../outside/secret.ts', '.env.production'],
        sourcesContent: ['const SECRET_INLINE_CONTENT = "MUST_NOT_LEAK";']
      }),
      'utf8'
    )
    const nestedAsar = buildSyntheticAsar({
      'nested.js.map': { offset: '0', size: mapBuf.length }
    }, [mapBuf])

    const outerAsar = buildSyntheticAsar(
      {
        'package.json': { offset: '0', size: pkgBuf.length },
        'nested.asar': { offset: String(pkgBuf.length), size: nestedAsar.length },
        '.env': { offset: '0', size: 4 },
        '..': { files: { 'escape.txt': { offset: '0', size: 4 } } },
        'sym-link': { link: '../outside/key.pem' }
      },
      [pkgBuf, nestedAsar]
    )
    writeFileSync(join(root, 'dist', 'app.asar'), outerAsar)

    const result = await inspectArchiveMetadata(root, 'dist/app.asar')
    expect(result.format).toBe('asar')
    expect(result.status).toBe('mapped')
    expect(result.package_name).toBe('poseclub-app')
    expect(result.version).toBe('0.9.0')
    expect(result.redacted_sources_content).toBe(true)
    expect(result.source_files).toEqual(['src/web.ts'])
    expect(result.nested_archives).toContain('nested.asar')
    expect(result.blocked_entries.some((b) => b.reason === 'protected_path' && b.path === '.env')).toBe(true)
    expect(result.blocked_entries.some((b) => b.reason === 'traversal')).toBe(true)
    expect(result.blocked_entries.some((b) => b.reason === 'symlink')).toBe(true)
    expect(JSON.stringify(result)).not.toContain('MUST_NOT_LEAK')

    // Hỗ trợ AbortSignal khi đang đọc nested ASAR
    const controller = new AbortController()
    controller.abort()
    const cancelled = await inspectArchiveMetadata(root, 'dist/app.asar', { signal: controller.signal })
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.status).toBe('unreadable')

    // Chặn path traversal, .env và symlink ra ngoài projectRoot
    await expect(inspectArchiveMetadata(root, '../outside/app.asar')).rejects.toMatchObject({
      code: 'outside_project'
    })
    await expect(inspectArchiveMetadata(root, '.env')).rejects.toMatchObject({
      code: 'protected_path'
    })

    // Vượt trần kích thước file -> fail-closed exceeds_limit
    const tooLarge = await inspectArchiveMetadata(root, 'dist/app.asar', { maxArchiveBytes: 32 })
    expect(tooLarge.status).toBe('exceeds_limit')

    // Chặn symlink ngoài trỏ tới file hợp lệ bên ngoài
    const outsideAsar = join(outside, 'ext.asar')
    writeFileSync(outsideAsar, outerAsar)
    try {
      symlinkSync(outsideAsar, join(root, 'dist', 'link.asar'))
      await expect(inspectArchiveMetadata(root, 'dist/link.asar')).rejects.toMatchObject({
        code: 'outside_project'
      })
    } catch (err) {
      if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    }
  })

  it('đọc metadata Python Wheel giữ nguyên tag PEP 600, chặn symlink/traversal và giải mã inline data: source map offline', async () => {
    const base = mkdtempSync(join(tmpdir(), 'ng-g047-whl-'))
    const root = join(base, 'proj')
    mkdirSync(join(root, 'dist', 'web'), { recursive: true })

    const metadataTxt = Buffer.from('Metadata-Version: 2.1\nName: nex-wheel-pkg\nVersion: 2.3.4\n', 'utf8')
    const wheelTxt = Buffer.from(
      'Wheel-Version: 1.0\nGenerator: bdist_wheel\nTag: cp312-cp312-manylinux_2_17_x86_64\n',
      'utf8'
    )
    const wheelBuf = buildSyntheticZip([
      { name: 'nex_wheel_pkg-2.3.4.dist-info/METADATA', content: metadataTxt, deflate: true },
      { name: 'nex_wheel_pkg-2.3.4.dist-info/WHEEL', content: wheelTxt, deflate: true },
      { name: '../evil.py', content: Buffer.from('print(1)'), deflate: false },
      { name: 'sym.so', content: Buffer.from('/etc/passwd'), unixMode: 0o120777 }
    ])
    writeFileSync(join(root, 'dist', 'nex_wheel_pkg-2.3.4-cp312-cp312-manylinux_2_17_x86_64.whl'), wheelBuf)

    const whlRes = await inspectArchiveMetadata(
      root,
      'dist/nex_wheel_pkg-2.3.4-cp312-cp312-manylinux_2_17_x86_64.whl'
    )
    expect(whlRes.format).toBe('python_wheel')
    expect(whlRes.package_name).toBe('nex-wheel-pkg')
    expect(whlRes.wheel_tags).toEqual(['cp312-cp312-manylinux_2_17_x86_64'])
    expect(whlRes.blocked_entries.some((b) => b.reason === 'traversal')).toBe(true)
    expect(whlRes.blocked_entries.some((b) => b.reason === 'symlink')).toBe(true)

    // Inline data: source map offline — không fetch URL ngoài, không lộ sourcesContent
    const inlineMap = {
      version: 3,
      sources: ['src/web.ts'],
      sourcesContent: ['export const TOP_SECRET = "HIDE_ME";']
    }
    const b64 = Buffer.from(JSON.stringify(inlineMap), 'utf8').toString('base64')
    writeFileSync(
      join(root, 'dist', 'web', 'app.js'),
      `console.log(1);\n//# sourceMappingURL=data:application/json;base64,${b64}\n`
    )
    const mapRes = await inspectArchiveMetadata(root, 'dist/web/app.js')
    expect(mapRes.status).toBe('mapped')
    expect(mapRes.source_files).toEqual(['src/web.ts'])
    expect(mapRes.redacted_sources_content).toBe(true)
    expect(JSON.stringify(mapRes)).not.toContain('HIDE_ME')

    const payload = buildReleaseManifestPayload([whlRes, mapRes], 'rev-42')
    expect(payload.redacted_sources_content).toBe(true)
    expect(payload.entries).toHaveLength(2)
  })

  it('cập nhật status inline data: source map sang unreadable khi lỗi JSON/cú pháp và exceeds_limit khi vượt trần byte', async () => {
    const base = mkdtempSync(join(tmpdir(), 'ng-g047-inline-'))
    const root = join(base, 'proj')
    mkdirSync(join(root, 'dist'), { recursive: true })

    // JSON hỏng trong inline data: base64 -> status phải là unreadable (không im lặng thành unmapped)
    const badJsonB64 = Buffer.from('{invalid-json', 'utf8').toString('base64')
    writeFileSync(
      join(root, 'dist', 'bad-json.js'),
      `console.log(1);\n//# sourceMappingURL=data:application/json;base64,${badJsonB64}\n`
    )
    const badJsonRes = await inspectArchiveMetadata(root, 'dist/bad-json.js')
    expect(badJsonRes.status).toBe('unreadable')
    expect(badJsonRes.warning).toMatch(/không hợp lệ/)

    // Cú pháp URI hỏng -> status phải là unreadable
    writeFileSync(
      join(root, 'dist', 'bad-uri.js'),
      'console.log(1);\n//# sourceMappingURL=data:application/json,%ZZ\n'
    )
    const badUriRes = await inspectArchiveMetadata(root, 'dist/bad-uri.js')
    expect(badUriRes.status).toBe('unreadable')
    expect(badUriRes.warning).toMatch(/Không giải mã được/)

    // Inline data: vượt trần byte -> exceedsLimit + status exceeds_limit
    const oversizedPayload = Buffer.from(
      JSON.stringify({ version: 3, sources: ['src/a.ts', 'src/b.ts', 'src/c.ts'] }),
      'utf8'
    ).toString('base64')
    const bundleContent = `//# sourceMappingURL=data:application/json;base64,${oversizedPayload}\n`
    const decodedTooLarge = decodeInlineSourceMapFromBundle(bundleContent, 16)
    expect(decodedTooLarge.exceedsLimit).toBe(true)
    expect(decodedTooLarge.warnings[0]).toMatch(/vượt trần/)

    writeFileSync(join(root, 'dist', 'too-large.js'), bundleContent)
    const fileTooLargeRes = await inspectArchiveMetadata(root, 'dist/too-large.js', { maxEntryBytes: 16 })
    expect(fileTooLargeRes.status).toBe('exceeds_limit')
    expect(fileTooLargeRes.truncated).toBe(true)
  })
})

describe('ReleaseManifestPanel & tích hợp TechStackView / InfraView', () => {
  it('test_bundle_same_basename_is_distinct: không gộp web/app.js với admin/app.js, hiện huy hiệu Đã che sourcesContent và cảnh báo vượt trần/traversal', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onClearPackage = vi.fn()
    const payload = sampleReleasePayload()

    render(
      <ReleaseManifestPanel
        projectId="p1"
        data={payload}
        selectedPackagePath="dist/app.asar"
        onOpenCode={onOpenCode}
        onClearPackage={onClearPackage}
      />
    )

    // Huy hiệu bảo mật bắt buộc
    expect(screen.getByText('Đã che sourcesContent')).toBeInTheDocument()

    // Hai bundle cùng basename nhưng đường dẫn đầy đủ riêng biệt
    expect(screen.getByText(/dist\/web\/app\.js/)).toBeInTheDocument()
    expect(screen.getByText(/dist\/admin\/app\.js/)).toBeInTheDocument()
    expect(screen.getByText('Chưa đối chiếu — không kết luận mất tệp')).toBeInTheDocument()

    // Đủ các định dạng OCI / Gradle / Cargo / Wheel / Source Map / ASAR
    const formatGroup = screen.getByRole('group', { name: 'Lọc theo định dạng bản phát hành' })
    expect(within(formatGroup).getByRole('button', { name: /OCI \(1\)/ })).toBeInTheDocument()
    expect(within(formatGroup).getByRole('button', { name: /Gradle \(1\)/ })).toBeInTheDocument()
    expect(within(formatGroup).getByRole('button', { name: /Cargo \(1\)/ })).toBeInTheDocument()
    expect(within(formatGroup).getByRole('button', { name: /Python Wheel \(1\)/ })).toBeInTheDocument()
    expect(within(formatGroup).getByRole('button', { name: /Source Map \(2\)/ })).toBeInTheDocument()
    expect(within(formatGroup).getByRole('button', { name: /ASAR \(2\)/ })).toBeInTheDocument()

    // Cảnh báo vượt trần & traversal
    expect(screen.getByText(/1 mục vượt trần dung lượng và 1 mục traversal\/ngoài phạm vi đã bị chặn/)).toBeInTheDocument()
    expect(screen.getByText('Vượt trần định dạng')).toBeInTheDocument()
    expect(screen.getByText('Chặn traversal / ngoài phạm vi')).toBeInTheDocument()

    // Nhảy tới mã nguồn từ source_files đã ánh xạ
    await user.click(screen.getByRole('button', { name: /src\/web\.ts/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/web.ts', 1)

    // Bỏ chọn gói xoá cache lựa chọn
    await user.click(screen.getByRole('button', { name: 'Bỏ chọn gói' }))
    expect(onClearPackage).toHaveBeenCalledTimes(1)
  })

  it('hiển thị banner role="alert" khi lỗi và banner hủy đọc gói khi cancelled=true', () => {
    const cancelledPayload: ReleaseManifestPayload = {
      revision: 'rev-1',
      entries: [],
      unmapped_count: 0,
      unreadable_count: 0,
      cancelled: true,
      redacted_sources_content: true
    }
    render(
      <ReleaseManifestPanel
        projectId="p1"
        data={cancelledPayload}
        error="Không đọc được header ASAR do vượt giới hạn."
        onOpenCode={vi.fn()}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('Không đọc được header ASAR do vượt giới hạn.')
    expect(screen.getByText(/Đã hủy đọc gói phát hành/)).toBeInTheDocument()
  })

  it('gắn vào TechStackView (tab Bản phát hành) và liên kết 1 chiều chế độ đọc từ InfraView', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onOpenTab = vi.fn()
    const onAskNex = vi.fn()
    const release = sampleReleasePayload()

    const stackData: TechStackData = {
      manifests: [
        {
          path: 'package.json',
          ecosystem: 'npm',
          kind: 'node',
          has_lockfile: true,
          dependency_count: 1
        }
      ],
      dependencies: [
        {
          id: 'npm:react',
          name: 'react',
          ecosystem: 'npm',
          version: '19.0.0',
          category: 'ui',
          manifest_path: 'package.json',
          import_count: 5,
          unused_declared: false,
          radar_ring: 'Adopt'
        }
      ],
      stats: { total_manifests: 1, total_dependencies: 1, unused_declared: 0, ecosystems: { npm: 1 } }
    }

    const { unmount } = render(
      <TechStackView
        projectId="p1"
        data={stackData}
        releaseManifest={release}
        onOpenCode={onOpenCode}
        onAskNex={onAskNex}
      />
    )

    await user.click(screen.getByRole('tab', { name: /Bản phát hành/ }))
    const releaseRegion = screen.getByRole('region', { name: 'Thành phần bản phát hành' })
    expect(within(releaseRegion).getByText('Đã che sourcesContent')).toBeInTheDocument()
    expect(within(releaseRegion).getByText(/dist\/web\/app\.js/)).toBeInTheDocument()
    unmount()

    const infraData: InfraConfigData = {
      containers: [],
      pipelines: [],
      env_vars: [],
      oci_artifacts: [
        {
          image: 'ghcr.io/acme/app',
          tag: 'v1.2.0',
          origin: 'manifest'
        }
      ],
      stats: { containers: 0, pipelines: 0, env_vars: 0, missing_in_example: 0 }
    }

    render(
      <InfraView
        projectId="p1"
        data={infraData}
        releaseManifest={release}
        onOpenCode={onOpenCode}
        onOpenTab={onOpenTab}
        onAskNex={onAskNex}
      />
    )

    const infraRelease = screen.getByRole('region', {
      name: 'Bản phát hành & Thành phần Build (Chỉ đọc)'
    })
    expect(within(infraRelease).getByText('Đã che sourcesContent')).toBeInTheDocument()
    await user.click(within(infraRelease).getByRole('button', { name: /src\/web\.ts/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/web.ts', 1)

    await user.click(within(infraRelease).getByRole('button', { name: 'Mở trong Tech Stack › Bản phát hành' }))
    expect(onOpenTab).toHaveBeenCalledWith('stack')
  })
})
