from nexgraph_engine.analysis.tour.build import build_tour


def test_tour_of_flow_app(copy_fixture, index_project):
    store, _, _ = index_project(copy_fixture("flow_app"))
    steps = build_tour(store)["steps"]
    assert [s["order"] for s in steps] == list(range(1, len(steps) + 1)) and len(steps) <= 10
    first = steps[0]
    assert (first["kind"], first["title"], first["node"]["id"]) == ("entry", "Điểm khởi động", "app.py::main#function")
    assert first["body"] == "main trong app.py là nơi chương trình bắt đầu. Từ đây có 4 bước gọi tiếp qua 3 tệp."
    flows = [s for s in steps if s["kind"] == "flow"]
    assert len(flows) == 1
    assert flows[0]["title"] == "Luồng login"
    assert flows[0]["body"] == 'Điểm vào app.post("/auth/login"). Luồng đi qua 6 bước trong 3 tệp, kết thúc ở hash_password.'
    assert flows[0]["flow_id"] is not None and flows[0]["block_id"] is None
    hub = next(s for s in steps if s["kind"] == "hub")
    assert hub["node"]["kind"] in ("function", "method", "class") and not hub["node"]["is_test"]
    tests = steps[-1]
    assert tests["kind"] == "tests" and tests["body"] == "1 tệp kiểm thử, 1 hàm và lớp đã có test trỏ tới."
    # M1 (review 23/11): nhãn cụm đã có tiền tố "Cụm" thì không ghép thêm lần nữa.
    community = next(s for s in steps if s["kind"] == "community")
    assert community["title"] == "Cụm quanh service.py" and "Cụm Cụm" not in community["title"]


def test_tour_is_deterministic(copy_fixture, index_project):
    store, _, _ = index_project(copy_fixture("flow_app"))
    assert build_tour(store) == build_tour(store)


def test_tour_of_project_without_calls_is_empty(tmp_path, index_project):
    (tmp_path / "a.py").write_text("X = 1\n")
    store, _, _ = index_project(tmp_path)
    assert build_tour(store) == {"steps": []}


def test_tour_route(api, pid_flow):
    r = api.get(f"/v1/projects/{pid_flow}/tour")
    assert r.status_code == 200 and r.json()["steps"][0]["kind"] == "entry"


def test_tour_in_english(copy_fixture, index_project):
    """A6 #2: Tour phải theo ngôn ngữ UI; `lang=en` không được còn câu tiếng Việt."""
    import json
    store, _, _ = index_project(copy_fixture("flow_app"))
    steps = build_tour(store, lang="en")["steps"]
    first = steps[0]
    assert (first["title"], first["body"]) == (
        "Entry point", "main in app.py is where the program starts. From here 4 calls continue through 3 files.")
    flow = next(s for s in steps if s["kind"] == "flow")
    assert flow["title"] == "Flow login"
    assert flow["body"] == 'Entry point app.post("/auth/login"). The flow goes through 6 steps across 3 files and ends at hash_password.'
    community = next(s for s in steps if s["kind"] == "community")
    assert community["title"] == "Community: Cluster around service.py"
    assert community["body"] == "3 files are tightly coupled around service.py."
    assert next(s for s in steps if s["kind"] == "hub")["title"] == "Hotspot: login_user"
    assert steps[-1]["title"] == "Tests"
    assert steps[-1]["body"] == "1 test file, 1 function or class has tests pointing to it."
    # Không còn ký tự tiếng Việt nào trong toàn bộ tour.
    text = json.dumps(steps, ensure_ascii=False)
    assert not any(ch in text for ch in "ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ")


def test_tour_lang_vi_is_the_default(copy_fixture, index_project):
    store, _, _ = index_project(copy_fixture("flow_app"))
    assert build_tour(store, lang="vi") == build_tour(store)


def test_tour_route_accepts_lang(api, pid_flow):
    default = api.get(f"/v1/projects/{pid_flow}/tour").json()
    assert default["steps"][0]["title"] == "Điểm khởi động"
    en = api.get(f"/v1/projects/{pid_flow}/tour", params={"lang": "en"})
    assert en.status_code == 200 and en.json()["steps"][0]["title"] == "Entry point"
    bad = api.get(f"/v1/projects/{pid_flow}/tour", params={"lang": "fr"})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "bad_param"


