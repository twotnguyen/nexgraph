import type { LspDocumentSymbol, LspRange } from '@nexgraph/contracts/api'
import { describe, expect, it } from 'vitest'
import {
  buildCstBufferIndex,
  buildCstSnapshot,
  buildFallbackOutline,
  byteOffsetToUtf16Pos,
  computeTextRevision,
  cstRangeToMonacoRange,
  describeCstNodeHighlight,
  enclosingTrailAt,
  largerSymbolAt,
  pickRevisionMatchedOutline,
  previousFromHistory,
  selectCstNodeAtPosition,
  selectCstNodeById,
  shouldApplyDefaultExpand,
  siblingSymbol,
  sliceByCstRange,
  smallestSymbolAt,
  utf16PosToByteOffset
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

  it('C07: ánh xạ UTF-16 ↔ byte khi có emoji trước định danh, tách scope/shadowing và giữ ERROR cục bộ', () => {
    const code = [
      'function outer() {',
      '  const value = 1;',
      '  if (true) {',
      '    /* 🚀 */ const value = 2;',
      '    const broken = ;',
      '  }',
      '}',
      'const query = sql`SELECT * FROM users`;',
      'export function siblingAfterError() { return 42 }'
    ].join('\n')

    const rev = computeTextRevision(code)
    const snap = buildCstSnapshot(code, 'sample.ts', rev)
    expect(snap.supported).toBe(true)
    expect(snap.partial).toBe(true)

    // Emoji 🚀 chiếm 2 UTF-16 code units và 4 UTF-8 bytes trước `const value = 2;`
    const line3 = '    /* 🚀 */ const value = 2;'
    const utf16Col = line3.indexOf('value')
    const index = buildCstBufferIndex(code, rev)
    const byteOff = utf16PosToByteOffset(code, 3, utf16Col, index)
    const roundtripPos = byteOffsetToUtf16Pos(code, byteOff, index)
    expect(roundtripPos).toEqual({ line: 3, utf16_col: utf16Col, byte_offset: byteOff })
    // Chênh lệch byte so với UTF-16 do emoji 4 byte - 2 code unit = +2 byte
    const lineStartBytes = utf16PosToByteOffset(code, 3, 0, index)
    expect(byteOff - lineStartBytes).toBe(utf16Col + 2)

    // Chọn hai chiều Monaco -> CST tại biến `value` trong scope con sau emoji
    const sel = selectCstNodeAtPosition(snap, { line: 3, character: utf16Col + 1 }, rev)
    expect(sel?.node?.scope?.name).toBe('value')
    expect(sel?.node?.scope?.shadows).toBe('scope:1')
    expect(sel?.node?.scope?.scope_id).not.toBe('scope:1')
    expect(sel?.ancestors.map((a) => a.type)).toContain('statement_block')
    expect(sel?.ancestors.map((a) => a.type)).toContain('function_declaration')

    // Kiểm tra roundtrip từ CST -> Monaco cắt đúng chuỗi gốc `value`
    const selNode = sel?.node
    if (!selNode) throw new Error('Expected CST node at selection')
    const byId = selectCstNodeById(snap, selNode.id)
    expect(byId?.text).toBe('value')
    expect(byId?.monacoRange).toEqual(cstRangeToMonacoRange(selNode.range))
    expect(sliceByCstRange(code, selNode.range)).toBe('value')

    // Có nút ERROR cục bộ nhưng vẫn giữ sibling hợp lệ phía sau
    expect(snap.errors).toHaveLength(1)
    expect(snap.errors[0].kind).toBe('ERROR')
    expect(snap.errors[0].text).toContain('const broken = ;')
    expect(snap.scopes.some((s) => s.name === 'siblingAfterError')).toBe(true)

    // Có vùng injection SQL
    expect(snap.injections).toHaveLength(1)
    expect(snap.injections[0].language).toBe('sql')
    expect(sliceByCstRange(code, snap.injections[0].range)).toBe('SELECT * FROM users')

    // Đổi buffer (chỉnh sửa) -> kiểm tra revision cũ bị từ chối và cây mới cập nhật chính xác
    const edited = code.replace('/* 🚀 */', '/* 🚀🔥 */')
    const editedRev = computeTextRevision(edited)
    expect(selectCstNodeAtPosition(snap, { line: 3, character: utf16Col }, editedRev)).toBeNull()
    const editedSnap = buildCstSnapshot(edited, 'sample.ts', editedRev)
    const newCol = '    /* 🚀🔥 */ const value = 2;'.indexOf('value')
    const editedSel = selectCstNodeAtPosition(editedSnap, { line: 3, character: newCol }, editedRev)
    const editedNode = editedSel?.node
    if (!editedNode) throw new Error('Expected CST node after edit')
    expect(sliceByCstRange(edited, editedNode.range)).toBe('value')
  })

  it('C07: phân biệt highlight scope vs name_child (Solidity/TS) và vùng injection HTML', () => {
    const sol = 'contract Vault {\n  modifier onlyOwner() {}\n}\n'
    const solSnap = buildCstSnapshot(sol, 'Vault.sol')
    const contractNode = solSnap.root.children?.find((n) => n.type === 'contract_declaration')
    if (!contractNode) throw new Error('Expected contract_declaration')
    expect(contractNode.name_child).toBe('Vault')
    expect(describeCstNodeHighlight(contractNode).role).toBe('name_child')

    const tsSnap = buildCstSnapshot('function run() {}\nconst item = 1;', 'app.ts')
    const fnNode = tsSnap.root.children?.find((n) => n.type === 'function_declaration')
    const varNode = tsSnap.root.children?.find((n) => n.type === 'lexical_declaration')
    if (!fnNode || !varNode) throw new Error('Expected function_declaration and lexical_declaration')
    expect(describeCstNodeHighlight(fnNode).role).toBe('scope')
    expect(describeCstNodeHighlight(varNode).role).toBe('name_child')

    const svelte = '<script lang="ts">\nconst count = 1;\n</script>\n<style>.a{color:red}</style>'
    const svelteSnap = buildCstSnapshot(svelte, 'App.svelte')
    expect(svelteSnap.injections.map((i) => i.language)).toEqual(['typescript', 'css'])
    const injNode = svelteSnap.root.children?.find((n) => n.kind === 'injection')
    if (!injNode) throw new Error('Expected injection node')
    expect(describeCstNodeHighlight(injNode).role).toBe('injection')
  })
})
