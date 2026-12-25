"""Kiểm thử W1.5: tách từ khoá nâng cao, RWR (alpha=0.25, 25 vòng, <=200 nút), explore() và route /context."""
from __future__ import annotations

from nexgraph_engine.analysis.query.explore import (
    MAX_INLINE_CHARS,
    clear_session,
    explore,
    extract_line_anchors,
)
from nexgraph_engine.analysis.query.rwr import (
    DEFAULT_ALPHA,
    DEFAULT_ITERATIONS,
    MAX_SUBGRAPH_NODES,
    extract_subgraph,
    rank_with_rwr,
    rwr_scores,
)
from nexgraph_engine.core.text.keywords import normalize_query, query_tokens, search_keywords
from nexgraph_engine.interfaces.mcp.markdown_format import format_explore_markdown


def test_keywords_compound_folded_and_query_normalization():
    kw = search_keywords("AuthService", "lib/services/auth_service.dart::AuthService.login#method", "def login(userToken)")
    tokens = kw.split()
    assert {"auth", "service", "authservice", "login", "user", "token"} <= set(tokens)
    assert "method" not in tokens

    vi_kw = search_keywords("đăng_nhậpScreen", "lib/đăng_nhập.dart::đăng_nhậpScreen")
    assert {"đăng", "nhập", "dang", "nhap", "screen"} <= set(vi_kw.split())

    norm = normalize_query("lib/services/auth_service.dart:10 AuthService.login_user")
    assert {"auth", "service", "login", "user"} <= set(norm.split())
    assert "10" not in norm.split()
    assert query_tokens("parseHTTPResponse")[:3] == ["parsehttpresponse", "parse", "http"]


def test_rwr_scores_conserve_probability_and_rank_close_neighbors():
    # Đồ thị hai nhánh: seed 1 nối mạnh tới 2->3 và yếu tới 4.
    nodes = [1, 2, 3, 4]
    adj = {
        1: [(2, 2.0), (4, 0.2)],
        2: [(1, 2.0), (3, 1.5)],
        3: [(2, 1.5)],
        4: [(1, 0.2)],
    }
    scores = rwr_scores(nodes, adj, {1: 1.0}, alpha=DEFAULT_ALPHA, iterations=DEFAULT_ITERATIONS)
    assert abs(sum(scores.values()) - 1.0) < 1e-6
    assert scores[1] > scores[2] > scores[4]
    assert scores[3] > 0.0

    # Nút cô lập (dangling) vẫn bảo toàn tổng xác suất = 1.
    iso_scores = rwr_scores([1, 2], {1: [], 2: []}, {1: 1.0})
    assert abs(sum(iso_scores.values()) - 1.0) < 1e-6
    assert iso_scores[1] > iso_scores[2]


def test_rwr_subgraph_respects_max_nodes_and_ranks_connected_code(copy_fixture, index_project):
    root = copy_fixture("flow_app")
    store, *_ = index_project(root)
    seed_id = "service.py::login_user#function"
    seed_pk = store.pk_of(seed_id)

    nodes, adj, pk_to_id = extract_subgraph(store, [seed_pk], hops=2, max_nodes=4)
    assert len(nodes) <= 4
    assert seed_pk in nodes and seed_pk in pk_to_id and seed_pk in adj

    ranked = rank_with_rwr(store, [seed_id], max_nodes=MAX_SUBGRAPH_NODES)
    ids = [nid for nid, _ in ranked]
    assert ids[0] == seed_id
    # Hàm được login_user gọi trực tiếp phải xếp cao hơn hàm chết unused_helper.
    assert "repo.py::find_user#function" in ids
    assert "service.py::unused_helper#function" not in ids[:4]


def test_extract_line_anchors():
    assert extract_line_anchors("xem lib/services/auth_service.dart:10 và app.py:8-12") == [
        ("lib/services/auth_service.dart", 10),
        ("app.py", 8),
    ]


def test_explore_line_anchor_read_format_session_dedup_and_stale(copy_fixture, index_project):
    clear_session()
    root = copy_fixture("flow_app")
    store, *_ = index_project(root)

    # 1. Line anchor định vị trực tiếp hàm login_user ở dòng 5 của service.py.
    first = explore(
        store,
        root,
        "service.py:5",
        budget=6000,
        session_id="sess-test-1",
        include_blast_radius=True,
    )
    assert first["anchors"] == ["service.py:5"]
    assert first["items"]
    assert first["items"][0]["node"]["label"] == "login_user"
    numbered = first["items"][0]["code"]["numbered"]
    assert "\t" in numbered and "def login_user" in numbered
    assert first["stale"] is False and first["stale_banner"] is None
    assert first["blast_radius"] is not None
    assert first["chars"] <= MAX_INLINE_CHARS

    # 2. Gọi lại trong cùng session_id -> khử trùng lặp, không gửi lại cùng khoảng dòng.
    second = explore(store, root, "service.py:5", budget=6000, session_id="sess-test-1")
    assert second["deduped_count"] >= 1
    assert any(d["node"]["label"] == "login_user" and d["deduped"] is True for d in second["deduped"])

    # 3. Sửa tệp trên đĩa -> gắn banner ⚠️ Graph cũ (stale).
    clear_session("sess-test-1")
    (root / "service.py").write_text(
        (root / "service.py").read_text(encoding="utf-8") + "\n# changed\n",
        encoding="utf-8",
    )
    stale_res = explore(store, root, "login_user", budget=6000)
    assert stale_res["stale"] is True
    assert stale_res["stale_banner"] and "⚠️" in stale_res["stale_banner"]
    md = format_explore_markdown(stale_res)
    assert "⚠️" in md and "login_user" in md


