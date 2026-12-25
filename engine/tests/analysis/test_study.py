"""Kiểm thử lộ trình học dự án, quiz tất định, thuật ngữ và tiến độ `tien_do_hoc` (`analysis/study/builder.py`)."""
from __future__ import annotations

import json
import uuid
from pathlib import Path

from nexgraph_engine.analysis.arch.map import build_community_guide
from nexgraph_engine.analysis.query.explore import explore
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.study.builder import (
    EVIDENCE_SOURCES,
    build_behavior_challenges,
    build_feature_lessons,
    build_local_wiki,
    build_study_plan,
    grade_behavior_challenge,
    mark_stale_wiki_pages,
)
from nexgraph_engine.analysis.tour.build import compute_graph_revision
from nexgraph_engine.core.schema.db import open_app_db
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _build_sample_project(root: Path) -> None:
    _write(root, "db/schema.sql", "CREATE TABLE public.orders (id uuid PRIMARY KEY, total integer NOT NULL);\n")
    _write(
        root,
        "src/app.py",
        (
            "from fastapi import FastAPI\n"
            "from src.service import OrderService\n\n"
            "app = FastAPI()\n\n"
            "@app.post('/orders')\n"
            "def create_order_route(payload):\n"
            "    svc = OrderService()\n"
            "    return svc.place_order(payload)\n\n"
            "def main():\n"
            "    return create_order_route({'id': '1'})\n"
        ),
    )
    _write(
        root,
        "src/service.py",
        (
            "from src.repo import save_order\n\n"
            "class OrderService:\n"
            '    """Quản lý nghiệp vụ đặt hàng và kiểm tra tồn kho."""\n\n'
            "    def place_order(self, payload):\n"
            "        return save_order(payload)\n"
        ),
    )
    _write(
        root,
        "src/repo.py",
        (
            "def save_order(payload, conn=None):\n"
            "    return conn.execute('INSERT INTO orders (id, total) VALUES (?, ?)', payload)\n"
        ),
    )
    _write(root, "tests/test_order.py", "from src.service import OrderService\n\ndef test_place():\n    assert OrderService is not None\n")
    _write(
        root,
        "secrets/credentials.py",
        (
            "class SecretVault:\n"
            '    """Khoá bí mật không bao giờ được lọt vào glossary hay quiz."""\n'
            "    pass\n"
        ),
    )


def test_study_plan_stages_quizzes_glossary_and_keep_file(tmp_path: Path, index_project) -> None:
    root = tmp_path / "study_shop"
    _build_sample_project(root)
    store, _, _ = index_project(root)
    store.conn.execute(
        "UPDATE nut SET tai_lieu = ? WHERE nhan = 'OrderService'",
        ("Quản lý nghiệp vụ đặt hàng và kiểm tra tồn kho.",),
    )
    store.conn.execute(
        "UPDATE nut SET tai_lieu = ? WHERE nhan = 'SecretVault'",
        ("Khoá bí mật không bao giờ được lọt vào glossary.",),
    )
    store.conn.commit()
    policy = SourcePolicy(root, store.last_exclude())

    plan1 = build_study_plan(store, root, keep_file=policy.allows, lang="vi")
    plan2 = build_study_plan(store, root, keep_file=policy.allows, lang="vi")
    assert plan1 == plan2

    # 5 exact stages in order
    stage_ids = [s["id"] for s in plan1["stages"]]
    assert stage_ids == ["tong_quan", "diem_vao", "luong_chinh", "du_lieu", "nang_cao"]

    total_quizzes = 0
    for stage in plan1["stages"]:
        assert stage["title"]
        assert stage["description"]
        assert isinstance(stage["items"], list)
        for item in stage["items"]:
            assert item["file"]
            assert isinstance(item["line"], int) and item["line"] >= 1
            assert "secrets/" not in item["file"]
        for q in stage["quiz"]:
            total_quizzes += 1
            assert q["question"]
            assert len(q["options"]) == 4
            assert len(set(q["options"])) == 4
            assert isinstance(q["correct_index"], int) and 0 <= q["correct_index"] < 4
            assert q["explanation"]
            assert q["evidence"]["file"]
            assert isinstance(q["evidence"]["line"], int) and q["evidence"]["line"] >= 1
            assert "secrets/" not in q["evidence"]["file"]

    assert total_quizzes >= 3

    # Glossary contains OrderService (with docstring), orders table, and route, but NOT SecretVault
    glossary_terms = {g["term"]: g for g in plan1["glossary"]}
    assert "OrderService" in glossary_terms
    assert "Quản lý nghiệp vụ đặt hàng" in glossary_terms["OrderService"]["definition"]
    assert any("orders" in term.lower() for term in glossary_terms)
    assert "SecretVault" not in glossary_terms

    dumped = json.dumps(plan1, ensure_ascii=False)
    assert "SecretVault" not in dumped
    assert "secrets/credentials.py" not in dumped
    assert plan1["progress"]["understood_pct"] == 0.0