def test_tour_english_plural_agreement(copy_fixture, index_project):
    """M4 (review 23/11): '1 test files'/'1 callers' sai số ít."""
    store, _, _ = index_project(copy_fixture("flow_app"))
    bodies = {s["title"]: s["body"] for s in build_tour(store, lang="en")["steps"]}
    assert bodies["Hotspot: books"] == "1 caller reaches books. Changes here have wide impact."
    assert bodies["Hotspot: login_user"] == "2 callers reach login_user. Changes here have wide impact."
    assert bodies["Tests"] == "1 test file, 1 function or class has tests pointing to it."


def test_tour_route_in_english_has_no_vietnamese(api, pid_flow):
    """rereview-45 Minor 1: tour EN không còn chuỗi Việt, kể cả nhãn cụm lưu tiếng Việt trong CSDL."""
    import json

    payload = api.get(f"/v1/projects/{pid_flow}/tour", params={"lang": "en"}).json()
    text = json.dumps(payload, ensure_ascii=False)
    assert "Cụm" not in text and "Cộng đồng" not in text
    assert "Điểm" not in text and "Kiểm thử" not in text
    assert not any(ch in text for ch in
                   "ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ")
    community = next(s for s in payload["steps"] if s["kind"] == "community")
    assert community["title"] == "Community: Cluster around service.py"


def test_community_label_covers_all_stored_forms():
    """Nhãn cụm engine lưu luôn là tiếng Việt (`Cụm quanh …`, `Cộng đồng N`, `Khác`) — EN phải dịch hết."""
    from nexgraph_engine.analysis.tour.build import _community_label

    assert _community_label("Cộng đồng 3", True) == "Community 3"
    assert _community_label("Khác", True) == "Other"
    assert _community_label("Cụm quanh service.py", True) == "Cluster around service.py"
    assert _community_label("Cộng đồng 3", False) == "Cộng đồng 3"
    assert _community_label("Khác", False) == "Khác"


def test_community_label_does_not_double_prefix():
    from nexgraph_engine.analysis.tour.build import _community_label
    assert _community_label("Cụm quanh auth_service.dart", False) == "Cụm quanh auth_service.dart"
    assert _community_label("Cụm quanh auth_service.dart", True) == "Cluster around auth_service.dart"
    assert _community_label("service", False) == "Cụm service"


def test_feature_tour_ephemeral_code_range_and_source_policy(copy_fixture, index_project):
    """H01: Tour theo chức năng/mục tiêu tạo dải dòng + return_anchor tạm thời và ẩn tệp bị loại."""
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy
    from nexgraph_engine.analysis.tour.build import build_feature_tour

    root = copy_fixture("flow_app")
    (root / "secrets").mkdir(exist_ok=True)
    (root / "secrets" / "secret.py").write_text("def hidden_fn():\n    return 1\n", encoding="utf-8")
    store, _, _ = index_project(root)
    policy = SourcePolicy(root, store.last_exclude())

    flow_row = store.conn.execute("SELECT ma_luong FROM luong ORDER BY diem DESC LIMIT 1").fetchone()
    assert flow_row is not None
    flow_id = int(flow_row[0])

    tour_learn = build_feature_tour(store, flow_id=flow_id, goal="learn", keep_file=policy.allows, lang="en")
    tour_debug = build_tour(store, lang="en", flow_id=flow_id, goal="debug", keep_file=policy.allows)
    assert tour_learn["steps"] and tour_debug["steps"]
    assert [s["step"] for s in tour_learn["steps"]] == list(range(1, len(tour_learn["steps"]) + 1))
    assert [s["step"] for s in tour_debug["steps"]] == list(range(1, len(tour_debug["steps"]) + 1))

    for step in tour_learn["steps"]:
        assert step["node_id"]
        assert step["file"] and "secrets/" not in step["file"]
        assert 1 <= step["line_start"] <= step["line_end"]
        assert step["purpose"]
        anchor = step["return_anchor"]
        assert anchor["step"] == step["step"]
        assert anchor["node_id"] == step["node_id"]
        assert anchor["file"] == step["file"]
        assert anchor["line_start"] == step["line_start"]
        assert anchor["line_end"] == step["line_end"]


