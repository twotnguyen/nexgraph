"""G001/Bước 03 — đo mất call site thứ hai của B→C: extraction → lưu DB → đọc flow.

Fixture `g001_golden`: `demo.py::B` gọi `C()` hai lần (dòng 9, 10); `other.py` có hàm `C` trùng tên,
`call_through_param(C)` gọi tham số (đích động) và `use_dynamic` gán `handler = C`.

Kết quả đo (khoá hành vi hiện tại; G003/G006 sẽ sửa):
- AST `extract_call_sites` thấy đủ 4 CallSite (cả dòng 10), nhưng vendor `extract()` chỉ trả 3 cạnh
  `calls`: lần gọi thứ hai mất ngay trong `walk_calls` — `seen_call_pairs` khử theo (caller, target),
  Python không bật `preserve_call_sites` (`graphify/extractors/engine.py`).
- Cả hai pipeline (legacy/Indexer và graphify) lưu chỉ 1 cạnh B→C (dòng 9); flow chỉ có 1 bước C
  (`line=9`, `repeat_count=1`).
- B→C trỏ đúng `demo.py::C`, không phải `other.py::C`; `call_through_param` không có cạnh CALLS
  tới `other.py::C`.
- Store dựng tay có 2 cạnh cùng cặp (dòng 5, 12): `repeat_count=2`, `line=5`; dòng 12, `call_order=2`
  và `control_label` của lần gọi thứ hai không xuất hiện trong payload (`buoc_luong` UNIQUE(ma_luong,
  ma_nut) + `trace` BFS `visited` theo nút).
"""
from __future__ import annotations

import json
import shutil
from pathlib import Path

from graphify.extract import extract as vendor_extract

from nexgraph_engine.analysis.flows.build import load_adjacency, rebuild_flows, trace
from nexgraph_engine.analysis.flows.query import flow_json, trace_from_json
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.index.call_order import extract_call_sites
from nexgraph_engine.indexing.index.generic import _cache_root as extract_cache_root
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node

FIXTURES = Path(__file__).parents[1] / "fixtures"
GOLDEN = FIXTURES / "g001_golden"

_CALLS_SQL = """
SELECT ns.id_nut AS src,
       t.duong_dan_tuong_doi AS src_file,
       nd.id_nut AS dst,
       t2.duong_dan_tuong_doi AS dst_file,
       c.dong_bang_chung AS line,
       c.cot_bang_chung AS col,
       c.thu_tu_goi AS call_order,
       c.nhan_dieu_khien AS control_label,
       c.loai_con AS subtype,
       c.muc_tin_cay AS confidence,
       c.nguon_goc AS origin
FROM canh c
JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon
LEFT JOIN tep t ON t.ma_tep = ns.ma_tep
JOIN nut nd ON nd.ma_nut = c.ma_nut_dich
LEFT JOIN tep t2 ON t2.ma_tep = nd.ma_tep
WHERE c.loai_canh = 'CALLS'
ORDER BY t.duong_dan_tuong_doi, ns.id_nut, c.dong_bang_chung, c.ma_canh
"""


def _copy(tmp_path: Path, name: str) -> Path:
    root = tmp_path / name
    shutil.copytree(GOLDEN, root)
    return root


def _calls(conn) -> list:
    return conn.execute(_CALLS_SQL).fetchall()


def _flow_steps(store: GraphStore, entry_id: str) -> list[dict]:
    """Bước của luồng lưu (`flow_json`) và luồng dựng trực tiếp (`trace_from_json`) — cả hai phải khớp."""
    row = store.conn.execute(
        "SELECT l.ma_luong FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao WHERE n.id_nut = ?",
        (entry_id,),
    ).fetchone()
    assert row is not None, f"không có luồng lưu cho {entry_id}"
    saved = flow_json(store, row[0])
    direct = trace_from_json(store, entry_id, include_http=False)
    assert saved["steps"] == direct["steps"]
    return saved["steps"]


def test_ast_has_two_b_to_c_sites_but_vendor_extract_keeps_one():
    """AST thấy 4 CallSite (B→C dòng 9, 10); vendor extract() chỉ trả 3 cạnh `calls` — mất dòng 10."""
    demo, other = GOLDEN / "demo.py", GOLDEN / "other.py"
    sites = extract_call_sites("python", demo.read_bytes(), rel_path="demo.py")
    assert sites is not None
    assert [(s.line, s.col, s.callee_name) for s in sites] == [
        (5, 11, "B"), (9, 12, "C"), (10, 13, "C"), (15, 11, "D"),
    ]

    # Dùng chung cache root với `extract_generic` để không đổi stat-index của vendor giữa hai lần trích trong một tiến trình.
    result = vendor_extract([demo, other], cache_root=extract_cache_root(), root=GOLDEN, parallel=False)
    calls = [(e["source"], e["target"], e["source_location"]) for e in result["edges"] if e["relation"] == "calls"]
    assert calls == [
        ("demo_a", "demo_b", "L5"),
        ("demo_b", "demo_c", "L9"),
        ("demo_c", "demo_d", "L15"),
        ("other_use_dynamic", "other_call_through_param", "L15"),
    ]
    # Điểm mất đầu tiên: `walk_calls` chỉ thêm cạnh khi `preserve_call_sites or pair not in seen_call_pairs`;
    # Python đi mặc định `preserve_call_sites=False` nên cặp (B, C) thứ hai (dòng 10) bị bỏ, không vào cả raw_calls.
    assert ("demo_b", "demo_c", "L10") not in calls


