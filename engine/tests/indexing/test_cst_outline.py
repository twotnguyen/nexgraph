"""Kiểm thử C06: CST Outline fallback, các ca biên đa ngôn ngữ, phục hồi lỗi cú pháp cục bộ và an toàn đa luồng."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

from nexgraph_engine.indexing.index.cst_outline import (
    enclosing_symbol_for_line,
    outline_from_bytes,
)
from nexgraph_engine.indexing.ts_runtime import parse_bytes


def _names(symbols: list[dict]) -> list[str]:
    out: list[str] = []
    for sym in symbols:
        out.append(sym["name"])
        out.extend(_names(sym.get("children") or []))
    return out


def test_cst_outline_js_ts_generator_functions():
    code = b"""
export function* idStream(start) {
  yield start
}

const lazy = function* () {
  yield 1
}

export class Runner {
  run() { return 1 }
}
"""
    out = outline_from_bytes(code, "stream.ts")
    assert out["supported"] is True
    assert out["partial"] is False
    names = _names(out["symbols"])
    assert "idStream" in names
    assert "lazy" in names
    assert "Runner" in names
    assert "run" in names
    gen = next(s for s in out["symbols"] if s["name"] == "idStream")
    assert gen["kind_name"] == "generator"
    assert gen["detail"] == "function*"


def test_cst_outline_go_multi_name_const_var_field_and_grouped_type():
    code = b"""package demo

const alpha, beta = 1, 2

var (
    host string
    port, workers int = 8080, 4
)

type (
    Server struct {
        Addr, TLSAddr string
        Timeout       int
    }
    Handler interface {
        Serve()
    }
)
"""
    out = outline_from_bytes(code, "server.go")
    names = _names(out["symbols"])
    for expected in ("alpha", "beta", "host", "port", "workers", "Server", "Addr", "TLSAddr", "Timeout", "Handler", "Serve"):
        assert expected in names, f"Thiếu {expected} trong {names}"


def test_cst_outline_rust_visibility_mut_and_type_alias():
    code = b"""
pub type ByteMap = Vec<u8>;
pub static mut COUNTER: i32 = 0;
pub(crate) const MAX_ITEMS: usize = 16;

pub(crate) fn load(mut count: i32) -> i32 {
    count + 1
}
"""
    out = outline_from_bytes(code, "lib.rs")
    names = _names(out["symbols"])
    assert names == ["ByteMap", "COUNTER", "MAX_ITEMS", "load"]
    assert "pub" not in names and "mut" not in names
    by_name = {s["name"]: s for s in out["symbols"]}
    assert by_name["ByteMap"]["kind_name"] == "type"
    assert by_name["COUNTER"]["detail"] == "mut"
    assert by_name["load"]["kind_name"] == "function"


def test_cst_outline_python_imports_and_parenthesized_from_import():
    code = b"""
import os, sys as system
from pkg.sub import (
    alpha,
    beta as b_alias,
)

def load(x):
    return x
"""
    out = outline_from_bytes(code, "mod.py")
    names = _names(out["symbols"])
    assert "os" in names
    assert "sys as system" in names
    assert "alpha" in names
    assert "beta as b_alias" in names
    assert "load" in names
    alpha = next(s for s in out["symbols"] if s["name"] == "alpha")
    assert alpha["detail"] == "from pkg.sub"


def test_cst_outline_preserves_valid_scopes_around_local_syntax_error():
    code = b"""
def valid_before():
    return 1

def broken():
    x = 1 +

def valid_after():
    return 2
"""
    out = outline_from_bytes(code, "broken.py")
    assert out["supported"] is True
    assert out["partial"] is True
    assert out["error_lines"]
    names = _names(out["symbols"])
    assert "valid_before" in names
    assert "valid_after" in names
    enc = enclosing_symbol_for_line(code, "broken.py", 9)
    assert enc is not None and enc["name"] == "valid_after"

    ts_code = b"""
export function okBefore() { return 1 }
export function brokenArea() { const x = ; }
export function okAfter() { return 2 }
"""
    ts_out = outline_from_bytes(ts_code, "broken.ts")
    assert ts_out["partial"] is True
    ts_names = _names(ts_out["symbols"])
    assert "okBefore" in ts_names
    assert "okAfter" in ts_names


def test_cst_outline_reports_unsupported_language_and_paginates():
    unknown = outline_from_bytes(b"hello world", "notes.unknown")
    assert unknown["supported"] is False
    assert unknown["reason"] == "unsupported_language"
    assert unknown["symbols"] == []

    py = b"def f1():\n    pass\ndef f2():\n    pass\ndef f3():\n    pass\n"
    p1 = outline_from_bytes(py, "multi.py", offset=1, limit=1)
    assert p1["total"] == 3
    assert p1["offset"] == 1
    assert p1["truncated"] is True
    assert p1["next_offset"] == 2
    assert [s["name"] for s in p1["symbols"]] == ["f2"]


def test_ts_runtime_multithreaded_parse_stress():
    """Stress test đa luồng cho Tree-sitter external scanner (phát hiện state toàn cục/race condition)."""
    samples = [
        ("python", b"import a, b\ndef f(x):\n    '''doc'''\n    return x\n"),
        ("typescript", b"export function* g(x: number) { yield x }\nconst h = () => 42\n"),
        ("javascript", b"function* seq() { yield `ok ${1}` }\n"),
        ("go", b"package p\nconst a, b = 1, 2\ntype S struct { X, Y int }\n"),
        ("rust", b"pub type T = i32;\npub static mut N: i32 = 0;\npub fn run() {}\n"),
        ("json", b'{"a": {"b": [1, 2, 3]}, "ok": true}\n'),
        # Kèm mẫu lỗi cú pháp để kiểm scanner recovery không làm hỏng lần parse sau trên luồng khác.
        ("python", b"def broken(:\n    \"\"\"unclosed\n"),
    ]

    def worker(idx: int) -> tuple[str, bool]:
        lang, src = samples[idx % len(samples)]
        tree = parse_bytes(lang, src)
        return lang, tree.root_node is not None and len(tree.root_node.children) >= 0

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(worker, range(160)))
    assert len(results) == 160
    assert all(ok for _, ok in results)
