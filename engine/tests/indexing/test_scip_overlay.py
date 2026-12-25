"""W4.2: reader protobuf streaming cho `index.scip` + overlay SCIP + `precision_mode` qua job."""
from __future__ import annotations

import time
from pathlib import Path

import pytest

from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind, Origin
from nexgraph_engine.indexing.scip.overlay import (
    apply_scip_overlay,
    decode_scip_range,
    inspect_scip_node,
    inspect_scip_stats,
)
from nexgraph_engine.indexing.scip.proto_reader import (
    DEFINITION_ROLE,
    FORWARD_DEFINITION_ROLE,
    GENERATED_ROLE,
    IMPORT_ROLE,
    MAX_DOCUMENT_BYTES,
    POSITION_ENCODING_UTF8,
    POSITION_ENCODING_UTF16,
    POSITION_ENCODING_UTF32,
    READ_ACCESS_ROLE,
    TEST_ROLE,
    WRITE_ACCESS_ROLE,
    iter_documents,
    validate_scip_file,
)
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Node

PROJECT_ID = "00000000-0000-0000-0000-0000000000a2"
HELPER_SYMBOL = "test python pkg 1.0 helper()."
CALLER_SYMBOL = "test python pkg 1.0 caller()."
SECRET_SYMBOL = "test python pkg 1.0 secret()."
MISSING_SYMBOL = "test python pkg 1.0 missing()."
DEFINITION = 0x1
READ_ACCESS = 0x8


# --- bộ mã hoá protobuf tối thiểu cho fixture (cùng số trường đã kiểm chứng ở proto_reader) ---
def _varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _tag(field: int, wire: int) -> bytes:
    return _varint((field << 3) | wire)


def _len_field(field: int, payload: bytes) -> bytes:
    return _tag(field, 2) + _varint(len(payload)) + payload


def _str_field(field: int, text: str) -> bytes:
    return _len_field(field, text.encode("utf-8"))


def _var_field(field: int, value: int) -> bytes:
    return _tag(field, 0) + _varint(value)


def _packed_ints(field: int, values: tuple[int, ...]) -> bytes:
    return _len_field(field, b"".join(_varint(v) for v in values))


def _occurrence(symbol: str, roles: int, rng: tuple[int, ...], *, typed: bool = False) -> bytes:
    if typed:  # SingleLineRange: line=1, start_character=2, end_character=3 (range 0-based 3 phần tử)
        range_field = _len_field(8, _var_field(1, rng[0]) + _var_field(2, rng[1]) + _var_field(3, rng[2]))
    else:
        range_field = _packed_ints(1, rng)
    return range_field + _str_field(2, symbol) + _var_field(3, roles)


def _symbol_info(symbol: str) -> bytes:
    return _str_field(1, symbol)


def _document(rel_path: str, occurrences: list[bytes], symbols: list[str]) -> bytes:
    payload = _str_field(1, rel_path)
    payload += b"".join(_len_field(2, occ) for occ in occurrences)
    payload += b"".join(_len_field(3, _symbol_info(sym)) for sym in symbols)
    return payload + _str_field(4, "python")


def _index_bytes(documents: list[bytes]) -> bytes:
    metadata = _str_field(3, "proj")  # Metadata.project_root
    return _len_field(1, metadata) + b"".join(_len_field(2, doc) for doc in documents)


def _fixture_index() -> bytes:
    helper_doc = _document(
        "src/b.py",
        [_occurrence(HELPER_SYMBOL, DEFINITION, (0, 0, 6))],
        [HELPER_SYMBOL],
    )
    caller_doc = _document(
        "src/a.py",
        [
            _occurrence(CALLER_SYMBOL, DEFINITION, (0, 0, 10), typed=True),
            _occurrence(HELPER_SYMBOL, READ_ACCESS, (4, 11, 17)),
            _occurrence(HELPER_SYMBOL, READ_ACCESS, (4, 11, 17)),  # trùng lặp: dedup theo (caller,target,file,line)
            _occurrence(MISSING_SYMBOL, READ_ACCESS, (5, 0, 7)),
        ],
        [CALLER_SYMBOL],
    )
    blocked_doc = _document(
        "src/blocked.py",
        [
            _occurrence(SECRET_SYMBOL, DEFINITION, (0, 0, 8)),
            _occurrence(HELPER_SYMBOL, READ_ACCESS, (1, 0, 6)),
        ],
        [SECRET_SYMBOL],
    )
    return _index_bytes([helper_doc, caller_doc, blocked_doc])