def test_study_plan_merges_app_db_progress_and_english_lang(tmp_path: Path, index_project) -> None:
    root = tmp_path / "study_en"
    _build_sample_project(root)
    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())

    pid = str(uuid.uuid4())
    app_conn = open_app_db(tmp_path / "app.db")
    try:
        prefs = AppPrefsStore(app_conn)
        prefs.save_study_progress(pid, "tong_quan", "da_hieu", 100)
        prefs.save_study_progress(pid, "diem_vao", "da_hieu", 75)
        prefs.save_study_progress(pid, "luong_chinh", "dang_hoc", None)

        plan = build_study_plan(
            store,
            root,
            app_conn=app_conn,
            project_id=pid,
            keep_file=policy.allows,
            lang="en",
        )
    finally:
        app_conn.close()

    by_id = {s["id"]: s for s in plan["stages"]}
    assert by_id["tong_quan"]["status"] == "da_hieu"
    assert by_id["tong_quan"]["quiz_score"] == 100
    assert by_id["diem_vao"]["status"] == "da_hieu"
    assert by_id["diem_vao"]["quiz_score"] == 75
    assert by_id["luong_chinh"]["status"] == "dang_hoc"
    assert by_id["luong_chinh"]["quiz_score"] is None
    assert by_id["du_lieu"]["status"] == "chua_hoc"

    assert plan["progress"] == {
        "total_stages": 5,
        "completed_stages": 2,
        "in_progress_stages": 1,
        "understood_pct": 40.0,
    }
    assert plan["lang"] == "en"
    # Stage titles should be English
    assert by_id["tong_quan"]["title"] == "Project Overview"


def test_study_plan_handles_empty_project(tmp_path: Path, index_project) -> None:
    empty = tmp_path / "empty_proj"
    empty.mkdir()
    store, _, _ = index_project(empty)

    plan = build_study_plan(store, empty, lang="vi")
    assert [s["id"] for s in plan["stages"]] == [
        "tong_quan", "diem_vao", "luong_chinh", "du_lieu", "nang_cao"
    ]
    assert plan["glossary"] == []
    assert plan["progress"]["understood_pct"] == 0.0


def test_study_plan_redacts_flows_touching_disallowed_step_files(
    tmp_path: Path, index_project
) -> None:
    """[HIGH Security] Entry node in allowed file calling disallowed file via luong/buoc_luong must never leak."""
    root = tmp_path / "flow_policy_proj"
    _write(
        root,
        "src/main.ts",
        (
            "import { leak } from '../ignored_dir/leak';\n\n"
            "export function start() {\n"
            "    return leak();\n"
            "}\n"
        ),
    )
    _write(
        root,
        "ignored_dir/leak.py",
        (
            "def leak():\n"
            "    return helper_secret()\n\n"
            "def helper_secret():\n"
            "    return 'TOP_SECRET'\n"
        ),
    )
    store, _, _ = index_project(root)
    # Add .gitignore after indexing to simulate dynamic SourcePolicy / keep_file exclusion
    _write(root, ".gitignore", "ignored_dir/\n")

    # Ensure a flow exists from src/main.ts::start -> ignored_dir/leak.py::leak
    start_row = store.conn.execute(
        "SELECT n.ma_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = 'src/main.ts' AND n.nhan = 'start'"
    ).fetchone()
    leak_row = store.conn.execute(
        "SELECT n.ma_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = 'ignored_dir/leak.py' AND n.nhan = 'leak'"
    ).fetchone()
    assert start_row is not None and leak_row is not None
    start_pk, leak_pk = int(start_row["ma_nut"]), int(leak_row["ma_nut"])

    store.conn.execute("DELETE FROM luong")
    cur = store.conn.execute(
        "INSERT INTO luong (ma_nut_vao, ten, loai_vao, mo_ta_vao, so_buoc, so_tep, do_sau, diem)"
        " VALUES (?, 'start', 'main', 'src/main.ts', 2, 2, 1, 0.95)",
        (start_pk,),
    )
    flow_id = int(cur.lastrowid)
    store.conn.execute(
        "INSERT INTO buoc_luong (ma_luong, thu_tu, ma_nut, do_sau, ma_nut_goi, dong_bang_chung)"
        " VALUES (?, 0, ?, 0, NULL, NULL)",
        (flow_id, start_pk),
    )
    store.conn.execute(
        "INSERT INTO buoc_luong (ma_luong, thu_tu, ma_nut, do_sau, ma_nut_goi, dong_bang_chung)"
        " VALUES (?, 1, ?, 1, ?, 4)",
        (flow_id, leak_pk, start_pk),
    )
    store.conn.commit()

    policy = SourcePolicy(root, store.last_exclude())
    plan = build_study_plan(store, root, keep_file=policy.allows, lang="vi")
    dumped = json.dumps(plan, ensure_ascii=False)
    assert "leak" not in dumped
    assert "ignored_dir" not in dumped


