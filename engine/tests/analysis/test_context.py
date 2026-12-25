import pytest

from nexgraph_engine.analysis.query.context import build_context, rrf


def test_rrf_scores_and_reasons():
    out = rrf({"search": ["a", "b"], "flow": ["b", "c"]}, {"search": 1.0, "flow": 0.8})
    assert [x[0] for x in out] == ["b", "a", "c"]
    assert out[0][1] == pytest.approx(1.0 / 62 + 0.8 / 61) and sorted(out[0][2]) == ["flow", "search"]


def test_context_for_login_question(copy_fixture, index_project):
    root = copy_fixture("flow_app")
    store, _, _ = index_project(root)
    pack = build_context(store, root, "login password", budget=4000)
    ids = [i["node"]["id"] for i in pack["items"]]
    assert "service.py::login_user#function" in ids and "service.py::check_password#function" in ids
    assert not any(i["node"]["is_test"] for i in pack["items"])
    item = next(i for i in pack["items"] if i["node"]["id"] == "service.py::login_user#function")
    assert item["code"] == {"file": "service.py", "start": 4, "end": 7,
                            "text": "\n".join((root / "service.py").read_text(encoding="utf-8").splitlines()[3:7])}
    assert pack["flows"][0]["name"] == "login" and pack["truncated"] is False
    assert pack["tokens"] == sum(len(i["code"]["text"]) // 4 + 20 for i in pack["items"])


def test_context_respects_budget(copy_fixture, index_project):
    root = copy_fixture("flow_app")
    store, _, _ = index_project(root)
    pack = build_context(store, root, "login password user session", budget=60)
    assert pack["truncated"] is True and 1 <= len(pack["items"]) <= 2 and pack["tokens"] <= 60


def test_context_includes_tests_only_when_asked(copy_fixture, index_project):
    root = copy_fixture("flow_app")
    store, _, _ = index_project(root)
    assert any(i["node"]["is_test"] for i in build_context(store, root, "test login", 4000)["items"])


def test_locate_innermost_symbol_then_file(api, pid_flow):
    assert api.get(f"/v1/projects/{pid_flow}/locate", params={"file": "service.py", "line": 6}).json()["node"]["id"] == "service.py::login_user#function"
    assert api.get(f"/v1/projects/{pid_flow}/locate", params={"file": "service.py", "line": 1}).json()["node"]["id"] == "service.py#file"
    assert api.get(f"/v1/projects/{pid_flow}/locate", params={"file": "nope.py", "line": 1}).json()["error"]["code"] == "file_not_found"
    assert api.post(f"/v1/projects/{pid_flow}/context", json={"question": "???"}).status_code == 400
    assert api.post(f"/v1/projects/{pid_flow}/context", json={"question": "login", "budget": 10}).status_code == 400


def test_context_marks_truncated_when_code_span_is_clamped(tmp_path, index_project):
    """REV-21: gói ngữ cảnh cắt thân hàm dài phải báo truncated."""
    root = tmp_path / "big_project"
    root.mkdir()
    lines = ["class BigClass:"]
    for i in range(90):
        lines += [f"    def m{i}(self):", f"        return {i}"]
    (root / "big.py").write_text("\n".join(lines) + "\n", encoding="utf-8")
    store, _, _ = index_project(root)
    pack = build_context(store, root, "BigClass", budget=100000)
    item = next(i for i in pack["items"] if i["node"]["id"] == "big.py::BigClass#class")
    assert item["code"]["end"] < item["node"]["line_end"]
    assert pack["truncated"] is True


def test_symbol_profile_disambiguates_same_name_and_marks_summary_only(tmp_path, index_project):
    import subprocess
    from nexgraph_engine.analysis.query.context import resolve_symbol_profile
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy
    from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
    from nexgraph_engine.storage.store.models import Edge, Node

    root = tmp_path / "dup_proj"
    root.mkdir()
    (root / "a.py").write_text(
        "# Tải dữ liệu tiếng Việt\n"
        "def load(x):\n"
        "    def inner_load():\n"
        "        return x\n"
        "    return inner_load()\n",
        encoding="utf-8",
    )
    (root / "b.py").write_text(
        "from a import load as load_a\n"
        "def load(y):\n"
        "    return y + 1\n"
        "def entry():\n"
        "    return load(2)\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "init"], cwd=root, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.name", "Tinh Dev"], cwd=root, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "tinh@example.com"], cwd=root, check=True, capture_output=True)
    subprocess.run(["git", "add", "a.py", "b.py"], cwd=root, check=True, capture_output=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=root, check=True, capture_output=True)

    store, _, _ = index_project(root)
    policy = SourcePolicy(root)

    # Tên trần trùng nhau -> bắt buộc chọn ngữ cảnh, không đoán bừa.
    ambiguous = resolve_symbol_profile(store, root, label="load", source=policy)
    assert ambiguous["resolved"] is False
    assert ambiguous["ambiguous"] is True
    assert {c["file"] for c in ambiguous["candidates"]} >= {"a.py", "b.py"}

    # Truyền (file, kind) hoặc node_id -> giải quyết đúng nút, có authors từ Git và duplicates.
    profile_b = resolve_symbol_profile(store, root, label="load", file="b.py", kind="function", source=policy)
    assert profile_b["resolved"] is True
    assert profile_b["node"]["file"] == "b.py"
    assert profile_b["has_real_location"] is True
    assert profile_b["summary_only"] is False
    assert profile_b["intent"]
    assert profile_b["authors"] and profile_b["authors"][0]["author"] == "Tinh Dev"
    assert any(d["file"] == "a.py" for d in profile_b["duplicates"])

    # Nút chỉ có tóm tắt (không có line_start thực) -> has_real_location=False, summary_only=True.
    summary_node = Node(
        id="a.py::AuthSummary#concept", kind=NodeKind.CONCEPT, label="AuthSummary",
        qualified_name="AuthSummary", language="python", file="a.py",
        line_start=None, line_end=None, is_test=False, origin=Origin.LLM,
        signature=None, doc="Tóm tắt kiến trúc xác thực",
    )
    store.add_nodes([summary_node])
    store.add_edges([Edge(
        source="b.py::load#function", target="a.py::AuthSummary#concept",
        type=EdgeType.REFERENCES, subtype=None, confidence=Confidence.INFERRED,
        confidence_score=0.7, origin=Origin.LLM, line=None, col=None,
    )])
    store.commit()
    summary_prof = resolve_symbol_profile(store, root, node_id="a.py::AuthSummary#concept", source=policy)
    assert summary_prof["has_real_location"] is False
    assert summary_prof["summary_only"] is True
    assert summary_prof["summary_kind"] == "summary_only"


