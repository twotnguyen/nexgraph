from nexgraph_engine.analysis.flows.build import MAX_DEPTH, MAX_STEPS, trace
from nexgraph_engine.pipeline.legacy_refresh import refresh_project


def flows(store):
    return {r["ten"]: r for r in store.conn.execute("SELECT * FROM luong")}


def steps(store, name):
    return [
        r[0]
        for r in store.conn.execute(
            """
            SELECT n.id_nut FROM buoc_luong b
            JOIN luong l USING (ma_luong)
            JOIN nut n ON n.ma_nut = b.ma_nut
            WHERE l.ten = ? ORDER BY b.thu_tu
            """,
            (name,),
        )
    ]


def test_login_flow_steps_in_call_order(copy_fixture, index_project):
    store, _, _ = index_project(copy_fixture("flow_app"))  # index gọi rebuild_flows
    assert steps(store, "login") == [
        "app.py::login#function",
        "service.py::login_user#function",
        "repo.py::find_user#function",
        "service.py::check_password#function",
        "repo.py::save_session#function",
        "service.py::hash_password#function",
    ]
    f = flows(store)["login"]
    assert (f["loai_vao"], f["so_buoc"], f["so_tep"], f["do_sau"], f["bi_cat"]) == ("route", 6, 3, 3, 0)


def test_every_step_has_a_real_calls_edge(copy_fixture, index_project):
    store, _, _ = index_project(copy_fixture("flow_app"))
    missing = store.conn.execute(
        """
        SELECT count(*) FROM buoc_luong b
        WHERE b.ma_nut_goi IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM canh c
            WHERE c.loai_canh = 'CALLS'
              AND c.ma_nut_nguon = b.ma_nut_goi
              AND c.ma_nut_dich = b.ma_nut
              AND c.dong_bang_chung = b.dong_bang_chung
        )
        """
    ).fetchone()[0]
    assert missing == 0


def test_criticality_formula(copy_fixture, index_project):
    store, _, _ = index_project(copy_fixture("flow_app"))
    f = flows(store)
    # login: 3 tệp, sâu 3, 6 bước; từ khoá bảo mật ở login, login_user, check_password, hash_password, save_session (5/6);
    # login_user có TESTED_BY (1/6)
    assert f["login"]["diem"] == round(0.35 * 0.5 + 0.30 * (5 / 6) + 0.20 * (5 / 6) + 0.15 * (3 / 8), 4)
    assert f["login"]["diem"] > f["books"]["diem"]


def test_trace_caps_and_cycles():
    adj = {i: [(i + 1, 1)] for i in range(1, 200)}
    got, cut = trace(adj, 1)
    assert len(got) == MAX_DEPTH + 1 and cut is False  # dừng theo độ sâu
    wide = {1: [(i, i) for i in range(2, 100)]}
    got, cut = trace(wide, 1)
    assert len(got) == MAX_STEPS and cut is True
    loop = {1: [(2, 1)], 2: [(1, 1)]}
    assert [s.pk for s in trace(loop, 1)[0]] == [1, 2]
    diamond = {1: [(2, 1), (3, 2)], 2: [(4, 5)], 3: [(4, 9)]}  # 4 được gọi từ hai nhánh
    got, _ = trace(diamond, 1)
    assert [(s.pk, s.depth, s.caller_pk, s.line) for s in got] == [
        (1, 0, None, None),
        (2, 1, 1, 1),
        (3, 1, 1, 2),
        (4, 2, 2, 5),
    ]


def test_flows_follow_refresh(copy_fixture, index_project):
    root = copy_fixture("flow_app")
    store, _, _ = index_project(root)
    (root / "app.py").write_text((root / "app.py").read_text(encoding="utf-8").replace('@app.get("/books")\n', ""))
    refresh_project(store, root)
    assert flows(store)["login"]["loai_vao"] == "route"
    assert "books" not in flows(store)  # hết decorator, lại được main gọi -> không còn là điểm vào


def test_project_without_calls_has_no_flows(tmp_path, index_project):
    (tmp_path / "a.py").write_text("X = 1\n")
    store, r, _ = index_project(tmp_path)
    assert r.state == "hoan_tat" and flows(store) == {}


def test_trace_flow_include_guards_and_effects(tmp_path, index_project):
    from nexgraph_engine.analysis.flows.query import trace_flow_data

    (tmp_path / "actions.ts").write_text(
        "export function enroll() { return 1; }\n"
        "export function extend() { return 2; }\n"
        "export async function sendMail() { return 3; }\n"
        "export async function updateDb() { return 4; }\n",
        encoding="utf-8",
    )
    (tmp_path / "payment.ts").write_text(
        "import { enroll, extend, sendMail, updateDb } from './actions';\n"
        "/** Xác nhận thanh toán khóa học */\n"
        "export async function confirmPayment(paid: boolean, course: boolean, vip: boolean) {\n"
        "  if (paid) return;\n"
        "  if (course) enroll();\n"
        "  if (vip) extend();\n"
        "  await Promise.all([sendMail(), updateDb()]);\n"
        "}\n",
        encoding="utf-8",
    )
    store, res, _ = index_project(tmp_path)
    assert res.state == "hoan_tat"

    traced = trace_flow_data(
        store,
        entry="payment.ts::confirmPayment#function",
        root=tmp_path,
        view="code_order",
        include_guards=True,
        include_effects=True,
    )
    by_target = {
        s["node"]["label"].removesuffix("()"): s
        for s in traced["steps"]
        if s["caller"] is not None
    }
    assert by_target["enroll"]["guard_expression"] == "!paid && course"
    assert by_target["extend"]["guard_expression"] == "!paid && vip"
    assert "!course" not in (by_target["extend"]["guard_expression"] or "")
    assert len(traced["parallel_groups"]) == 1
    pg = traced["parallel_groups"][0]
    assert pg["kind"] == "Promise.all"
    assert pg["ordered"] is False
    assert {m["label"].removesuffix("()") for m in pg["members"]} == {"sendMail", "updateDb"}
    assert any(e["category"] == "db" and e["label"].removesuffix("()") == "enroll" for e in traced["effects"])
    assert any(e["category"] == "event" and e["label"].removesuffix("()") == "sendMail" for e in traced["effects"])