def test_du_lieu_resolves_real_table_node_id_or_none(
    tmp_path: Path, index_project
) -> None:
    """[Reviewer #1] du_lieu items use real nut.id_nut from db_bang.ma_nut (or None when ma_nut is NULL)."""
    root = tmp_path / "table_node_id_proj"
    _write(
        root,
        "db/schema.sql",
        (
            "CREATE TABLE public.orders (id integer PRIMARY KEY);\n"
            "CREATE TABLE public.audit_items (id integer PRIMARY KEY);\n"
        ),
    )
    store, _, _ = index_project(root)

    # Set one db_bang row's ma_nut to NULL to verify both linked and unlinked tables
    orders_row = store.conn.execute(
        "SELECT b.ma_bang, n.id_nut FROM db_bang b LEFT JOIN nut n ON n.ma_nut = b.ma_nut"
        " WHERE b.ten_bang = 'orders'"
    ).fetchone()
    assert orders_row is not None and orders_row["id_nut"] is not None
    expected_orders_node_id = str(orders_row["id_nut"])

    store.conn.execute("UPDATE db_bang SET ma_nut = NULL WHERE ten_bang = 'audit_items'")
    store.conn.commit()

    plan = build_study_plan(store, root, lang="vi")
    du_lieu = next(s for s in plan["stages"] if s["id"] == "du_lieu")
    by_label = {item["label"]: item for item in du_lieu["items"]}

    assert by_label["public.orders"]["node_id"] == expected_orders_node_id
    assert not str(by_label["public.orders"]["node_id"]).startswith("db:")
    assert by_label["public.audit_items"]["node_id"] is None