def _make_store(tmp_path: Path) -> tuple[Path, GraphStore]:
    root = tmp_path / "proj"
    (root / "src").mkdir(parents=True)
    (root / "src" / "b.py").write_text("def helper(x):\n    return x + 1\n", encoding="utf-8")
    (root / "src" / "a.py").write_text(
        "def caller():\n    x = 1\n    y = 2\n    z = 3\n    return helper(1)\n    missing()\n",
        encoding="utf-8",
    )
    (root / "src" / "blocked.py").write_text("def secret():\n    helper(1)\n", encoding="utf-8")
    (root / "index.scip").write_bytes(_fixture_index())
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("demo", False, project_id=PROJECT_ID)
    run = store.begin_run(files_total=3)
    files = ["src/a.py", "src/b.py", "src/blocked.py"]
    for i, rel in enumerate(files):
        store.add_file(run, FileRec(rel, "python", 100, 1, f"{i:064x}"))
    nodes: list[Node] = [Node(file_node_id(r), NodeKind.FILE, r.rsplit("/", 1)[-1], r, file=r) for r in files]
    nodes += [
        Node(node_id("src/b.py", "helper", NodeKind.FUNCTION), NodeKind.FUNCTION, "helper", "helper",
             file="src/b.py", line_start=1, line_end=3, origin=Origin.RESOLVER, signature="def helper(x)"),
        Node(node_id("src/a.py", "caller", NodeKind.FUNCTION), NodeKind.FUNCTION, "caller", "caller",
             file="src/a.py", line_start=1, line_end=10, origin=Origin.RESOLVER, signature="def caller()"),
        Node(node_id("src/blocked.py", "secret", NodeKind.FUNCTION), NodeKind.FUNCTION, "secret", "secret",
             file="src/blocked.py", line_start=1, line_end=3, origin=Origin.RESOLVER, signature="def secret()"),
    ]
    store.add_nodes(nodes)
    store.commit()
    return root, store


def test_reader_yields_documents_occurrences_and_symbols(tmp_path: Path) -> None:
    path = tmp_path / "index.scip"
    path.write_bytes(_fixture_index())

    docs = list(iter_documents(path))
    assert [d.relative_path for d in docs] == ["src/b.py", "src/a.py", "src/blocked.py"]
    assert all(d.language == "python" for d in docs)

    helper_def = docs[0].occurrences[0]
    assert helper_def.symbol == HELPER_SYMBOL
    assert helper_def.range == (0, 0, 6)
    assert helper_def.roles == DEFINITION and helper_def.symbol_roles == DEFINITION
    assert helper_def.is_definition

    symbol = docs[0].symbols[0]
    assert symbol.scheme == "test"
    assert symbol.package == "python pkg 1.0"
    assert symbol.package_parts == ("python", "pkg", "1.0")
    assert symbol.descriptor_parts == ("helper().",)
    assert symbol.symbol == HELPER_SYMBOL

    caller_def = docs[1].occurrences[0]  # typed_single_line_range → tuple 3 phần tử như range packed
    assert caller_def.range == (0, 0, 10)
    assert len(docs[1].occurrences) == 4


def test_reader_rejects_truncated_varint_and_oversized_document(tmp_path: Path) -> None:
    truncated = tmp_path / "truncated.scip"
    truncated.write_bytes(b"\x92")  # byte nối tiếp rồi hết tệp: varint kẹt giữa chừng
    with pytest.raises(ValueError, match="varint"):
        list(iter_documents(truncated))

    oversized = tmp_path / "oversized.scip"
    oversized.write_bytes(_tag(2, 2) + _varint(MAX_DOCUMENT_BYTES + 1))
    with pytest.raises(ValueError, match="64 MiB"):
        list(iter_documents(oversized))


