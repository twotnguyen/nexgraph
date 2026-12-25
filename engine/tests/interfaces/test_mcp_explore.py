"""Kiểm thử MCP mega-tool `nexgraph_explore`, Markdown gọn và cờ `--compact-tools` / `--all-tools`."""
from __future__ import annotations

import json

import anyio
import pytest
from mcp.shared.memory import create_connected_server_and_client_session

from nexgraph_engine.analysis.query.explore import clear_session
from nexgraph_engine.interfaces.cli import _build_parser
from nexgraph_engine.interfaces.hook_guard import stamp_path
from nexgraph_engine.interfaces.mcp.server import COMPACT_SERVER_INSTRUCTIONS, build_server
from support import call, payload


@pytest.fixture
def flow_proj(api, copy_fixture, tmp_path):
    clear_session()
    root = copy_fixture("flow_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    return root, tmp_path / "appdata", pid


def _list_tools(server):
    async def run():
        async with create_connected_server_and_client_session(server._mcp_server) as client:
            init = await client.initialize()
            tools = (await client.list_tools()).tools
            return init.instructions, tools

    return anyio.run(run)


def test_mcp_nexgraph_explore_markdown_saves_tokens_over_json(flow_proj):
    root, data_dir, pid = flow_proj
    server = build_server(root, data_dir)

    md_res = call(server, "nexgraph_explore", {
        "query": "login_user check_password find_user",
        "budget": 6000,
        "format": "markdown",
    })
    assert md_res.isError is False
    md_text = "\n".join(c.text for c in md_res.content)
    assert "# Explore:" in md_text and "login_user" in md_text and "\t" in md_text
    assert stamp_path(data_dir, pid).is_file()

    json_res = call(server, "nexgraph_explore", {
        "query": "login_user check_password find_user",
        "budget": 6000,
        "format": "json",
    })
    assert json_res.isError is False
    json_text = "\n".join(c.text for c in json_res.content)
    parsed = json.loads(json_text)
    assert parsed["items"]
    # Markdown gọn phải tiết kiệm đáng kể phần vỏ so với JSON đầy đủ (>= 20%).
    savings = 1.0 - (len(md_text) / len(json_text))
    assert savings >= 0.20, f"Kỳ vọng tiết kiệm >=20%, thực tế {savings:.2%} ({len(md_text)} vs {len(json_text)})"


def test_mcp_nexgraph_explore_session_dedup_and_blast_radius(flow_proj):
    root, data_dir, _ = flow_proj
    server = build_server(root, data_dir)

    first = payload(call(server, "nexgraph_explore", {
        "query": "service.py:5",
        "session_id": "mcp-s1",
        "include_blast_radius": True,
        "format": "json",
    }))
    assert first["items"] and first["blast_radius"] is not None

    second_md = call(server, "nexgraph_explore", {
        "query": "service.py:5",
        "session_id": "mcp-s1",
        "format": "markdown",
    })
    assert second_md.isError is False
    text = "\n".join(c.text for c in second_md.content)
    assert "dedup" in text.lower()


def test_mcp_nexgraph_explore_enforces_source_policy(flow_proj):
    root, data_dir, _ = flow_proj
    (root / ".gitignore").write_text("repo.py\n", encoding="utf-8")
    server = build_server(root, data_dir)
    res = call(server, "nexgraph_explore", {"query": "find_user save_session", "format": "markdown"})
    assert res.isError is False
    text = "\n".join(c.text for c in res.content)
    assert "repo.py" not in text


def test_compact_tools_vs_all_tools_mode(flow_proj):
    root, data_dir, _ = flow_proj
    compact_server = build_server(root, data_dir, compact_tools=True)
    instructions, tools = _list_tools(compact_server)
    assert instructions == COMPACT_SERVER_INSTRUCTIONS
    assert [t.name for t in tools] == ["nexgraph_explore"]
    assert tools[0].annotations and tools[0].annotations.readOnlyHint is True

    full_server = build_server(root, data_dir, compact_tools=False)
    _, full_tools = _list_tools(full_server)
    full_names = {t.name for t in full_tools}
    assert {"nexgraph_explore", "affected", "query_graph", "search"} <= full_names
    assert len(full_names) >= 31

    # Cờ CLI --compact-tools và --all-tools hoạt động đúng.
    a_compact = _build_parser().parse_args(["mcp", "--project", str(root), "--compact-tools"])
    a_all = _build_parser().parse_args(["mcp", "--project", str(root), "--all-tools"])
    a_default = _build_parser().parse_args(["mcp", "--project", str(root)])
    assert a_compact.compact_tools is True
    assert a_all.compact_tools is False
    assert a_default.compact_tools is False


def test_mcp_nexgraph_explore_ui_anchors_file_node_flow_and_session_dedup(api, flow_proj):
    root, data_dir, pid = flow_proj
    server = build_server(root, data_dir)
    flows = api.get(f"/v1/projects/{pid}/flows").json()["flows"]
    assert flows
    flow_id = flows[0]["id"]

    # 1. File anchor (start/end) + Node anchor + Flow anchor tham gia xếp hạng RRF & khử trùng lặp theo session_id
    first = payload(call(server, "nexgraph_explore", {
        "query": "",
        "session_id": "ui-anchor-s1",
        "format": "json",
        "ui_anchors": [
            {"kind": "file", "file": "service.py", "start": 4, "end": 8},
            {"kind": "node", "node_id": "repo.py::find_user#function"},
            {"kind": "flow", "flow_id": flow_id},
        ],
    }))
    assert "service.py:4-8" in first["anchors"]
    assert f"flow:{flow_id}" in first["anchors"]
    assert first["items"]
    item_ids = {it["node"]["id"] for it in first["items"]}
    assert "service.py::login_user#function" in item_ids
    assert "repo.py::find_user#function" in item_ids
    assert any("anchor" in it["reasons"] for it in first["items"])
    assert any(fl["id"] == flow_id for fl in first["flows"])

    # Gọi lại cùng session_id -> dedup
    second = payload(call(server, "nexgraph_explore", {
        "query": "kiểm tra lại",
        "session_id": "ui-anchor-s1",
        "format": "json",
        "ui_anchors": [{"kind": "node", "node_id": "repo.py::find_user#function"}],
    }))
    assert second["deduped_count"] >= 1
    assert any(d["node"]["id"] == "repo.py::find_user#function" and d["deduped"] for d in second["deduped"])

    # 2. HTTP /explore và /context nhận ui_anchors (file không kèm line)
    http_exp = api.post(
        f"/v1/projects/{pid}/explore",
        json={"query": "", "format": "json", "ui_anchors": [{"kind": "file", "file": "app.py"}]},
    )
    assert http_exp.status_code == 200
    assert "app.py" in http_exp.json()["anchors"]
    assert http_exp.json()["items"]

    http_ctx = api.post(
        f"/v1/projects/{pid}/context",
        json={"question": "", "format": "markdown", "ui_anchors": [{"kind": "flow", "flow_id": flow_id}]},
    )
    assert http_ctx.status_code == 200
    assert f"flow:{flow_id}" in http_ctx.json()["anchors"]


def test_escape_display_identifier_and_explore_preserves_code_and_raw_ids(api, tmp_path):
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.core.text.sanitize import escape_display_identifier
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import Node
    from nexgraph_engine.core.schema.enums import NodeKind, Origin

    # 1. Helper thuần: thoát đúng tất cả nhóm Bidi/zero-width/C0/C1/variation selectors, giữ nguyên chuỗi sạch
    clean = "OrderService.confirm_payment (tiếng Việt)"
    assert escape_display_identifier(clean) == clean
    spoofed = (
        "fn"
        "\u202E"  # Bidi RLO
        "\u2066"  # Bidi LRI
        "\u200E"  # LRM
        "\u061C"  # ALM
        "\u200B"  # ZWSP
        "\uFEFF"  # BOM
        "\x07"    # C0 BEL
        "\u0085"  # C1 NEL
        "\uFE0F"  # VS16
        "\U000E0100"  # VS17
        "_end"
    )
    escaped = escape_display_identifier(spoofed)
    for token in (
        "\\u{202E}", "\\u{2066}", "\\u{200E}", "\\u{061C}",
        "\\u{200B}", "\\u{FEFF}", "\\u{0007}", "\\u{0085}",
        "\\u{FE0F}", "\\u{E0100}",
    ):
        assert token in escaped
    for ch in ("\u202E", "\u2066", "\u200E", "\u061C", "\u200B", "\uFEFF", "\x07", "\u0085", "\uFE0F", "\U000E0100"):
        assert ch not in escaped

    # 2. Dự án thật với ký tự spoofable trên symbol, community, flow và tab/newline trong thân đoạn mã
    clear_session()
    root = tmp_path / "bidi_proj"
    root.mkdir()
    (root / "mod.py").write_text("def anchor_fn():\n\tval = 1\n\treturn val\n", encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    evil_label = "safe_\u202Etxt\u200B\u0085\uFE0F"
    evil_qname = f"mod.py::{evil_label}"
    evil_id = f"{evil_qname}#function"
    evil_comm = "Auth\u2066Community\U000E0100"
    evil_flow = "Pay\u202EFlow\u200B"

    db_path = root / ".nexgraph" / "graph.db"
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.add_nodes([
            Node(
                id=evil_id,
                kind=NodeKind.FUNCTION,
                label=evil_label,
                qualified_name=evil_qname,
                language="python",
                file="mod.py",
                line_start=1,
                line_end=3,
                origin=Origin.AST,
            )
        ])
        conn.execute(
            "INSERT INTO khoi_kien_truc (ma_khoi, ten, do_gan_ket) VALUES (99, ?, 0.9)",
            (evil_comm,),
        )
        conn.execute("UPDATE nut SET ma_khoi = 99 WHERE id_nut = ?", (evil_id,))
        pk = store.pk_of(evil_id)
        anchor_pk = store.pk_of("mod.py::anchor_fn#function")
        conn.execute(
            "INSERT INTO luong (ma_luong, ten, loai_vao, ma_nut_vao, so_buoc, so_tep, do_sau, diem, bi_cat)"
            " VALUES (99, ?, 'root', ?, 2, 1, 1, 1.0, 0)",
            (evil_flow, pk),
        )
        conn.execute("INSERT INTO buoc_luong (ma_luong, thu_tu, do_sau, ma_nut) VALUES (99, 0, 0, ?)", (pk,))
        conn.execute("INSERT INTO buoc_luong (ma_luong, thu_tu, do_sau, ma_nut) VALUES (99, 1, 1, ?)", (anchor_pk,))
        conn.commit()
    finally:
        conn.close()

    server = build_server(root, tmp_path / "appdata_bidi")

    # JSON: ID thật giữ nguyên không escape để tra SQLite; tên hiển thị symbol/community/flow được escape; code giữ \t & \n
    out_json = payload(call(server, "nexgraph_explore", {
        "query": "",
        "format": "json",
        "ui_anchors": [{"kind": "node", "node_id": evil_id}],
    }))
    matched = [it for it in out_json["items"] if it["node"]["id"] == evil_id]
    assert matched, out_json["items"]
    n_dict = matched[0]["node"]
    assert n_dict["id"] == evil_id
    assert n_dict["label"] == escape_display_identifier(evil_label)
    assert n_dict["qualified_name"] == escape_display_identifier(evil_qname)
    assert n_dict["community_label"] == escape_display_identifier(evil_comm)
    assert "\u202E" not in n_dict["label"] and "\\u{202E}" in n_dict["label"]
    assert "\\u{2066}" in n_dict["community_label"] and "\\u{E0100}" in n_dict["community_label"]
    assert "\tval = 1\n\treturn val" in matched[0]["code"]["text"]
    assert "2\t\tval = 1\n3\t\treturn val" in matched[0]["code"]["numbered"]
    assert any(fl["id"] == 99 and fl["name"] == escape_display_identifier(evil_flow) for fl in out_json["flows"])

    # Markdown: tên symbol & flow được escape, thân code `<line>\t<code>` và tab thụt đầu dòng giữ nguyên
    md_res = call(server, "nexgraph_explore", {
        "query": "",
        "format": "markdown",
        "ui_anchors": [{"kind": "node", "node_id": evil_id}],
    })
    assert md_res.isError is False
    md_text = "\n".join(c.text for c in md_res.content)
    assert "\\u{202E}" in md_text and "\\u{200B}" in md_text and "\\u{0085}" in md_text and "\\u{FE0F}" in md_text
    assert "\u202E" not in md_text and "\u200B" not in md_text and "\u0085" not in md_text
    assert "2\t\tval = 1\n3\t\treturn val" in md_text

    # Dùng lại ID thật từ node["id"] vẫn gọi được get_node thành công
    got_node = payload(call(server, "get_node", {"node_id": n_dict["id"]}))
    assert got_node["id"] == evil_id
    assert got_node["label"] == escape_display_identifier(evil_label)
    assert got_node["community_label"] == escape_display_identifier(evil_comm)
