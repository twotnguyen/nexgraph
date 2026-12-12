"""Wave 1 (v0.3.0) HTTP route tests: PR state/base/wrong_base, export canvas/tree_html, clone branch, source author/contributor."""
from __future__ import annotations

import http.server
import subprocess
import threading
import time
from functools import partial
from pathlib import Path

import pytest

import gh_fake
import graphify.security as security
from nexgraph_engine.indexing.sources import clone as clone_module

PAGE = b"""<html><head><title>Design Notes</title></head>
<body><h1>Design</h1><p>Core architecture overview.</p></body></html>"""


def _wait_job(api, job_id: str, timeout: float = 60.0) -> dict:
    end = time.time() + timeout
    while time.time() < end:
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.05)
    raise AssertionError(f"job did not finish: {job}")


@pytest.fixture
def indexed_pid(api, copy_fixture):
    p = api.open(copy_fixture("py_mini"))
    assert api.index(p["project_id"])["state"] == "done"
    return p["project_id"]


@pytest.fixture
def multi_branch_repo(tmp_path: Path) -> Path:
    repo = tmp_path / "remote" / "multi"
    repo.mkdir(parents=True)
    git = ["git", "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false"]
    subprocess.run(["git", "init", "-q", "-b", "main", str(repo)], check=True)
    (repo / "main_only.py").write_text("def on_main():\n    return 1\n", encoding="utf-8")
    subprocess.run([*git, "-C", str(repo), "add", "."], check=True)
    subprocess.run([*git, "-C", str(repo), "commit", "-qm", "main commit"], check=True)
    subprocess.run([*git, "-C", str(repo), "checkout", "-qb", "feature/wave1"], check=True)
    (repo / "branch_only.py").write_text("def on_branch():\n    return 2\n", encoding="utf-8")
    subprocess.run([*git, "-C", str(repo), "add", "."], check=True)
    subprocess.run([*git, "-C", str(repo), "commit", "-qm", "branch commit"], check=True)
    subprocess.run([*git, "-C", str(repo), "checkout", "-q", "main"], check=True)
    return repo


@pytest.fixture
def local_web(tmp_path: Path, monkeypatch):
    site = tmp_path / "site"
    site.mkdir()
    (site / "notes.html").write_bytes(PAGE)
    handler = partial(http.server.SimpleHTTPRequestHandler, directory=str(site))
    handler.log_message = lambda *a, **k: None
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    orig = security._ip_is_blocked
    monkeypatch.setattr(security, "_ip_is_blocked", lambda ip: not ip.is_loopback and orig(ip))
    yield f"http://127.0.0.1:{server.server_address[1]}"
    server.shutdown()


def test_prs_route_filters_state_base_and_wrong_base(api, indexed_pid: str, monkeypatch):
    calls = gh_fake.install(monkeypatch, {})
    r_wrong = api.get(f"/v1/projects/{indexed_pid}/prs", params={"state": "all", "base": "main", "wrong_base": "true"})
    assert r_wrong.status_code == 200, r_wrong.text
    payload = r_wrong.json()
    assert payload["state"] == "all" and payload["base"] == "main"
    assert [p["number"] for p in payload["prs"]] == [1]
    assert any("--state" in c and "all" in c for c in calls)

    r_ok = api.get(f"/v1/projects/{indexed_pid}/prs", params={"state": "open", "wrong_base": "false"})
    assert r_ok.status_code == 200
    assert 1 not in [p["number"] for p in r_ok.json()["prs"]]

    bad_state = api.get(f"/v1/projects/{indexed_pid}/prs", params={"state": "draft"})
    assert bad_state.status_code == 400 and bad_state.json()["error"]["code"] == "bad_param"

    bad_base = api.get(f"/v1/projects/{indexed_pid}/prs", params={"base": "--evil"})
    assert bad_base.status_code == 400 and bad_base.json()["error"]["code"] == "bad_param"


@pytest.mark.parametrize("fmt,suffix", [("canvas", ".canvas"), ("tree_html", "-tree.html")])
def test_export_route_accepts_canvas_and_tree_html(api, indexed_pid: str, tmp_path: Path, fmt: str, suffix: str):
    r = api.post(
        f"/v1/projects/{indexed_pid}/export",
        json={"format": fmt, "scope": {"kind": "all"}, "out_dir": str(tmp_path)},
    )
    assert r.status_code == 200, r.text
    files = r.json()["files"]
    assert len(files) == 1 and files[0].endswith(suffix)
    assert Path(files[0]).stat().st_size > 0


def test_clone_route_supports_branch_and_rejects_bad_branch(api, multi_branch_repo: Path, monkeypatch):
    monkeypatch.setattr(clone_module, "git_remote", lambda url: multi_branch_repo.as_uri())

    for bad in ("--upload-pack=sh", "main..other", "foo//bar", "bad.lock", "-main"):
        bad_r = api.post("/v1/projects/clone", json={"url": "https://github.com/owner/multi", "branch": bad})
        assert bad_r.status_code == 400 and bad_r.json()["error"]["code"] == "bad_param"

    ok = api.post("/v1/projects/clone", json={"url": "https://github.com/owner/multi", "branch": "feature/wave1"})
    assert ok.status_code == 202, ok.text
    job = _wait_job(api, ok.json()["job_id"])
    assert job["state"] == "done", job
    cloned_path = Path(job["result"]["project"]["path"])
    assert (cloned_path / "branch_only.py").is_file()


def test_sources_route_forwards_author_and_contributor(api, indexed_pid: str, local_web: str):
    r = api.post(
        f"/v1/projects/{indexed_pid}/sources",
        json={
            "url": f"{local_web}/notes.html",
            "author": "Alice Author",
            "contributor": 'Team "Lead"',
        },
    )
    assert r.status_code == 202, r.text
    job = _wait_job(api, r.json()["job_id"])
    assert job["state"] == "done", job
    rel = job["result"]["file"]
    saved = api.app.state.services.data_dir / "sources" / indexed_pid / rel.removeprefix("sources/")
    content = saved.read_text(encoding="utf-8")
    assert 'contributor: "Team \\"Lead\\""' in content

    # When only author is provided, graphify.ingest stores it as contributor fallback
    r2 = api.post(
        f"/v1/projects/{indexed_pid}/sources",
        json={"url": f"{local_web}/notes.html", "author": "Solo Author"},
    )
    assert r2.status_code == 202, r2.text
    job2 = _wait_job(api, r2.json()["job_id"])
    assert job2["state"] == "done", job2
    rel2 = job2["result"]["file"]
    saved2 = api.app.state.services.data_dir / "sources" / indexed_pid / rel2.removeprefix("sources/")
    assert 'contributor: "Solo Author"' in saved2.read_text(encoding="utf-8")