def test_overlay_upgrades_definitions_adds_calls_and_skips_blocked(tmp_path: Path) -> None:
    root, store = _make_store(tmp_path)
    try:
        policy = SourcePolicy(root, ["src/blocked.py"])
        stats = apply_scip_overlay(store, root, policy)
        assert stats == {
            "documents": 3, "occurrences": 5, "edges_upserted": 1, "nodes_upgraded": 2, "skipped": 4,
        }

        rows = store.conn.execute(
            "SELECT ns.nhan, nd.nhan, c.dong_bang_chung, c.loai_con, c.muc_tin_cay, c.diem_tin_cay"
            " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'CALLS' AND c.loai_con = 'scip'"
        ).fetchall()
        assert [(str(r[0]), str(r[1]), r[2], r[3], r[4], r[5]) for r in rows] == [
            ("caller", "helper", 5, "scip", "EXTRACTED", 1.0),
        ]

        helper_id = node_id("src/b.py", "helper", NodeKind.FUNCTION)
        caller_id = node_id("src/a.py", "caller", NodeKind.FUNCTION)
        secret_id = node_id("src/blocked.py", "secret", NodeKind.FUNCTION)
        assert store.get_node(helper_id).origin is Origin.AST  # resolver → ast qua update_node_span
        assert store.get_node(caller_id).origin is Origin.AST
        assert store.get_node(secret_id).origin is Origin.RESOLVER  # tài liệu bị chặn: không nâng, không cạnh
    finally:
        store.conn.close()


def test_overlay_without_index_file_returns_zero_stats(tmp_path: Path) -> None:
    _root, store = _make_store(tmp_path)
    try:
        empty = tmp_path / "empty"
        empty.mkdir()
        assert apply_scip_overlay(store, empty) == {
            "documents": 0, "occurrences": 0, "edges_upserted": 0, "nodes_upgraded": 0, "skipped": 0,
        }
    finally:
        store.conn.close()


def _wait_done(api, job_id: str) -> dict:
    for _ in range(400):
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError("job không kết thúc")


def test_precision_mode_scip_via_api_job(api, tmp_path: Path) -> None:
    root = tmp_path / "proj2"
    root.mkdir()
    (root / "b.py").write_text("def helper(x):\n    return x + 1\n", encoding="utf-8")
    (root / "a.py").write_text("def caller():\n    return helper(1)\n", encoding="utf-8")
    pid = api.open(root)["project_id"]

    bad = api.post(f"/v1/projects/{pid}/index", json={"precision_mode": "bogus"})
    assert bad.status_code == 400

    missing = _wait_done(api, api.post(f"/v1/projects/{pid}/index",
                                       json={"precision_mode": "scip"}).json()["job_id"])
    assert missing["state"] == "done"  # chưa có index.scip: job vẫn xong, overlay bỏ qua sạch

    index_bytes = _index_bytes([
        _document("b.py", [_occurrence(HELPER_SYMBOL, DEFINITION, (0, 4, 10))], [HELPER_SYMBOL]),
        _document("a.py", [
            _occurrence(CALLER_SYMBOL, DEFINITION, (0, 4, 10)),
            _occurrence(HELPER_SYMBOL, READ_ACCESS, (1, 11, 17)),
        ], [CALLER_SYMBOL]),
    ])
    (root / "index.scip").write_bytes(index_bytes)
    done = _wait_done(api, api.post(f"/v1/projects/{pid}/index",
                                    json={"precision_mode": "scip"}).json()["job_id"])
    assert done["state"] == "done"

    info = api.app.state.services.registry.get(pid)
    conn = open_graph_db(info.graph_db, read_only=True)
    try:
        rows = conn.execute(
            "SELECT ns.nhan, nd.nhan FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'CALLS' AND c.loai_con = 'scip'"
        ).fetchall()
    finally:
        conn.close()
    assert [(str(r[0]), str(r[1])) for r in rows] == [("caller", "helper")]


