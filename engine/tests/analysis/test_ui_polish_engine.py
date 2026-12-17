"""Khoá các sửa lỗi engine cho bằng chứng Kiến trúc, nhãn Luồng, Báo cáo, Tham quan và trang Sơ đồ."""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

from nexgraph_engine.analysis.export.run import write_pipeline_callflow_html, write_pipeline_graph_html
from nexgraph_engine.analysis.flows.build import rebuild_flows
from nexgraph_engine.analysis.flows.query import flow_json, trace_from_json
from nexgraph_engine.analysis.query.contracts import evidence_json
from nexgraph_engine.analysis.report.build import report_json
from nexgraph_engine.analysis.report.i18n import community_label, translate_questions
from nexgraph_engine.analysis.tour.build import _community_label as tour_community_label
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _make_store(tmp_path: Path) -> tuple[GraphStore, int]:
    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("demo", False)
    run_id = store.begin_run()
    return store, run_id


def _rec(rel_path: str, language: str, sha: str) -> FileRec:
    return FileRec(
        rel_path=rel_path, language=language, size=100, mtime=1,
        sha256=hashlib.sha256(sha.encode()).hexdigest(),
    )


def test_evidence_json_returns_readable_labels_and_dedups_file_import_pair(tmp_path: Path):
    store, run_id = _make_store(tmp_path)
    try:
        with store.atomic():
            store.add_file(run_id, _rec("src/apps/access.controller.ts", "typescript", "h1"))
            store.add_file(run_id, _rec("src/common/parse-id.pipe.ts", "typescript", "h2"))
            store.add_nodes([
                Node(
                    id="src_apps_access_controller#file", kind=NodeKind.FILE, label="access.controller.ts",
                    qualified_name="src/apps/access.controller.ts", language="typescript",
                    file="src/apps/access.controller.ts", line_start=1, line_end=10,
                ),
                Node(
                    id="src_common_parse_id_pipe#file", kind=NodeKind.FILE, label="parse-id.pipe.ts",
                    qualified_name="src/common/parse-id.pipe.ts", language="typescript",
                    file="src/common/parse-id.pipe.ts", line_start=1, line_end=10,
                ),
                Node(
                    id="src_common_parse_id_pipe_parseidpipe#class", kind=NodeKind.CLASS, label="ParseIdPipe",
                    qualified_name="src/common/parse-id.pipe.ts::ParseIdPipe", language="typescript",
                    file="src/common/parse-id.pipe.ts", line_start=3, line_end=9,
                ),
            ])
            # Cùng file:dòng 3 có cả cạnh IMPORTS tới symbol lẫn tới tệp -> chỉ giữ cạnh symbol.
            store.add_edges([
                Edge(
                    source="src_apps_access_controller#file", target="src_common_parse_id_pipe_parseidpipe#class",
                    type=EdgeType.IMPORTS, line=3, confidence=Confidence.EXTRACTED, origin=Origin.AST,
                ),
                Edge(
                    source="src_apps_access_controller#file", target="src_common_parse_id_pipe#file",
                    type=EdgeType.IMPORTS, line=3, confidence=Confidence.EXTRACTED, origin=Origin.AST,
                ),
            ])
        items = evidence_json(store.conn, "dir:src/apps", "dir:src/common", 50)
        assert len(items) == 2
        assert items[0]["source_label"] == "access.controller.ts"
        assert items[0]["target_label"] == "ParseIdPipe"
        assert items[0]["target_file"] == "src/common/parse-id.pipe.ts"
        assert items[1]["target_label"] == "parse-id.pipe.ts"
    finally:
        store.conn.close()