def test_h01_feature_lessons_anchors_goals_and_source_policy(
    tmp_path: Path, index_project
) -> None:
    """H01: Bài học theo chức năng tạm thời sinh dải mã (`entry -> calls -> data -> tests`), có return_anchor và lọc SourcePolicy."""
    root = tmp_path / "h01_lessons"
    _build_sample_project(root)
    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())

    plan = build_study_plan(store, root, keep_file=policy.allows, lang="en")
    lessons = plan["feature_lessons"]
    assert isinstance(lessons, list) and len(lessons) >= 1
    assert lessons == build_feature_lessons(store, root, keep_file=policy.allows, lang="en")

    dumped = json.dumps(lessons, ensure_ascii=False)
    assert "secrets/" not in dumped
    assert "SecretVault" not in dumped

    first = lessons[0]
    assert first["ephemeral"] is True
    assert first["feature_id"] and first["title"]
    assert len(first["steps"]) >= 2

    phases = [st["phase"] for st in first["steps"]]
    assert phases[0] == "entry"
    assert any(p in ("calls", "data", "tests") for p in phases[1:])

    for idx, st in enumerate(first["steps"], start=1):
        assert st["step"] == idx
        assert st["node_id"]
        assert st["label"]
        assert st["file"]
        assert 1 <= st["line_start"] <= st["line_end"]
        assert st["purpose"]
        anchor = st["return_anchor"]
        assert anchor["feature_id"] == first["feature_id"]
        assert anchor["step"] == idx
        assert anchor["node_id"] == st["node_id"]
        assert anchor["file"] == st["file"]
        assert anchor["line_start"] == st["line_start"]
        assert anchor["line_end"] == st["line_end"]

    # Chuyển mục tiêu làm lại số bước 1..N và cập nhật return_anchor tương ứng
    debug_lessons = build_feature_lessons(
        store, root, feature_id=first["feature_id"], goal="debug", keep_file=policy.allows, lang="en"
    )
    modify_lessons = build_feature_lessons(
        store, root, feature_id=first["feature_id"], goal="modify", keep_file=policy.allows, lang="en"
    )
    assert len(debug_lessons) == 1 and len(modify_lessons) == 1
    assert [s["step"] for s in debug_lessons[0]["steps"]] == list(range(1, len(debug_lessons[0]["steps"]) + 1))
    assert [s["step"] for s in modify_lessons[0]["steps"]] == list(range(1, len(modify_lessons[0]["steps"]) + 1))
    assert all(
        s["return_anchor"]["step"] == s["step"]
        for s in debug_lessons[0]["steps"] + modify_lessons[0]["steps"]
    )

    # H01: mỗi feature lesson trả by_goal đủ 3 mục tiêu với thứ tự bước phân biệt
    by_goal = first["by_goal"]
    assert set(by_goal) == {"learn", "debug", "modify"}
    learn_ids = [s["node_id"] for s in by_goal["learn"]]
    debug_ids = [s["node_id"] for s in by_goal["debug"]]
    modify_ids = [s["node_id"] for s in by_goal["modify"]]
    assert learn_ids != debug_ids
    assert learn_ids != modify_ids
    assert debug_ids != modify_ids
    assert by_goal["learn"][0]["phase"] == "entry"
    assert by_goal["debug"][0]["phase"] == "calls"
    assert by_goal["modify"][0]["phase"] in ("tests", "entry")
    for goal_steps in by_goal.values():
        assert [s["step"] for s in goal_steps] == list(range(1, len(goal_steps) + 1))
        assert all(s["return_anchor"]["step"] == s["step"] for s in goal_steps)


