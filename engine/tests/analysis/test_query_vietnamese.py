"""A4-F4/MIN: câu hỏi tiếng Việt thuần không được khớp chuỗi con rác, và phải gợi ý thân thiện."""
import pytest

from nexgraph_engine.analysis.query.ask import ask_graph
from nexgraph_engine.analysis.query.context import build_context
from nexgraph_engine.core.text.terms import VI_STOPWORDS, has_vietnamese, name_matches
from nexgraph_engine.storage.store.search import build_match_query, search


def test_get_context_vietnamese_only_is_friendly(copy_fixture, index_project):
    root = copy_fixture("py_mini")
    store, _, _ = index_project(root)
    pack = build_context(store, root, "làm sao đăng nhập")
    assert pack["items"] == [] and pack["flows"] == []
    assert "Chưa khớp từ khoá nào" in pack["suggestion"]
    assert "login" in pack["suggestion"] and "tên hàm/lớp/tệp" in pack["suggestion"]


def test_query_graph_vietnamese_does_not_match_substrings(copy_fixture, index_project):
    """`thế` không được khớp chuỗi con `the` trong `other` (A4-F4)."""
    root = copy_fixture("py_mini")
    store, _, _ = index_project(root)
    result = ask_graph(store, "người dùng đăng nhập thế nào")
    assert result["seeds"] == [] and result["nodes"] == []
    assert "other" not in {n["label"] for n in result["nodes"]}
    assert "Chưa khớp từ khoá nào" in result["suggestion"]


def test_query_graph_keeps_english_identifier_in_vietnamese_question(copy_fixture, index_project):
    root = copy_fixture("bookstore_app")
    store, _, _ = index_project(root)
    result = ask_graph(store, "người dùng đăng nhập bằng AuthService thế nào")
    assert result["seeds"] and result["seeds"][0]["label"] == "AuthService"
    assert "other" not in {n["label"] for n in result["nodes"]}


def test_get_context_keeps_english_identifier_in_vietnamese_question(copy_fixture, index_project):
    root = copy_fixture("py_mini")
    store, _, _ = index_project(root)
    pack = build_context(store, root, "làm sao dùng helper")
    assert pack["items"] and pack["items"][0]["node"]["label"] == "helper"


def test_get_context_has_no_words_still_errors(copy_fixture, index_project):
    import pytest
    root = copy_fixture("py_mini")
    store, _, _ = index_project(root)
    with pytest.raises(ValueError, match="không có từ nào"):
        build_context(store, root, "???")


def test_match_query_drops_vietnamese_stopwords_and_short_prefix():
    query = build_match_query("làm sao đăng nhập")
    assert query is not None
    assert '"lam"' not in query and '"sao"' not in query
    assert '"đăng"' in query  # từ nội dung vẫn giữ
    # Từ 2–3 ký tự chỉ khớp nguyên từ, không mở rộng tiền tố.
    assert build_match_query("lỗi đăng nhập") == '"lỗi" AND "đăng"* AND "nhập"*'


def test_ask_route_vietnamese_returns_suggestion(api, copy_fixture):
    pid = api.open(copy_fixture("py_mini"))["project_id"]
    assert api.index(pid)["state"] == "done"
    r = api.post(f"/v1/projects/{pid}/ask", json={"question": "người dùng đăng nhập thế nào"})
    assert r.status_code == 200 and r.json()["seeds"] == []
    assert "Chưa khớp từ khoá nào" in r.json()["suggestion"]
    r = api.post(f"/v1/projects/{pid}/context", json={"question": "làm sao đăng nhập"})
    assert r.status_code == 200 and r.json()["items"] == []
    assert "Chưa khớp từ khoá nào" in r.json()["suggestion"]


# --- I1 (review 23/11): định danh có dấu phân cách phải khớp camelCase và tên tệp ---


def test_name_matches_separator_identifiers():
    assert name_matches("AuthService", "auth_service")
    assert name_matches("auth_service.dart", "auth_service")
    assert name_matches("auth_service_test.dart", "AUTH_SERVICE")
    assert name_matches("auth-service.ts", "auth_service")
    assert name_matches("authService", "auth_service")  # camelCase ↔ snake_case
    assert not name_matches("author", "auth_service")  # không khớp một phần của cụm
    assert not name_matches("service", "auth_service")