def test_trace_flow_ast_parse_error_keeps_code_order_with_missing_reason(tmp_path, index_project):
    from nexgraph_engine.analysis.flows.query import trace_flow_data

    (tmp_path / "helper.ts").write_text("export function work() { return 1; }\n", encoding="utf-8")
    (tmp_path / "broken.ts").write_text(
        "import { work } from './helper';\n"
        "export function mainFlow() {\n"
        "  work();\n"
        "  const broken = ;\n"
        "}\n",
        encoding="utf-8",
    )
    store, res, _ = index_project(tmp_path)
    assert res.state == "hoan_tat"

    traced = trace_flow_data(
        store,
        entry="broken.ts::mainFlow#function",
        root=tmp_path,
        view="code_order",
        include_guards=True,
    )
    assert traced["view"] == "code_order"
    assert len(traced["call_sites"]) >= 1
    assert any(m["reason"] == "ast_parse_error" for m in traced["missing_reasons"])


def test_semantic_twin_deterministic_and_separates_ai_summary(tmp_path, index_project):
    import pytest
    from nexgraph_engine.analysis.flows.twin import build_file_semantic_twin, build_semantic_twin
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.core.errors import ApiError

    (tmp_path / "service.py").write_text(
        "def enroll():\n"
        "    return 1\n\n"
        "def extend():\n"
        "    return 2\n\n"
        "def confirm_payment(paid: bool, course: bool, vip: bool):\n"
        '    """Xác nhận thanh toán và cấp quyền học."""\n'
        "    if paid:\n"
        "        return\n"
        "    if course:\n"
        "        enroll()\n"
        "    if vip:\n"
        "        extend()\n",
        encoding="utf-8",
    )
    (tmp_path / "caller.py").write_text(
        "from service import confirm_payment\n"
        "def checkout():\n"
        "    return confirm_payment(False, True, True)\n",
        encoding="utf-8",
    )
    store, res, _ = index_project(tmp_path)
    assert res.state == "hoan_tat"

    twin_plain = build_semantic_twin(store, "service.py::confirm_payment#function", root=tmp_path)
    assert twin_plain["provenance"] == "deterministic"
    assert twin_plain["stale"] is False
    assert twin_plain["deterministic"]["docstring"] == "Xác nhận thanh toán và cấp quyền học."
    assert "caller.py::checkout#function" in twin_plain["deterministic"]["caller_ids"]
    blocks = twin_plain["deterministic"]["blocks"]
    assert len(blocks) == 3
    assert blocks[1]["guard_expression"] == "!paid && course"
    assert blocks[2]["guard_expression"] == "!paid && vip"
    assert twin_plain["ai_summary"]["present"] is False
    assert twin_plain["ai_summary"]["provenance"] == "nex_optional"
    assert twin_plain["ai_summary"]["text"] is None

    twin_with_ai = build_semantic_twin(
        store,
        "service.py::confirm_payment#function",
        root=tmp_path,
        nex_summary={"text": "Nex tóm tắt bổ sung.", "model": "test-model"},
    )
    assert twin_with_ai["ai_summary"]["present"] is True
    assert twin_with_ai["ai_summary"]["text"] == "Nex tóm tắt bổ sung."
    assert "Nex tóm tắt bổ sung" not in twin_with_ai["deterministic"]["summary"]
    assert all("Nex tóm tắt bổ sung" not in b["summary"] for b in twin_with_ai["deterministic"]["blocks"])

    file_twin = build_file_semantic_twin(store, "service.py", root=tmp_path)
    assert file_twin["file"] == "service.py"
    assert file_twin["stale"] is False
    assert len(file_twin["blocks"]) >= 3

    # SourcePolicy chặn tệp bị loại trừ
    policy = SourcePolicy(tmp_path, ["service.py"])
    with pytest.raises(ApiError) as exc_info:
        build_semantic_twin(store, "service.py::confirm_payment#function", root=tmp_path, source=policy)
    assert exc_info.value.status == 403

    # Đổi file trên đĩa -> phát hiện lệch revision
    (tmp_path / "service.py").write_text(
        (tmp_path / "service.py").read_text(encoding="utf-8") + "\n# dirty edit\n",
        encoding="utf-8",
    )
    stale_twin = build_semantic_twin(store, "service.py::confirm_payment#function", root=tmp_path)
    assert stale_twin["stale"] is True
    assert stale_twin["missing_reason"] == "revision_mismatch"