def test_legacy_indexer_saves_one_b_to_c_edge_and_flow_keeps_first_line(api, tmp_path, monkeypatch):
    monkeypatch.delenv("NEXGRAPH_PIPELINE", raising=False)
    root = _copy(tmp_path, "g001 legacy app")
    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=180)
    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == "legacy" and job["result"]["fallback_reason"] is None, job["result"]

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    store = GraphStore(conn)
    try:
        calls = _calls(conn)
        assert [(r["src"], r["dst"], r["line"]) for r in calls] == [
            ("demo.py::A#function", "demo.py::B#function", 5),
            ("demo.py::B#function", "demo.py::C#function", 9),
            ("demo.py::C#function", "demo.py::D#function", 15),
            ("other.py::use_dynamic#function", "other.py::call_through_param#function", 15),
        ]
        # Ghi nhận mất mát đã biết (G001): chỉ còn cạnh B→C dòng 9; dòng 10 không có cạnh lẫn ref.
        bc = [r for r in calls if r["src"] == "demo.py::B#function"]
        assert len(bc) == 1
        assert (bc[0]["dst"], bc[0]["dst_file"], bc[0]["line"], bc[0]["col"], bc[0]["call_order"]) == (
            "demo.py::C#function", "demo.py", 9, None, 0,
        )
        # Đích động qua tham số không bị chọn theo trùng tên: call_through_param không có cạnh CALLS đi ra.
        assert [r["dst"] for r in calls if r["src"] == "other.py::call_through_param#function"] == []
        assert all(r["dst"] != "other.py::C#function" for r in calls)

        steps = _flow_steps(store, "demo.py::A#function")
        assert [(s["node"]["id"], s["display_label"], s["line"], s["repeat_count"], s["call_order"])
                for s in steps] == [
            ("demo.py::A#function", "A", None, 1, None),
            ("demo.py::B#function", "B", 5, 1, 0),
            ("demo.py::C#function", "C", 9, 1, 0),
            ("demo.py::D#function", "D", 15, 1, 0),
        ]
        assert all(s["line"] != 10 for s in steps)
        # Luồng của use_dynamic chỉ tới call_through_param, không có bước C của other.py.
        assert [(s["node"]["id"], s["line"]) for s in _flow_steps(store, "other.py::use_dynamic#function")] == [
            ("other.py::use_dynamic#function", None),
            ("other.py::call_through_param#function", 15),
        ]
    finally:
        conn.close()


def test_graphify_import_saves_one_b_to_c_edge_and_flow_keeps_first_line(api, tmp_path, monkeypatch):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    root = _copy(tmp_path, "g001 graphify app")
    pid = api.open(root)["project_id"]
    job = api.index(pid, timeout=180)
    assert job["state"] == "done", job
    assert job["result"]["pipeline"] == "graphify" and job["result"]["fallback_reason"] is None, job["result"]

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    store = GraphStore(conn)
    try:
        calls = _calls(conn)
        assert [(r["src"], r["dst"], r["line"], r["subtype"], r["confidence"]) for r in calls] == [
            ("demo_a#function", "demo_b#function", 5, "graphify.calls", "EXTRACTED"),
            ("demo_b#function", "demo_c#function", 9, "graphify.calls", "EXTRACTED"),
            ("demo_c#function", "demo_d#function", 15, "graphify.calls", "EXTRACTED"),
            ("other_use_dynamic#function", "other_c#function", 14, "graphify.indirect_call", "INFERRED"),
            ("other_use_dynamic#function", "other_call_through_param#function", 15, "graphify.calls", "EXTRACTED"),
        ]
        # Ghi nhận mất mát đã biết (G001): graphify cũng chỉ còn 1 cạnh B→C dòng 9, trỏ đúng demo.py::C.
        assert [(r["dst"], r["dst_file"], r["line"], r["call_order"])
                for r in calls if r["src"] == "demo_b#function"] == [("demo_c#function", "demo.py", 9, None)]
        # Ứng viên SAI đã biết: `handler = C` (assignment) → vendor `indirect_call` → importer ánh xạ CALLS
        # (mapping.py:31), dù use_dynamic chỉ truyền `handler` vào call_through_param; G003/G006 xử lý.
        indirect = [r for r in calls if r["subtype"] == "graphify.indirect_call"]
        assert [(r["src"], r["dst"], r["line"], r["confidence"]) for r in indirect] == [
            ("other_use_dynamic#function", "other_c#function", 14, "INFERRED"),
        ]
        # Đích động qua tham số không bị chọn theo trùng tên: call_through_param không có cạnh CALLS đi ra.
        assert [r["dst"] for r in calls if r["src"] == "other_call_through_param#function"] == []

        steps = _flow_steps(store, "demo_a#function")
        assert [(s["node"]["id"], s["display_label"], s["line"], s["repeat_count"]) for s in steps] == [
            ("demo_a#function", "A()", None, 1),
            ("demo_b#function", "B()", 5, 1),
            ("demo_c#function", "C()", 9, 1),
            ("demo_d#function", "D()", 15, 1),
        ]
        assert all(s["line"] != 10 for s in steps)
        # Ghi nhận: đường graphify không chạy apply_call_order_to_store nên call_order=None (legacy=0).
        assert {s["call_order"] for s in steps} == {None}
        # Hiện trạng sai đã biết: bước C() dòng 14 (INFERRED) của use_dynamic đứng trước call_through_param().
        assert [(s["node"]["id"], s["line"], s["confidence"])
                for s in _flow_steps(store, "other_use_dynamic#function")] == [
            ("other_use_dynamic#function", None, None),
            ("other_c#function", 14, "INFERRED"),
            ("other_call_through_param#function", 15, "EXTRACTED"),
        ]
    finally:
        conn.close()


