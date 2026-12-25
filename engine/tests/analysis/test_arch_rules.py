"""Kiểm thử Goal G035 (B09, B10): Bộ kiểm luật kiến trúc khai báo, ReDoS, 3 cấp & Baseline."""
from __future__ import annotations

import pytest

from nexgraph_engine.analysis.arch.arch_rules import (
    check_arch_rules,
    check_regex_safety,
    compute_rule_set_hash,
    compute_scope_digest,
    normalize_rule_item,
    save_and_check_arch_rules,
    validate_arch_rule_set,
)
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import file_node_id, node_id
from nexgraph_engine.core.schema.db import open_app_db, open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore


def _seed_ui_service_db_graph(
    tmp_path,
    *,
    include_ui_to_db: bool = True,
    include_ui2_to_db: bool = False,
    ui_to_db_line: int = 12,
    include_orphan: bool = False,
    include_secret: bool = False,
):
    tmp_path.mkdir(parents=True, exist_ok=True)
    if include_secret:
        (tmp_path / ".gitignore").write_text("secret/\n", encoding="utf-8")

    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("arch-rules-test", False, project_id="00000000-0000-0000-0000-000000000035")
    files = [
        ("UI/page.py", "UI"),
        ("Service/order_svc.py", "Service"),
        ("DB/order_repo.py", "DB"),
    ]
    if include_ui2_to_db:
        files.append(("UI2/panel.py", "UI2"))
    if include_orphan:
        files.append(("Utils/orphan_mod.py", "Utils"))
    if include_secret:
        files.append(("secret/hidden_db.py", "Secret"))

    run_id = store.begin_run(files_total=len(files))
    for idx, (rel, _) in enumerate(files):
        store.add_file(run_id, FileRec_from(rel, idx))

    # Tạo 4 khối kiến trúc (`UI`, `Service`, `DB`, `UI2`, ...) trong `khoi_kien_truc`
    block_map: dict[str, int] = {}
    for cid, (_, blk) in enumerate(files, start=1):
        if blk not in block_map:
            block_map[blk] = cid
            conn.execute(
                "INSERT INTO khoi_kien_truc (ma_khoi, ten, do_gan_ket) VALUES (?, ?, ?)",
                (cid, blk, 0.9),
            )

    nodes: list[Node] = []
    edges: list[Edge] = []
    node_block: list[tuple[str, int]] = []
    for rel, blk in files:
        f_nid = file_node_id(rel)
        fn_id = node_id(rel, "run", NodeKind.FUNCTION)
        nodes.append(Node(f_nid, NodeKind.FILE, rel.rsplit("/", 1)[-1], rel, file=rel))
        nodes.append(Node(fn_id, NodeKind.FUNCTION, "run", f"{rel}::run", file=rel, line_start=1, line_end=200))
        node_block.append((f_nid, block_map[blk]))
        node_block.append((fn_id, block_map[blk]))
    store.add_nodes(nodes)
    for nid, cid in node_block:
        conn.execute("UPDATE nut SET ma_khoi = ? WHERE id_nut = ?", (cid, nid))

    edges.extend([
        Edge(node_id("UI/page.py", "run", NodeKind.FUNCTION), node_id("Service/order_svc.py", "run", NodeKind.FUNCTION), EdgeType.CALLS, line=5),
        Edge(node_id("Service/order_svc.py", "run", NodeKind.FUNCTION), node_id("DB/order_repo.py", "run", NodeKind.FUNCTION), EdgeType.CALLS, line=8),
    ])
    if include_ui_to_db:
        edges.append(
            Edge(node_id("UI/page.py", "run", NodeKind.FUNCTION), node_id("DB/order_repo.py", "run", NodeKind.FUNCTION), EdgeType.IMPORTS, line=ui_to_db_line)
        )
    if include_ui2_to_db:
        edges.append(
            Edge(node_id("UI2/panel.py", "run", NodeKind.FUNCTION), node_id("DB/order_repo.py", "run", NodeKind.FUNCTION), EdgeType.IMPORTS, line=3)
        )
    if include_secret:
        edges.append(
            Edge(node_id("UI/page.py", "run", NodeKind.FUNCTION), node_id("secret/hidden_db.py", "run", NodeKind.FUNCTION), EdgeType.IMPORTS, line=2)
        )

    store.insert_edges(edges)
    store.set_run_state(run_id, "hoan_tat", files_done=len(files), files_total=len(files))
    store.commit()
    return conn