def test_feature_id_resolution_matches_target_flow_not_first_in_luong(copy_fixture, index_project):
    """H01: truyền feature_id (flow:<id>, entry:<id>, route ID, feature:<slug>) phải khớp đúng chức năng, không rơi về luồng đầu."""
    from nexgraph_engine.analysis.tour.build import build_feature_tour, build_tour

    store, _, _ = index_project(copy_fixture("flow_app"))
    flows = store.conn.execute(
        "SELECT l.ma_luong, l.ten, n.id_nut FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao ORDER BY l.diem DESC"
    ).fetchall()
    assert len(flows) >= 2
    # Chọn luồng KHÔNG phải luồng đầu tiên (e.g. 'books' hoặc 'main')
    non_first = next(r for r in flows[1:] if r["ten"] != flows[0]["ten"])
    target_fid = int(non_first["ma_luong"])
    target_entry = str(non_first["id_nut"])

    for fid_arg in (f"flow:{target_fid}", f"entry:{target_entry}", target_entry, str(non_first["ten"])):
        tour = build_tour(store, feature_id=fid_arg, lang="en")
        assert tour["flow_id"] == target_fid, fid_arg
        assert tour["steps"] and tour["steps"][0]["node_id"] == target_entry

    # feature_id không tồn tại phải trả steps rỗng thay vì âm thầm lấy luồng đầu tiên
    missing = build_feature_tour(store, feature_id="feature:does-not-exist", lang="en")
    assert missing["steps"] == []
    assert missing["flow_id"] is None


