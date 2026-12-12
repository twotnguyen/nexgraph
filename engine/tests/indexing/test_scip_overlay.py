"""W4.2: reader protobuf streaming cho `index.scip` + overlay SCIP + `precision_mode` qua job."""
from __future__ import annotations

import time
from pathlib import Path

import pytest

from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import NodeKind, Origin
from nexgraph_engine.indexing.scip.overlay import apply_scip_overlay
from nexgraph_engine.indexing.scip.proto_reader import MAX_DOCUMENT_BYTES, iter_documents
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
    root.mkdir()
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