def test_two_edges_same_pair_keep_repeat_count_but_payload_drops_second_line(tmp_path):
    """Ca tương đương `test_flow_order_payload.py`: 2 cạnh entry→step_b (dòng 5, 12) → 1 bước, repeat_count=2.

    G001: payload chỉ giữ dòng đầu (5), call_order/control_label của cạnh đầu; dòng 12, call_order=2 và
    control_label="maybe" của cạnh thứ hai không có trong bất kỳ trường nào của flow payload.
    """
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    try:
        store.init_project("flow_ord", False)
        run_id = store.begin_run(files_total=1)
        store.add_file(run_id, FileRec("svc.py", "python", 200, 1, "a" * 64))
        entry = node_id("svc.py", "main", NodeKind.FUNCTION)
        step_a = node_id("svc.py", "fetch_data", NodeKind.FUNCTION)
        step_b = node_id("svc.py", "retry_save", NodeKind.FUNCTION)
        store.add_nodes([
            Node(file_node_id("svc.py"), NodeKind.FILE, "svc.py", "svc.py", file="svc.py"),
            Node(entry, NodeKind.FUNCTION, "main", "main", file="svc.py", line_start=1, line_end=20),
            Node(step_a, NodeKind.FUNCTION, "fetch_data", "fetch_data", file="svc.py", line_start=21, line_end=25),
            Node(step_b, NodeKind.FUNCTION, "retry_save", "retry_save", file="svc.py", line_start=26, line_end=30),
        ])
        store.insert_edges([
            Edge(entry, step_b, EdgeType.CALLS, line=5, call_order=0, control_label="await_loop"),
            Edge(entry, step_a, EdgeType.CALLS, line=8, call_order=1, control_label="await"),
            Edge(entry, step_b, EdgeType.CALLS, line=12, call_order=2, control_label="maybe"),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=1, files_total=1)
        store.commit()
        assert rebuild_flows(store, tmp_path) == 1
        flow_id = conn.execute("SELECT ma_luong FROM luong LIMIT 1").fetchone()[0]

        # Danh sách kề vẫn có đủ 2 cạnh dòng 5 và 12; `trace` bỏ cạnh sau vì `visited` theo nút đích.
        adj = load_adjacency(conn)
        assert adj[store.pk_of(entry)] == [
            (store.pk_of(step_b), 5), (store.pk_of(step_a), 8), (store.pk_of(step_b), 12),
        ]
        raw_steps, cut = trace(adj, store.pk_of(entry))
        assert cut is False and [s.line for s in raw_steps] == [None, 5, 8]
        # UNIQUE(ma_luong, ma_nut): bảng buoc_luong chỉ có 1 hàng cho step_b, mang dòng 5.
        assert [tuple(r) for r in conn.execute(
            "SELECT thu_tu, dong_bang_chung FROM buoc_luong WHERE ma_nut = ? ORDER BY thu_tu",
            (store.pk_of(step_b),),
        )] == [(1, 5)]

        for payload in (flow_json(store, flow_id), trace_from_json(store, entry, include_http=False)):
            step_b_payload = next(s for s in payload["steps"] if s["node"]["id"] == step_b)
            assert (step_b_payload["line"], step_b_payload["repeat_count"], step_b_payload["call_order"],
                    step_b_payload["control_label"]) == (5, 2, 0, "await_loop")
            # Không trường nào của payload chứa dòng 12, call_order=2 hay control_label="maybe".
            blob = json.dumps(payload, ensure_ascii=False)
            assert "12" not in blob and "maybe" not in blob
            assert all(s["line"] != 12 and s["call_order"] != 2 for s in payload["steps"])
    finally:
        conn.close()
