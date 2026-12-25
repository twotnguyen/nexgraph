import pytest


@pytest.fixture
def indexed(api, copy_fixture):
    p = api.open(copy_fixture("bookstore_app"))
    assert api.index(p["project_id"])["state"] == "done"
    return api, p["project_id"]


def test_search_returns_ranked_hits(indexed):
    api, pid = indexed
    r = api.get(f"/v1/projects/{pid}/search?q=login")
    assert r.status_code == 200
    hits = r.json()
    assert hits and set(hits[0]) == {"node", "score"} and "kind" in hits[0]["node"]
    scores = [h["score"] for h in hits]
    assert scores == sorted(scores, reverse=True)
    assert any(h["node"]["id"].endswith("AuthService.login#method") for h in hits)


@pytest.mark.parametrize("q", ["", "%20%20"])
def test_blank_query_is_400(indexed, q):
    api, pid = indexed
    r = api.get(f"/v1/projects/{pid}/search?q={q}")
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_param"


@pytest.mark.parametrize("q", ['"', '""', "***", "()", "(((", "---"])
def test_fts5_special_char_only_query_returns_200_empty(indexed, q):
    api, pid = indexed
    r = api.get(f"/v1/projects/{pid}/search", params={"q": q})
    assert r.status_code == 200 and r.json() == []


def test_params_validated(indexed):
    api, pid = indexed
    for bad in ("&kinds=nope", "&limit=0", "&limit=101", "&limit=abc"):
        r = api.get(f"/v1/projects/{pid}/search?q=login{bad}")
        assert r.status_code == 400, bad
    assert api.get(f"/v1/projects/{pid}/search").status_code == 400
    ok = api.get(f"/v1/projects/{pid}/search?q=login&kinds=method,class&limit=3").json()
    assert len(ok) <= 3 and all(h["node"]["kind"] in ("method", "class") for h in ok)
    assert api.get("/v1/projects/nope/search?q=x").status_code == 404


def test_weird_queries_do_not_500(indexed):
    api, pid = indexed
    for q in ("%22unclosed", "NEAR(a%20b)", "login%3A", "%28%28%28", "-login", "x" * 3000):
        assert api.get(f"/v1/projects/{pid}/search?q={q}").status_code in (200, 400), q


def test_search_needs_token(indexed):
    api, pid = indexed
    assert api.client.get(f"/v1/projects/{pid}/search?q=login").status_code == 401


def test_all_stopword_query_gives_friendly_suggestion(indexed):
    """M5 (review 23/11): câu toàn hư từ trả gợi ý như ask/context, không phải câu cụt."""
    api, pid = indexed
    r = api.get(f"/v1/projects/{pid}/search", params={"q": "làm sao"})
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_param"
    assert "Chưa khớp từ khoá nào" in r.json()["error"]["message"]
    assert "AuthService" in r.json()["error"]["message"]


def test_meaningful_vietnamese_words_still_search(indexed):
    """`người dùng` không còn bị coi là toàn từ dừng (I2/M5): 200 + danh sách, không 400."""
    api, pid = indexed
    r = api.get(f"/v1/projects/{pid}/search", params={"q": "người dùng"})
    assert r.status_code == 200 and isinstance(r.json(), list)