def _write_py(root, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_trail_rebind_requires_unique_match(tmp_path, index_project):
    """H02: di chuyển dòng & đổi tên tệp khớp duy nhất thì gắn lại; >= 2 ứng viên giữ ambiguous không đoán bừa."""
    from nexgraph_engine.analysis.tour.build import (
        build_trail_anchor,
        rebind_trail,
        resolve_trail_ambiguous_step,
    )
    from nexgraph_engine.core.schema.db import open_app_db
    from nexgraph_engine.storage.store.app_prefs_store import MAX_STAGE_ID, AppPrefsStore

    proj = tmp_path / "trail_proj"
    _write_py(
        proj,
        "src/entry.py",
        "from src.worker import process_order, audit_order\n\ndef handle_checkout(order):\n    if order:\n        return process_order(order)\n    return audit_order(order)\n",
    )
    _write_py(
        proj,
        "src/worker.py",
        "def process_order(order):\n    x = order\n    return x\n\ndef audit_order(order):\n    return {'ok': True}\n",
    )
    store1, _, _ = index_project(proj)
    app_conn = open_app_db(tmp_path / "app.db")
    prefs = AppPrefsStore(app_conn)
    pid = "11111111-1111-1111-1111-111111111111"

    try:
        a1 = build_trail_anchor(store1, "src/entry.py::handle_checkout#function", root=proj)
        a2 = build_trail_anchor(store1, "src/worker.py::process_order#function", root=proj)
        a3 = build_trail_anchor(store1, "src/worker.py::audit_order#function", root=proj)
        assert a1 is not None and a2 is not None and a3 is not None

        saved = prefs.save_trail(
            pid,
            {
                "id": "trail-checkout",
                "title": "Hành trình thanh toán",
                "steps": [
                    {"step_id": "s1", "order": 1, "title": "Entry", "notes": "Ghi chú 1", "anchor": a1, "node_id": a1["node_id"]},
                    {"step_id": "s2", "order": 2, "title": "Process", "notes": "Ghi chú 2", "anchor": a2, "node_id": a2["node_id"]},
                    {"step_id": "s3", "order": 3, "title": "Audit", "notes": "Ghi chú 3", "anchor": a3, "node_id": a3["node_id"]},
                ],
                "current_step": 1,
                "path": ["s1", "s2", "s3"],
                "viewport": {"zoom": 1.1, "x": 40, "y": 80},
                "filters": {"kind": "all", "goal": "learn"},
                "anchors": [a1, a2, a3],
                "notes": "Ghi chú người dùng",
            },
        )
        # Khoá tiến độ vẫn ngắn gọn trong giới hạn MAX_STAGE_ID
        prefs.save_study_progress(pid, "luong_chinh", "dang_hoc", None)
        assert all(len(r["stage_id"]) <= MAX_STAGE_ID for r in prefs.get_study_progress(pid))

        # 1) Chèn 3 dòng trước bước 2 -> rebuild -> vẫn gắn lại đúng symbol ở dòng mới
        _write_py(
            proj,
            "src/worker.py",
            "# line 1\n# line 2\n# line 3\ndef process_order(order):\n    x = order\n    return x\n\ndef audit_order(order):\n    return {'ok': True}\n",
        )
        store2, _, _ = index_project(proj)
        rebound_shifted = rebind_trail(store2, saved, root=proj, app_prefs=prefs, project_id=pid, save=True)
        assert len(rebound_shifted["steps"]) == 3
        assert rebound_shifted["steps"][1]["rebind_status"] == "rebound"
        assert rebound_shifted["steps"][1]["line_start"] == 4
        assert rebound_shifted["needs_resolution"] is False

        # 2) Đổi tên file worker.py -> worker_v2.py (chỉ có 1 ứng viên khớp content_digest) -> gắn lại thành công
        (proj / "src/worker.py").unlink()
        _write_py(
            proj,
            "src/worker_v2.py",
            "def process_order(order):\n    x = order\n    return x\n\ndef audit_order(order):\n    return {'ok': True}\n",
        )
        store3, _, _ = index_project(proj)
        rebound_renamed = rebind_trail(store3, rebound_shifted, root=proj, app_prefs=prefs, project_id=pid, save=True)
        assert rebound_renamed["steps"][1]["rebind_status"] == "rebound"
        assert rebound_renamed["steps"][1]["file"] == "src/worker_v2.py"

        # 3) Tạo hai bản giống hệt nhau ở hai tệp (xóa worker_v2.py, tạo copy_a.py và copy_b.py) -> mơ hồ (>= 2 ứng viên)
        (proj / "src/worker_v2.py").unlink()
        _write_py(proj, "src/copy_a.py", "def process_order(order):\n    x = order\n    return x\n")
        _write_py(proj, "src/copy_b.py", "def process_order(order):\n    x = order\n    return x\n")
        store4, _, _ = index_project(proj)
        ambig = rebind_trail(store4, rebound_renamed, root=proj, app_prefs=prefs, project_id=pid, save=True)
        assert len(ambig["steps"]) == 3
        assert ambig["current_step"] == 1  # Không tự nhảy bước khi mơ hồ
        step2 = ambig["steps"][1]
        assert step2["rebind_status"] == "ambiguous"
        assert step2["node_id"] is None
        assert len(step2["candidates"]) == 2
        assert ambig["needs_resolution"] is True
        assert ambig["notes"] == "Ghi chú người dùng"

        # Người dùng chọn ứng viên -> bước 2 trở lại bound
        resolved = resolve_trail_ambiguous_step(
            store4,
            ambig,
            1,
            step2["candidates"][0]["node_id"],
            root=proj,
            app_prefs=prefs,
            project_id=pid,
        )
        assert resolved["steps"][1]["rebind_status"] == "bound"
        assert resolved["steps"][1]["node_id"] == step2["candidates"][0]["node_id"]
    finally:
        app_conn.close()


def test_trail_rebind_fail_closed_local_vs_unknown_and_preserves_user_edits(tmp_path, index_project):
    """H02: fail-closed khi phạm vi là `local` / `unknown` (thiếu độ phủ cú pháp) và bảo toàn chỉnh sửa tay."""
    from nexgraph_engine.analysis.tour.build import build_trail_anchor, rebind_trail
    from nexgraph_engine.core.schema.db import open_app_db
    from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore

    proj = tmp_path / "scope_proj"
    _write_py(proj, "src/mod_a.py", "def helper():\n    return 1\n")
    _write_py(proj, "src/mod_b.py", "def outer():\n    def helper():\n        return 2\n    return helper()\n")
    store, _, _ = index_project(proj)

    # Tạo bản ghi với anchor local và anchor module ở tệp đang có lỗi parse_partial (unknown)
    local_anchor = {
        "node_id": "src/mod_a.py::fn.helper#function",
        "file": "src/mod_a.py",
        "kind": "function",
        "name": "helper",
        "content_digest": "",
        "scope": "local",
        "enclosing": "src/mod_a.py::outer_a#function",
        "revision": "old-rev",
    }
    unknown_anchor = {
        "node_id": "src/mod_a.py::helper#function",
        "file": "src/mod_a.py",
        "kind": "function",
        "name": "helper",
        "content_digest": "",
        "scope": "unknown",
        "revision": "old-rev",
    }

    # Gắn lỗi phân tích vào src/mod_a.py -> mất độ phủ cú pháp -> phải fail-closed
    tep_a = store.conn.execute("SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi = 'src/mod_a.py'").fetchone()[0]
    store.conn.execute(
        "INSERT INTO loi_phan_tich (ma_tep, loai, chi_tiet) VALUES (?, 'parse_partial', 'line 1')",
        (tep_a,),
    )
    store.conn.commit()

    app_conn = open_app_db(tmp_path / "app.db")
    prefs = AppPrefsStore(app_conn)
    pid = "22222222-2222-2222-2222-222222222222"
    try:
        mod_a_anchor = build_trail_anchor(store, "src/mod_a.py::helper#function", root=proj)
        assert mod_a_anchor is not None and mod_a_anchor["scope"] == "unknown"

        trail = prefs.save_trail(
            pid,
            {
                "id": "trail-scope",
                "title": "Ban đầu",
                "steps": [
                    {"step_id": "local_step", "order": 1, "title": "Local", "notes": "Ghi chú gốc", "anchor": local_anchor},
                    {"step_id": "unk_step", "order": 2, "title": "Unknown", "notes": "Giữ nguyên", "anchor": unknown_anchor},
                ],
                "current_step": 0,
                "notes": "Ghi chú ban đầu",
            },
        )
        # Người dùng sửa tay ngoài luồng với timestamp mới hơn
        stale_snapshot = dict(trail)
        prefs.save_trail(
            pid,
            {
                **trail,
                "title": "Tiêu đề đã sửa tay",
                "notes": "Ghi chú tay mới",
                "steps": [
                    {**trail["steps"][0], "notes": "Sửa tay bước 1"},
                    trail["steps"][1],
                ],
                "user_edited_at": trail["user_edited_at"] + 10_000,
            },
            expected_revision=trail["revision"],
            is_user_edit=True,
        )

        # Rebind trên bản snapshot cũ không được tự gắn sai local/unknown và không được ghi đè sửa tay mới
        rebound = rebind_trail(store, stale_snapshot, root=proj, app_prefs=prefs, project_id=pid, save=True)
        assert rebound["steps"][0]["rebind_status"] == "missing"
        assert rebound["steps"][0]["node_id"] is None
        assert rebound["steps"][1]["rebind_status"] == "missing"
        assert rebound["steps"][1]["node_id"] is None
        assert rebound["steps"][1]["rebind_reason"] == "unknown_syntax_coverage"
        assert rebound["title"] == "Tiêu đề đã sửa tay"
        assert rebound["notes"] == "Ghi chú tay mới"
        assert rebound["steps"][0]["notes"] == "Sửa tay bước 1"
    finally:
        app_conn.close()


def test_feature_tour_attaches_g011_branch_condition_and_g006_stop_boundary(tmp_path, index_project):
    """H02 + G011/G006: bước tour theo chức năng gắn nhãn điều kiện nhánh và điểm dừng biên khi có."""
    from nexgraph_engine.analysis.tour.build import build_feature_tour

    proj = tmp_path / "branch_stop"
    _write_py(
        proj,
        "src/flow.py",
        "def start_flow(flag, cb):\n    if flag:\n        return run_branch(cb)\n    return None\n\ndef run_branch(cb):\n    return cb()\n",
    )
    store, _, _ = index_project(proj)
    start_pk = store.pk_of("src/flow.py::start_flow#function")
    branch_pk = store.pk_of("src/flow.py::run_branch#function")

    # Đảm bảo cạnh có nhãn điều khiển `maybe` (G011) và tham chiếu chưa phân giải (G006)
    store.conn.execute(
        "UPDATE canh SET nhan_dieu_khien = 'maybe' WHERE ma_nut_nguon = ? AND ma_nut_dich = ?",
        (start_pk, branch_pk),
    )
    store.conn.execute(
        "INSERT OR IGNORE INTO tham_chieu_chua_phan_giai (ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot, trang_thai)"
        " VALUES (?, 'cb()', 'CALLS', 7, 11, 'that_bai')",
        (branch_pk,),
    )
    store.conn.commit()

    tour = build_feature_tour(store, entry_node_id="src/flow.py::start_flow#function", lang="vi")
    by_nid = {s["node_id"]: s for s in tour["steps"]}
    branch_step = by_nid["src/flow.py::run_branch#function"]
    assert branch_step["branch_condition"]["control_label"] == "maybe"
    assert branch_step["stop_boundary"]["reason"] == "unresolved_reference"
    assert branch_step["stop_boundary"]["ref_name"] == "cb()"


def test_trail_http_enriches_partial_anchor_and_rebind_ambiguous_on_rename(api, tmp_path):
    """H02: POST/PUT /study/trails tự điền content_digest/scope từ build_trail_anchor khi step.anchor thiếu,
    và đổi tên tệp + tạo 2 bản trùng tên trả rebind_status='ambiguous' với 2 ứng viên."""
    proj = tmp_path / "http_trail_ambig"
    _write_py(
        proj,
        "src/entry.py",
        "from src.worker import process_task\n\ndef run_job(x):\n    return process_task(x)\n",
    )
    _write_py(
        proj,
        "src/worker.py",
        "def process_task(x):\n    return x + 1\n",
    )
    pid = api.open(proj)["project_id"]
    assert api.index(pid)["state"] == "done"

    task_nid = "src/worker.py::process_task#function"
    # Giả lập payload giống TourPanel.tsx: có `anchors` và `step.anchor` thiếu content_digest
    created = api.post(
        f"/v1/projects/{pid}/study/trails",
        json={
            "id": "trail-partial-anchor",
            "title": "Hành trình từ UI",
            "steps": [
                {
                    "step_id": "s1",
                    "order": 1,
                    "title": "Worker",
                    "node_id": task_nid,
                    "file": "src/worker.py",
                    "kind": "function",
                    "name": "process_task",
                    "anchor": {"node_id": task_nid, "file": "src/worker.py", "kind": "function", "name": "process_task"},
                }
            ],
            "current_step": 0,
            "path": [task_nid],
            "anchors": [{"node_id": task_nid, "file": "src/worker.py", "kind": "function", "name": "process_task"}],
        },
    )
    assert created.status_code == 200, created.text
    saved = created.json()
    step_anchor = saved["steps"][0]["anchor"]
    assert step_anchor["content_digest"]
    assert saved["anchors"][0]["content_digest"] == step_anchor["content_digest"]

    # PUT cũng phải tự điền anchor nếu bước mới thêm thiếu content_digest/kind/name/file
    updated = api.client.put(
        f"/v1/projects/{pid}/study/trails/trail-partial-anchor",
        json={
            "title": "Hành trình từ UI (v2)",
            "steps": [{"step_id": "s1", "order": 1, "title": "Worker", "node_id": task_nid, "anchor": {"node_id": task_nid}}],
            "current_step": 0,
            "path": [task_nid],
            "expected_revision": saved["revision"],
        },
        headers=api.headers,
    )
    assert updated.status_code == 200, updated.text
    upd_anchor = updated.json()["steps"][0]["anchor"]
    assert upd_anchor["content_digest"] and upd_anchor["kind"] == "function" and upd_anchor["file"] == "src/worker.py"

    # Đổi tên worker.py (xoá file cũ) và tạo 2 bản trùng tên giống nhau ở copy_1.py và copy_2.py -> rebind phải ra ambiguous (2 ứng viên)
    (proj / "src" / "worker.py").unlink()
    _write_py(proj, "src/copy_1.py", "def process_task(x):\n    return x + 1\n")
    _write_py(proj, "src/copy_2.py", "def process_task(x):\n    return x + 1\n")
    assert api.index(pid)["state"] == "done"

    rebound = api.post(f"/v1/projects/{pid}/study/trails/trail-partial-anchor/rebind")
    assert rebound.status_code == 200, rebound.text
    step = rebound.json()["steps"][0]
    assert step["rebind_status"] == "ambiguous"
    assert len(step["candidates"]) == 2
    assert {c["file"] for c in step["candidates"]} == {"src/copy_1.py", "src/copy_2.py"}


def test_rebind_trail_ambiguous_on_same_kind_name_without_digest_while_local_fail_closed(tmp_path, index_project):
    """H02: khi tệp cũ đổi tên và có >= 2 nút khác khớp (kind, name) dù thiếu digest vẫn trả ambiguous; local vẫn fail-closed."""
    from nexgraph_engine.analysis.tour.build import rebind_trail

    proj = tmp_path / "ambig_no_digest"
    _write_py(proj, "src/dup_a.py", "def shared_fn():\n    return 1\n")
    _write_py(proj, "src/dup_b.py", "def shared_fn():\n    return 2\n")
    _write_py(proj, "src/outer.py", "def wrap():\n    def other_local():\n        return 3\n    return other_local()\n")
    store, _, _ = index_project(proj)

    trail = {
        "id": "t-nodigest",
        "title": "Test",
        "steps": [
            {
                "step_id": "s1",
                "order": 1,
                "title": "Module dup",
                "anchor": {
                    "node_id": "src/removed.py::shared_fn#function",
                    "file": "src/removed.py",
                    "kind": "function",
                    "name": "shared_fn",
                    "content_digest": "",
                    "scope": "module",
                    "revision": "old",
                },
            },
            {
                "step_id": "s2",
                "order": 2,
                "title": "Local fail-closed",
                "anchor": {
                    "node_id": "src/removed.py::wrap.shared_fn#function",
                    "file": "src/removed.py",
                    "kind": "function",
                    "name": "shared_fn",
                    "content_digest": "",
                    "scope": "local",
                    "enclosing": "src/removed.py::wrap#function",
                    "revision": "old",
                },
            },
        ],
        "current_step": 0,
    }
    res = rebind_trail(store, trail, root=proj)
    assert res["steps"][0]["rebind_status"] == "ambiguous"
    assert len(res["steps"][0]["candidates"]) == 2
    assert res["steps"][1]["rebind_status"] == "missing"
    assert res["steps"][1]["rebind_reason"] == "fail_closed_local_scope"


def test_build_tour_and_feature_tour_attach_g011_and_g006_from_flows_on_ts(tmp_path, index_project):
    """H02 + G011/G006: build_tour(store, root=root) và build_feature_tour(store, root=root) gắn branch_condition & stop_boundary từ flows/call_sites."""
    from nexgraph_engine.analysis.tour.build import build_feature_tour, build_tour

    proj = tmp_path / "ts_tour_g011_g006"
    _write_py(
        proj,
        "src/auth.controller.ts",
        (
            "import { AuthService } from './auth.service';\n"
            "export class AuthController {\n"
            "  constructor(private readonly svc: AuthService) {}\n"
            "  async signIn(email: string) {\n"
            "    return await this.svc.validateUser(email);\n"
            "  }\n"
            "}\n"
            "export async function bootstrap() {\n"
            "  return new AuthController(new AuthService()).signIn('a@b.c');\n"
            "}\n"
        ),
    )
    _write_py(
        proj,
        "src/auth.service.ts",
        (
            "export class AuthService {\n"
            "  async validateUser(email: string) {\n"
            "    if (!email) throw new Error('missing');\n"
            "    return externalLookup(email);\n"
            "  }\n"
            "}\n"
        ),
    )
    store, _, _ = index_project(proj)

    tour = build_tour(store, root=proj)
    assert tour["steps"]
    assert any(s.get("branch_condition") is not None for s in tour["steps"])
    assert any(s.get("stop_boundary") is not None for s in tour["steps"])

    ft = build_feature_tour(store, entry_node_id="src/auth.controller.ts::bootstrap#function", root=proj)
    assert ft["steps"]
    assert any(s.get("branch_condition") is not None for s in ft["steps"])
    assert any(s.get("stop_boundary") is not None for s in ft["steps"])
