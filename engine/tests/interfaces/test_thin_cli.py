"""Kiểm thử 1C Thin CLI `nexgraph` với đủ 8 lệnh chuẩn hỗ trợ `--json`."""
from __future__ import annotations

import json
from pathlib import Path
import tomllib

from nexgraph_engine.interfaces.cli import _build_parser, _build_thin_parser, thin_main


def test_cli_help_formats_without_percent_crash():
    # Help chứa mẫu Git `%O %A %B` phải thoát thành `%%` kẻo argparse nổ khi in help (CI setup:dev).
    text = _build_parser().format_help()
    assert "%O" in text and "%A" in text and "%B" in text
    _build_thin_parser().format_help()


def _run_json(capsys, argv: list[str]) -> tuple[int, dict]:
    code = thin_main(argv)
    captured = capsys.readouterr()
    assert code == 0, captured.err
    return code, json.loads(captured.out)


def test_pyproject_registers_nexgraph_script():
    pyproject = Path(__file__).resolve().parents[2] / "pyproject.toml"
    data = tomllib.loads(pyproject.read_text(encoding="utf-8"))
    scripts = data["project"]["scripts"]
    assert scripts["nexgraph"] == "nexgraph_engine.interfaces.cli:thin_main"
    assert scripts["nexgraph-engine"] == "nexgraph_engine.cli:main"


def test_thin_cli_index_refresh_query_impact_export_diagnose(copy_fixture, tmp_path, capsys):
    root = copy_fixture("flow_app")

    # 1. index --json (và với --data-dir)
    _, idx = _run_json(capsys, ["index", str(root), "--json"])
    assert idx["status"] == "ok" and idx["files"] >= 3 and idx["nodes"] > 0
    _, idx_dd = _run_json(capsys, ["index", str(root), "--data-dir", str(tmp_path / "appdata"), "--json"])
    assert idx_dd["status"] == "ok" and idx_dd["nodes"] > 0

    # 2. refresh --json
    (root / "extra.py").write_text("def extra_fn():\n    return 7\n", encoding="utf-8")
    _, ref = _run_json(capsys, ["refresh", str(root), "--json"])
    assert ref["status"] == "ok" and ref["added"] >= 1

    # 3. query --json (explore + bfs)
    _, q_exp = _run_json(capsys, ["query", "login_user", "--project", str(root), "--mode", "explore", "--json"])
    assert q_exp["items"] and any(it["node"]["label"] == "login_user" for it in q_exp["items"])

    _, q_bfs = _run_json(capsys, ["query", "login_user", "--project", str(root), "--mode", "bfs", "--json"])
    assert q_bfs["seeds"] and q_bfs["nodes"]

    # 4. impact --json (theo hạt giống và theo thay đổi tệp)
    _, imp_seed = _run_json(capsys, ["impact", "find_user", "--project", str(root), "--relation", "calls", "--json"])
    assert any(h["node"]["label"] == "login_user" for h in imp_seed["hits"])

    _, imp_changes = _run_json(capsys, ["impact", "--project", str(root), "--json"])
    assert "changed_files" in imp_changes and "impacted" in imp_changes

    # 5. export --json
    out_dir = tmp_path / "exports"
    _, exp = _run_json(capsys, ["export", "json", "--project", str(root), "--output", str(out_dir), "--json"])
    assert exp["status"] == "ok" and exp["files"] and Path(exp["files"][0]).is_file()

    # 6. diagnose --json
    _, diag = _run_json(capsys, ["diagnose", str(root), "--json"])
    assert diag["status"] == "ok"
    assert diag["schema_version"] >= 10
    assert "multigraph" in diag and "same_endpoint_group_count" in diag["multigraph"]
    assert diag["multigraph"]["schema_version"] == 1
    assert "confidence" in diag


