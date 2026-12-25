import pytest

import gh_fake
from nexgraph_engine.analysis.prs import gh

DIFF = "diff --git a/util.py b/util.py\n--- a/util.py\n+++ b/util.py\n@@ -1 +1 @@\n-def helper(x):\n+def helper(x, y=1):\n"
VIEW = ('{"number": 8, "title": "Sẵn sàng", "state": "OPEN", "headRefName": "f8", "baseRefName": "main",'
        ' "author": {"login": "k"}, "isDraft": false, "reviewDecision": "", "statusCheckRollup": [],'
        ' "updatedAt": "2026-11-20T00:00:00Z", "url": "u"}')


@pytest.fixture
def pid(api, copy_fixture):
    p = api.open(copy_fixture("py_mini"))
    assert api.index(p["project_id"])["state"] == "done"
    return p["project_id"]


def test_status_available(api, pid, monkeypatch):
    gh_fake.install(monkeypatch, {})
    r = api.get(f"/v1/projects/{pid}/prs/status")
    assert r.status_code == 200 and r.json() == {"available": True, "reason": None, "repo": "acme/demo",
                                                 "default_branch": "main"}


@pytest.mark.parametrize("code, status", [("gh_missing", 409), ("gh_auth", 409), ("not_github", 409),
                                          ("gh_timeout", 504), ("gh_failed", 502)])
def test_gh_errors_are_coded_not_500(api, pid, monkeypatch, code, status):
    gh_fake.install(monkeypatch, {("repo", "view"): gh.GhError(code)})
    assert api.get(f"/v1/projects/{pid}/prs/status").json()["reason"] == code
    r = api.get(f"/v1/projects/{pid}/prs")
    assert r.status_code == status and r.json()["error"]["code"] == code


def test_list_and_detail(api, pid, monkeypatch):
    gh_fake.install(monkeypatch, {("pr", "view", "8"): VIEW, ("pr", "diff", "8"): DIFF})
    out = api.get(f"/v1/projects/{pid}/prs").json()
    assert len(out["prs"]) == 8 and out["conflicts"]
    d = api.get(f"/v1/projects/{pid}/prs/8").json()
    assert d["pr"]["number"] == 8 and d["test_selection"]["files"] == ["test_util.py"]
    assert d["cross_repo"] is None and d["comment"].startswith("## Review cục bộ: PR #8")


@pytest.mark.parametrize("bad", ["0", "-3", "abc", "1e3", "99999999999"])
def test_detail_rejects_bad_number(api, pid, monkeypatch, bad):
    calls = gh_fake.install(monkeypatch, {})
    r = api.get(f"/v1/projects/{pid}/prs/{bad}")
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_param"
    assert calls == []


def test_detail_unknown_pr_is_404(api, pid, monkeypatch):
    gh_fake.install(monkeypatch, {("pr", "view", "99"): gh.GhError("pr_not_found")})
    r = api.get(f"/v1/projects/{pid}/prs/99")
    assert r.status_code == 404 and r.json()["error"]["code"] == "pr_not_found"


def test_unknown_project(api):
    assert api.get("/v1/projects/nope/prs/status").status_code == 404


