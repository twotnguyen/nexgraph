import { describe, expect, it } from 'vitest'
import type { LspDocumentSymbol, LspRange } from '@nexgraph/contracts/api'
import {
  buildFallbackOutline,
  computeTextRevision,
  enclosingTrailAt,
  largerSymbolAt,
  pickRevisionMatchedOutline,
  previousFromHistory,
  shouldApplyDefaultExpand,
  siblingSymbol,
  smallestSymbolAt
} from './syntaxSelection'

const range = (startLine: number, startCharacter: number, endLine: number, endCharacter: number): LspRange => ({
  start: { line: startLine, character: startCharacter }, end: { line: endLine, character: endCharacter }
})
const symbol = (name: string, node: LspRange, children: LspDocumentSymbol[] = []): LspDocumentSymbol => ({
  name, kind: 5, range: node, selectionRange: node, children
})

const left = symbol('left', range(1, 2, 1, 8))
const right = symbol('right', range(2, 2, 2, 9))
const inner = symbol('inner', range(1, 0, 3, 0), [left, right])
const tree = [symbol('outer', range(0, 0, 4, 0), [inner])]

describe('syntaxSelection (toạ độ LSP 0-based)', () => {
  it('chọn node nhỏ nhất chứa con trỏ, trả null khi không có symbol', () => {
    expect(smallestSymbolAt(tree, { line: 1, character: 4 })).toBe(left)
    expect(smallestSymbolAt(tree, { line: 1, character: 1 })).toBe(inner)
    expect(smallestSymbolAt([], { line: 1, character: 4 })).toBeNull()
    expect(smallestSymbolAt(tree, { line: 9, character: 0 })).toBeNull()
  })

  it('mở rộng lên node chứa tiếp theo và dừng ở gốc', () => {
    expect(largerSymbolAt(tree, left, { line: 1, character: 4 })).toBe(inner)
    expect(largerSymbolAt(tree, inner, { line: 1, character: 4 })).toBe(tree[0])
    expect(largerSymbolAt(tree, tree[0], { line: 1, character: 4 })).toBeNull()
    expect(largerSymbolAt([], left, { line: 1, character: 4 })).toBeNull()
  })

  it('lấy node trước đó từ history và trả null khi history rỗng', () => {
    expect(previousFromHistory([tree[0], inner])).toBe(inner)
    expect(previousFromHistory([])).toBeNull()
  })

  it('chuyển sang sibling next/prev, trả null khi không có sibling', () => {
    expect(siblingSymbol(tree, left, 1)).toBe(right)
    expect(siblingSymbol(tree, right, -1)).toBe(left)
    expect(siblingSymbol(tree, tree[0], 1)).toBeNull()
    expect(siblingSymbol([], left, 1)).toBeNull()
  })

  it('ưu tiên outline khớp revision và rơi về CST fallback khi tắt LSP hoặc lỗi cục bộ', () => {
    const code = [
      'export function* gen() { yield 1 }',
      'export function broken() { const x = ; }',
      'export function after() { return 2 }'
    ].join('\n')
    const rev = computeTextRevision(code)
    const cst = buildFallbackOutline(code, 'demo.ts', rev)
    expect(cst.supported).toBe(true)
    expect(cst.partial).toBe(true)
    expect(cst.symbols.map((s) => s.name)).toEqual(['gen', 'broken', 'after'])

    // LSP lệch revision bị bỏ qua, chọn CST đúng revision
    const picked = pickRevisionMatchedOutline(rev, [
      { revision: 'old-rev', source: 'lsp', symbols: tree, supported: true },
      cst
    ])
    expect(picked?.source).toBe('cst')

    // Ngôn ngữ chưa hỗ trợ báo rõ supported: false
    const unknown = buildFallbackOutline('raw text', 'notes.unknown')
    expect(unknown.supported).toBe(false)
    expect(unknown.unsupportedLanguage).toBe('.unknown')
  })

  it('hỗ trợ ca biên CST fallback cho Go, Rust, Python và luật defaultExpandApplied', () => {
    const go = buildFallbackOutline('package p\nconst a, b = 1, 2\ntype (\n  S struct { X, Y int }\n)\n', 'a.go')
    expect(go.symbols.map((s) => s.name)).toEqual(['a', 'b', 'S'])
    expect(go.symbols[2].children?.map((c) => c.name)).toEqual(['X', 'Y'])

    const rust = buildFallbackOutline('pub type Alias = u8;\npub static mut N: i32 = 0;\npub(crate) fn load(mut x: i32) {}\n', 'a.rs')
    expect(rust.symbols.map((s) => s.name)).toEqual(['Alias', 'N', 'load'])

    const py = buildFallbackOutline('import os, sys\nfrom pkg import (\n  foo,\n  bar as baz,\n)\ndef run():\n  return 1\n', 'a.py')
    expect(py.symbols.map((s) => s.name)).toEqual(['os', 'sys', 'foo', 'bar as baz', 'run'])
    expect(enclosingTrailAt(py.symbols, { line: 5, character: 2 }).map((s) => s.name)).toEqual(['run'])

    expect(shouldApplyDefaultExpand([], false)).toBe(false)
    expect(shouldApplyDefaultExpand(tree, false)).toBe(true)
    expect(shouldApplyDefaultExpand(tree, true)).toBe(false)
  })
})