def FileRec_from(rel: str, idx: int):
    from nexgraph_engine.storage.store.models import FileRec
    return FileRec(rel, "python", 40, 1, f"{idx:02d}" * 32)


from nexgraph_engine.storage.store.models import Edge, Node  # noqa: E402


def test_b09_forbidden_direct_vs_indirect_and_3_granularities(tmp_path):
    """[G035 B09] Phân biệt UI→Service→DB gián tiếp hợp lệ với cạnh cấm trực tiếp UI→DB ở đủ 3 cấp."""
    conn_clean = _seed_ui_service_db_graph(tmp_path / "clean", include_ui_to_db=False)
    try:
        rule_set = {
            "version": 1,
            "rules": [
                {
                    "id": "no-ui-to-db",
                    "version": 1,
                    "kind": "forbidden",
                    "severity": "error",
                    "direct_only": True,
                    "from": {"block": "^UI"},
                    "to": {"block": "^DB$"},
                }
            ],
        }
        # Chỉ có UI -> Service -> DB: đường gián tiếp KHÔNG vi phạm luật direct_only=True
        res_clean = check_arch_rules(conn_clean, rule_set)
        assert res_clean["regex_errors"] == []
        assert res_clean["violations"] == []

        # Khi đặt direct_only=False: bắt được đường gián tiếp kèm evidence_path
        rule_indirect = {
            "version": 1,
            "rules": [{**rule_set["rules"][0], "direct_only": False}],
        }
        res_ind = check_arch_rules(conn_clean, rule_indirect)
        file_viols = [v for v in res_ind["violations"] if v["granularity"] == "file"]
        assert len(file_viols) == 1
        assert file_viols[0]["evidence_path"] == ["UI/page.py", "Service/order_svc.py", "DB/order_repo.py"]
        assert len(file_viols[0]["evidence_edges"]) == 2
    finally:
        conn_clean.close()

    # Có cạnh trực tiếp UI -> DB: sinh đủ 3 cấp file, folder, block và stable_id bền qua đổi dòng
    conn_v1 = _seed_ui_service_db_graph(tmp_path / "v1", include_ui_to_db=True, ui_to_db_line=12)
    conn_v2 = _seed_ui_service_db_graph(tmp_path / "v2", include_ui_to_db=True, ui_to_db_line=99)
    try:
        rule_set = {
            "version": 1,
            "rules": [
                {
                    "id": "no-ui-to-db",
                    "version": 1,
                    "kind": "forbidden",
                    "direct_only": True,
                    "from": {"block": "^UI"},
                    "to": {"block": "^DB$"},
                }
            ],
        }
        r1 = check_arch_rules(conn_v1, rule_set)
        r2 = check_arch_rules(conn_v2, rule_set)
        assert {v["granularity"] for v in r1["violations"]} == {"file", "folder", "block"}
        assert [v["stable_id"] for v in r1["violations"]] == [v["stable_id"] for v in r2["violations"]]
        file_v = next(v for v in r1["violations"] if v["granularity"] == "file")
        assert file_v["from_file"] == "UI/page.py"
        assert file_v["to_file"] == "DB/order_repo.py"
        assert file_v["line"] == 12
        assert file_v["evidence_edges"][0]["relation"] == "IMPORTS"
    finally:
        conn_v1.close()
        conn_v2.close()


