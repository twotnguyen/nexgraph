"""Kiểm thử Goal G035 (F09): Dead-code 5-pass có danh sách miễn trừ + AST clone clustering."""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.report.clones import compare_ast_snippets, detect_ast_clones
from nexgraph_engine.analysis.report.dead_code import detect_dead_code
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, FileRec, Node


def _write(root: Path, rel: str, content: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")


def test_f09_dead_code_exemptions_reflection_callback_and_clones(tmp_path: Path):
    """[G035 F09] Public callback qua reflection được miễn trừ rõ lý do; 2 hàm giống cấu trúc vào cùng cụm clone."""
    _write(
        tmp_path,
        "src/app.py",
        (
            "def main():\n"
            "    return invoke_by_name('on_payment_webhook')\n"
            "\n"
            "def invoke_by_name(name):\n"
            "    fn = globals()[name]\n"
            "    return fn({'ok': True})\n"
            "\n"
            "def on_payment_webhook(payload):\n"
            "    return payload.get('ok')\n"
            "\n"
            "def public_reflect_callback(ctx):\n"
            "    return getattr(ctx, 'user', None)\n"
            "\n"
            "def dispatch_reflect(mod):\n"
            "    return getattr(mod, 'public_reflect_callback')(None)\n"
            "\n"
            "def _unused_dead_helper(x):\n"
            "    total = 0\n"
            "    for i in range(x):\n"
            "        total += i\n"
            "    return total\n"
            "\n"
            "def calculate_discount_alpha(price, rate):\n"
            "    if price <= 0:\n"
            "        return 0\n"
            "    base = price * rate\n"
            "    bonus = base + 10\n"
            "    return bonus\n"
            "\n"
            "def calculate_discount_beta(amount, pct):\n"
            "    if amount <= 0:\n"
            "        return 0\n"
            "    net = amount * pct\n"
            "    total = net + 10\n"
            "    return total\n"
            "\n"
            "def calculate_discount_near(amount, pct):\n"
            "    if amount <= 0:\n"
            "        return 0\n"
            "    net = amount * pct\n"
            "    total = net + 25\n"
            "    return total\n"
        ),
    )
    _write(
        tmp_path,
        "src/routes.py",
        (
            "def health_endpoint():\n"
            "    return {'status': 'ok'}\n"
        ),
    )
    _write(
        tmp_path,
        "src/generated.g.dart",
        "// GENERATED CODE - DO NOT EDIT\nvoid buildModel() {}\n",
    )
    _write(
        tmp_path,
        "tests/test_app.py",
        "def test_smoke():\n    assert True\n",
    )
    (tmp_path / ".gitignore").write_text("secret/\n", encoding="utf-8")
    _write(
        tmp_path,
        "secret/keys.py",
        (
            "def secret_clone_a(price, rate):\n"
            "    if price <= 0:\n"
            "        return 0\n"
            "    base = price * rate\n"
            "    bonus = base + 10\n"
            "    return bonus\n"
        ),
    )

    conn = open_graph_db(tmp_path / "graph.db")
    try:
        store = GraphStore(conn)
        store.init_project("f09-test", False, project_id="00000000-0000-0000-0000-000000000039")
        files = [
            ("src/app.py", "python", False),
            ("src/routes.py", "python", False),
            ("src/generated.g.dart", "dart", False),
            ("tests/test_app.py", "python", True),
            ("secret/keys.py", "python", False),
        ]
        run_id = store.begin_run(files_total=len(files))
        for idx, (rel, lang, is_t) in enumerate(files):
            store.add_file(run_id, FileRec(rel, lang, 100, 10, f"{idx:02d}" * 32, is_test=is_t))

        fn_specs = [
            ("src/app.py", "main", 1, 2, False, "def main()", ""),
            ("src/app.py", "invoke_by_name", 4, 6, False, "def invoke_by_name(name)", ""),
            ("src/app.py", "on_payment_webhook", 8, 9, False, "def on_payment_webhook(payload)", ""),
            ("src/app.py", "public_reflect_callback", 11, 12, False, "public def public_reflect_callback(ctx)", ""),
            ("src/app.py", "dispatch_reflect", 14, 15, False, "def dispatch_reflect(mod)", ""),
            ("src/app.py", "_unused_dead_helper", 17, 21, False, "def _unused_dead_helper(x)", ""),
            ("src/app.py", "calculate_discount_alpha", 23, 28, False, "export def calculate_discount_alpha(price, rate)", ""),
            ("src/app.py", "calculate_discount_beta", 30, 35, False, "export def calculate_discount_beta(amount, pct)", ""),
            ("src/app.py", "calculate_discount_near", 37, 42, False, "export def calculate_discount_near(amount, pct)", ""),
            ("src/routes.py", "health_endpoint", 1, 2, False, "@app.get('/health') def health_endpoint()", ""),
            ("src/generated.g.dart", "buildModel", 2, 2, False, "void buildModel()", "@generated"),
            ("tests/test_app.py", "test_smoke", 1, 2, True, "def test_smoke()", ""),
            ("secret/keys.py", "secret_clone_a", 1, 6, False, "def secret_clone_a(price, rate)", ""),
        ]
        nodes = [
            Node(file_node_id(rel), NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel, is_test=is_t)
            for rel, _, is_t in files
        ]
        for rel, name, ls, le, is_t, sig, doc in fn_specs:
            nodes.append(
                Node(
                    node_id(rel, name, NodeKind.FUNCTION),
                    NodeKind.FUNCTION,
                    name,
                    f"{rel}::{name}",
                    file=rel,
                    line_start=ls,
                    line_end=le,
                    is_test=is_t,
                    signature=sig,
                    doc=doc,
                )
            )
        store.add_nodes(nodes)
        store.insert_edges([
            Edge(node_id("src/app.py", "main", NodeKind.FUNCTION), node_id("src/app.py", "invoke_by_name", NodeKind.FUNCTION), EdgeType.CALLS, line=2),
            Edge(node_id("src/app.py", "main", NodeKind.FUNCTION), node_id("src/app.py", "dispatch_reflect", NodeKind.FUNCTION), EdgeType.CALLS, line=2),
        ])
        store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
        store.commit()

        policy = SourcePolicy(tmp_path)
        res = detect_dead_code(conn, root=tmp_path, source=policy, include_exempted=True, include_clones=True)

        # Chỉ _unused_dead_helper nằm trong candidates; callback/reflection/route/generated/test được miễn trừ
        assert [c["label"] for c in res["candidates"]] == ["_unused_dead_helper"]
        assert [c["label"] for c in res["items"]] == ["_unused_dead_helper"]

        exempt_by_label = {e["label"]: e for e in res["exempted"]}
        assert "public_reflect_callback" in exempt_by_label
        assert exempt_by_label["public_reflect_callback"]["exempt_reason"] == "reflection"
        assert exempt_by_label["public_reflect_callback"]["exemption_reason"] == "reflection"
        assert exempt_by_label["on_payment_webhook"]["exempt_reason"] in {"reflection", "callback"}
        assert exempt_by_label["health_endpoint"]["exempt_reason"] == "framework_route"
        assert exempt_by_label["buildModel"]["exempt_reason"] == "generated"
        assert exempt_by_label["test_smoke"]["exempt_reason"] == "test"
        assert "secret_clone_a" not in exempt_by_label

        # Cụm clone AST: calculate_discount_alpha & calculate_discount_beta trùng hệt (exact=True, similarity=1.0),
        # tách biệt với calculate_discount_near (similarity < 1.0, exact=False); secret_clone_a bị SourcePolicy loại
        clusters = res["cloneClusters"]
        assert len(clusters) >= 1
        exact_clusters = [c for c in clusters if c["exact"] is True]
        assert len(exact_clusters) == 1
        exact_labels = {m["label"] for m in exact_clusters[0]["members"]}
        assert exact_labels == {"calculate_discount_alpha", "calculate_discount_beta"}
        assert exact_clusters[0]["similarity"] == 1.0
        assert exact_clusters[0]["normalized_hash"]
        assert all(m["ast_hash"] and m["snippet_preview"] for m in exact_clusters[0]["members"])
        assert all("secret/" not in (m["file"] or "") for c in clusters for m in c["members"])

        # Kiểm tra mode='summary' & include_exempted=False
        res_min = detect_dead_code(conn, root=tmp_path, source=policy, mode="summary", include_exempted=False, include_clones=False)
        assert res_min["mode"] == "summary"
        assert res_min["exempted"] == []
        assert res_min["cloneClusters"] == []
    finally:
        conn.close()


def test_f09_clones_distinguishes_exact_vs_similar_and_compare_pair(tmp_path: Path):
    """[G035 F09] Tách biệt cụm trùng hệt (Type-1/alpha-rename) với tương tự (Type-2/3) và so 2 đoạn mã."""
    code_exact_1 = (
        "def sum_positive(items):\n"
        "    acc = 0\n"
        "    for it in items:\n"
        "        if it > 0:\n"
        "            acc += it\n"
        "    return acc\n"
    )
    code_exact_2 = (
        "def total_valid(values):\n"
        "    res = 0\n"
        "    for v in values:\n"
        "        if v > 0:\n"
        "            res += v\n"
        "    return res\n"
    )
    code_similar = (
        "def total_above_ten(values):\n"
        "    res = 0\n"
        "    for v in values:\n"
        "        if v > 10:\n"
        "            res += v\n"
        "    return res\n"
    )

    cmp_exact = compare_ast_snippets(code_exact_1, code_exact_2, "python")
    assert cmp_exact["comparable"] is True
    assert cmp_exact["exact"] is True
    assert cmp_exact["similarity"] == 1.0
    assert cmp_exact["ast_hash_a"] == cmp_exact["ast_hash_b"]

    cmp_sim = compare_ast_snippets(code_exact_1, code_similar, "python")
    assert cmp_sim["comparable"] is True
    assert cmp_sim["exact"] is False
    assert 0.75 <= cmp_sim["similarity"] < 1.0
    assert cmp_sim["ast_hash_a"] != cmp_sim["ast_hash_b"]

    # Kiểm tra detect_ast_clones trên TypeScript + Python
    _write(
        tmp_path,
        "src/math.ts",
        (
            "export function clampA(val: number, lo: number, hi: number): number {\n"
            "  if (val < lo) return lo;\n"
            "  if (val > hi) return hi;\n"
            "  return val;\n"
            "}\n"
            "\n"
            "export function clampB(x: number, minV: number, maxV: number): number {\n"
            "  if (x < minV) return minV;\n"
            "  if (x > maxV) return maxV;\n"
            "  return x;\n"
            "}\n"
        ),
    )
    conn = open_graph_db(tmp_path / "ts.db")
    try:
        st = GraphStore(conn)
        st.init_project("ts-clones", False, project_id="00000000-0000-0000-0000-000000000040")
        rid = st.begin_run(files_total=1)
        st.add_file(rid, FileRec("src/math.ts", "typescript", 100, 12, "1" * 64))
        st.add_nodes([
            Node(file_node_id("src/math.ts"), NodeKind.FILE, "math.ts", "src/math.ts", file="src/math.ts"),
            Node(node_id("src/math.ts", "clampA", NodeKind.FUNCTION), NodeKind.FUNCTION, "clampA", "clampA", file="src/math.ts", line_start=1, line_end=5),
            Node(node_id("src/math.ts", "clampB", NodeKind.FUNCTION), NodeKind.FUNCTION, "clampB", "clampB", file="src/math.ts", line_start=7, line_end=11),
        ])
        st.set_run_state(rid, "hoan_tat", files_done=1, files_total=1)
        st.commit()

        clusters = detect_ast_clones(conn, tmp_path)
        assert len(clusters) == 1
        assert clusters[0]["exact"] is True
        assert clusters[0]["similarity"] == 1.0
        assert {m["label"] for m in clusters[0]["members"]} == {"clampA", "clampB"}
    finally:
        conn.close()


def test_clones_and_dead_code_report_warnings_and_skipped_files(tmp_path: Path, monkeypatch, caplog):
    """[Wave1 Silent #6] Không nuốt lỗi thầm lặng khi thiếu tệp ngoài policy hoặc parser tree-sitter lỗi."""
    import logging
    from nexgraph_engine.analysis.report import clones as clones_mod
    from nexgraph_engine.analysis.report.clones import detect_ast_clones_report

    _write(
        tmp_path,
        "src/ok.py",
        (
            "def ok_alpha(x):\n"
            "    a = x + 1\n"
            "    b = a * 2\n"
            "    return b\n"
        ),
    )
    (tmp_path / ".gitignore").write_text("secret/\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "warn_clones.db")
    try:
        st = GraphStore(conn)
        st.init_project("warn-clones", False, project_id="00000000-0000-0000-0000-000000000041")
        rid = st.begin_run(files_total=3)
        st.add_file(rid, FileRec("src/ok.py", "python", 100, 4, "a" * 64))
        st.add_file(rid, FileRec("src/missing.py", "python", 100, 4, "b" * 64))
        st.add_file(rid, FileRec("secret/hidden.py", "python", 100, 4, "c" * 64))
        st.add_nodes([
            Node(file_node_id("src/ok.py"), NodeKind.FILE, "ok.py", "src/ok.py", file="src/ok.py"),
            Node(node_id("src/ok.py", "ok_alpha", NodeKind.FUNCTION), NodeKind.FUNCTION, "ok_alpha", "ok_alpha", file="src/ok.py", line_start=1, line_end=4),
            Node(file_node_id("src/missing.py"), NodeKind.FILE, "missing.py", "src/missing.py", file="src/missing.py"),
            Node(node_id("src/missing.py", "ghost_fn", NodeKind.FUNCTION), NodeKind.FUNCTION, "ghost_fn", "ghost_fn", file="src/missing.py", line_start=1, line_end=4),
            Node(file_node_id("secret/hidden.py"), NodeKind.FILE, "hidden.py", "secret/hidden.py", file="secret/hidden.py"),
            Node(node_id("secret/hidden.py", "secret_fn", NodeKind.FUNCTION), NodeKind.FUNCTION, "secret_fn", "secret_fn", file="secret/hidden.py", line_start=1, line_end=4),
        ])
        st.set_run_state(rid, "hoan_tat", files_done=3, files_total=3)
        st.commit()

        policy = SourcePolicy(tmp_path)

        # 1. Tệp ngoài policy bị mất trên đĩa -> ghi nhận warning + skipped_files + logger.warning; secret/ không bị lộ
        with caplog.at_level(logging.WARNING):
            rep = detect_ast_clones_report(conn, tmp_path, source=policy)
        assert any(s["file"] == "src/missing.py" and s["reason"] == "file_not_found" for s in rep["skipped_files"])
        assert any(w["code"] == "file_read_error" and w["file"] == "src/missing.py" for w in rep["warnings"])
        assert all("secret/" not in str(s) for s in rep["skipped_files"])
        assert all("secret/" not in str(w) for w in rep["warnings"])
        assert any("src/missing.py" in rec.message for rec in caplog.records)

        dead = detect_dead_code(conn, root=tmp_path, source=policy, include_clones=True)
        assert any(s["file"] == "src/missing.py" for s in dead["skipped_files"])
        assert dead["warnings"] == dead["scan_warnings"]
        assert any(w["file"] == "src/missing.py" for w in dead["warnings"])

        # 2. Parser tree-sitter không khả dụng -> ghi nhận parser_unavailable
        def _broken_parser(_lang: str):
            raise RuntimeError("parser missing")

        monkeypatch.setattr(clones_mod, "_get_core_parser", _broken_parser)
        caplog.clear()
        with caplog.at_level(logging.WARNING):
            rep_parser = detect_ast_clones_report(conn, tmp_path, source=policy)
            cmp_broken = compare_ast_snippets("def a():\n    return 1\n", "def b():\n    return 1\n", "python")
        assert any(w["code"] == "parser_unavailable" and w["file"] == "src/ok.py" for w in rep_parser["warnings"])
        assert any(s["file"] == "src/ok.py" and s["reason"] == "parser_unavailable" for s in rep_parser["skipped_files"])
        assert cmp_broken["comparable"] is False
        assert any(w["code"] == "parser_unavailable" for w in cmp_broken["warnings"])
        assert any("tree-sitter" in rec.message for rec in caplog.records)
    finally:
        conn.close()