def test_flows_expose_readable_caller_and_class_qualified_display_labels(tmp_path: Path):
    store, run_id = _make_store(tmp_path)
    try:
        (tmp_path / "auth.controller.ts").write_text("class AuthController {\n  @Post('sign-in')\n  signIn() {}\n}\n", encoding="utf-8")
        (tmp_path / "auth.service.ts").write_text("class AuthService {\n  signIn() {}\n}\n", encoding="utf-8")
        with store.atomic():
            store.add_file(run_id, _rec("auth.controller.ts", "typescript", "h1"))
            store.add_file(run_id, _rec("auth.service.ts", "typescript", "h2"))
            store.add_nodes([
                Node(
                    id="ctrl_cls#class", kind=NodeKind.CLASS, label="AuthController",
                    qualified_name="auth.controller.ts::AuthController", language="typescript",
                    file="auth.controller.ts", line_start=1, line_end=4,
                ),
                Node(
                    id="src_apps_auth_controller_signin#method", kind=NodeKind.METHOD, label=".signIn()",
                    qualified_name="auth.controller.ts::.signIn()", language="typescript",
                    file="auth.controller.ts", line_start=3, line_end=3,
                ),
                Node(
                    id="svc_cls#class", kind=NodeKind.CLASS, label="AuthService",
                    qualified_name="auth.service.ts::AuthService", language="typescript",
                    file="auth.service.ts", line_start=1, line_end=3,
                ),
                Node(
                    id="src_apps_auth_service_signin#method", kind=NodeKind.METHOD, label=".signIn()",
                    qualified_name="auth.service.ts::.signIn()", language="typescript",
                    file="auth.service.ts", line_start=2, line_end=2,
                ),
            ])
            store.add_edges([
                Edge(source="ctrl_cls#class", target="src_apps_auth_controller_signin#method",
                     type=EdgeType.CONTAINS, line=3),
                Edge(source="svc_cls#class", target="src_apps_auth_service_signin#method",
                     type=EdgeType.CONTAINS, line=2),
                Edge(source="src_apps_auth_controller_signin#method",
                     target="src_apps_auth_service_signin#method",
                     type=EdgeType.CALLS, line=3),
            ])
        rebuild_flows(store, tmp_path)
        traced = trace_from_json(store, "src_apps_auth_controller_signin#method")
        assert traced["steps"][0]["display_label"] == "AuthController.signIn()"
        assert traced["steps"][1]["display_label"] == "AuthService.signIn()"
        assert traced["steps"][1]["caller_label"] == "AuthController.signIn()"
        flow_id = store.conn.execute("SELECT ma_luong FROM luong LIMIT 1").fetchone()
        if flow_id:
            detail = flow_json(store, flow_id[0])
            assert detail["steps"][1]["caller_label"] == "AuthController.signIn()"
            assert detail["steps"][1]["display_label"] == "AuthService.signIn()"
    finally:
        store.conn.close()


def test_report_gaps_exclude_external_file_and_polish_questions(tmp_path: Path):
    store, run_id = _make_store(tmp_path)
    try:
        (tmp_path / "a.ts").write_text("export function used() { return 1 }\n", encoding="utf-8")
        with store.atomic():
            store.add_file(run_id, _rec("a.ts", "typescript", "h1"))
            store.add_file(run_id, _rec(EXTERNAL_FILE, "external", "ext"))
            store.add_nodes([
                Node(
                    id="a_used#function", kind=NodeKind.FUNCTION, label="used()",
                    qualified_name="a.ts::used()", language="typescript", file="a.ts", line_start=1, line_end=1,
                ),
                Node(
                    id="ext_injectable#concept", kind=NodeKind.CONCEPT, label="@Injectable",
                    qualified_name="@Injectable", language="external", file=EXTERNAL_FILE, line_start=1, line_end=1,
                ),
            ])
        rep = report_json(store, tmp_path, lang="vi")
        gap_files = [n["file"] for n in rep["gaps"]["isolated"]["nodes"]]
        assert EXTERNAL_FILE not in gap_files
        assert [n["label"] for n in rep["gaps"]["isolated"]["nodes"]] == ["used()"]
    finally:
        store.conn.close()

    assert community_label("Community 15", "vi") == "Cộng đồng 15"
    assert tour_community_label("Community 15", False) == "Cộng đồng 15"
    assert tour_community_label("Cụm quanh fakes.dart", False) == "Cụm quanh fakes.dart"

    long_bridge = ", ".join(f"`Cộng đồng {i}`" for i in range(1, 20))
    qs = translate_questions([
        {"question": f"Why does `Auth` connect `Cộng đồng 0` to {long_bridge}?",
         "why": "Cohesion score 0.053821800090456805 - nodes in this community are weakly interconnected."}
    ], "vi")
    assert "và 16 cộng đồng khác" in qs[0]["question"]
    assert "0.053821800090456805" not in qs[0]["why"]
    assert "Độ gắn kết 0.05" in qs[0]["why"]