def test_h03_local_wiki_offline_source_policy_and_selective_staleness(
    tmp_path: Path, index_project
) -> None:
    """H03: wiki cục bộ ngoại tuyến (synopsis, exports, deps, ADRs, vùng mù, wikilinks, backlinks) và đánh dấu cũ chọn lọc."""
    root = tmp_path / "wiki_proj"
    _write(root, "src/auth/login.py", "def authenticate(user):\n    return check_pw(user)\n\ndef check_pw(u):\n    return bool(u)\n")
    _write(root, "src/auth/session.py", "from src.auth.login import authenticate\n\ndef start_session(u):\n    return authenticate(u)\n")
    _write(root, "src/orders/checkout.py", "from src.auth.login import authenticate\n\ndef checkout(u):\n    return authenticate(u)\n")
    _write(root, "src/billing/invoice.py", "def render_invoice(amount):\n    return f'INV-{amount}'\n")
    _write(root, "secrets/vault.py", "def read_secret():\n    return 'TOP_SECRET'\n")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())

    # Tạo 3 cụm rõ ràng: C1 (auth), C2 (orders phụ thuộc auth), C3 (billing độc lập)
    store.conn.execute("DELETE FROM khoi_kien_truc")
    c_auth = int(store.conn.execute("INSERT INTO khoi_kien_truc (ten, do_gan_ket) VALUES ('Xác thực', 0.9)").lastrowid)
    c_orders = int(store.conn.execute("INSERT INTO khoi_kien_truc (ten, do_gan_ket) VALUES ('Đặt hàng', 0.85)").lastrowid)
    c_billing = int(store.conn.execute("INSERT INTO khoi_kien_truc (ten, do_gan_ket) VALUES ('Hoá đơn', 0.8)").lastrowid)

    for rel_prefix, cid in [("src/auth/", c_auth), ("src/orders/", c_orders), ("src/billing/", c_billing)]:
        store.conn.execute(
            "UPDATE nut SET ma_khoi = ? WHERE ma_tep IN (SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi LIKE ?)",
            (cid, f"{rel_prefix}%"),
        )
    auth_fn = store.get_node("src/auth/login.py::authenticate#function")
    assert auth_fn is not None
    store.conn.execute(
        "INSERT INTO ky_uc (loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon, trang_thai)"
        " VALUES ('decision', 'ADR-01: Bắt buộc kiểm tra token trước checkout', ?, NULL, 1000, 'nguoi_dung', 'hieu_luc')",
        (json.dumps([auth_fn.id]),),
    )
    store.conn.commit()

    # Dựng hoàn toàn offline (không có LLM)
    wiki = build_local_wiki(store, root, keep_file=policy.allows, lang="vi")
    assert wiki["offline"] is True
    assert "Secret" not in json.dumps(wiki, ensure_ascii=False)
    assert "secrets/" not in json.dumps(wiki, ensure_ascii=False)

    pages_by_cid = {p["community"]["id"]: p for p in wiki["pages"]}
    p_auth = pages_by_cid[f"com:{c_auth}"]
    p_orders = pages_by_cid[f"com:{c_orders}"]
    p_billing = pages_by_cid[f"com:{c_billing}"]

    assert p_auth["offline"] is True and p_auth["synopsis"]
    assert any(e["label"] == "authenticate" for e in p_auth["exports"])
    assert any("ADR-01" in a["title"] for a in p_auth["adrs"])
    assert any(bl["source_id"] == f"com:{c_orders}" for bl in p_auth["backlinks"])
    assert any(wl["target_id"] == f"com:{c_auth}" for wl in p_orders["wikilinks"])
    assert isinstance(p_auth["blind_spots"], list)
    assert set(p_auth["goal_views"]) == {"learn", "debug", "modify"}
    assert p_billing["stale"] is False
    assert all(p["stale"] is False for p in wiki["pages"])

    # Đổi tệp A (src/auth/login.py): chỉ trang phụ thuộc A (auth + orders) bị đánh dấu stale, billing giữ nguyên sạch!
    _write(root, "src/auth/login.py", "def authenticate(user):\n    return bool(user)\n")
    wiki_after = build_local_wiki(store, root, keep_file=policy.allows, lang="vi")
    after_by_cid = {p["community"]["id"]: p for p in wiki_after["pages"]}
    assert after_by_cid[f"com:{c_auth}"]["stale"] is True
    assert after_by_cid[f"com:{c_orders}"]["stale"] is True
    assert after_by_cid[f"com:{c_billing}"]["stale"] is False

    # Kiểm helper mark_stale_wiki_pages & build_community_guide trực tiếp
    marked = mark_stale_wiki_pages(wiki, ["src/auth/login.py"])
    assert set(marked["stale_pages"]) == {f"com:{c_auth}", f"com:{c_orders}"}
    guide = build_community_guide(
        store.conn, c_auth, root=root, keep_file=policy.allows, changed_files={"src/auth/login.py"}
    )
    assert guide["stale"] is True and "src/auth/login.py" in guide["stale_files"]