def test_excerpts_keep_original_anchors(tmp_path, index_project):
    """Ca kiểm đầu tiên G012: {ranges:[a.py:4-11, b.py:4-8], anchors:3}, không lặp dòng, cảnh báo stale khi lệch revision."""
    import hashlib
    from nexgraph_engine.analysis.query.context import build_context, build_excerpts_context
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy

    root = tmp_path / "excerpts_proj"
    root.mkdir()
    lines_a = [f"# A dòng {i} tiếng Việt" for i in range(1, 15)]
    lines_b = [f"# B dòng {i}" for i in range(1, 12)]
    (root / "a.py").write_text("\n".join(lines_a) + "\n", encoding="utf-8")
    (root / "b.py").write_text("\n".join(lines_b) + "\n", encoding="utf-8")
    store, _, _ = index_project(root)
    policy = SourcePolicy(root)

    rev_a = hashlib.sha256((root / "a.py").read_bytes()).hexdigest()
    rev_b = hashlib.sha256((root / "b.py").read_bytes()).hexdigest()

    pack = build_excerpts_context(
        store, root,
        [
            {"id": "anc-a1", "file": "a.py", "start_line": 4, "end_line": 8, "revision": rev_a, "label": "A:4-8"},
            {"id": "anc-a2", "file": "a.py", "start_line": 7, "end_line": 11, "revision": rev_a, "label": "A:7-11"},
            {"id": "anc-b1", "file": "b.py", "start_line": 4, "end_line": 8, "revision": rev_b, "label": "B:4-8"},
        ],
        source=policy,
    )
    assert pack["ranges"] == ["a.py:4-11", "b.py:4-8"]
    assert pack["anchors"] == 3
    assert pack["items"][0]["line_count"] == 8
    assert pack["items"][1]["line_count"] == 5
    assert [a["start_line"] for a in pack["items"][0]["anchors"]] == [4, 7]
    assert pack["items"][0]["anchors"][1]["focus_line"] == 7

    # Phân trang theo byte_budget và thứ tự chọn
    paged_0 = build_context(
        store, root, "", byte_budget=120, offset=0, source=policy,
        excerpts=[
            {"file": "a.py", "start_line": 4, "end_line": 11, "revision": rev_a},
            {"file": "b.py", "start_line": 4, "end_line": 8, "revision": rev_b},
        ],
    )
    assert paged_0["ranges"] == ["a.py:4-11"]
    assert paged_0["truncated"] is True and paged_0["next_offset"] == 1
    paged_1 = build_context(
        store, root, "", byte_budget=120, offset=1, source=policy,
        excerpts=[
            {"file": "a.py", "start_line": 4, "end_line": 11, "revision": rev_a},
            {"file": "b.py", "start_line": 4, "end_line": 8, "revision": rev_b},
        ],
    )
    assert paged_1["ranges"] == ["b.py:4-8"] and paged_1["truncated"] is False

    # Sửa tệp a.py sau khi ghim -> báo stale trên a.py, giữ nguyên b.py không stale.
    (root / "a.py").write_text("\n".join(lines_a + ["# thêm mới"]) + "\n", encoding="utf-8")
    stale_pack = build_excerpts_context(
        store, root,
        [
            {"file": "a.py", "start_line": 4, "end_line": 8, "revision": rev_a},
            {"file": "b.py", "start_line": 4, "end_line": 8, "revision": rev_b},
        ],
        source=policy,
    )
    assert stale_pack["items"][0]["stale"] is True
    assert stale_pack["items"][0]["stale_reason"] == "revision_mismatch"
    assert stale_pack["items"][1]["stale"] is False