def test_pipeline_html_pages_include_all_communities_and_vi_callflow(tmp_path: Path):
    store, run_id = _make_store(tmp_path)
    try:
        with store.atomic():
            store.add_file(run_id, _rec("a.py", "python", "h1"))
            store.add_file(run_id, _rec("b.py", "python", "h2"))
            store.conn.executemany(
                "INSERT INTO khoi_kien_truc (ma_khoi, ten, do_gan_ket) VALUES (?, ?, ?)",
                [(0, "Community 0", 0.5), (1, "Community 1", 0.6)],
            )
            store.add_nodes([
                Node(
                    id="a_fn#function", kind=NodeKind.FUNCTION, label="alpha()",
                    qualified_name="a.py::alpha()", language="python", file="a.py", line_start=1, line_end=2,
                ),
                Node(
                    id="b_fn#function", kind=NodeKind.FUNCTION, label="beta()",
                    qualified_name="b.py::beta()", language="python", file="b.py", line_start=1, line_end=2,
                ),
            ])
            store.conn.execute("UPDATE nut SET ma_khoi = 0 WHERE id_nut = 'a_fn#function'")
            store.conn.execute("UPDATE nut SET ma_khoi = 1 WHERE id_nut = 'b_fn#function'")
            store.add_edges([
                Edge(source="a_fn#function", target="b_fn#function", type=EdgeType.CALLS, line=2),
            ])

        out = tmp_path / ".nexgraph"
        out.mkdir()
        assert write_pipeline_graph_html(store, out, "demo-app", lang="vi") is True
        graph_html = (out / "graph.html").read_text(encoding="utf-8")
        legend_match = re.search(r"const LEGEND = (\[.*?\]);", graph_html)
        assert legend_match is not None
        legend = json.loads(legend_match.group(1))
        assert [item["label"] for item in legend] == ["Cộng đồng 0", "Cộng đồng 1"]

        callflow_path = write_pipeline_callflow_html(store, out, "demo-app", lang="vi")
        assert callflow_path is not None and callflow_path.is_file()
        callflow_html = callflow_path.read_text(encoding="utf-8")
        assert "Tổng quan kiến trúc" in callflow_html
        assert "Cộng đồng 0" in callflow_html
        assert "Graph Build" not in callflow_html
        assert "Serving API" not in callflow_html
        assert "graphify" not in re.sub(r"<script\b.*?</script>", "", callflow_html, flags=re.S | re.I).lower()

        # P2-06: nhãn cạnh Mermaid tối có nền pill #1e293b + chữ sáng #e5e7eb + viền mảnh và không phóng lố 1.4x lúc mở.
        assert '"edgeLabelBackground": "#1e293b"' in callflow_html
        assert "edgeLabelBackground: '#1e293b'" in callflow_html
        assert "html .mermaid svg .edgeLabel rect" in callflow_html
        assert "fill: #1e293b !important" in callflow_html
        assert "fill: #e5e7eb !important" in callflow_html
        assert "stroke: none !important" in callflow_html
        assert "container.dataset.nxFitV2 = '1'" in callflow_html
        assert "clamp(Math.min(1, scaleX, scaleY), 0.15, 1)" in callflow_html
        assert "clamp((viewport.clientWidth - 48) / rawWidth, 0.25, 1.4)" not in callflow_html
    finally:
        store.conn.close()