def test_h04_behavior_challenges_all_7_sources_blinded_and_revision_suspend(
    tmp_path: Path, index_project
) -> None:
    """H04: sinh đủ 7 nguồn bằng chứng, che tên symbol đáp án khỏi text/tooltip/aria-label/hint1, và tạm ngừng chấm khi đổi nguồn."""
    root = tmp_path / "challenge_proj"
    _write(root, "db/schema.sql", "CREATE TABLE public.orders (id uuid PRIMARY KEY, amount integer NOT NULL);\n")
    _write(
        root,
        "src/routes.py",
        (
            "from fastapi import FastAPI\n"
            "from src.service import process_checkout\n"
            "app = FastAPI()\n\n"
            "@app.post('/checkout')\n"
            "def checkout_endpoint(payload):\n"
            "    return process_checkout(payload)\n"
        ),
    )
    _write(
        root,
        "src/events.py",
        (
            "def on_payment_settled(evt):\n"
            "    msg = 'PAYMENT_SETTLED_EVENT_OK'\n"
            "    return msg\n"
        ),
    )
    _write(
        root,
        "src/service.py",
        (
            "from src.repo import insert_order\n\n"
            "def process_checkout(payload):\n"
            "    banner = 'ORDER_CHECKOUT_SUCCESS_TOKEN'\n"
            "    return insert_order(payload)\n"
        ),
    )
    _write(
        root,
        "src/repo.py",
        (
            "def insert_order(payload, conn=None):\n"
            "    return conn.execute('INSERT INTO orders (id, amount) VALUES (?, ?)', payload)\n"
        ),
    )
    _write(
        root,
        "tests/test_checkout.py",
        "from src.service import process_checkout\n\ndef test_checkout_ok():\n    assert process_checkout is not None\n",
    )
    _write(root, "secrets/credentials.py", "def hidden_key():\n    return 'SECRET'\n")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())

    # Thêm luồng event + ky_uc history để có đủ cả 7 nguồn bằng chứng
    evt_pk = store.pk_of("src/events.py::on_payment_settled#function")
    svc_pk = store.pk_of("src/service.py::process_checkout#function")
    svc_node = store.get_node("src/service.py::process_checkout#function")
    assert svc_node is not None
    store.conn.execute(
        "INSERT OR IGNORE INTO luong (ma_nut_vao, ten, loai_vao, mo_ta_vao, so_buoc, so_tep, do_sau, diem)"
        " VALUES (?, 'payment_settled', 'event', 'event:payment.settled', 2, 1, 1, 0.8)",
        (evt_pk,),
    )
    store.conn.execute(
        "INSERT INTO ky_uc (loai, noi_dung, node_ids_json, ket_qua, tao_luc, nguon, trang_thai)"
        " VALUES ('incident', 'Khắc phục lỗi lưu đơn trùng lặp', ?, NULL, 1200, 'nguoi_dung', 'hieu_luc')",
        (json.dumps([svc_node.id]),),
    )
    # Đảm bảo có cạnh TESTED_BY cho process_checkout
    test_row = store.conn.execute("SELECT ma_nut FROM nut WHERE nhan = 'test_checkout_ok' LIMIT 1").fetchone()
    assert test_row is not None
    test_pk = int(test_row[0])
    store.conn.execute(
        "INSERT OR IGNORE INTO canh (ma_nut_nguon, ma_nut_dich, loai_canh, muc_tin_cay, diem_tin_cay, nguon_goc)"
        " VALUES (?, ?, 'TESTED_BY', 'EXTRACTED', 1.0, 'ast')",
        (svc_pk, test_pk),
    )
    store.conn.commit()

    challenges = build_behavior_challenges(store, root, keep_file=policy.allows, lang="vi")
    kinds = {c["evidence_kind"] for c in challenges}
    assert kinds == set(EVIDENCE_SOURCES)

    dumped = json.dumps(challenges, ensure_ascii=False)
    assert "hidden_key" not in dumped
    assert "secrets/" not in dumped

    for ch in challenges:
        ans_id = ch["answer_node_id"]
        ans_label = ch["answer_label"]
        assert ans_id and ans_label
        # Tên symbol đáp án KHÔNG được lộ qua title, prompt, tooltip, aria_label hay gợi ý mức 1!
        for field in (ch["title"], ch["prompt"], ch["tooltip"], ch["aria_label"], ch["hints"][0]["text"]):
            assert ans_label.lower() not in field.lower(), (ch["evidence_kind"], field)

    # Chấm đúng theo ID khi revision khớp
    first = challenges[0]
    ok_grade = grade_behavior_challenge(store, root, first, first["answer_node_id"], keep_file=policy.allows)
    assert ok_grade["graded"] is True and ok_grade["correct"] is True

    wrong_grade = grade_behavior_challenge(store, root, first, "non-existent-id", keep_file=policy.allows)
    assert wrong_grade["graded"] is True and wrong_grade["correct"] is False

    # Đổi revision hoặc thiếu bằng chứng -> TẠM NGỪNG chấm, tuyệt đối không chấm sai!
    rev_changed = grade_behavior_challenge(
        store, root, first, "wrong", current_revision="rev:999:changed", keep_file=policy.allows
    )
    assert rev_changed["status"] == "grading_suspended"
    assert rev_changed["graded"] is False
    assert rev_changed["correct"] is None

    insufficient = grade_behavior_challenge(
        store, root, {**first, "has_sufficient_evidence": False}, "wrong", keep_file=policy.allows
    )
    assert insufficient["status"] == "grading_suspended"
    assert insufficient["graded"] is False
    assert insufficient["correct"] is None

    # Đổi tệp nguồn trên đĩa -> tạm ngừng chấm (cả khi có file_hash lẫn khi challenge thiếu file_hash/dùng tep.ma_bam + source_file)
    target_path = root / first["answer_file"]
    target_path.write_text(target_path.read_text(encoding="utf-8") + "\n# modified\n", encoding="utf-8")
    disk_changed = grade_behavior_challenge(store, root, first, first["answer_node_id"], keep_file=policy.allows)
    assert disk_changed["status"] == "grading_suspended"
    assert disk_changed["graded"] is False
    assert disk_changed["reason"] == "source_revision_changed"

    no_hash_challenge = {
        "id": first["id"],
        "answer_node_id": first["answer_node_id"],
        "source_file": first["answer_file"],
        "source_revision": first["source_revision"],
        "has_sufficient_evidence": True,
    }
    disk_changed_no_hash = grade_behavior_challenge(
        store, root, no_hash_challenge, first["answer_node_id"], keep_file=policy.allows
    )
    assert disk_changed_no_hash["status"] == "grading_suspended"
    assert disk_changed_no_hash["graded"] is False
    assert disk_changed_no_hash["reason"] == "source_revision_changed"


