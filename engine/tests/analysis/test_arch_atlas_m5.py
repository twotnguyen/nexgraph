"""Tests for G045 (B12) Architecture Atlas 2D (`analysis/arch/atlas.py`)."""
from __future__ import annotations

import ast
from pathlib import Path

import pytest

from nexgraph_engine.analysis.arch.atlas import benchmark_atlas_build, build_atlas
from nexgraph_engine.analysis.arch.builder import UnknownBlock
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import file_node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _build_multi_community_store(tmp_path: Path) -> tuple[GraphStore, Path, dict[str, int]]:
    root = tmp_path / "atlas_proj"
    root.mkdir()
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    (root / "secret").mkdir()
    (root / "secret" / "keys.py").write_text("def load_key():\n    return 'x'\n", encoding="utf-8")

    files = {
        "auth/login.py": "from shared import audit\n\ndef login():\n    return audit.record()\n",
        "auth/session.py": "from auth import login\n\ndef start():\n    return login.login()\n",
        "billing/pay.py": "from shared import audit\n\ndef charge():\n    return audit.record()\n",
        "billing/invoice.py": "from billing import pay\n\ndef issue():\n    return pay.charge()\n",
        "shared/audit.py": "def record():\n    return 1\n\ndef export_audit():\n    return 2\n",
        "ops/health.py": "def ping():\n    return 'ok'\n",
    }
    for rel, text in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")

    conn = open_graph_db(tmp_path / "atlas.db")
    store = GraphStore(conn)
    store.init_project("atlas_proj", False)
    run_id = store.begin_run(files_total=len(files) + 1)

    c_auth = store.add_community("Auth Cluster", 0.9, [])
    c_bill = store.add_community("Billing Cluster", 0.85, [])
    c_ops = store.add_community("Ops Cluster", 0.8, [])
    c_secret = store.add_community("Secret Cluster", 0.95, [])

    nodes: list[Node] = []
    for idx, rel in enumerate([*files.keys(), "secret/keys.py"]):
        store.add_file(run_id, FileRec(rel, "python", 80, 1, f"{idx:064x}"))
        nodes.append(Node(file_node_id(rel), NodeKind.FILE, Path(rel).name, rel, file=rel))

    # Add symbols: shared/audit.py belongs to BOTH Auth (record) and Billing (export_audit)
    nodes.extend([
        Node("auth/login.py::login#function", NodeKind.FUNCTION, "login", "auth.login.login",
             file="auth/login.py", line_start=3, line_end=4),
        Node("auth/session.py::start#function", NodeKind.FUNCTION, "start", "auth.session.start",
             file="auth/session.py", line_start=3, line_end=4),
        Node("billing/pay.py::charge#function", NodeKind.FUNCTION, "charge", "billing.pay.charge",
             file="billing/pay.py", line_start=3, line_end=4),
        Node("billing/invoice.py::issue#function", NodeKind.FUNCTION, "issue", "billing.invoice.issue",
             file="billing/invoice.py", line_start=3, line_end=4),
        Node("shared/audit.py::record#function", NodeKind.FUNCTION, "record", "shared.audit.record",
             file="shared/audit.py", line_start=1, line_end=2),
        Node("shared/audit.py::export_audit#function", NodeKind.FUNCTION, "export_audit", "shared.audit.export_audit",
             file="shared/audit.py", line_start=4, line_end=5),
        Node("ops/health.py::ping#function", NodeKind.FUNCTION, "ping", "ops.health.ping",
             file="ops/health.py", line_start=1, line_end=2),
        Node("secret/keys.py::load_key#function", NodeKind.FUNCTION, "load_key", "secret.keys.load_key",
             file="secret/keys.py", line_start=1, line_end=2),
    ])
    store.add_nodes(nodes)

    for rel, cid in (
        ("auth/login.py", c_auth),
        ("auth/session.py", c_auth),
        ("shared/audit.py", c_auth),
        ("billing/pay.py", c_bill),
        ("billing/invoice.py", c_bill),
        ("ops/health.py", c_ops),
        ("secret/keys.py", c_secret),
    ):
        conn.execute(
            "UPDATE nut SET ma_khoi = ? WHERE ma_tep = (SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi = ?)",
            (cid, rel),
        )
    conn.execute(
        "UPDATE nut SET ma_khoi = ? WHERE id_nut = ?",
        (c_bill, "shared/audit.py::export_audit#function"),
    )

    store.insert_edges([
        # Extracted grounded edges
        Edge(file_node_id("auth/login.py"), file_node_id("shared/audit.py"), EdgeType.IMPORTS,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1, col=0),
        Edge("auth/login.py::login#function", "shared/audit.py::record#function", EdgeType.CALLS,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=4, col=11),
        Edge(file_node_id("billing/pay.py"), file_node_id("shared/audit.py"), EdgeType.IMPORTS,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1, col=0),
        # Ungrounded / LLM-only import edge (no valid AST/resolver evidence)
        Edge(file_node_id("auth/session.py"), file_node_id("auth/login.py"), EdgeType.IMPORTS,
             confidence=Confidence.INFERRED, origin=Origin.LLM, line=1, col=0),
        # Ambiguous edge
        Edge(file_node_id("billing/invoice.py"), file_node_id("billing/pay.py"), EdgeType.IMPORTS,
             confidence=Confidence.AMBIGUOUS, origin=Origin.RESOLVER, line=1, col=0),
        # Edge to secret file (must be excluded by SourcePolicy)
        Edge("auth/login.py::login#function", "secret/keys.py::load_key#function", EdgeType.CALLS,
             confidence=Confidence.EXTRACTED, origin=Origin.AST, line=4, col=4),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=len(files) + 1, files_total=len(files) + 1)
    store.commit()
    return store, root, {"auth": c_auth, "bill": c_bill, "ops": c_ops, "secret": c_secret}


def test_atlas_preserves_membership(tmp_path: Path) -> None:
    """[G045 B12] Nút S thuộc 2 cụm giữ nguyên ID & thành viên qua bộ lọc, cảnh và chế độ 2D/list."""
    store, root, comms = _build_multi_community_store(tmp_path)
    try:
        policy = SourcePolicy(root, [])
        selected_s = "file:shared/audit.py"

        base = build_atlas(
            store.conn,
            source=policy,
            selected_id=selected_s,
            scene_id="2",
            mode="2d",
            webgl_available=True,
        )
        assert base["view"] == "atlas"
        assert base["mode"] == "2d"
        assert base["active_scene_id"] == "scene-2-clusters"

        s_node = next(n for n in base["nodes"] if n["id"] == selected_s)
        assert s_node["visible"] is True
        assert set(s_node["community_ids"]) == {f"com:{comms['auth']}", f"com:{comms['bill']}"}
        assert base["selected_hidden_reason"] is None
        assert base["selection"]["hidden_by_filter"] is False

        # Bộ lọc cụm khác (ops) làm S tạm ẩn: giữ nguyên selected_id = S, không thay bằng nút gần nhất
        hidden = build_atlas(
            store.conn,
            source=policy,
            selected_id=selected_s,
            scene_id="2",
            community_filter=f"com:{comms['ops']}",
            mode="2d",
            webgl_available=True,
        )
        s_hidden = next(n for n in hidden["nodes"] if n["id"] == selected_s)
        assert s_hidden["visible"] is False
        assert set(s_hidden["community_ids"]) == {f"com:{comms['auth']}", f"com:{comms['bill']}"}
        assert hidden["selection"]["selected_id"] == selected_s
        assert hidden["selection"]["hidden_by_filter"] is True
        assert hidden["selection"]["reset_available"] is True
        assert hidden["selected_hidden_reason"] is not None
        scene_2 = next(sc for sc in hidden["scenes"] if sc["scene_id"] == "scene-2-clusters")
        assert selected_s in scene_2["focus_node_ids"]
        assert scene_2["hidden_reason"] is not None
        assert scene_2["reset_available"] is True

        # Phục hồi bộ lọc đưa đúng S trở lại
        restored = build_atlas(
            store.conn,
            source=policy,
            selected_id=selected_s,
            scene_id="2",
            community_filter=None,
            mode="2d",
        )
        s_restored = next(n for n in restored["nodes"] if n["id"] == selected_s)
        assert s_restored["visible"] is True
        assert restored["selected_hidden_reason"] is None

        # Chế độ không WebGL / list / reduced_motion giữ cùng tập ID và edge_set_hash
        list_view = build_atlas(
            store.conn,
            source=policy,
            selected_id=selected_s,
            scene_id="2",
            webgl_available=False,
            reduced_motion=True,
        )
        assert list_view["mode"] == "list"
        assert list_view["webgl_available"] is False
        assert list_view["reduced_motion"] is True
        assert [n["id"] for n in list_view["nodes"]] == [n["id"] for n in restored["nodes"]]
        assert list_view["edge_set_hash"] == restored["edge_set_hash"]
        assert [sc["focus_node_ids"] for sc in list_view["scenes"]] == [
            sc["focus_node_ids"] for sc in restored["scenes"]
        ]
    finally:
        store.conn.close()


def test_atlas_edge_evidence_markers_archify_1421(tmp_path: Path) -> None:
    """[G045 Bước 01] Marker bằng chứng cạnh phân biệt cạnh có anchor AST/resolver vs cạnh thiếu bằng chứng."""
    store, root, _ = _build_multi_community_store(tmp_path)
    try:
        policy = SourcePolicy(root, [])
        payload = build_atlas(store.conn, source=policy)
        edges_by_key = {(e["source"], e["target"], e["relation"]): e for e in payload["edges"]}

        grounded = edges_by_key[("file:auth/login.py", "file:shared/audit.py", "IMPORTS")]
        assert grounded["has_evidence"] is True
        assert grounded["evidence_marker"] == "grounded"
        assert grounded["evidence_file"] == "auth/login.py"
        assert grounded["evidence_line"] == 1
        assert grounded["evidence_count"] >= 1

        llm_ungrounded = edges_by_key[("file:auth/session.py", "file:auth/login.py", "IMPORTS")]
        assert llm_ungrounded["has_evidence"] is False
        assert llm_ungrounded["evidence_marker"] == "missing"
        assert llm_ungrounded["evidence_file"] is None
        assert llm_ungrounded["evidence_line"] is None

        ambiguous_ungrounded = edges_by_key[("file:billing/invoice.py", "file:billing/pay.py", "IMPORTS")]
        assert ambiguous_ungrounded["has_evidence"] is False
        assert ambiguous_ungrounded["evidence_marker"] == "missing"

        assert payload["totals"]["evidence_edges"] >= 3
        assert payload["totals"]["missing_evidence_edges"] == 2

        only_grounded = build_atlas(store.conn, source=policy, evidence_only=True)
        assert all(e["has_evidence"] is True for e in only_grounded["edges"])
        assert len(only_grounded["edges"]) == payload["totals"]["evidence_edges"]
    finally:
        store.conn.close()


def test_atlas_layout_coords_detached_from_scenes(tmp_path: Path) -> None:
    """[G045 Bước 02] Tọa độ layout 2D tất định và tách biệt hoàn toàn khỏi dữ liệu cảnh."""
    store, root, _ = _build_multi_community_store(tmp_path)
    try:
        p1 = build_atlas(store.conn, selected_id="file:shared/audit.py")
        p2 = build_atlas(store.conn, selected_id="file:shared/audit.py")

        assert p1["layout"]["coords_detached_from_scenes"] is True
        assert p1["layout"]["positions"] == p2["layout"]["positions"]
        assert set(p1["layout"]["positions"]) == {n["id"] for n in p1["nodes"]}

        coord_keys = {"x", "y", "angle", "radius", "tier", "positions"}
        for sc in p1["scenes"]:
            assert not (coord_keys & set(sc.keys()))
            assert "scene_id" in sc and "focus_node_ids" in sc and "view_direction" in sc
            assert "filters" in sc and "stop_ids" in sc
    finally:
        store.conn.close()


def test_atlas_source_policy_strict_filtering(tmp_path: Path) -> None:
    """[G045 Bảo mật] SourcePolicy loại sạch nút/cạnh/cụm ẩn và chặn truy vấn trực tiếp vào nguồn bị loại."""
    store, root, comms = _build_multi_community_store(tmp_path)
    try:
        policy = SourcePolicy(root, ["ops/**"])
        payload = build_atlas(store.conn, source=policy)
        node_ids = {n["id"] for n in payload["nodes"]}
        assert not any("secret" in nid for nid in node_ids)
        assert not any("ops/" in nid for nid in node_ids)
        assert f"com:{comms['secret']}" not in payload["community_labels"]
        assert f"com:{comms['ops']}" not in payload["community_labels"]
        for edge in payload["edges"]:
            assert "secret" not in edge["source"] and "secret" not in edge["target"]
            assert "ops/" not in edge["source"] and "ops/" not in edge["target"]

        for blocked_ref in (
            "file:secret/keys.py",
            "dir:secret",
            "secret/keys.py::load_key#function",
            "file:ops/health.py",
        ):
            with pytest.raises(ApiError) as exc_info:
                build_atlas(store.conn, source=policy, selected_id=blocked_ref)
            assert exc_info.value.code == "protected_source"

        with pytest.raises(ApiError):
            build_atlas(store.conn, source=policy, parent="dir:secret")

        with pytest.raises(ApiError):
            build_atlas(store.conn, source=policy, community_filter=f"com:{comms['secret']}")
    finally:
        store.conn.close()


def test_atlas_benchmark_on_large_graph(tmp_path: Path) -> None:
    """[G045 Hiệu năng] Đo thực nghiệm thời gian dựng payload và đỉnh RAM trên đồ thị lớn (> 300 tệp)."""
    conn = open_graph_db(tmp_path / "large.db")
    store = GraphStore(conn)
    try:
        store.init_project("large_proj", False)
        run_id = store.begin_run(files_total=360)
        comms = [store.add_community(f"Mod {i}", 0.8, []) for i in range(6)]
        nodes: list[Node] = []
        for i in range(360):
            pkg = f"pkg_{i // 60}"
            rel = f"{pkg}/mod_{i}.py"
            store.add_file(run_id, FileRec(rel, "python", 60, 1, f"{i:064x}"))
            nodes.append(Node(file_node_id(rel), NodeKind.FILE, f"mod_{i}.py", rel, file=rel))
            nodes.append(Node(f"{rel}::fn_{i}#function", NodeKind.FUNCTION, f"fn_{i}", f"{pkg}.fn_{i}",
                              file=rel, line_start=1, line_end=3))
        store.add_nodes(nodes)
        for cid_idx, cid in enumerate(comms):
            pkg = f"pkg_{cid_idx}"
            conn.execute(
                "UPDATE nut SET ma_khoi = ? WHERE ma_tep IN"
                " (SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi LIKE ?)",
                (cid, f"{pkg}/%"),
            )
        edges = [
            Edge(file_node_id(f"pkg_{i // 60}/mod_{i}.py"),
                 file_node_id(f"pkg_{((i + 7) % 360) // 60}/mod_{(i + 7) % 360}.py"),
                 EdgeType.IMPORTS, confidence=Confidence.EXTRACTED, origin=Origin.AST, line=1, col=0)
            for i in range(360)
        ]
        store.insert_edges(edges)
        store.set_run_state(run_id, "hoan_tat", files_done=360, files_total=360)
        store.commit()

        bench = benchmark_atlas_build(store.conn, detail=200, mode="2d")
        assert bench["total_files"] == 360
        assert bench["node_count"] <= 200
        assert bench["edge_count"] > 0
        assert bench["evidence_edges_count"] == bench["edge_count"]
        assert bench["build_ms"] > 0.0
        assert bench["peak_memory_bytes"] > 0
    finally:
        conn.close()


def test_atlas_validation_and_no_forbidden_imports(tmp_path: Path) -> None:
    """Kiểm tra xác thực tham số và rào cấm import `analysis.query` / `analysis.export`."""
    atlas_path = Path(__file__).resolve().parents[2] / "src" / "nexgraph_engine" / "analysis" / "arch" / "atlas.py"
    tree = ast.parse(atlas_path.read_text(encoding="utf-8"))
    imported: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.extend(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.append(node.module)
    assert not any("analysis.query" in mod or "analysis.export" in mod for mod in imported)

    store, _, _ = _build_multi_community_store(tmp_path)
    try:
        atlas_2d = build_atlas(store.conn, mode="2d")
        atlas_3d = build_atlas(store.conn, mode="3d")
        assert atlas_3d["mode"] == "3d"
        assert [n["id"] for n in atlas_3d["nodes"]] == [n["id"] for n in atlas_2d["nodes"]]
        with pytest.raises(ValueError):
            build_atlas(store.conn, mode="vr")  # type: ignore[arg-type]
        with pytest.raises(ValueError):
            build_atlas(store.conn, locale="fr")
        with pytest.raises(ValueError):
            build_atlas(store.conn, detail=0)
        with pytest.raises(ValueError):
            build_atlas(store.conn, relation_filter=["INVALID_REL"])
        with pytest.raises(UnknownBlock):
            build_atlas(store.conn, parent="file:auth/login.py")
        with pytest.raises(UnknownBlock):
            build_atlas(store.conn, parent="dir:does_not_exist")
    finally:
        store.conn.close()