def test_b09_all_5_rule_kinds_and_thresholds(tmp_path):
    """[G035 B09] Kiểm đủ 5 loại luật (`allowed`, `forbidden`, `required`, `orphan`, `reachable`) + `threshold`."""
    conn = _seed_ui_service_db_graph(
        tmp_path, include_ui_to_db=True, include_orphan=True,
    )
    try:
        # 1. allowed: chỉ cho phép UI -> Service và Service -> DB; UI -> DB bị gắn cờ
        res_allowed = check_arch_rules(
            conn,
            {
                "rules": [
                    {"id": "allow-ui-svc", "version": 1, "kind": "allowed", "from": {"block": "^UI$"}, "to": {"block": "^Service$"}},
                    {"id": "allow-svc-db", "version": 1, "kind": "allowed", "from": {"block": "^Service$"}, "to": {"block": "^DB$"}},
                ]
            },
            scope={"granularity": ["file"]},
        )
        assert len(res_allowed["violations"]) == 1
        assert res_allowed["violations"][0]["rule_kind"] == "allowed"
        assert res_allowed["violations"][0]["to_file"] == "DB/order_repo.py"

        # 2. required: mỗi DB file bắt buộc phải gọi tới Service (DB không gọi Service -> vi phạm)
        res_req = check_arch_rules(
            conn,
            {
                "rules": [
                    {"id": "db-req-svc", "version": 1, "kind": "required", "module": {"path": "^DB/"}, "to": {"block": "^Service$"}},
                ]
            },
            scope={"granularity": ["file"]},
        )
        assert len(res_req["violations"]) == 1
        assert res_req["violations"][0]["rule_kind"] == "required"
        assert res_req["violations"][0]["from_file"] == "DB/order_repo.py"

        # 3. orphan: phát hiện Utils/orphan_mod.py cô lập
        res_orphan = check_arch_rules(
            conn,
            {"rules": [{"id": "no-orphans", "version": 1, "kind": "orphan"}]},
            scope={"granularity": ["file"]},
        )
        assert len(res_orphan["violations"]) == 1
        assert res_orphan["violations"][0]["rule_kind"] == "orphan"
        assert res_orphan["violations"][0]["from_file"] == "Utils/orphan_mod.py"

        # 4. reachable: từ UI phải đi tới được mọi module không test (orphan_mod không tới được -> vi phạm)
        res_reach = check_arch_rules(
            conn,
            {
                "rules": [
                    {"id": "reach-from-ui", "version": 1, "kind": "reachable", "from": {"block": "^UI$"}},
                ]
            },
            scope={"granularity": ["file"]},
        )
        assert [v["from_file"] for v in res_reach["violations"]] == ["Utils/orphan_mod.py"]

        # 5. threshold: maxFanOut = 1 cho UI (UI gọi cả Service và DB -> fan-out 2 > 1)
        res_thresh = check_arch_rules(
            conn,
            {
                "rules": [
                    {
                        "id": "ui-max-fanout",
                        "version": 1,
                        "kind": "forbidden",
                        "from": {"block": "^UI$"},
                        "to": {"block": "^NONE$"},
                        "threshold": {"maxFanOut": 1},
                    }
                ]
            },
            scope={"granularity": ["file"]},
        )
        assert len(res_thresh["violations"]) == 1
        assert "maxFanOut=1" in res_thresh["violations"][0]["message"]
    finally:
        conn.close()