def test_prs_triage_impact_diff_tour_and_hunk_da_doc(api, pid, monkeypatch):
    import json

    sha_base = "a" * 40
    sha_head1 = "b" * 40
    sha_head2 = "c" * 40
    view_v1 = json.dumps({
        "number": 8,
        "title": "Đổi helper",
        "state": "OPEN",
        "headRefName": "f8",
        "baseRefName": "main",
        "baseRefOid": sha_base,
        "headRefOid": sha_head1,
        "author": {"login": "k"},
        "isDraft": False,
        "reviewDecision": "",
        "statusCheckRollup": [],
        "updatedAt": "2026-11-20T00:00:00Z",
        "url": "u",
    })
    gh_fake.install(monkeypatch, {("pr", "view", "8"): view_v1, ("pr", "diff", "8"): DIFF})

    # 1. Default GET /prs/8 giữ nguyên không rò risk/diff_tour
    legacy = api.get(f"/v1/projects/{pid}/prs/8").json()
    assert "risk" not in legacy and "diff_tour" not in legacy

    # 2. GET/POST /prs/triage trả risk_breakdown + conflict_matrix + đọc luat_kien_truc
    put_rule = api.client.put(
        f"/v1/projects/{pid}/architecture/rules",
        json={
            "version": 1,
            "rules": [{"id": "no-util-to-main", "version": 1, "kind": "forbidden", "from": {"path": "^util\\.py$"}, "to": {"path": "^main\\.py$"}}],
        },
        headers=api.headers,
    )
    assert put_rule.status_code == 200
    tri_get = api.get(f"/v1/projects/{pid}/prs/triage", params={"sections": "risk"})
    tri_post = api.post(f"/v1/projects/{pid}/prs/triage", json={"sections": ["risk", "conflict_matrix"]})
    assert tri_get.status_code == 200 and tri_post.status_code == 200
    assert tri_get.json()["items"] and tri_get.json()["items"] == tri_post.json()["items"]
    assert "risk_breakdown" in tri_get.json()["items"][0]
    assert "conflict_matrix" in tri_get.json()
    assert all("sameCluster" in c and "sharedHunks" in c for c in tri_get.json()["conflict_matrix"])

    # Fail-closed khi sai remote hoặc thiếu gh
    assert api.get(f"/v1/projects/{pid}/prs/triage", params={"repo": "evil/other"}).status_code == 400
    gh_fake.install(monkeypatch, {("repo", "view"): gh.GhError("gh_missing")})
    assert api.get(f"/v1/projects/{pid}/prs/triage").status_code == 409

    # 3. GET/POST /prs/8/impact & /prs/8/diff-tour & /prs/hunks/read + /prs/mark-hunk-read
    gh_fake.install(monkeypatch, {("pr", "view", "8"): view_v1, ("pr", "diff", "8"): DIFF})
    imp_get = api.get(
        f"/v1/projects/{pid}/prs/8/impact",
        params={"sections": "risk", "view": "review_first", "goal": "correctness"},
    )
    imp_post = api.post(
        f"/v1/projects/{pid}/prs/8/impact",
        json={"sections": ["risk"], "view": "review_first", "goal": "correctness"},
    )
    assert imp_get.status_code == 200 and imp_post.status_code == 200
    ig = imp_get.json()
    assert ig["risk"]["risk_breakdown"] == ig["risk_breakdown"]
    assert ig["diff_tour"]["hunks"] and ig["diff_tour"]["read_count"] == 0
    hunk = ig["diff_tour"]["hunks"][0]

    tour_ep = api.get(f"/v1/projects/{pid}/prs/8/diff-tour")
    assert tour_ep.status_code == 200 and tour_ep.json()["hunks"][0]["hunk_digest"] == hunk["hunk_digest"]

    # Chặn X-NexGraph-Audience: model 403 protected_source ở route ghi hunk đã đọc
    mark_payload = {
        "repo_key": ig["diff_tour"]["repo_key"],
        "base_sha": sha_base,
        "head_sha": sha_head1,
        "file_path": hunk["file_path"],
        "hunk_digest": hunk["hunk_digest"],
        "read": True,
    }
    for write_ep in ("hunks/read", "mark-hunk-read"):
        denied = api.post(
            f"/v1/projects/{pid}/prs/{write_ep}",
            json=mark_payload,
            headers={"X-NexGraph-Audience": "model"},
        )
        assert denied.status_code == 403 and denied.json()["error"]["code"] == "protected_source"

    marked = api.post(f"/v1/projects/{pid}/prs/mark-hunk-read", json=mark_payload)
    assert marked.status_code == 200 and marked.json()["read"] is True
    after_read = api.get(f"/v1/projects/{pid}/prs/8/diff-tour").json()
    assert after_read["hunks"][0]["read"] is True and after_read["read_count"] == 1

    # Đổi head_sha -> tự mất dấu đã đọc cũ
    after_new_head = api.get(
        f"/v1/projects/{pid}/prs/8/diff-tour",
        params={"head_sha": sha_head2},
    ).json()
    assert after_new_head["hunks"][0]["read"] is False and after_new_head["read_count"] == 0

    # Bỏ đánh dấu & validation lỗi
    unmarked = api.post(f"/v1/projects/{pid}/prs/hunks/read", json={**mark_payload, "read": False})
    assert unmarked.status_code == 200 and unmarked.json()["read"] is False
    assert api.post(
        f"/v1/projects/{pid}/prs/mark-hunk-read",
        json={**mark_payload, "file_path": "../secret.py"},
    ).status_code == 400
    assert api.post(
        f"/v1/projects/{pid}/prs/mark-hunk-read",
        json={**mark_payload, "base_sha": "short"},
    ).status_code == 400