def _document_ex(
    rel_path: str,
    language: str,
    occurrences: list[bytes],
    symbols: list[bytes],
    *,
    position_encoding: int = 0,
    text: str | None = None,
) -> bytes:
    payload = _str_field(1, rel_path)
    payload += b"".join(_len_field(2, occ) for occ in occurrences)
    payload += b"".join(_len_field(3, sym) for sym in symbols)
    payload += _str_field(4, language)
    if text is not None:
        payload += _str_field(5, text)
    if position_encoding:
        payload += _var_field(6, position_encoding)
    return payload


def _index_with_meta(tool_name: str, tool_version: str, documents: list[bytes]) -> bytes:
    tool_info = _str_field(1, tool_name) + _str_field(2, tool_version)
    metadata = _len_field(2, tool_info) + _str_field(3, "proj")
    return _len_field(1, metadata) + b"".join(_len_field(2, doc) for doc in documents)


def test_scip_local_per_document(tmp_path: Path) -> None:
    """C08: hai tài liệu cùng có `local 0` không được ghép hay sinh cạnh chéo giữa a.ts và b.ts."""
    root = tmp_path / "proj_local"
    root.mkdir()
    (root / "a.ts").write_text(
        "function localFnA() { return 1; }\nfunction callerA() { return localFnA(); }\n",
        encoding="utf-8",
    )
    (root / "b.ts").write_text(
        "function localFnB() { return 2; }\nfunction callerB() { return localFnB(); }\n",
        encoding="utf-8",
    )

    doc_a = _document_ex(
        "a.ts",
        "typescript",
        [
            _occurrence("local 0", DEFINITION_ROLE, (0, 9, 17)),
            _occurrence("test npm pkg 1.0 callerA().", DEFINITION_ROLE, (1, 9, 16)),
            _occurrence("local 0", READ_ACCESS_ROLE, (1, 28, 36)),
        ],
        [_symbol_info("local 0"), _symbol_info("test npm pkg 1.0 callerA().")],
        position_encoding=POSITION_ENCODING_UTF16,
    )
    doc_b = _document_ex(
        "b.ts",
        "typescript",
        [
            _occurrence("local 0", DEFINITION_ROLE, (0, 9, 17)),
            _occurrence("test npm pkg 1.0 callerB().", DEFINITION_ROLE, (1, 9, 16)),
            _occurrence("local 0", READ_ACCESS_ROLE, (1, 28, 36)),
        ],
        [_symbol_info("local 0"), _symbol_info("test npm pkg 1.0 callerB().")],
        position_encoding=POSITION_ENCODING_UTF16,
    )
    (root / "index.scip").write_bytes(_index_with_meta("scip-typescript", "0.6.2", [doc_a, doc_b]))

    conn = open_graph_db(tmp_path / "local.db")
    store = GraphStore(conn)
    try:
        store.init_project("local_scip", False, project_id=PROJECT_ID)
        run = store.begin_run(files_total=2)
        store.add_file(run, FileRec("a.ts", "typescript", 100, 1, "a" * 64))
        store.add_file(run, FileRec("b.ts", "typescript", 100, 1, "b" * 64))
        store.add_nodes([
            Node(file_node_id("a.ts"), NodeKind.FILE, "a.ts", "a.ts", file="a.ts"),
            Node(file_node_id("b.ts"), NodeKind.FILE, "b.ts", "b.ts", file="b.ts"),
            Node(node_id("a.ts", "localFnA", NodeKind.FUNCTION), NodeKind.FUNCTION, "localFnA", "localFnA",
                 file="a.ts", line_start=1, line_end=1, origin=Origin.RESOLVER),
            Node(node_id("a.ts", "callerA", NodeKind.FUNCTION), NodeKind.FUNCTION, "callerA", "callerA",
                 file="a.ts", line_start=2, line_end=2, origin=Origin.RESOLVER),
            Node(node_id("b.ts", "localFnB", NodeKind.FUNCTION), NodeKind.FUNCTION, "localFnB", "localFnB",
                 file="b.ts", line_start=1, line_end=1, origin=Origin.RESOLVER),
            Node(node_id("b.ts", "callerB", NodeKind.FUNCTION), NodeKind.FUNCTION, "callerB", "callerB",
                 file="b.ts", line_start=2, line_end=2, origin=Origin.RESOLVER),
        ])
        store.commit()

        apply_scip_overlay(store, root)
        rows = store.conn.execute(
            "SELECT ns.nhan, nd.nhan FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'CALLS' AND c.loai_con = 'scip'"
            " ORDER BY ns.nhan, nd.nhan"
        ).fetchall()
        assert [(str(r[0]), str(r[1])) for r in rows] == [
            ("callerA", "localFnA"),
            ("callerB", "localFnB"),
        ]
    finally:
        conn.close()