def test_explore_unified_modes_group_by_and_policy_recount(tmp_path, index_project):
    """D02: entity/topic/hybrid/text dùng chung SourcePolicy, group_by flow/community và đếm lại khi đổi ngoại lệ."""
    from nexgraph_engine.analysis.query.explore import clear_session, explore
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy

    clear_session()
    root = tmp_path / "d02_proj"
    root.mkdir()
    (root / "payments.py").write_text(
        "def pay(amount):\n    return amount * 2\n\n"
        "def checkout():\n    return pay(100)\n",
        encoding="utf-8",
    )
    (root / "billing.py").write_text(
        "from payments import pay\n\n"
        "def invoice():\n    return pay(50)\n",
        encoding="utf-8",
    )
    (root / "docs.md").write_text("# Payment Guide\n\nUse pay and checkout for orders.\n", encoding="utf-8")

    import threading
    from nexgraph_engine.core.schema.db import open_graph_db
    from nexgraph_engine.pipeline.legacy_indexer import Indexer
    from nexgraph_engine.storage.store.graph_store import GraphStore

    conn = open_graph_db(tmp_path / "d02.db")
    store = GraphStore(conn)
    store.init_project(root.name, has_git=False)
    res_idx = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event(), include_docs=True).run()
    assert res_idx.state == "hoan_tat"
    try:
        full_policy = SourcePolicy(root, [])
        for mode in ("entity", "topic", "hybrid", "text"):
            clear_session()
            res = explore(store, root, "pay", mode=mode, group_by="community", source=full_policy)
            assert res["mode"] == mode
            assert res["group_by"] == "community"
            assert set(res["direct_node_ids"]).isdisjoint(set(res["neighbor_node_ids"]))
            assert res["counts"]["total"] == res["counts"]["direct"] + res["counts"]["neighbors"]
            assert isinstance(res["groups"], list)

        flow_res = explore(store, root, "pay", mode="entity", group_by="flow", source=full_policy)
        assert flow_res["group_by"] == "flow" and flow_res["groups"]

        # Loại billing.py khỏi SourcePolicy -> số lượng phải giảm và không còn billing.py trong kết quả/nhóm.
        restricted = SourcePolicy(root, ["billing.py"])
        res_full = explore(store, root, "pay", mode="text", group_by="community", source=full_policy)
        res_restricted = explore(store, root, "pay", mode="text", group_by="community", source=restricted)
        assert res_restricted["counts"]["total"] <= res_full["counts"]["total"]
        restricted_files = {it["node"]["file"] for it in res_restricted["items"]} | {
            p["node"]["file"] for p in res_restricted["pointers"]
        }
        assert "billing.py" not in restricted_files
    finally:
        conn.close()


def test_callers_cross_check_separates_comments_strings_and_redacts_config(tmp_path, index_project):
    """D03: đối chiếu grep với CALLS/alias/unresolved; comment & string không tăng caller; config chỉ hiện tên key."""
    from nexgraph_engine.analysis.query.contracts import callers_json
    from nexgraph_engine.core.schema.enums import EdgeType

    root = tmp_path / "d03_proj"
    root.mkdir()
    (root / "payments.py").write_text(
        "def pay(amount):\n"
        "    return amount\n",
        encoding="utf-8",
    )
    (root / "checkout.py").write_text(
        "from payments import pay\n"
        "from payments import pay as pay_alias\n\n"
        "def run_order():\n"
        "    # pay(comment_only)\n"
        "    msg = 'pay(in_string)'\n"
        "    pay_alias(20)\n"
        "    return pay(10)\n",
        encoding="utf-8",
    )
    (root / "settings.yaml").write_text(
        "payment_handler: pay\n"
        "API_SECRET: super_secret_value_pay_999\n",
        encoding="utf-8",
    )

    store, _, _ = index_project(root)
    target_id = "payments.py::pay#function"
    caller_pk = store.pk_of("checkout.py::run_order#function")
    # Chèn 1 tham chiếu chưa phân giải giả lập cho missing_pay / pay ở dòng 8 để kiểm đối chiếu.
    store.conn.execute(
        "INSERT OR IGNORE INTO tham_chieu_chua_phan_giai (ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot, trang_thai)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (caller_pk, "svc.pay", EdgeType.CALLS.value, 9, 4, "that_bai"),
    )
    store.commit()

    plain = callers_json(store, root, target_id, cross_check=False)
    checked = callers_json(store, root, target_id, cross_check=True)
    cc = checked["cross_check"]

    # Số caller đồ thị không bị thổi phồng bởi comment hay string.
    plain_callers = [n for n in plain["nodes"] if n["id"] != target_id]
    assert cc["graph_caller_count"] == len(plain_callers)
    assert cc["comments"] and all(c["counts_as_caller"] is False for c in cc["comments"])
    assert cc["strings"] and all(s["counts_as_caller"] is False for s in cc["strings"])
    assert any(a["alias"] == "pay_alias" for a in cc["aliases"])
    assert any(u["ref_name"] == "svc.pay" and u["status"] == "that_bai" for u in cc["unresolved"])

    # Config chỉ hiển thị tên key được phép, tuyệt đối không lộ giá trị bí mật.
    assert any(cfg["key"] == "payment_handler" and cfg["value_redacted"] is True for cfg in cc["config"])
    serialized = str(cc)
    assert "super_secret_value_pay_999" not in serialized
    assert "API_SECRET" not in serialized