def test_ask_keeps_snake_case_identifier_seeds(copy_fixture, index_project):
    """Câu tiếng Việt chứa định danh snake_case không được rỗng hạt giống (main có 3/2/2)."""
    store, _, _ = index_project(copy_fixture("bookstore_app"))
    for question, expected in (
        ("sửa auth_service", {"AuthService", "auth_service.dart", "auth_service_test.dart"}),
        ("sửa api_client", {"ApiClient", "api_client.dart"}),
        ("lỗi trong api_client", {"ApiClient", "api_client.dart"}),
    ):
        result = ask_graph(store, question)
        assert {seed["label"] for seed in result["seeds"]} == expected, question


# --- I2 (review 23/11): từ có nghĩa không được nằm trong danh sách từ dừng ---


def test_vietnamese_stopwords_keep_meaningful_words():
    for word in ("nguoi", "dung", "bang", "chi", "qua", "moi", "con", "it", "nhieu"):
        assert word not in VI_STOPWORDS, word
    for word in ("la", "lam", "sao", "the", "nao", "gi", "cua", "va", "khong", "cac", "nhung", "o", "dau"):
        assert word in VI_STOPWORDS, word
    assert build_match_query("người dùng") == '"người"* AND "dùng"*'
    assert build_match_query("bảng người dùng") is not None


def _vietnamese_tree(tmp_path):
    """Cây Python đặt tên tiếng Việt như ca tái hiện trong review."""
    root = tmp_path / "Đồ án" / "vi app"
    root.mkdir(parents=True)
    (root / "nguoi_dung.py").write_text(
        "class NguoiDung:\n    def dang_nhap(self, mat_khau):\n        return True\n", encoding="utf-8")
    (root / "bang_nguoi_dung.py").write_text(
        "from nguoi_dung import NguoiDung\n\n\ndef tao_bang():\n    return {'admin': NguoiDung()}\n\n\n"
        "def tim_nguoi_dung(ten):\n    return tao_bang().get(ten)\n", encoding="utf-8")
    (root / "dang_nhap.py").write_text(
        "from bang_nguoi_dung import tim_nguoi_dung\n\n\ndef xu_ly_dang_nhap(ten, mat_khau):\n"
        "    nguoi = tim_nguoi_dung(ten)\n    return bool(nguoi and nguoi.dang_nhap(mat_khau))\n", encoding="utf-8")
    return root


def test_ask_vietnamese_words_on_vietnamese_named_tree(tmp_path, index_project):
    """Main cho 2/2/3/2 hạt giống; nhánh không được ít hơn (thêm tệp khớp là chấp nhận được)."""
    store, _, _ = index_project(_vietnamese_tree(tmp_path))
    assert {"nguoi_dung.py", "NguoiDung"} <= {s["label"] for s in ask_graph(store, "người dùng")["seeds"]}
    assert {"bang_nguoi_dung.py", "NguoiDung"} <= {s["label"] for s in ask_graph(store, "bảng người dùng")["seeds"]}
    assert {"NguoiDung", "nguoi_dung.py", "dang_nhap.py"} <= {
        s["label"] for s in ask_graph(store, "người dùng đăng nhập")["seeds"]}
    assert {"tim_nguoi_dung", "NguoiDung"} <= {s["label"] for s in ask_graph(store, "tìm người dùng")["seeds"]}
    # Hư từ ("thế", "nào") vẫn được chấm điểm như main để không mất hạt giống hợp lệ (`tim_nguoi_dung`).
    assert {"NguoiDung", "nguoi_dung.py", "tim_nguoi_dung", "dang_nhap.py"} <= {
        s["label"] for s in ask_graph(store, "người dùng đăng nhập thế nào")["seeds"]}


# --- I3 (review 23/11): chỉ ký tự thật sự tiếng Việt mới bật luật từ dừng ---


@pytest.mark.parametrize("text,expected", [
    ("user’s login", False),          # nháy cong U+2019
    ("what’s the login flow", False),
    ("😀 start", False),
    ("日本語", False),
    ("sửa auth_service", True),
    ("đăng nhập", True),
    ("Đồ án", True),
    ("café", True),                   # nguyên âm Latin có dấu
])
def test_has_vietnamese_detects_only_vietnamese_letters(text, expected):
    assert has_vietnamese(text) is expected