def test_scip_position_encoding_emoji_non_bmp(tmp_path: Path) -> None:
    """C08: emoji non-BMP (🚀) ở UTF-8 / UTF-16 / UTF-32 đều giải mã về đúng cột symbol không bị lệch."""
    line = "const 🚀 = 1; helper()"
    # 'helper' bắt đầu ở codepoint 13 (🚀 = 1 codepoint, 2 UTF-16 code units, 4 UTF-8 bytes)
    char_start = line.index("helper")
    char_end = char_start + len("helper")
    utf8_start = len(line[:char_start].encode("utf-8"))
    utf8_end = len(line[:char_end].encode("utf-8"))
    utf16_start = len(line[:char_start].encode("utf-16-le")) // 2
    utf16_end = len(line[:char_end].encode("utf-16-le")) // 2

    assert decode_scip_range((0, utf8_start, utf8_end), line_text=line, encoding=POSITION_ENCODING_UTF8) == (
        1, char_start, 1, char_end,
    )
    assert decode_scip_range((0, utf16_start, utf16_end), line_text=line, encoding=POSITION_ENCODING_UTF16) == (
        1, char_start, 1, char_end,
    )
    assert decode_scip_range((0, char_start, char_end), line_text=line, encoding=POSITION_ENCODING_UTF32) == (
        1, char_start, 1, char_end,
    )

    root = tmp_path / "proj_emoji"
    root.mkdir()
    (root / "target.ts").write_text("export function helper() { return 1; }\n", encoding="utf-8")
    (root / "use_u8.go").write_text("func run() { /* 🚀 */ helper() }\n", encoding="utf-8")
    go_line = "func run() { /* 🚀 */ helper() }"
    g_start = len(go_line[:go_line.index("helper")].encode("utf-8"))
    g_end = len(go_line[:go_line.index("helper") + 6].encode("utf-8"))

    (root / "use_u16.ts").write_text("function runTs() { const x = '🚀'; return helper(); }\n", encoding="utf-8")
    ts_line = "function runTs() { const x = '🚀'; return helper(); }"
    t_start = len(ts_line[:ts_line.index("helper")].encode("utf-16-le")) // 2
    t_end = len(ts_line[:ts_line.index("helper") + 6].encode("utf-16-le")) // 2

    scip_bytes = _index_with_meta("scip-multi", "1.0", [
        _document_ex("target.ts", "typescript", [_occurrence(HELPER_SYMBOL, DEFINITION_ROLE, (0, 16, 22))],
                     [_symbol_info(HELPER_SYMBOL)], position_encoding=POSITION_ENCODING_UTF16),
        _document_ex("use_u8.go", "go", [
            _occurrence("test go pkg 1.0 run().", DEFINITION_ROLE, (0, 5, 8)),
            _occurrence(HELPER_SYMBOL, READ_ACCESS_ROLE, (0, g_start, g_end)),
        ], [], position_encoding=POSITION_ENCODING_UTF8),
        _document_ex("use_u16.ts", "typescript", [
            _occurrence("test ts pkg 1.0 runTs().", DEFINITION_ROLE, (0, 9, 14)),
            _occurrence(HELPER_SYMBOL, READ_ACCESS_ROLE, (0, t_start, t_end)),
        ], [], position_encoding=POSITION_ENCODING_UTF16),
    ])
    (root / "index.scip").write_bytes(scip_bytes)

    conn = open_graph_db(tmp_path / "emoji.db")
    store = GraphStore(conn)
    try:
        store.init_project("emoji_scip", False, project_id=PROJECT_ID)
        run = store.begin_run(files_total=3)
        store.add_file(run, FileRec("target.ts", "typescript", 100, 1, "1" * 64))
        store.add_file(run, FileRec("use_u8.go", "go", 100, 1, "2" * 64))
        store.add_file(run, FileRec("use_u16.ts", "typescript", 100, 1, "3" * 64))
        store.add_nodes([
            Node(file_node_id("target.ts"), NodeKind.FILE, "target.ts", "target.ts", file="target.ts"),
            Node(file_node_id("use_u8.go"), NodeKind.FILE, "use_u8.go", "use_u8.go", file="use_u8.go"),
            Node(file_node_id("use_u16.ts"), NodeKind.FILE, "use_u16.ts", "use_u16.ts", file="use_u16.ts"),
            Node(node_id("target.ts", "helper", NodeKind.FUNCTION), NodeKind.FUNCTION, "helper", "helper",
                 file="target.ts", line_start=1, line_end=1, origin=Origin.RESOLVER),
            Node(node_id("use_u8.go", "run", NodeKind.FUNCTION), NodeKind.FUNCTION, "run", "run",
                 file="use_u8.go", line_start=1, line_end=1, origin=Origin.RESOLVER),
            Node(node_id("use_u16.ts", "runTs", NodeKind.FUNCTION), NodeKind.FUNCTION, "runTs", "runTs",
                 file="use_u16.ts", line_start=1, line_end=1, origin=Origin.RESOLVER),
        ])
        store.commit()
        stats = apply_scip_overlay(store, root)
        assert stats["edges_upserted"] == 2
        cols = store.conn.execute(
            "SELECT ns.nhan, c.cot_bang_chung FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " WHERE c.loai_canh = 'CALLS' AND c.loai_con = 'scip' ORDER BY ns.nhan"
        ).fetchall()
        assert [(str(r[0]), int(r[1])) for r in cols] == [
            ("run", go_line.index("helper")),
            ("runTs", ts_line.index("helper")),
        ]
    finally:
        conn.close()