def test_b09_redos_rejected_fail_closed_across_all_rule_kinds_and_no_code_exec(tmp_path):
    """[G035 B09] Chặn ReDoS trước re.compile trên 100% trường regex ở allowed, forbidden và required + chặn khóa thực thi JS."""
    unsafe_patterns = [
        "(a+)+$",
        "([a-zA-Z]+)*",
        "(a|ab)+",
        "(.*a){2,}",
        ".*.*$",
        r"\w+\w+",
    ]
    for pat in unsafe_patterns:
        ok, reason = check_regex_safety(pat)
        assert ok is False, f"Phải chặn mẫu ReDoS: {pat}"
        assert reason

    safe_patterns = [
        r"^src/(?:ui|web)(?:/.*)?$",
        r"^packages/[^/]+/src/",
        r"\.(?:test|spec)\.(?:ts|tsx|js)$",
        r"^(?!src/shared/).*",
    ]
    for pat in safe_patterns:
        ok, reason = check_regex_safety(pat)
        assert ok is True, f"Mẫu hợp lệ bị chặn nhầm: {pat} ({reason})"

    # Kiểm tra cả allowed, forbidden, required (gồm module.path, via.pathNot, from.path, to.path)
    bad_ruleset = {
        "rules": [
            {"id": "bad-allowed", "version": 1, "kind": "allowed", "from": {"path": "(a+)+"}, "to": {"path": "^Service/"}},
            {"id": "bad-forbidden-via", "version": 1, "kind": "forbidden", "from": {"path": "^UI/"}, "to": {"via": {"pathNot": "([a-z]+)*"}}},
            {"id": "bad-required-mod", "version": 1, "kind": "required", "module": {"path": "(a|ab)+"}, "via": {"pathNot": ".*.*$"}},
        ]
    }
    errs = validate_arch_rule_set(bad_ruleset)
    err_fields = {(e["rule_id"], e["field"]) for e in errs}
    assert ("bad-allowed", "from.path") in err_fields
    assert ("bad-forbidden-via", "to.via.pathNot") in err_fields
    assert ("bad-required-mod", "module.path") in err_fields
    assert ("bad-required-mod", "via.pathNot") in err_fields

    # Chạy check_arch_rules vẫn an toàn (không treo/không crash) và báo đủ regex_errors
    conn = _seed_ui_service_db_graph(tmp_path, include_ui_to_db=True)
    try:
        res = check_arch_rules(conn, bad_ruleset)
        assert len(res["regex_errors"]) == 4
    finally:
        conn.close()

    # Từ chối mọi khóa thực thi JS/script/callback (không bao giờ thực thi JS/config file)
    with pytest.raises(ValueError, match="thực thi mã"):
        normalize_rule_item({"id": "js-exec", "version": 1, "kind": "forbidden", "script": "process.exit(1)"})


def test_b09_rule_normalization_omits_empty_matchers():
    """Chỉ giữ khóa `from`/`to`/`module`/`via`/`threshold` khi luật thực sự có (`dependency-cruiser` PR #1149)."""
    norm = normalize_rule_item({"id": "no-orphan", "version": 1, "kind": "orphan"})
    assert "from" not in norm
    assert "to" not in norm
    assert "module" not in norm
    assert "via" not in norm
    assert "threshold" not in norm