def test_symbol_profile_anchor_file_only_enforces_source_policy(tmp_path, index_project):
    from nexgraph_engine.analysis.query.context import resolve_symbol_profile
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy
    from nexgraph_engine.core.errors import ApiError

    root = tmp_path / "anchor_file_policy"
    (root / "secret").mkdir(parents=True)
    (root / "public.py").write_text("def pub():\n    return 1\n", encoding="utf-8")
    (root / "secret" / "hidden.py").write_text("def sec():\n    return 2\n", encoding="utf-8")

    store, _, _ = index_project(root)
    (root / ".gitignore").write_text("secret/\n", encoding="utf-8")
    policy = SourcePolicy(root)

    with pytest.raises(ApiError) as exc_info:
        resolve_symbol_profile(store, root, anchor={"file": "secret/hidden.py"}, source=policy)
    assert exc_info.value.status == 403
    assert exc_info.value.code == "protected_source"

    ok = resolve_symbol_profile(store, root, anchor={"file": "public.py"}, source=policy)
    assert ok["resolved"] is True
    assert ok["node"]["id"] == "public.py#file"


def test_context_explain_layers_dedup_measured_vs_estimated_and_what_if_exclude(copy_fixture, index_project):
    """G020 J04: phân rã 8 lớp, tách measured vs estimated, khử trùng lặp cùng phạm vi và mô phỏng exclude không đổi trạng thái."""
    root = copy_fixture("flow_app")
    store, _, _ = index_project(root)

    # 1. Baseline có giải thích: tách rõ measured vs estimated, ẩn văn bản chỉ dẫn, đủ 8 lớp.
    baseline = build_context(
        store,
        root,
        "login password",
        explain=True,
        token_budget=4000,
        history_tokens=150,
        tool_output_tokens=90,
        selection_items=[{"file": "service.py", "start": 4, "end": 7, "text": "def login_user(body):\n    return check_password(body)\n"}],
    )
    exp = baseline["explanation"]
    assert exp["simulation"] is True
    assert exp["hidden_instructions_redacted"] is True
    assert [layer["layer"] for layer in exp["layers"]] == [
        "instructions", "history", "selection", "symbols", "neighbors", "docs", "changes", "tool_outputs",
    ]
    by_layer = {layer["layer"]: layer for layer in exp["layers"]}
    assert by_layer["instructions"]["hidden_instruction_redacted"] is True
    assert by_layer["instructions"]["sources"] == []
    assert by_layer["history"]["measured_tokens"] == 150
    assert by_layer["history"]["estimated_tokens"] == 0
    assert by_layer["history"]["measurement"] == "measured"
    assert by_layer["tool_outputs"]["measured_tokens"] == 90
    assert by_layer["tool_outputs"]["measurement"] == "measured"
    # selection đã bao phủ service.py:4-7 -> login_user ở symbols được khử trùng lặp, không cộng đúp.
    assert by_layer["selection"]["item_count"] == 1
    assert exp["deduped_count"] >= 1 and exp["deduped_tokens"] > 0
    assert exp["measured_tokens"] == 240
    assert exp["estimated_tokens"] > 0
    assert exp["total_tokens"] == exp["measured_tokens"] + exp["estimated_tokens"]

    # 2. Mô phỏng loại trừ service.py -> tính lại ngân sách, không đụng đồ thị thật.
    sim = build_context(store, root, "login password", explain=True, exclude=["service.py"], token_budget=4000)
    assert all(it["code"]["file"] != "service.py" for it in sim["items"])
    assert any(ex["file"] == "service.py" and ex["reason"] == "excluded_by_simulation" for ex in sim["explanation"]["excluded"])

    # 3. Gọi lại không exclude -> service.py vẫn nguyên vẹn (mô phỏng không làm thay đổi trạng thái).
    after = build_context(store, root, "login password", budget=4000)
    assert any(it["code"]["file"] == "service.py" for it in after["items"])

    with pytest.raises(ValueError, match="token_budget"):
        build_context(store, root, "login", token_budget=0)