def test_scip_role_bits_no_calls_from_read_write_import(tmp_path: Path) -> None:
    """C08: ReadAccess thuần (không call site), WriteAccess, Import, ForwardDefinition không sinh cạnh CALLS."""
    root = tmp_path / "proj_roles"
    root.mkdir()
    (root / "lib.ts").write_text("export function helper() { return 1; }\nexport let state = 0;\n", encoding="utf-8")
    (root / "app.ts").write_text(
        "\n".join([
            "import { helper } from './lib';",         # line 1: Import
            "function useRoles() {",                   # line 2
            "  const fnRef = helper;",                 # line 3: ReadAccess thuần (không có `(`)
            "  const mapped = [1].map(helper);",       # line 4: callback arg (không phải lời gọi trực tiếp)
            "  state = 42;",                           # line 5: WriteAccess
            "  return helper();",                      # line 6: ReadAccess có call-site `helper()`
            "}",
        ]) + "\n",
        encoding="utf-8",
    )
    scip_bytes = _index_with_meta("scip-typescript", "0.6.2", [
        _document_ex("lib.ts", "typescript", [
            _occurrence(HELPER_SYMBOL, DEFINITION_ROLE, (0, 16, 22)),
            _occurrence("test npm pkg 1.0 state.", DEFINITION_ROLE, (1, 11, 16)),
        ], [
            _str_field(1, HELPER_SYMBOL) + _str_field(3, "Helper doc"),
        ], position_encoding=POSITION_ENCODING_UTF16),
        _document_ex("app.ts", "typescript", [
            _occurrence(HELPER_SYMBOL, IMPORT_ROLE, (0, 9, 15)),
            _occurrence(CALLER_SYMBOL, DEFINITION_ROLE, (1, 9, 17)),
            _occurrence(HELPER_SYMBOL, READ_ACCESS_ROLE, (2, 16, 22)),
            _occurrence(HELPER_SYMBOL, READ_ACCESS_ROLE, (3, 25, 31)),
            _occurrence("test npm pkg 1.0 state.", WRITE_ACCESS_ROLE, (4, 2, 7)),
            _occurrence(HELPER_SYMBOL, READ_ACCESS_ROLE | TEST_ROLE | GENERATED_ROLE, (5, 9, 15)),
            _occurrence(MISSING_SYMBOL, FORWARD_DEFINITION_ROLE, (5, 9, 15)),
        ], [], position_encoding=POSITION_ENCODING_UTF16),
    ])
    (root / "index.scip").write_bytes(scip_bytes)
    meta = validate_scip_file(root / "index.scip")
    assert meta.tool_info is not None and meta.tool_info.name == "scip-typescript"

    conn = open_graph_db(tmp_path / "roles.db")
    store = GraphStore(conn)
    try:
        store.init_project("roles_scip", False, project_id=PROJECT_ID)
        run = store.begin_run(files_total=2)
        store.add_file(run, FileRec("lib.ts", "typescript", 100, 1, "1" * 64))
        store.add_file(run, FileRec("app.ts", "typescript", 100, 1, "2" * 64))
        helper_nid = node_id("lib.ts", "helper", NodeKind.FUNCTION)
        caller_nid = node_id("app.ts", "useRoles", NodeKind.FUNCTION)
        store.add_nodes([
            Node(file_node_id("lib.ts"), NodeKind.FILE, "lib.ts", "lib.ts", file="lib.ts"),
            Node(file_node_id("app.ts"), NodeKind.FILE, "app.ts", "app.ts", file="app.ts"),
            Node(helper_nid, NodeKind.FUNCTION, "helper", "helper",
                 file="lib.ts", line_start=1, line_end=1, origin=Origin.RESOLVER),
            Node(node_id("lib.ts", "state", NodeKind.VARIABLE), NodeKind.VARIABLE, "state", "state",
                 file="lib.ts", line_start=2, line_end=2, origin=Origin.RESOLVER),
            Node(caller_nid, NodeKind.FUNCTION, "useRoles", "useRoles",
                 file="app.ts", line_start=2, line_end=7, origin=Origin.RESOLVER),
        ])
        store.commit()
        stats = apply_scip_overlay(store, root)
        assert stats["edges_upserted"] == 1

        rows = store.conn.execute(
            "SELECT c.dong_bang_chung, c.giai_thich FROM canh c"
            " WHERE c.loai_canh = 'CALLS' AND c.loai_con = 'scip'"
        ).fetchall()
        assert len(rows) == 1
        assert int(rows[0][0]) == 6  # duy nhất dòng 6 (`return helper();`) có call site
        assert "scip-typescript 0.6.2" in str(rows[0][1])
        assert "ReadAccess" in str(rows[0][1])

        # Kiểm tra helper cho get_node(sections="scip") và graph_stats(sections="scip")
        node_info = inspect_scip_node(store, root, helper_nid)
        assert node_info["available"] is True
        assert node_info["origin"] == "scip"
        assert node_info["compiler"]["name"] == "scip-typescript"
        assert node_info["symbols"][0]["documentation"] == ["Helper doc"]
        assert any(occ["is_import"] and not occ["has_call_evidence"] for occ in node_info["occurrences"])
        assert any(occ["is_read_access"] and occ["has_call_evidence"] and occ["is_test"] for occ in node_info["occurrences"])

        scip_stats = inspect_scip_stats(store, root)
        assert scip_stats["available"] is True
        assert scip_stats["partial_index"] is False
        assert scip_stats["role_counts"]["Import"] == 1
        assert scip_stats["role_counts"]["WriteAccess"] == 1
        assert scip_stats["role_counts"]["ReadAccess"] == 3
        assert scip_stats["role_counts"]["ForwardDefinition"] == 1
    finally:
        conn.close()