def test_h04_explore_intent_study_blinds_level1_and_explains_on_reveal(
    tmp_path: Path, index_project
) -> None:
    """H04: nexgraph_explore(intent='study') che tên đáp án ở gợi ý mức 1 và giải thích bằng chứng sau khi mở."""
    root = tmp_path / "explore_study"
    _build_sample_project(root)
    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())

    # Mức 1 chưa mở đáp án: không lộ `place_order` trong current_hint hay items[0].node.label
    target_row = store.conn.execute(
        "SELECT id_nut FROM nut WHERE nhan = 'place_order' LIMIT 1"
    ).fetchone()
    assert target_row is not None
    target_nid = str(target_row[0])

    res_l1 = explore(
        store,
        root,
        "quản lý đặt hàng",
        ui_anchors=[{"kind": "node", "node_id": target_nid}],
        source=policy,
        intent="study",
        hint_level=1,
        revealed=False,
    )
    guidance_l1 = res_l1["study_guidance"]
    assert guidance_l1["intent"] == "study"
    assert guidance_l1["hint_level"] == 1
    assert guidance_l1["revealed"] is False
    assert guidance_l1["target_node_id"].startswith("study:target:")
    assert guidance_l1["target_node_id"] != target_nid
    assert guidance_l1["evidence_explanation"] is None
    assert "place_order" not in (guidance_l1["current_hint"] or "").lower()
    assert res_l1["items"][0]["node"]["id"] == guidance_l1["target_node_id"]
    assert res_l1["items"][0]["node"]["label"] == "[ẩn định danh]"
    assert res_l1["items"][0]["node"]["file"] == "[ẩn định danh]"
    assert res_l1["items"][0]["code"]["file"] == "[ẩn định danh]"
    assert "place_order" not in res_l1["items"][0]["code"]["text"].lower()
    assert "place_order" not in json.dumps(res_l1, ensure_ascii=False).lower()

    # Sau khi chọn/mở đáp án (`revealed=True`): trả đầy đủ định danh, tệp, bằng chứng + giải thích
    res_rev = explore(
        store,
        root,
        "quản lý đặt hàng",
        ui_anchors=[{"kind": "node", "node_id": target_nid}],
        source=policy,
        intent="study",
        hint_level=3,
        revealed=True,
    )
    guidance_rev = res_rev["study_guidance"]
    assert guidance_rev["revealed"] is True
    assert guidance_rev["target_node_id"] == target_nid
    assert isinstance(guidance_rev["evidence_explanation"], list)
    assert len(guidance_rev["evidence_explanation"]) >= 1
    assert res_rev["items"][0]["node"]["id"] == target_nid
    assert res_rev["items"][0]["node"]["label"] == "place_order"
    assert res_rev["items"][0]["node"]["file"] == "src/service.py"
    assert compute_graph_revision(store).startswith("rev:")