def test_explore_pointer_fallback_under_tight_budget(copy_fixture, index_project):
    clear_session()
    root = copy_fixture("bookstore_app")
    store, *_ = index_project(root)
    res = explore(store, root, "login auth button router user", budget=500, max_inline_chars=500)
    assert res["chars"] <= 500
    assert res["pointers"] or res["truncated"]
    for ptr in res["pointers"]:
        assert ":" in ptr["pointer"]


def test_explore_enforces_source_policy(copy_fixture, index_project):
    clear_session()
    root = copy_fixture("flow_app")
    store, *_ = index_project(root)
    (root / ".gitignore").write_text("repo.py\n", encoding="utf-8")
    res = explore(store, root, "find_user save_session login_user", budget=6000)
    files = {item["node"]["file"] for item in res["items"]} | {p["node"]["file"] for p in res["pointers"]}
    assert "repo.py" not in files


def test_api_context_markdown_line_anchor_and_explore_routes(api, copy_fixture):
    clear_session()
    root = copy_fixture("flow_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    r_md = api.post(
        f"/v1/projects/{pid}/context",
        json={"question": "service.py:5", "budget": 4000, "format": "markdown"},
    )
    assert r_md.status_code == 200
    body_md = r_md.json()
    assert body_md["format"] == "markdown"
    assert "login_user" in body_md["markdown"] and "service.py:5" in body_md["anchors"]

    r_exp = api.post(
        f"/v1/projects/{pid}/explore",
        json={"query": "login_user", "include_blast_radius": True, "format": "json"},
    )
    assert r_exp.status_code == 200
    assert r_exp.json()["items"] and r_exp.json()["blast_radius"] is not None

    r_aff = api.post(
        f"/v1/projects/{pid}/affected",
        json={"seed": "repo.py::find_user#function", "relation_filter": "calls", "depth": 2},
    )
    assert r_aff.status_code == 200
    hit_labels = {h["node"]["label"] for h in r_aff.json()["hits"]}
    assert "login_user" in hit_labels


def test_explore_study_intent_redacts_ids_files_and_pointers_until_revealed(tmp_path, index_project):
    """H04: khi intent='study' & revealed=False, không rò tên symbol/tệp đáp án qua target_node_id, items, file hoặc pointers."""
    import json

    clear_session()
    proj = tmp_path / "study_redact"
    (proj / "src").mkdir(parents=True)
    # Tạo 1 hàm ngắn vào items và nhiều hàm dài để vượt ngân sách nhỏ -> ép sinh cả items lẫn pointers
    body = "\n".join(f"  const v{i} = {i};" for i in range(45))
    (proj / "src" / "reviews.service.ts").write_text(
        "export class ReviewsService {\n"
        "  createOrUpdateReview(userId: string) {\n    return this.notifyAuthor(userId);\n  }\n"
        f"  notifyAuthor(userId: string) {{\n{body}\n    return userId;\n  }}\n"
        f"  listReviews() {{\n{body}\n    return [];\n  }}\n"
        f"  deleteReview(id: string) {{\n{body}\n    return id;\n  }}\n"
        "}\n",
        encoding="utf-8",
    )
    store, *_ = index_project(proj)
    target_id = "src/reviews.service.ts::ReviewsService.createOrUpdateReview#method"

    hidden = explore(
        store,
        proj,
        "createOrUpdateReview notifyAuthor listReviews deleteReview",
        budget=500,
        max_inline_chars=600,
        ui_anchors=[{"kind": "node", "node_id": target_id}],
        intent="study",
        hint_level=1,
        revealed=False,
    )
    guidance = hidden["study_guidance"]
    assert guidance["revealed"] is False
    assert guidance["target_node_id"].startswith("study:target:")
    assert guidance["target_node_id"] != target_id
    assert hidden["items"]
    assert hidden["pointers"]
    assert hidden["items"][0]["node"]["id"] == guidance["target_node_id"]
    assert hidden["items"][0]["node"]["label"] == "[ẩn định danh]"
    assert hidden["items"][0]["node"]["file"] == "[ẩn định danh]"
    assert hidden["items"][0]["code"]["file"] == "[ẩn định danh]"
    # Không được rò tên symbol hoặc đường dẫn tệp đáp án ở bất kỳ trường JSON nào khi revealed=False
    dumped = json.dumps(
        {k: v for k, v in hidden.items() if k != "query"},
        ensure_ascii=False,
    ).lower()
    assert "createorupdatereview" not in dumped
    assert "reviewsservice" not in dumped
    assert "src/reviews.service.ts" not in dumped

    shown = explore(
        store,
        proj,
        "createOrUpdateReview notifyAuthor listReviews deleteReview",
        budget=500,
        max_inline_chars=600,
        ui_anchors=[{"kind": "node", "node_id": target_id}],
        intent="study",
        hint_level=3,
        revealed=True,
    )
    assert shown["study_guidance"]["revealed"] is True
    assert shown["study_guidance"]["target_node_id"] == target_id
    assert shown["items"][0]["node"]["id"] == target_id
    assert shown["items"][0]["node"]["file"] == "src/reviews.service.ts"
