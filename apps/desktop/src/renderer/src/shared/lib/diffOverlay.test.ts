import { describe, expect, it } from 'vitest'
import type { GraphNode } from '@nexgraph/contracts/graph-types'
import { emptyChanges } from '../../test-utils'
import { buildFileDiffMap, diffKindForBlockId, summarizeFileDiffMap } from './diffOverlay'

const gnode = (file: string): GraphNode => ({
  id: `${file}#file`, kind: 'file', label: file, qualified_name: file, language: null,
  file, line_start: null, line_end: null, is_test: false, origin: 'ast', signature: null, community: null
})

describe('buildFileDiffMap', () => {
  it('map từng tệp sang mức đổi và ưu tiên gap > changed > test > impacted', () => {
    const map = buildFileDiffMap(emptyChanges({
      changed_files: [{ path: 'src/a.ts', status: 'M', old_path: null }, { path: 'src/b.ts', status: 'M', old_path: null }],
      impacted: [
        { node: gnode('src/b.ts'), score: 1, hops: 1 },
        { node: gnode('src/c.ts'), score: 1, hops: 2 },
        { node: gnode('src/d.ts'), score: 1, hops: 1 }
      ],
      tests: [gnode('src/d.ts')],
      test_gaps: [gnode('src/d.ts'), gnode('src/a.ts')]
    }))
    expect(map.get('src/a.ts')).toBe('gap')
    expect(map.get('src/b.ts')).toBe('changed')
    expect(map.get('src/c.ts')).toBe('impacted')
    expect(map.get('src/d.ts')).toBe('gap')
  })

  it('changes rỗng hoặc null cho bản đồ rỗng', () => {
    expect(buildFileDiffMap(null).size).toBe(0)
    expect(buildFileDiffMap(undefined).size).toBe(0)
    expect(buildFileDiffMap(emptyChanges()).size).toBe(0)
  })
})

describe('diffKindForBlockId', () => {
  it('khớp khối tệp trực tiếp và khối thư mục theo tiền tố', () => {
    const map = buildFileDiffMap(emptyChanges({
      changed_files: [{ path: 'src/core/a.ts', status: 'M', old_path: null }],
      tests: [gnode('src/ui/b.ts')]
    }))
    expect(diffKindForBlockId('file:src/core/a.ts', map)).toBe('changed')
    expect(diffKindForBlockId('file:src/other.ts', map)).toBeNull()
    expect(diffKindForBlockId('dir:src/core', map)).toBe('changed')
    expect(diffKindForBlockId('dir:src/ui', map)).toBe('test')
    expect(diffKindForBlockId('dir:src', map)).toBe('changed')
    expect(diffKindForBlockId('dir:docs', map)).toBeNull()
    expect(diffKindForBlockId('com:1', map)).toBeNull()
  })

  it('thư mục chứa nhiều mức thì lấy mức ưu tiên cao nhất', () => {
    const map = buildFileDiffMap(emptyChanges({
      changed_files: [{ path: 'src/a.ts', status: 'M', old_path: null }],
      test_gaps: [gnode('src/b.ts')]
    }))
    expect(diffKindForBlockId('dir:src', map)).toBe('gap')
  })
})

describe('summarizeFileDiffMap', () => {
  it('đếm đúng từng mức và tổng', () => {
    const map = buildFileDiffMap(emptyChanges({
      changed_files: [{ path: 'a.ts', status: 'M', old_path: null }, { path: 'b.ts', status: 'A', old_path: null }],
      impacted: [{ node: gnode('c.ts'), score: 1, hops: 1 }],
      tests: [gnode('d.ts')],
      test_gaps: [gnode('e.ts')]
    }))
    expect(summarizeFileDiffMap(map)).toEqual({ changed: 2, impacted: 1, test: 1, gap: 1, total: 5 })
  })
})