def test_scip_partial_index_and_source_policy_on_stats(tmp_path: Path) -> None:
    """A07/C08: index SCIP chỉ phủ 1 phần dự án giữ cờ partial_index=True và tôn trọng SourcePolicy."""
    root, store = _make_store(tmp_path)
    try:
        # Tạo index.scip chỉ chứa src/a.py (1/2 tệp được phép)
        (root / "index.scip").write_bytes(_index_with_meta("scip-python", "0.4.0", [
            _document_ex("src/a.py", "python", [_occurrence(CALLER_SYMBOL, DEFINITION_ROLE, (0, 0, 10))], []),
            _document_ex("src/blocked.py", "python", [_occurrence(SECRET_SYMBOL, DEFINITION_ROLE, (0, 0, 10))], []),
        ]))
        policy = SourcePolicy(root, ["src/blocked.py"])
        st = inspect_scip_stats(store, root, source=policy)
        assert st["available"] is True
        assert st["partial_index"] is True
        assert st["documents_matched"] == 1
        assert st["project_files_total"] == 2
        assert st["coverage_ratio"] == 0.5
        assert st["warnings"]
        assert inspect_scip_node(store, root, node_id("src/blocked.py", "secret", NodeKind.FUNCTION), source=policy)["origin"] == "blocked"
    finally:
        store.conn.close()