def test_context_route_supports_entity_topic_and_text_modes(api, copy_fixture):
    """M2.2-int: POST /context với mode entity|topic|text hoạt động bình thường cả khi bật explain/token_budget."""
    root = copy_fixture("flow_app")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    for mode in ("entity", "topic", "text"):
        r_plain = api.post(f"/v1/projects/{pid}/context", json={"question": "login_user", "mode": mode, "format": "json"})
        assert r_plain.status_code == 200, (mode, r_plain.text)
        assert r_plain.json()["mode"] == mode

        r_ctx = api.post(
            f"/v1/projects/{pid}/context",
            json={"question": "login_user", "mode": mode, "explain": True, "token_budget": 4000},
        )
        assert r_ctx.status_code == 200, (mode, r_ctx.text)
        assert "explanation" in r_ctx.json()
        assert r_ctx.json()["items"]


def test_context_text_mode_propagates_real_grep_errors_and_ignores_protected_source(copy_fixture, index_project, monkeypatch):
    """Silent Failure Re-Hunter #6: build_context(mode='text') chỉ bỏ qua protected_source, lỗi grep thật phải truyền lên."""
    from nexgraph_engine.analysis.query import context as context_mod
    from nexgraph_engine.analysis.query.source_policy import SourcePolicy, protected_source
    from nexgraph_engine.core.errors import ApiError

    root = copy_fixture("flow_app")
    store, _, _ = index_project(root)
    policy = SourcePolicy(root, [])

    monkeypatch.setattr(context_mod, "project_grep", lambda *_a, **_kw: (_ for _ in ()).throw(protected_source()))
    pack_prot = build_context(store, root, "login_user", mode="text", source=policy)
    assert pack_prot["items"] == []

    monkeypatch.setattr(
        context_mod,
        "project_grep",
        lambda *_a, **_kw: (_ for _ in ()).throw(ApiError(400, "bad_param", "pattern quá dài")),
    )
    with pytest.raises(ApiError) as exc_info:
        build_context(store, root, "login_user", mode="text", source=policy)
    assert exc_info.value.code == "bad_param"
