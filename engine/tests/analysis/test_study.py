"""Kiểm thử lộ trình học dự án, quiz tất định, thuật ngữ và tiến độ `tien_do_hoc` (`analysis/study/builder.py`)."""
from __future__ import annotations

import json
import uuid
from pathlib import Path

from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.study.builder import build_feature_lessons, build_study_plan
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