def test_search_with_curly_apostrophe_keeps_recall(copy_fixture, index_project):
    """`user’s login` (U+2019) phải giữ nguyên recall như nháy thẳng ASCII: hit AuthService.login và gói ngữ cảnh trùng khớp."""
    root = copy_fixture("bookstore_app")
    store, _, _ = index_project(root)
    assert build_match_query("user’s login") == '"user"* AND "s"* AND "login"*'
    hits = [node.id for node, _ in search(store.conn, "user’s login")]
    assert "lib/services/auth_service.dart::AuthService.login#method" in hits
    pack = build_context(store, root, "user’s login")
    ascii_pack = build_context(store, root, "user's login")
    assert len(pack["items"]) >= 10
    assert [i["node"]["id"] for i in pack["items"]] == [i["node"]["id"] for i in ascii_pack["items"]]
    assert pack["items"][0]["node"]["id"] == "lib/services/auth_service.dart::AuthService.login#method"
    flow_curly = build_context(store, root, "what’s the login flow")["items"]
    flow_ascii = build_context(store, root, "what's the login flow")["items"]
    assert len(flow_curly) >= 10
    assert [i["node"]["id"] for i in flow_curly] == [i["node"]["id"] for i in flow_ascii]


def test_compound_token_cjk_diacritic_and_hub_bias_ranking(tmp_path, index_project):
    """D01: `"selection report"` xếp SelectionReport > Selection; hỗ trợ tiếng Việt có dấu, CJK và giảm thiên lệch hub."""
    from nexgraph_engine.analysis.query.contracts import search_json
    from nexgraph_engine.core.schema.enums import EdgeType, NodeKind, Origin
    from nexgraph_engine.storage.store.models import Edge

    root = tmp_path / "rank_proj"
    root.mkdir()
    (root / "selection.py").write_text(
        "class Selection:\n    '''Report helper for selection report summary report.'''\n    pass\n\n"
        "class SelectionReport:\n    '''Builds report.'''\n    pass\n\n"
        "class NguoiDung:\n    pass\n\n"
        "def người_dùng():\n    return 1\n\n"
        "def 支付处理():\n    return 2\n\n"
        "def target_worker():\n    return 3\n\n"
        "def hub_worker():\n    return 4\n",
        encoding="utf-8",
    )
    store, _, _ = index_project(root)

    # 1. Adjacent-compound boost: "selection report" -> SelectionReport đứng trên Selection.
    hits = search_json(store, "selection report", [NodeKind.CLASS.value], 10, any_terms=True, explain=True)
    labels = [h["node"]["label"] for h in hits]
    assert "SelectionReport" in labels and "Selection" in labels
    assert labels.index("SelectionReport") < labels.index("Selection")
    assert hits[labels.index("SelectionReport")]["explain"]["compound_boost"] > 0

    # 2. Tiếng Việt có dấu: truy vấn có dấu khớp định danh có dấu; truy vấn không dấu khớp cả hai.
    vi_hits = search_json(store, "người dùng", [NodeKind.CLASS.value, NodeKind.FUNCTION.value], 10, any_terms=True, explain=True)
    assert any(h["node"]["label"] == "người_dùng" for h in vi_hits)
    ascii_vi_hits = search_json(store, "nguoi dung", [NodeKind.CLASS.value, NodeKind.FUNCTION.value], 10, any_terms=True, explain=True)
    ascii_labels = [h["node"]["label"] for h in ascii_vi_hits]
    assert "người_dùng" in ascii_labels and "NguoiDung" in ascii_labels

    # 3. CJK identifier splitting & search.
    cjk_hits = search_json(store, "支付", [NodeKind.FUNCTION.value], 10, explain=True)
    assert any(h["node"]["label"] == "支付处理" for h in cjk_hits)

    # 4. Hub-bias penalty: thêm >= 25 cạnh tới hub_worker để nó thành hub và bị giảm điểm so với target_worker.
    hub_id = "selection.py::hub_worker#function"
    target_id = "selection.py::target_worker#function"
    assert store.get_node(hub_id) is not None and store.get_node(target_id) is not None
    # Thêm các nút phụ để nối 25 cạnh vào hub_worker.
    from nexgraph_engine.storage.store.models import Node
    extra_nodes = [
        Node(f"selection.py::caller_{i}#function", NodeKind.FUNCTION, f"caller_{i}", f"caller_{i}", file="selection.py", line_start=1, line_end=2)
        for i in range(25)
    ]
    store.add_nodes(extra_nodes)
    store.add_edges([
        Edge(f"selection.py::caller_{i}#function", hub_id, EdgeType.CALLS, origin=Origin.AST, line=1)
        for i in range(25)
    ])
    store.commit()
    hub_hits = search_json(store, "worker", [NodeKind.FUNCTION.value], 10, explain=True)
    by_label = {h["node"]["label"]: h for h in hub_hits}
    assert by_label["hub_worker"]["explain"]["hub_degree"] >= 25
    assert by_label["hub_worker"]["explain"]["hub_penalty"] > 0
    assert by_label["target_worker"]["explain"]["hub_penalty"] == 0
    assert by_label["target_worker"]["score"] > by_label["hub_worker"]["score"]