def test_m22_http_callers_explain_ast_and_context(api, tmp_path):
    root = tmp_path / "m22_http"
    root.mkdir()
    (root / "payments.py").write_text("def pay(amount):\n    return amount\n", encoding="utf-8")
    (root / "checkout.py").write_text("from payments import pay\n\ndef run_order():\n    return pay(10)\n", encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    r_search = api.get(f"/v1/projects/{pid}/search", params={"q": "pay", "explain": "true"})
    assert r_search.status_code == 200
    assert r_search.json() and "explain" in r_search.json()[0]

    r_callers = api.get(
        f"/v1/projects/{pid}/callers",
        params={"node": "payments.py::pay#function", "cross_check": "true"},
    )
    assert r_callers.status_code == 200
    assert "cross_check" in r_callers.json()

    r_ast = api.post(
        f"/v1/projects/{pid}/search/ast",
        json={"pattern": "pay($ARG)", "lang": "python", "captures": True, "context": 1},
    )
    assert r_ast.status_code == 200
    assert r_ast.json()["matches"]
    assert "captures" in r_ast.json()["matches"][0]

    r_explore = api.post(
        f"/v1/projects/{pid}/explore",
        json={"query": "pay", "mode": "entity", "group_by": "flow"},
    )
    assert r_explore.status_code == 200

    r_ctx = api.post(
        f"/v1/projects/{pid}/context",
        json={
            "question": "pay",
            "mode": "keyword",
            "explain": True,
            "exclude": ["checkout.py"],
            "token_budget": 4000,
        },
    )
    assert r_ctx.status_code == 200
    assert "explanation" in r_ctx.json()


def test_grep_api_errors_propagate_except_protected_source_in_explore_and_cross_check(tmp_path, index_project, monkeypatch):
    """Silent Failure Re-Hunter #6: mode='text' và cross_check chỉ bỏ qua protected_source, lỗi grep thật phải nổ rõ."""
    from nexgraph_engine.analysis.query import contracts as contracts_mod
    from nexgraph_engine.analysis.query import explore as explore_mod
    from nexgraph_engine.analysis.query.contracts import callers_json
    from nexgraph_engine.analysis.query.explore import clear_session, explore
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
    from nexgraph_engine.core.errors import ApiError

    clear_session()
    root = tmp_path / "grep_err_proj"
    root.mkdir()
    (root / "payments.py").write_text("def pay(amount):\n    return amount + 777123\n", encoding="utf-8")
    (root / "checkout.py").write_text("from payments import pay\n\ndef run():\n    return pay(1)\n", encoding="utf-8")

    store, _, _ = index_project(root)
    policy = SourcePolicy(root, [])

    # Xác nhận chuỗi nội dung tìm được qua mode='text' thật trước khi mock
    res_ok = explore(store, root, "777123", mode="text", source=policy)
    assert res_ok["mode"] == "text" and any(it["node"]["file"] == "payments.py" for it in res_ok["items"])

    # 1. protected_source vẫn được bỏ qua êm ở cả explore(mode='text') và callers_json(cross_check=True)
    def raise_protected(*_a, **_kw):
        raise protected_source()

    monkeypatch.setattr(explore_mod, "project_grep", raise_protected)
    clear_session()
    res_prot = explore(store, root, "777123", mode="text", source=policy)
    assert res_prot["mode"] == "text" and res_prot["items"] == []

    monkeypatch.setattr(contracts_mod, "project_grep", raise_protected)
    cc_prot = callers_json(store, root, "payments.py::pay#function", cross_check=True, source=policy)
    assert cc_prot["cross_check"]["text_only"] == []

    # 2. Lỗi grep thật (vd 400 bad_param / 500 grep_failed) KHÔNG được nuốt thành rỗng
    def raise_real_error(*_a, **_kw):
        raise ApiError(500, "grep_failed", "ripgrep engine failure")

    monkeypatch.setattr(explore_mod, "project_grep", raise_real_error)
    clear_session()
    with pytest.raises(ApiError) as exc_exp:
        explore(store, root, "777123", mode="text", source=policy)
    assert exc_exp.value.code == "grep_failed"

    monkeypatch.setattr(contracts_mod, "project_grep", raise_real_error)
    with pytest.raises(ApiError) as exc_cc:
        callers_json(store, root, "payments.py::pay#function", cross_check=True, source=policy)
    assert exc_cc.value.code == "grep_failed"
