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
    assert community["body"] == "4 files are tightly coupled around service.py."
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