def test_thin_cli_diagnose_detects_parallel_multigraph_edges(tmp_path, capsys):
    root = tmp_path / "multi_proj"
    root.mkdir()
    (root / "a.py").write_text(
        "from b import helper\n"
        "def caller():\n"
        "    return helper() + helper()\n",
        encoding="utf-8",
    )
    (root / "b.py").write_text("def helper():\n    return 1\n", encoding="utf-8")
    _, idx = _run_json(capsys, ["index", str(root), "--json"])
    assert idx["status"] == "ok"

    _, diag = _run_json(capsys, ["diagnose", str(root), "--json"])
    assert diag["nodes"] > 0 and diag["edges"] > 0
    assert isinstance(diag["multigraph"]["directed_same_endpoint_collapsed_edges"], int)
    assert isinstance(diag["multigraph"]["undirected_same_endpoint_collapsed_edges"], int)


def test_thin_cli_merge_driver_prevents_ghost_nodes_and_dangling_edges(tmp_path, capsys):
    base = {
        "nodes": [
            {"id": "a", "label": "A"},
            {"id": "b", "label": "B"},
            {"id": "c", "label": "C"},
        ],
        "links": [
            {"source": "a", "target": "b", "relation": "calls"},
            {"source": "a", "target": "c", "relation": "calls"},
        ],
    }
    # ours xoá nút 'b' (và giữ 'a', 'c'); thêm nút 'd'.
    ours = {
        "nodes": [
            {"id": "a", "label": "A"},
            {"id": "c", "label": "C"},
            {"id": "d", "label": "D"},
        ],
        "links": [
            {"source": "a", "target": "c", "relation": "calls"},
            {"source": "a", "target": "d", "relation": "calls"},
        ],
    }
    # theirs vẫn còn 'b' chưa đổi, xoá 'c' và thêm 'e' (nối từ 'e' tới 'b' sẽ trở thành cạnh treo).
    theirs = {
        "nodes": [
            {"id": "a", "label": "A"},
            {"id": "b", "label": "B"},
            {"id": "e", "label": "E"},
        ],
        "links": [
            {"source": "a", "target": "b", "relation": "calls"},
            {"source": "e", "target": "a", "relation": "calls"},
            {"source": "e", "target": "b", "relation": "calls"},
        ],
    }
    p_base = tmp_path / "base.json"
    p_ours = tmp_path / "ours.json"
    p_theirs = tmp_path / "theirs.json"
    p_out = tmp_path / "merged.json"
    for p, doc in ((p_base, base), (p_ours, ours), (p_theirs, theirs)):
        p.write_text(json.dumps(doc), encoding="utf-8")

    _, stats = _run_json(capsys, ["merge-driver", str(p_base), str(p_ours), str(p_theirs), "-o", str(p_out), "--json"])
    assert stats["status"] == "ok"
    assert stats["nodes"] == 3
    assert stats["edges"] == 2
    assert stats["hyperedges"] == 0

    merged = json.loads(p_out.read_text(encoding="utf-8"))
    node_ids = {n["id"] for n in merged["nodes"]}
    assert node_ids == {"a", "d", "e"}
    edge_pairs = {(e["source"], e["target"]) for e in merged["links"]}
    assert edge_pairs == {("a", "d"), ("e", "a")}


def test_thin_cli_mcp_parser_flags():
    parser = _build_thin_parser()
    a1 = parser.parse_args(["mcp", "--project", ".", "--compact-tools"])
    a2 = parser.parse_args(["mcp", "--project", ".", "--all-tools", "--global"])
    assert a1.command == "mcp" and a1.compact_tools is True
    assert a2.command == "mcp" and a2.compact_tools is False and a2.global_graph is True
    # Đảm bảo đủ 9 lệnh chuẩn.
    subparsers = [action for action in parser._actions if hasattr(action, "choices") and isinstance(action.choices, dict)]
    assert set(subparsers[0].choices) == {
        "index", "refresh", "query", "impact", "export", "diagnose", "mcp", "merge-driver", "shared-pack",
    }