def test_scip_stats_filters_scip_calls_edges_by_source_policy(tmp_path: Path) -> None:
    """G010: inspect_scip_stats chỉ đếm scip_calls_edges khi cả nguồn và đích qua SourcePolicy (trừ EXTERNAL_FILE hợp lệ)."""
    from nexgraph_engine.core.ids import EXTERNAL_FILE
    from nexgraph_engine.core.schema.enums import Confidence, EdgeType
    from nexgraph_engine.storage.store.models import Edge

    root, store = _make_store(tmp_path)
    try:
        run_id = int(store.conn.execute("SELECT max(ma_lan) FROM lan_lap_chi_muc").fetchone()[0])
        store.add_file(run_id, FileRec(EXTERNAL_FILE, "external", 0, 0, "0" * 64))
        ext_id = f"{EXTERNAL_FILE}::ext#variable"
        caller_id = node_id("src/a.py", "caller", NodeKind.FUNCTION)
        helper_id = node_id("src/b.py", "helper", NodeKind.FUNCTION)
        secret_id = node_id("src/blocked.py", "secret", NodeKind.FUNCTION)
        store.add_nodes([Node(ext_id, NodeKind.VARIABLE, "ext", "ext", file=EXTERNAL_FILE)])
        store.insert_edges([
            Edge(caller_id, helper_id, EdgeType.CALLS, subtype="scip", confidence=Confidence.EXTRACTED,
                 confidence_score=1.0, origin=Origin.AST, line=5),
            Edge(secret_id, helper_id, EdgeType.CALLS, subtype="scip", confidence=Confidence.EXTRACTED,
                 confidence_score=1.0, origin=Origin.AST, line=2),
            Edge(caller_id, secret_id, EdgeType.CALLS, subtype="scip", confidence=Confidence.EXTRACTED,
                 confidence_score=1.0, origin=Origin.AST, line=5),
            Edge(caller_id, ext_id, EdgeType.CALLS, subtype="scip", confidence=Confidence.EXTRACTED,
                 confidence_score=1.0, origin=Origin.AST, line=6),
            Edge(secret_id, ext_id, EdgeType.CALLS, subtype="scip", confidence=Confidence.EXTRACTED,
                 confidence_score=1.0, origin=Origin.AST, line=2),
        ])
        store.commit()

        unfiltered = inspect_scip_stats(store, root)
        assert unfiltered["scip_calls_edges"] == 5

        policy = SourcePolicy(root, ["src/blocked.py"])
        filtered = inspect_scip_stats(store, root, source=policy)
        assert filtered["scip_calls_edges"] == 2
    finally:
        store.conn.close()