def test_baseline_requires_same_scope(tmp_path):
    """[G035 B10] Baseline so theo stable_id ở 3 cấp; đổi rule_set_hash hoặc thu hẹp scope bắt buộc vô hiệu hóa."""
    project_id = "00000000-0000-0000-0000-000000000035"
    rule_set_v1 = {
        "rules": [
            {
                "id": "no-ui-to-db",
                "version": 1,
                "kind": "forbidden",
                "direct_only": True,
                "from": {"block": "^UI"},
                "to": {"block": "^DB$"},
            }
        ]
    }
    scope_full = {"granularity": ["file", "folder", "block"]}

    app_conn = open_app_db(tmp_path / "app.db")
    g_base = _seed_ui_service_db_graph(tmp_path / "base", include_ui_to_db=True, include_ui2_to_db=False)
    g_plus = _seed_ui_service_db_graph(tmp_path / "plus", include_ui_to_db=True, include_ui2_to_db=True)
    g_resolved = _seed_ui_service_db_graph(tmp_path / "resolved", include_ui_to_db=False, include_ui2_to_db=True)
    try:
        # Lưu luật & baseline ban đầu (UI -> DB)
        store = AppPrefsStore(app_conn)
        r_hash = compute_rule_set_hash(rule_set_v1)
        store.save_arch_rules(project_id, rule_set_v1, rule_set_hash=r_hash)
        initial = save_and_check_arch_rules(
            g_base, app_conn, project_id, rule_set_v1, scope=scope_full, save_baseline=True, baseline_id="bl-main",
        )
        assert len(initial["violations"]) == 3  # 1 file + 1 folder + 1 block
        assert initial["saved_baseline"]["rule_set_hash"] == r_hash
        assert initial["saved_baseline"]["scope_digest"] == compute_scope_digest(scope_full)

        # Thêm UI2 -> DB với cùng rule_set_hash & scope: có 1 vi phạm cũ + 1 mới (mỗi loại 3 cấp = 3 cũ + 3 mới)
        res_plus = save_and_check_arch_rules(
            g_plus, app_conn, project_id, rule_set_v1, scope=scope_full, baseline_id="bl-main",
        )
        bl_plus = res_plus["baseline"]
        assert bl_plus["invalidated"] is False
        assert bl_plus["stale"] is False
        assert bl_plus["invalidatedReason"] is None
        assert {v["granularity"] for v in bl_plus["existing"]} == {"file", "folder", "block"}
        assert {v["granularity"] for v in bl_plus["new"]} == {"file", "folder", "block"}
        assert len(bl_plus["existing"]) == 3
        assert len(bl_plus["new"]) == 3
        assert bl_plus["resolved"] == []

        # Xóa cạnh cũ UI -> DB (giữ UI2 -> DB): UI -> DB vào `resolved`, cho phép giảm nợ
        res_resolved = save_and_check_arch_rules(
            g_resolved, app_conn, project_id, rule_set_v1, scope=scope_full, baseline_id="bl-main",
        )
        bl_res = res_resolved["baseline"]
        assert bl_res["invalidated"] is False
        assert len(bl_res["resolved"]) == 3
        assert len(bl_res["new"]) == 3
        assert bl_res["existing"] == []
        assert bl_res["can_reduce_debt"] is True

        # Đổi định nghĩa luật (version 2) -> baseline cũ mất hiệu lực, TUYỆT ĐỐI KHÔNG báo 0 vi phạm mới
        rule_set_v2 = {
            "rules": [{**rule_set_v1["rules"][0], "version": 2, "severity": "warning"}]
        }
        res_changed = save_and_check_arch_rules(
            g_base, app_conn, project_id, rule_set_v2, scope=scope_full, baseline_id="bl-main",
        )
        bl_changed = res_changed["baseline"]
        assert bl_changed["invalidated"] is True
        assert bl_changed["stale"] is True
        assert bl_changed["invalidatedReason"] == "rule_set_changed"
        assert bl_changed["can_reduce_debt"] is False
        assert len(bl_changed["new"]) == 3

        # Thu hẹp phạm vi (`scope.granularity` chỉ còn `['file']` hoặc thêm `focus`) -> vô hiệu hóa baseline cũ
        res_narrow_gran = save_and_check_arch_rules(
            g_base, app_conn, project_id, rule_set_v1, scope={"granularity": ["file"]}, baseline_id="bl-main",
        )
        assert res_narrow_gran["baseline"]["invalidated"] is True
        assert res_narrow_gran["baseline"]["stale"] is True
        assert res_narrow_gran["baseline"]["invalidatedReason"] == "scope_narrowed"
        assert res_narrow_gran["baseline"]["can_reduce_debt"] is False

        res_narrow_focus = save_and_check_arch_rules(
            g_base, app_conn, project_id, rule_set_v1, scope={"focus": "UI"}, baseline_id="bl-main",
        )
        assert res_narrow_focus["baseline"]["invalidated"] is True
        assert res_narrow_focus["baseline"]["invalidatedReason"] == "scope_narrowed"

        # Phạm vi thiếu (incomplete_scope=True) -> vô hiệu hóa
        res_inc = check_arch_rules(
            g_base,
            rule_set_v1,
            scope=scope_full,
            baseline=initial["saved_baseline"],
            incomplete_scope=True,
        )
        assert res_inc["baseline"]["invalidated"] is True
        assert res_inc["baseline"]["invalidatedReason"] == "incomplete_scope"
    finally:
        app_conn.close()
        g_base.close()
        g_plus.close()
        g_resolved.close()


def test_b09_source_policy_filters_excluded_files(tmp_path):
    """[G035 B09] SourcePolicy ẩn hoàn toàn tệp bị loại khỏi kết quả luật kiến trúc."""
    conn = _seed_ui_service_db_graph(tmp_path, include_ui_to_db=False, include_secret=True)
    try:
        policy = SourcePolicy(tmp_path)
        rule_set = {
            "rules": [
                {"id": "no-ui-secret", "version": 1, "kind": "forbidden", "from": {"block": "^UI"}, "to": {"path": "secret/"}},
            ]
        }
        res_model = check_arch_rules(conn, rule_set, source=policy)
        assert res_model["filtered_by_policy"] is True
        assert res_model["violations"] == []

        res_user = check_arch_rules(conn, rule_set, source=None)
        assert len(res_user["violations"]) == 3
    finally:
        conn.close()
