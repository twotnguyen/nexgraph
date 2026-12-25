from pathlib import Path

import pytest

from nexgraph_engine.analysis.bridge.to_nx import Scope
from nexgraph_engine.analysis.export.callflow_i18n import localize_callflow_html
from nexgraph_engine.analysis.export.run import export_graph

import re
import subprocess


@pytest.mark.parametrize("fmt,expect", [
    ("html", "py_mini app-graph.html"), ("callflow_html", "py_mini app-callflow.html"),
    ("obsidian", "py_mini app-obsidian"), ("wiki", "py_mini app-wiki"), ("svg", "py_mini app-graph.svg"),
    ("graphml", "py_mini app.graphml"), ("cypher", "py_mini app-cypher.txt"), ("json", "py_mini app-graph.json"),
    ("markdown", "py_mini app-GRAPH_REPORT.md")])
@pytest.mark.slow
def test_export_each_format(copy_fixture, index_project, tmp_path, fmt, expect):
    store, _, _ = index_project(copy_fixture("py_mini"))
    r = export_graph(store, fmt, Scope(), tmp_path, "py_mini app")
    target = tmp_path / expect
    assert str(target) in r.files and target.exists()
    assert (target.is_dir() and any(target.iterdir())) or (target.is_file() and target.stat().st_size > 0)
    assert r.truncated is False


@pytest.mark.slow
def test_export_does_not_call_llm(copy_fixture, index_project, tmp_path, monkeypatch):
    import shutil
    monkeypatch.setattr(shutil, "which", lambda name, *a, **k: pytest.fail(f"không được dò {name}"))
    store, _, _ = index_project(copy_fixture("py_mini"))
    export_graph(store, "wiki", Scope(), tmp_path, "x")


@pytest.mark.slow
def test_export_community_scope(copy_fixture, index_project, tmp_path):
    store, _, _ = index_project(copy_fixture("py_mini"))
    cid = store.communities()[0]["id"] if store.communities() else None
    if cid is None:
        pytest.skip("fixture không có cụm")
    r = export_graph(store, "json", Scope(kind="community", value=f"com:{cid}"), tmp_path, "x")
    assert r.files


def _indexed(api, copy_fixture):
    pid = api.open(copy_fixture("py_mini"))["project_id"]
    assert api.index(pid)["state"] == "done"
    return pid


@pytest.mark.slow
def test_export_route_ok(api, copy_fixture, tmp_path):
    pid = _indexed(api, copy_fixture)
    r = api.post(f"/v1/projects/{pid}/export", json={"format": "json", "scope": {"kind": "all"}, "out_dir": str(tmp_path)})
    assert r.status_code == 200 and r.json()["files"] and r.json()["truncated"] is False


@pytest.mark.slow
def test_markdown_export_uses_requested_node_scope(api, tmp_path):
    root = tmp_path / "Đồ án nguồn"
    root.mkdir()
    (root / "left.py").write_text("def selected_symbol():\n    return 1\n", encoding="utf-8")
    (root / "right.py").write_text("def unrelated_symbol():\n    return 2\n", encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"
    base = f"/v1/projects/{pid}"
    search = api.get(f"{base}/search", params={"q": "selected_symbol", "kinds": "function"})
    selected = next(row["node"]["id"] for row in search.json() if row["node"]["label"] == "selected_symbol")

    def export(scope):
        result = api.post(f"{base}/export", json={"format": "markdown", "scope": scope, "out_dir": str(tmp_path)})
        assert result.status_code == 200, result.text
        return Path(result.json()["files"][0]).read_text(encoding="utf-8")

    full = export({"kind": "all"})
    assert "unrelated_symbol" in full and "- 2 files" in full
    scoped = export({"kind": "node", "value": selected})
    assert "selected_symbol" in scoped and "- 1 files" in scoped
    assert "unrelated_symbol" not in scoped and "right.py" not in scoped


@pytest.mark.parametrize("scope", [
    {"kind": "node", "value": "unknown-node"},
    {"kind": "community", "value": "com:999999"},
    {"kind": "community", "value": "com:" + "9" * 30},
])
@pytest.mark.slow
def test_invalid_markdown_scope_does_not_write_full_report(api, copy_fixture, tmp_path, scope):
    pid = _indexed(api, copy_fixture)
    output = tmp_path / "exports"
    output.mkdir()
    result = api.post(f"/v1/projects/{pid}/export", json={"format": "markdown", "scope": scope, "out_dir": str(output)})
    assert result.status_code == 404 and result.json()["error"]["code"] == "unknown_scope"
    assert list(output.iterdir()) == []


@pytest.mark.parametrize("out_dir", ["relative/dir", "/nonexistent/nexgraph-x"])
@pytest.mark.slow
def test_export_route_bad_out_dir(api, copy_fixture, out_dir):
    pid = _indexed(api, copy_fixture)
    r = api.post(f"/v1/projects/{pid}/export", json={"format": "json", "scope": {"kind": "all"}, "out_dir": out_dir})
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_path"


def test_export_route_unindexed(api, tmp_path):
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "a.py").write_text("x = 1\n")
    pid = api.open(tmp_path / "src")["project_id"]
    r = api.post(f"/v1/projects/{pid}/export", json={"format": "json", "scope": {"kind": "all"}, "out_dir": str(tmp_path)})
    assert r.status_code == 409 and r.json()["error"]["code"] == "not_indexed"


@pytest.mark.parametrize("uri", [
    "http://127.0.0.1:7474", "https://example.com", "file:///etc/passwd",
    "http://169.254.169.254/latest/meta-data", "khong-co-scheme", "javascript:alert(1)",
])
@pytest.mark.slow
def test_push_rejects_unsupported_scheme(api, copy_fixture, uri):
    pid = _indexed(api, copy_fixture)
    r = api.post(f"/v1/projects/{pid}/export/push",
                 json={"target": "neo4j", "uri": uri, "user": "neo4j", "password": "s3cret-pw-scheme", "scope": {"kind": "all"}})
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_param"
    assert "s3cret-pw-scheme" not in r.text


@pytest.mark.parametrize("uri", ["bolt://h:7687", "bolt+s://h", "neo4j://h", "neo4j+s://h", "redis://h", "rediss://h"])
def test_validate_push_uri_allows_driver_schemes(uri):
    from nexgraph_engine.analysis.export.run import validate_push_uri
    assert validate_push_uri(uri) == uri.split("://")[0]


@pytest.mark.slow
def test_export_route_obeys_export_root(api, copy_fixture, tmp_path, monkeypatch):
    pid = _indexed(api, copy_fixture)
    allowed = tmp_path / "allowed"
    allowed.mkdir()
    monkeypatch.setenv("NEXGRAPH_EXPORT_ROOT", str(allowed))
    body = {"format": "json", "scope": {"kind": "all"}, "out_dir": str(allowed)}
    assert api.post(f"/v1/projects/{pid}/export", json=body).status_code == 200
    body["out_dir"] = str(tmp_path)  # thư mục cha nằm ngoài root được phép
    r = api.post(f"/v1/projects/{pid}/export", json=body)
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_path"


@pytest.mark.slow
def test_push_unreachable_server(api, copy_fixture):
    pid = _indexed(api, copy_fixture)
    r = api.post(f"/v1/projects/{pid}/export/push",
                 json={"target": "neo4j", "uri": "bolt://127.0.0.1:1", "user": "neo4j", "password": "s3cret-pw", "scope": {"kind": "all"}})
    assert r.status_code == 502 and r.json()["error"]["code"] == "push_failed"
    assert "s3cret-pw" not in r.text  # mật khẩu không lộ trong thông điệp


@pytest.mark.slow
def test_svg_export_of_graph_over_500_nodes(index_project, tmp_path):
    # networkx.spring_layout chuyển sang ma trận thưa (scipy) khi đồ thị >= 500 nút: lỗi thật trên dự án NestJS.
    root = tmp_path / "big"
    root.mkdir()
    for f in range(3):
        (root / f"m{f}.py").write_text("".join(f"def f{f}_{i}():\n    return f{f}_{(i + 1) % 200}()\n" for i in range(200)))
    store, _, _ = index_project(root)
    r = export_graph(store, "svg", Scope(), tmp_path, "big")
    assert (tmp_path / "big-graph.svg").stat().st_size > 0 and r.files


@pytest.mark.slow
def test_export_route_unexpected_error_is_json(api, copy_fixture, tmp_path, monkeypatch):
    pid = _indexed(api, copy_fixture)
    import nexgraph_engine.interfaces.api.routes_export as routes
    monkeypatch.setattr(routes, "export_graph", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    r = api.post(f"/v1/projects/{pid}/export", json={"format": "svg", "scope": {"kind": "all"}, "out_dir": str(tmp_path)})
    assert r.status_code == 500 and r.json()["error"]["code"] == "export_failed" and "boom" in r.json()["error"]["message"]


@pytest.mark.slow
def test_export_twice_does_not_overwrite_the_first_file(index_project, copy_fixture, tmp_path):
    store, _, _ = index_project(copy_fixture("py_mini"))
    first = Path(export_graph(store, "json", Scope(), tmp_path, "py_mini app").files[0])
    first.write_bytes(b"nguoi dung da sua")
    second = Path(export_graph(store, "json", Scope(), tmp_path, "py_mini app").files[0])
    assert second != first and second.is_file() and second.stat().st_size > 0
    assert first.read_bytes() == b"nguoi dung da sua"  # không ghi đè im lặng


@pytest.mark.slow
def test_directory_export_twice_keeps_both_dirs(index_project, copy_fixture, tmp_path):
    store, _, _ = index_project(copy_fixture("py_mini"))
    first = Path(export_graph(store, "wiki", Scope(), tmp_path, "app").files[0])
    second = Path(export_graph(store, "wiki", Scope(), tmp_path, "app").files[0])
    assert first != second and first.is_dir() and second.is_dir()
    assert any(first.iterdir()) and any(second.iterdir())


@pytest.mark.slow
def test_failed_export_leaves_no_placeholder_file(index_project, copy_fixture, tmp_path, monkeypatch):
    from nexgraph_engine.analysis.export import run as run_mod

    store, _, _ = index_project(copy_fixture("py_mini"))
    monkeypatch.setattr(run_mod, "_write", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("hỏng")))
    with pytest.raises(RuntimeError):
        run_mod.export_graph(store, "json", Scope(), tmp_path, "py_mini app")
    assert [p.name for p in tmp_path.iterdir() if p.suffix == ".json" or p.name.startswith(".")] == []


_FMT_TARGETS = [
    ("html", "py_mini app-graph.html"), ("callflow_html", "py_mini app-callflow.html"),
    ("obsidian", "py_mini app-obsidian"), ("wiki", "py_mini app-wiki"), ("svg", "py_mini app-graph.svg"),
    ("graphml", "py_mini app.graphml"), ("cypher", "py_mini app-cypher.txt"), ("json", "py_mini app-graph.json"),
    ("markdown", "py_mini app-GRAPH_REPORT.md")]


def _no_hard_links(monkeypatch):
    """Ổ FAT32/exFAT/SMB: `os.link` ném ENOTSUP (đo được trên ổ FAT thật, xem rereview-36)."""
    import errno
    import os

    def unsupported(src, dst, *args, **kwargs):
        raise OSError(errno.ENOTSUP, "Operation not supported", str(src), None, str(dst))

    monkeypatch.setattr(os, "link", unsupported)


@pytest.mark.parametrize("fmt,expect", _FMT_TARGETS)
@pytest.mark.slow
def test_export_each_format_on_filesystem_without_hard_links(copy_fixture, index_project, tmp_path, monkeypatch, fmt, expect):
    store, _, _ = index_project(copy_fixture("py_mini"))
    _no_hard_links(monkeypatch)
    r = export_graph(store, fmt, Scope(), tmp_path, "py_mini app")
    target = tmp_path / expect
    assert str(target) in r.files and target.exists()
    assert (target.is_dir() and any(target.iterdir())) or (target.is_file() and target.stat().st_size > 0)
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith(".") and p.name.endswith(".tmp")] == []


@pytest.mark.slow
def test_export_without_hard_links_still_does_not_overwrite(copy_fixture, index_project, tmp_path, monkeypatch):
    store, _, _ = index_project(copy_fixture("py_mini"))
    _no_hard_links(monkeypatch)
    first = Path(export_graph(store, "json", Scope(), tmp_path, "py_mini app").files[0])
    first.write_bytes(b"nguoi dung da sua")
    second = Path(export_graph(store, "json", Scope(), tmp_path, "py_mini app").files[0])
    assert second.name == "py_mini app-graph-2.json"
    assert first.read_bytes() == b"nguoi dung da sua" and second.stat().st_size > 0


@pytest.mark.slow
def test_hard_kill_during_write_leaves_no_destination_file(copy_fixture, index_project, tmp_path):
    """SIGKILL giữa lúc ghi (mất điện): tên đích chưa được tạo, không có tệp dở 0 byte/dở dang.

    Mô phỏng đúng lỗi thật của head 4705df3: tên đích được giữ chỗ rồi ghi trực tiếp vào đó, kill cứng
    để lại `py_mini app-graph.json` dở (reviewer đo 12 byte). Trên code hiện tại chữ dở chỉ nằm ở tệp tạm ẩn.
    """
    import signal
    import subprocess
    import sys

    store, _, _ = index_project(copy_fixture("py_mini"))
    db = store.conn.execute("PRAGMA database_list").fetchone()[2]
    out = tmp_path / "out"
    out.mkdir()
    # POSIX: SIGKILL thật; Windows không có SIGKILL nên dùng os._exit (cũng bỏ qua finally/atexit).
    kill = "os.kill(os.getpid(), signal.SIGKILL)" if hasattr(signal, "SIGKILL") else "os._exit(9)"
    expected = -signal.SIGKILL if hasattr(signal, "SIGKILL") else 9
    script = (
        "import os, signal, sqlite3\n"
        "from pathlib import Path\n"
        "from nexgraph_engine.analysis.bridge.to_nx import Scope\n"
        "from nexgraph_engine.storage.store.graph_store import GraphStore\n"
        "import nexgraph_engine.analysis.export.run as run\n"
        "\n"
        "def half_then_kill(store, fmt, scope, target, project_name, gx, **kwargs):\n"
        "    with open(target, 'wb') as fh:\n"
        "        fh.write(b'x' * 4096)\n"
        "        fh.flush()\n"
        "        os.fsync(fh.fileno())\n"
        f"        {kill}\n"
        "\n"
        "run._write = half_then_kill\n"
        f"conn = sqlite3.connect({db!r})\n"
        f"run.export_graph(GraphStore(conn), 'json', Scope(), Path({str(out)!r}), 'py_mini app')\n"
    )
    proc = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=120)
    assert proc.returncode == expected, (proc.returncode, proc.stderr[-800:])
    assert [p.name for p in out.iterdir() if not p.name.startswith(".")] == []


@pytest.mark.slow
def test_export_cleans_stale_temp_files_left_by_killed_runs(copy_fixture, index_project, tmp_path):
    """Tệp `.{tên}.*.tmp` còn lại do lần xuất bị kill phải được dọn khi xuất lần sau vào cùng thư mục."""
    import os
    import time

    store, _, _ = index_project(copy_fixture("py_mini"))
    stale = tmp_path / ".py_mini app-graph.json.deadbeef.tmp"
    stale.write_bytes(b"rac cua lan xuat bi kill")
    os.utime(stale, (time.time() - 7200, time.time() - 7200))  # cũ hơn 1 giờ
    fresh = tmp_path / ".py_mini app-graph.json.cafebabe.tmp"
    fresh.write_bytes(b"dang ghi do")
    export_graph(store, "json", Scope(), tmp_path, "py_mini app")
    assert not stale.exists()
    assert fresh.exists(), "tệp tạm mới (< 1 giờ) có thể của tiến trình khác đang ghi, không được xoá"


@pytest.mark.slow
def test_callflow_export_forwards_lang(copy_fixture, index_project, tmp_path, monkeypatch):
    """M2 (review 23/11): HTML callflow phải nhận `lang` của lần xuất, không luôn ép 'en'."""
    import graphify.callflow_html as callflow

    seen: dict = {}

    def fake_write(*args, **kwargs):
        seen.update(kwargs)
        Path(kwargs["output"]).write_text("<!doctype html><title>callflow</title>", encoding="utf-8")
        return Path(kwargs["output"])

    monkeypatch.setattr(callflow, "write_callflow_html", fake_write)
    store, _, _ = index_project(copy_fixture("py_mini"))
    export_graph(store, "callflow_html", Scope(), tmp_path, "py_mini app", lang="vi")
    assert seen["lang"] == "vi"
    export_graph(store, "callflow_html", Scope(), tmp_path, "py_mini en", lang="en")
    assert seen["lang"] == "en"


@pytest.mark.slow
def test_callflow_html_in_vietnamese(copy_fixture, index_project, tmp_path):
    """MIN-47-eng: `lang=vi` phải dịch nội dung HTML callflow (pick_text vendored chỉ có zh/en)."""
    store, _, _ = index_project(copy_fixture("py_mini"))

    def exported(lang: str) -> str:
        (tmp_path / lang).mkdir()
        r = export_graph(store, "callflow_html", Scope(), tmp_path / lang, "py_mini app", lang=lang)
        return Path(r.files[0]).read_text(encoding="utf-8")

    vi, en = exported("vi"), exported("en")
    assert '<html lang="vi">' in vi and '<html lang="en">' in en
    # Tiêu đề + chrome do graphify sinh cứng trong template
    assert "Complete Call Flow &amp; Architecture Documentation" in en
    assert "Complete Call Flow &amp; Architecture Documentation" not in vi
    assert "— Tài liệu luồng gọi &amp; kiến trúc đầy đủ" in vi
    assert "Generated from graphify knowledge graph: 11 nodes" in en
    assert "Sinh từ đồ thị tri thức NexGraph: 11 nút" in vi
    # Các khối chính
    assert "Call Details" in en and "Chi tiết lời gọi" in vi
    assert "Architecture Layers" in en and "Các tầng kiến trúc" in vi
    assert "Architecture Overview" in en and "Tổng quan kiến trúc" in vi
    assert "Project Statistics" in en and "Thống kê dự án" in vi
    assert "<th>Tầng</th><th>Nút</th><th>Cộng đồng</th>" in vi
    # Câu do pick_text sinh (nhãn tag, mô tả nút, ghi chú)
    assert ">Function<" in en and ">Hàm<" in vi
    assert ">Module<" in en and ">Mô-đun<" in vi
    assert "Module file in main.py." in en and "Tệp mô-đun trong main.py." in vi
    assert "External entry / no inbound edge" in en and "Điểm vào ngoài / không có cạnh vào" in vi
    assert "groups implementation around" in en and "gom phần triển khai quanh" in vi
    assert "This section comes from graphify community clustering." in en
    assert "Phần này do NexGraph gom cụm cộng đồng sinh ra." in vi
    # Thanh công cụ Mermaid (JS template của graphify, review-48 Minor 4)
    assert 'title="Zoom out"' in en and 'title="Thu nhỏ"' in vi
    assert 'title="Zoom in"' in en and 'title="Phóng to"' in vi
    assert 'title="Fit width">Fit</button>' in en and 'title="Vừa chiều rộng">Vừa</button>' in vi
    assert 'title="Reset view">Reset</button>' in en and 'title="Đặt lại khung nhìn">Đặt lại</button>' in vi
    assert ">Fit<" not in vi and ">Reset<" not in vi
    # EN như cũ: không lẫn tiếng Việt (fixture py_mini là mã tiếng Anh)
    assert not any(ch in en for ch in "ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ")


def _git_init(root: Path) -> str:
    """Khởi tạo repo git + commit đầu, trả HEAD (để test commit của lần xuất)."""
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    subprocess.run(["git", "-C", str(root), "add", "-A"], check=True)
    subprocess.run(["git", "-C", str(root), "-c", "user.email=e9@example.com", "-c", "user.name=E9",
                    "commit", "-q", "-m", "fixture"], check=True)
    return subprocess.run(["git", "-C", str(root), "rev-parse", "HEAD"], capture_output=True, text=True,
                          check=True).stdout.strip()


@pytest.mark.slow
def test_html_export_title_is_project_name(copy_fixture, index_project, tmp_path):
    """F3 (A3b-P1): `<title>` HTML đồ thị phải là tên dự án, không phải tệp tạm `.<uuid>.tmp`."""
    store, _, _ = index_project(copy_fixture("py_mini"))
    r = export_graph(store, "html", Scope(), tmp_path, "py_mini app")
    html = Path(r.files[0]).read_text(encoding="utf-8")
    title = re.search(r"<title>(.*?)</title>", html, re.S).group(1)
    assert title == "py_mini app — NexGraph"
    assert ".tmp" not in title


@pytest.mark.parametrize("name", [r"QA\Desktop", "A$B&C", r"team\1 $&"])
@pytest.mark.slow
def test_html_export_title_keeps_regex_special_chars(copy_fixture, index_project, tmp_path, name):
    """E9b-2 (review-62 Important 2): tên dự án có `\\`, `$`, `&` từng làm `re.subn` báo `bad escape` → 500."""
    from html import escape as html_escape

    store, _, _ = index_project(copy_fixture("py_mini"))
    out = tmp_path / f"case-{len(name)}-{abs(hash(name))}"
    out.mkdir()
    r = export_graph(store, "html", Scope(), out, name)
    html = Path(r.files[0]).read_text(encoding="utf-8")
    title = re.search(r"<title>(.*?)</title>", html, re.S).group(1)
    assert title == f"{html_escape(name)} — NexGraph"


@pytest.mark.slow
def test_callflow_uses_project_name_and_git_commit(copy_fixture, index_project, tmp_path):
    """P1-F1: tiêu đề callflow lấy tên dự án thật + commit HEAD, không phải thư mục tạm và "unknown"."""
    root = copy_fixture("py_mini")
    head = _git_init(root)
    store, _, _ = index_project(root)
    r = export_graph(store, "callflow_html", Scope(), tmp_path, "du an mau", lang="en")
    html = Path(r.files[0]).read_text(encoding="utf-8")
    assert "nexgraph-callflow-" not in html
    assert "<h1>du an mau — Complete Call Flow &amp; Architecture Documentation</h1>" in html
    assert f"Commit: {head[:7]}" in html


@pytest.mark.slow
def test_callflow_sections_are_real_communities(copy_fixture, index_project, tmp_path):
    """P1-F1: mục lục theo cộng đồng thật của đồ thị, không theo archetype cứng của graphify."""
    store, _, _ = index_project(copy_fixture("polyglot"))
    r = export_graph(store, "callflow_html", Scope(), tmp_path, "polyglot", lang="en")
    html = Path(r.files[0]).read_text(encoding="utf-8")
    assert "Extraction Pipeline" not in html and "CLI &amp; Skill Installers" not in html
    labels = [row[0] for row in store.conn.execute("SELECT ten FROM khoi_kien_truc ORDER BY ten")]
    assert len(labels) >= 8
    links = re.findall(r'<a href="#[^"]*">([^<]+)</a>', html)
    assert set(labels) <= set(links)


@pytest.mark.slow
def test_callflow_section_labels_follow_lang(copy_fixture, index_project, tmp_path):
    """Nhãn cụm lưu tiếng Việt (`Cụm quanh X`) phải dịch khi xuất callflow tiếng Anh."""
    store, _, _ = index_project(copy_fixture("py_mini"))

    def exported(lang: str) -> str:
        (tmp_path / lang).mkdir()
        r = export_graph(store, "callflow_html", Scope(), tmp_path / lang, "py_mini app", lang=lang)
        return Path(r.files[0]).read_text(encoding="utf-8")

    en, vi = exported("en"), exported("vi")
    assert "Cụm quanh" not in en
    assert "Cluster around " in en
    assert "Cụm quanh" in vi


def _arrow_chain(html: str) -> str:
    match = re.search(r'<div class="arrow-chain">(.*?)</div>', html, re.S)
    assert match, "không thấy thẻ luồng trong HTML callflow"
    return match.group(1)


@pytest.mark.slow
def test_callflow_has_no_flow_without_inter_community_edges(copy_fixture, index_project, tmp_path):
    """E9b-1 (review-62 Important 1): 0 cạnh giữa cộng đồng thì không in "Luồng chính" hay mũi tên nối mục."""
    store, _, _ = index_project(copy_fixture("polyglot"))

    def exported(lang: str) -> str:
        (tmp_path / lang).mkdir()
        r = export_graph(store, "callflow_html", Scope(), tmp_path / lang, "polyglot", lang=lang)
        return Path(r.files[0]).read_text(encoding="utf-8")

    en, vi = exported("en"), exported("vi")
    # Fixture polyglot: 8 cộng đồng, 0 cạnh liên cộng đồng → mọi mũi tên/chuỗi giữa mục đều là bịa.
    assert " -.-> " not in en and " -.-> " not in vi
    assert "java -&gt; cpp" not in en and "java -&gt; cpp" not in vi
    assert _arrow_chain(en) == "No call flow between communities."
    assert _arrow_chain(vi) == "Không có luồng gọi giữa các nhóm."
    assert "<h4>Core Flow</h4>" not in en and "<h4>Luồng chính</h4>" not in vi


@pytest.mark.slow
def test_callflow_flow_uses_only_real_inter_community_edges(copy_fixture, index_project, tmp_path):
    """E9b-1: có cạnh thật 1→2 thì chuỗi chỉ gồm hai mục đó, không nối tiếp mục "Khác" không có cạnh."""
    store, _, _ = index_project(copy_fixture("bookstore_app"))

    def exported(lang: str) -> str:
        (tmp_path / lang).mkdir()
        r = export_graph(store, "callflow_html", Scope(), tmp_path / lang, "bookstore_app", lang=lang)
        return Path(r.files[0]).read_text(encoding="utf-8")

    assert _arrow_chain(exported("en")) == "lib -&gt; Cluster around auth_service.dart"
    assert _arrow_chain(exported("vi")) == "lib -&gt; Cụm quanh auth_service.dart"


def _synthetic_bg():
    """Đồ thị 3 cộng đồng: hai cạnh thật 1→2, một cạnh AMBIGUOUS 2→3 (không được tính)."""
    import networkx as nx

    from nexgraph_engine.analysis.bridge.to_nx import BridgeGraph

    def edge(a: str, b: str, *, relation: str = "calls", confidence: str = "EXTRACTED", score: float = 0.9) -> dict:
        return {"source": a, "target": b, "relation": relation, "confidence": confidence,
                "confidence_score": score, "weight": 1, "source_file": ""}

    graph = nx.Graph()
    for node, cid in (("a1", 1), ("a2", 1), ("b1", 2), ("b2", 2), ("c1", 3), ("c2", 3)):
        graph.add_node(node, id=node, community=cid, label=node)
    graph.add_edge("a1", "b1", **edge("a1", "b1"))
    graph.add_edge("a2", "b2", **edge("a2", "b2"))
    graph.add_edge("a2", "c2", **edge("a2", "c2", confidence="AMBIGUOUS", score=0.2))
    return BridgeGraph(G=graph, communities={1: ["a1", "a2"], 2: ["b1", "b2"], 3: ["c1", "c2"]},
                       labels={1: "Alpha", 2: "Beta", 3: "Gamma"})


def test_apply_callflow_flow_follows_real_edges_only():
    """E9b-1: chuỗi theo hướng/trọng số cạnh thật; mục không có cạnh đi ra không bị nối tiếp."""
    from nexgraph_engine.analysis.export.callflow_flow import apply_callflow_flow, flow_chain, section_edge_weights

    bg = _synthetic_bg()
    sections = [{"id": "community-1", "name": "Alpha", "communities": ["1"]},
                {"id": "community-2", "name": "Beta", "communities": ["2"]},
                {"id": "community-3", "name": "Gamma", "communities": ["3"]}]
    weights = section_edge_weights(bg, sections)
    assert weights == {("community-1", "community-2"): 2}
    assert flow_chain(sections, weights) == ["community-1", "community-2"]

    html = ('<h4>Core Flow</h4><div class="arrow-chain">Alpha -> Beta -> Gamma</div>'
            '<pre class="mermaid">\n    COMMUNITY_1 -.-> COMMUNITY_2\n    COMMUNITY_2 -.-> COMMUNITY_3\n</pre>')
    out = apply_callflow_flow(html, bg, sections, "en")
    assert '<div class="arrow-chain">Alpha -&gt; Beta</div>' in out
    assert " -.-> " not in out


@pytest.mark.slow
def test_markdown_export_follows_lang(copy_fixture, index_project, tmp_path):
    """F4 (A3b-P1): báo cáo Markdown nhận `lang` như callflow, không luôn tiếng Anh."""
    store, _, _ = index_project(copy_fixture("polyglot"))

    def exported(lang: str) -> str:
        (tmp_path / lang).mkdir()
        r = export_graph(store, "markdown", Scope(), tmp_path / lang, "polyglot", lang=lang)
        return Path(r.files[0]).read_text(encoding="utf-8")

    vi, en = exported("vi"), exported("en")
    assert vi.startswith("# Báo cáo đồ thị - polyglot")
    assert "## Kiểm tra kho mã" in vi and "## Tóm tắt" in vi and "## Cộng đồng" in vi
    assert "## Summary" not in vi and "## Corpus Check" not in vi
    assert "## Câu hỏi gợi ý" in vi and "## Suggested Questions" not in vi
    assert "Không đủ tín hiệu để sinh câu hỏi." in vi
    assert "Độ gắn kết:" in vi and "Nút (" in vi
    assert "- 2 cạnh" in vi and " - 2 edges" not in vi
    assert "## Summary" in en and "## Corpus Check" in en and "## Tóm tắt" not in en


def test_markdown_vi_translates_negative_community_id_and_more_suffix():
    """E9b-3 (review-62 Minor): `### Community -1` và `(+4 more)` từng còn tiếng Anh trên docs_app."""
    from nexgraph_engine.analysis.report.markdown_i18n import localize_markdown

    md = ('## Communities (1 total, 0 thin omitted)\n'
          '\n### Community -1 - "Khác"\n'
          'Cohesion: 0.00\n'
          'Nodes (12): AuthService, login, helper (+4 more)\n'
          '- **7 isolated node(s):** `helper`, `main.py` (+2 more)\n')
    out = localize_markdown(md, "vi")
    assert '### Cộng đồng -1 - "Khác"' in out
    assert "Nút (12): AuthService, login, helper (+4 nữa)" in out
    assert "- **7 nút cô lập:** `helper`, `main.py` (+2 nữa)" in out
    assert "Community -1" not in out and "more)" not in out


@pytest.mark.slow
def test_markdown_export_translates_other_community_heading(copy_fixture, index_project, tmp_path):
    """E9b-3: docs_app chỉ có cộng đồng -1 ("Khác") — tiêu đề dịch, ID và nhãn giữ nguyên."""
    store, _, _ = index_project(copy_fixture("docs_app"))
    r = export_graph(store, "markdown", Scope(), tmp_path, "docs_app", lang="vi")
    md = Path(r.files[0]).read_text(encoding="utf-8")
    assert '### Cộng đồng -1 - "Khác"' in md
    assert "### Community" not in md


_CALLFLOW_RULE_SAMPLES = [
    # (nguồn tiếng Anh, bản dịch phải có trong kết quả) — phủ MỌI quy tắc trong _RULES + _NOTE.
    (" — Complete Call Flow &amp; Architecture Documentation", " — Tài liệu luồng gọi &amp; kiến trúc đầy đủ"),
    ("Generated from graphify knowledge graph: 11 nodes, 15 edges, 2 communities. Commit: abc1234",
     "Sinh từ đồ thị tri thức NexGraph: 11 nút, 15 cạnh, 2 cộng đồng. Commit: abc1234"),
    ('<h2 id="overview">1. Architecture Overview</h2>', '<h2 id="overview">1. Tổng quan kiến trúc</h2>'),
    ('<a href="#overview">Architecture Overview</a>', '<a href="#overview">Tổng quan kiến trúc</a>'),
    ('<h2 id="other">3. Other</h2>', '<h2 id="other">3. Khác</h2>'),
    ('<a href="#other">Other</a>', '<a href="#other">Khác</a>'),
    ("<h4>Architecture Layers</h4>", "<h4>Các tầng kiến trúc</h4>"),
    ("<tr><th>Layer</th><th>Nodes</th><th>Communities</th></tr>",
     "<tr><th>Tầng</th><th>Nút</th><th>Cộng đồng</th></tr>"),
    ("<h4>Core Flow</h4>", "<h4>Luồng chính</h4>"),
    (">Graph nodes -> documentation<", ">Các nút đồ thị -> tài liệu<"),
    ("Serving API groups implementation around utilpy, mostly in main.py. This section covers 11 nodes"
     " and 15 internal edges; the diagram shows only representative relationships to stay readable.",
     "Serving API gom phần triển khai quanh utilpy, chủ yếu ở main.py. Phần này gồm 11 nút và 15 cạnh nội bộ;"),
    ("<h3>Call Details</h3>", "<h3>Chi tiết lời gọi</h3>"),
    ('<th style="width:28%">Node</th>', '<th style="width:28%">Nút</th>'),
    ('<th style="width:10%">Type</th>', '<th style="width:10%">Loại</th>'),
    ('<th style="width:17%">Caller</th>', '<th style="width:17%">Nơi gọi</th>'),
    ('<th style="width:20%">Callees</th>', '<th style="width:20%">Được gọi</th>'),
    ('<th style="width:20%">Description</th>', '<th style="width:20%">Mô tả</th>'),
    ("<td>External entry / no inbound edge</td>", "<td>Điểm vào ngoài / không có cạnh vào</td>"),
    ("<td>No direct outbound edge</td>", "<td>Không có cạnh ra trực tiếp</td>"),
    ("<td>Module file in main.py.</td>", "<td>Tệp mô-đun trong main.py.</td>"),
    ("<td>Design note for App.</td>", "<td>Ghi chú thiết kế cho App.</td>"),
    ("<td>Documentation node describing Guide.</td>", "<td>Nút tài liệu mô tả Guide.</td>"),
    ("<td>App node in main.py.</td>", "<td>Nút App trong main.py.</td>"),
    ("<h4>Key Files</h4>", "<h4>Tệp chính</h4>"),
    ("<tr><th>File</th><th>Coverage</th></tr>", "<tr><th>Tệp</th><th>Độ phủ</th></tr>"),
    ('<td colspan="2">No source file mapping</td>', '<td colspan="2">Không có tệp nguồn</td>'),
    ("<h4>Design Notes</h4>", "<h4>Ghi chú thiết kế</h4>"),
    ("No high-confidence call edges detected", "Không phát hiện cạnh gọi có độ tin cậy cao"),
    ('<h2 id="stats">Project Statistics</h2>', '<h2 id="stats">Thống kê dự án</h2>'),
    ("<h4>Graph</h4>", "<h4>Đồ thị</h4>"),
    ("<tr><td>Nodes</td>", "<tr><td>Nút</td>"),
    ("<tr><td>Edges</td>", "<tr><td>Cạnh</td>"),
    ("<tr><td>Hyperedges</td>", "<tr><td>Siêu cạnh</td>"),
    ("<tr><td>Communities</td>", "<tr><td>Cộng đồng</td>"),
    ("<tr><td>Documented Sections</td>", "<tr><td>Phần đã ghi tài liệu</td>"),
    ("<h4>Edge Confidence</h4>", "<h4>Độ tin cậy của cạnh</h4>"),
    ('title="Zoom out"', 'title="Thu nhỏ"'),
    ('title="Zoom in"', 'title="Phóng to"'),
    ('title="Fit width">Fit</button>', 'title="Vừa chiều rộng">Vừa</button>'),
    ('title="Reset view">Reset</button>', 'title="Đặt lại khung nhìn">Đặt lại</button>'),
    (" — Architecture Documentation</p>", " — Tài liệu kiến trúc</p>"),
    ("Generated: 2026-11-23 14:26 UTC · graphify callflow-html", "Tạo lúc: 2026-11-23 14:26 UTC · NexGraph callflow"),
    ('<h2 id="hyperedges">Group Relationships (Hyperedges)</h2>',
     '<h2 id="hyperedges">Quan hệ nhóm (Siêu cạnh)</h2>'),
    ("    %% Omitted for readability: 3 nodes, 2 edges", "    %% Bỏ bớt cho dễ đọc: 3 nút, 2 cạnh"),
    (" — 3 participants</p>", " — 3 thành viên</p>"),
    ("<li>... and 5 more</li>", "<li>... và 5 nữa</li>"),
    ("This section comes from graphify community clustering. Relationship summary: calls x2. "
     "The diagram prioritizes high-confidence calls or usage relationships; the table keeps the broader"
     " node inventory.",
     "Tóm tắt quan hệ: gọi x2"),
]


def test_every_callflow_translation_rule_applies():
    """MIN-48: test cũ chỉ phủ ~15/42 quy tắc; đây phủ từng quy tắc, để graphify đổi chuỗi là đỏ ngay."""
    from nexgraph_engine.analysis.export.callflow_i18n import _RULES

    assert len(_RULES) + 1 == len(_CALLFLOW_RULE_SAMPLES)  # thêm quy tắc phải thêm mẫu
    for english, vietnamese in _CALLFLOW_RULE_SAMPLES:
        out = localize_callflow_html(english, "vi")
        assert vietnamese in out, f"chưa dịch: {english!r} → {out!r}"
        if english != vietnamese:
            assert english not in out, f"còn nguyên tiếng Anh: {english!r}"


def test_callflow_section_names_translated_only_as_labels():
    """MIN-48: tên phần trùng tên dự án/cụm/nút không được dịch; chỉ nhãn do graphify sinh mới dịch."""
    html = ('<a href="#x">Serving API</a><h2 id="x">2. Serving API</h2>'
            "<h4>Tests &amp; Fixtures</h4>"
            "<p>Serving API gom phần triển khai quanh utilpy, chủ yếu ở main.py.</p>"
            "<tr><td>Serving API</td><td>3</td></tr>"
            '<div class="arrow-chain">Serving API -> Graph Build</div>'
            '<span class="tag tag-class">Serving API</span><td>Serving API</td>')
    out = localize_callflow_html(html, "vi")

    assert '<a href="#x">Phục vụ API</a>' in out
    assert '<h2 id="x">2. Phục vụ API</h2>' in out
    assert "<h4>Kiểm thử &amp; dữ liệu mẫu</h4>" in out
    assert "<p>Phục vụ API gom phần triển khai quanh utilpy" in out
    assert "<tr><td>Phục vụ API</td><td>3</td></tr>" in out
    assert '<div class="arrow-chain">Phục vụ API -> Dựng đồ thị</div>' in out
    # Dữ liệu (nhãn nút/tệp) giữ nguyên
    assert '<span class="tag tag-class">Serving API</span>' in out
    assert "<td>Serving API</td>" in out


def test_callflow_mermaid_node_label_with_section_name_is_kept():
    """review-58 Minor 1: nhãn node Mermaid trùng tên phần không bị dịch; chỉ nhãn subgraph mới dịch."""
    node = 'n1["Serving API<br/><small>docs/api.md</small>"]'
    assert localize_callflow_html(node, "vi") == node
    sub = 'subgraph g1["Serving API<br/><small>12 nodes</small>"]'
    out = localize_callflow_html(sub, "vi")
    assert '"Phục vụ API<br/><small>12 nút</small>"' in out, out


@pytest.mark.slow
def test_export_route_accepts_lang(api, copy_fixture, tmp_path):
    pid = _indexed(api, copy_fixture)
    ok = api.post(f"/v1/projects/{pid}/export",
                  json={"format": "callflow_html", "scope": {"kind": "all"}, "out_dir": str(tmp_path), "lang": "vi"})
    assert ok.status_code == 200, ok.text
    bad = api.post(f"/v1/projects/{pid}/export",
                   json={"format": "callflow_html", "scope": {"kind": "all"}, "out_dir": str(tmp_path), "lang": "fr"})
    assert bad.status_code == 400 and bad.json()["error"]["code"] == "bad_param"



def test_callflow_mermaid_edge_label_with_count_is_translated():
    """Nhãn cạnh có số đếm (`-->|calls x4|`, sơ đồ tổng quan cộng đồng) cũng dịch, không lẫn Anh/Việt."""
    from nexgraph_engine.analysis.export.callflow_i18n import localize_callflow_html
    html = localize_callflow_html("A -->|calls x4| B\nB -->|contains x2| C\nC -->|contains| A\nD -->|recalls x2| E", "vi")
    assert "A -->|gọi x4| B" in html and "B -->|chứa x2| C" in html and "C -->|chứa| A" in html
    assert "|recalls x2|" in html  # chỉ đổi đúng tên quan hệ


def _build_g032_fixture(tmp_path: Path):
    """Dựng đồ thị mẫu G032: A -> B -> C với B có nhãn tiếng Việt dài (U+1E00-U+1EFF), C bị loại,
    1 ghi chú công khai (`shared=1`) và 1 ghi chú riêng (`shared=0`) chứa `PRIVATE_SECRET_MARKER`.
    """
    from nexgraph_engine.core.ids import node_id
    from nexgraph_engine.core.schema.db import open_app_db, open_graph_db
    from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
    from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
    from nexgraph_engine.storage.store.graph_store import GraphStore
    from nexgraph_engine.storage.store.models import Edge, FileRec, Node

    root = tmp_path / "g032_repo"
    root.mkdir()
    (root / ".gitignore").write_text("revoked/\n", encoding="utf-8")
    (root / "a.py").write_text("def A_entry():\n    return B_handler()\n", encoding="utf-8")
    (root / "b.py").write_text("def B_handler():\n    return C_secret()\n", encoding="utf-8")
    (root / "revoked").mkdir()
    (root / "revoked" / "c.py").write_text("def C_secret():\n    return 42\n", encoding="utf-8")

    data_dir = tmp_path / "data"
    data_dir.mkdir()
    project_id = "00000000-0000-0000-0000-000000000032"
    vi_b_label = "Xử lý đơn hàng tiếng Việt Ắ Ặ Ự Ở Ệ"

    conn = open_graph_db(tmp_path / "graph.db")
    store = GraphStore(conn)
    store.init_project("G032 Demo", False, project_id=project_id)
    run_id = store.begin_run(files_total=3)
    store.add_file(run_id, FileRec("a.py", "python", 40, 2, "a" * 64))
    store.add_file(run_id, FileRec("b.py", "python", 40, 2, "b" * 64))
    store.add_file(run_id, FileRec("revoked/c.py", "python", 40, 2, "c" * 64))

    na = node_id("a.py", "A_entry", NodeKind.FUNCTION)
    nb = node_id("b.py", vi_b_label, NodeKind.FUNCTION)
    nc = node_id("revoked/c.py", "C_secret", NodeKind.FUNCTION)
    store.add_nodes([
        Node(na, NodeKind.FUNCTION, "A_entry", "A_entry", file="a.py", line_start=1, line_end=2),
        Node(nb, NodeKind.FUNCTION, vi_b_label, vi_b_label, file="b.py", line_start=1, line_end=2),
        Node(nc, NodeKind.FUNCTION, "C_secret", "C_secret", file="revoked/c.py", line_start=1, line_end=2),
    ])
    store.insert_edges([
        Edge(na, nb, EdgeType.CALLS, confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=2, col=4),
        Edge(nb, nc, EdgeType.CALLS, confidence=Confidence.EXTRACTED, confidence_score=1.0, origin=Origin.AST, line=2, col=4),
    ])
    store.set_run_state(run_id, "hoan_tat", files_done=3, files_total=3)
    store.commit()

    app_conn = open_app_db(data_dir / "app.db")
    prefs = AppPrefsStore(app_conn)
    prefs.save_annotation(project_id, {
        "id": "ann-public-1",
        "rel_path": "b.py",
        "line": 1,
        "node_id": nb,
        "line_text": "def B_handler():",
        "body": "Ghi chú công khai về luồng B",
        "shared": True,
    })
    prefs.save_annotation(project_id, {
        "id": "ann-private-1",
        "rel_path": "a.py",
        "line": 1,
        "node_id": na,
        "line_text": "def A_entry():",
        "body": "Nội dung riêng tư PRIVATE_SECRET_MARKER không được lọt",
        "shared": False,
    })
    app_conn.close()
    return store, root, data_dir, project_id, na, nb, nc, vi_b_label


def test_export_filters_embedded_data(tmp_path: Path):
    """G032 I05 Bước 01/03/04: lọc sạch nút C & ghi chú riêng, xuất đủ 7 định dạng 0 CDN, kiểm đọc ngược."""
    import xml.etree.ElementTree as ET
    from nexgraph_engine.analysis.export.offline_formats import OFFLINE_EXPORT_FORMATS, run_offline_export
    from nexgraph_engine.analysis.export.svg_deterministic import verify_svg_geometry
    from nexgraph_engine.analysis.policy import SourcePolicy

    store, root, data_dir, project_id, na, nb, nc, vi_b_label = _build_g032_fixture(tmp_path)
    try:
        out_dir = tmp_path / "offline_out"
        out_dir.mkdir()
        res = run_offline_export(
            store,
            out_dir,
            formats=OFFLINE_EXPORT_FORMATS,  # type: ignore[arg-type]
            scope=Scope(),
            root=root,
            project_id=project_id,
            project_name="G032 Demo",
            data_dir=data_dir,
            source=SourcePolicy(root),
            lang="vi",
        )
        assert res["cancelled"] is False
        manifest = res["manifest"]
        assert manifest["included_node_ids"] == [na, nb]
        assert manifest["included_edge_count"] == 1
        assert manifest["excluded_node_count"] == 1
        assert manifest["included_annotation_ids"] == ["ann-public-1"]
        assert manifest["private_marker_count"] == 0
        assert manifest["external_network_requests"] == 0
        assert manifest["quality_gate"]["fail_closed_blocked"] is False

        by_fmt = {r["format"]: r for r in res["results"]}
        assert set(by_fmt) == set(OFFLINE_EXPORT_FORMATS)

        # 1. HTML & Handout: 0 CDN/script ngoài, không có C hoặc PRIVATE_SECRET_MARKER, có nhãn Việt và ghi chú công khai
        for html_fmt in ("html", "handout"):
            p = Path(by_fmt[html_fmt]["output_paths"][0])
            text = p.read_text(encoding="utf-8")
            assert vi_b_label in text
            assert "Ghi chú công khai về luồng B" in text
            assert "PRIVATE_SECRET_MARKER" not in text
            assert "C_secret" not in text and "revoked" not in text
            assert "<script" not in text.lower()
            assert "@import" not in text.lower()
            stripped = text.replace('xmlns="http://www.w3.org/2000/svg"', "")
            assert not re.search(r"https?://", stripped, re.IGNORECASE)

        # 2. PDF vector ngoại tuyến (%PDF-, %%EOF, 0 marker riêng tư)
        pdf_bytes = Path(by_fmt["pdf"]["output_paths"][0]).read_bytes()
        assert pdf_bytes.startswith(b"%PDF-") and b"%%EOF" in pdf_bytes[-64:]
        assert b"PRIVATE_SECRET_MARKER" not in pdf_bytes
        assert b"C_secret" not in pdf_bytes

        # 3. SVG tất định
        svg_text = Path(by_fmt["svg"]["output_paths"][0]).read_text(encoding="utf-8")
        assert verify_svg_geometry(svg_text) == []
        assert vi_b_label in svg_text
        assert "PRIVATE_SECRET_MARKER" not in svg_text and "C_secret" not in svg_text

        # 4. GraphML & GEXF: đọc ngược 2 nút, 1 cạnh đúng hướng A -> B
        for xml_fmt in ("graphml", "gexf"):
            assert by_fmt[xml_fmt]["roundtrip_verified"] is True
            assert by_fmt[xml_fmt]["nodes_read_back"] == 2
            assert by_fmt[xml_fmt]["edges_read_back"] == 1
            xml_text = Path(by_fmt[xml_fmt]["output_paths"][0]).read_text(encoding="utf-8")
            assert "PRIVATE_SECRET_MARKER" not in xml_text and "C_secret" not in xml_text
            xml_root = ET.fromstring(xml_text)
            edges_found = [
                (el.attrib.get("source"), el.attrib.get("target"))
                for el in xml_root.iter()
                if el.tag.endswith("edge")
            ]
            assert edges_found == [(na, nb)]

        # 5. Obsidian: containment, liên kết hai chiều, 0 marker riêng tư
        vault = Path(by_fmt["obsidian"]["output_paths"][0])
        assert vault.is_dir()
        assert by_fmt["obsidian"]["nodes_read_back"] == 2
        assert by_fmt["obsidian"]["edges_read_back"] == 1
        md_a = (vault / "A_entry.md").read_text(encoding="utf-8")
        md_b = (vault / f"{vi_b_label}.md").read_text(encoding="utf-8")
        assert f"[[{vi_b_label}]]" in md_a
        assert "[[A_entry]]" in md_b
        assert "Ghi chú công khai về luồng B" in md_b
        all_vault_text = "\n".join(p.read_text(encoding="utf-8") for p in vault.rglob("*") if p.is_file())
        assert "PRIVATE_SECRET_MARKER" not in all_vault_text and "C_secret" not in all_vault_text
    finally:
        store.conn.close()


def test_quality_gate_four_groups_and_fail_closed(tmp_path: Path):
    """G032 I04 Bước 02: phát hiện đủ 4 nhóm lỗi, cổng fail-closed chặn xuất và giữ nguyên tệp đích cũ."""
    from nexgraph_engine.analysis.export.offline_formats import run_offline_export
    from nexgraph_engine.analysis.export.quality_gate import QualityLayoutOptions, review_diagram
    from nexgraph_engine.analysis.policy import SourcePolicy

    store, root, data_dir, project_id, na, nb, nc, vi_b_label = _build_g032_fixture(tmp_path)
    try:
        policy = SourcePolicy(root)
        # 1. Chưa đo hình học -> measured_geometry = False, cảnh báo GEOMETRY_NOT_MEASURED
        unmeasured = review_diagram(
            store,
            root=root,
            project_id=project_id,
            data_dir=data_dir,
            source=policy,
            layout=QualityLayoutOptions(measure_geometry=False),
        )
        assert unmeasured["measured_geometry"] is False
        assert any(i["code"] == "GEOMETRY_NOT_MEASURED" for i in unmeasured["issues"])

        # 2. Chồng hộp + tràn chữ Việt U+1E00-U+1EFF + thiếu bằng chứng + rò marker + URL ngoài + nút thu hồi C
        review_bad = review_diagram(
            store,
            root=root,
            project_id=project_id,
            data_dir=data_dir,
            source=policy,
            candidate_nodes=[
                {"id": na, "label": "A_entry", "file": "a.py", "line": 1, "in_graph": True},
                {"id": nc, "label": "C_secret", "file": "revoked/c.py", "line": 1, "in_graph": True},
            ],
            candidate_edges=[
                {"id": "e_ungrounded", "source": na, "target": nb, "type": "CALLS", "has_evidence": False},
            ],
            boxes=[
                {"node_id": na, "label": "A_entry", "x": 10, "y": 10, "width": 140, "height": 60, "file": "a.py", "line": 1},
                {"node_id": nb, "label": vi_b_label, "x": 80, "y": 30, "width": 120, "height": 60, "file": "b.py", "line": 1},
            ],
            embedded_payloads=[
                "PRIVATE_SECRET_MARKER",
                "@import url('https://cdn.example.com/font.css');",
            ],
        )
        codes = {i["code"] for i in review_bad["issues"]}
        groups = {i["group"] for i in review_bad["issues"]}
        assert review_bad["fail_closed_blocked"] is True
        assert review_bad["measured_geometry"] is True
        assert {"geometry", "readability", "source"}.issubset(groups)
        assert "LABEL_BOX_OVERLAP" in codes
        assert "VIETNAMESE_LABEL_OVERFLOW" in codes
        assert "MISSING_SOURCE_EVIDENCE" in codes
        assert "REVOKED_SOURCE_LEAK" in codes
        assert "PRIVATE_DATA_LEAK" in codes
        assert "EXTERNAL_URL_OR_UNSAFE_MARKUP" in codes
        assert review_bad["stats"]["overlapping_labels"] >= 1
        assert review_bad["stats"]["clipped_labels"] >= 1
        assert review_bad["stats"]["private_marker_count"] >= 2

        overlap_issue = next(i for i in review_bad["issues"] if i["code"] == "LABEL_BOX_OVERLAP")
        assert overlap_issue["bounds"] == {"x": 80, "y": 30, "width": 70, "height": 40}

        # 3. Cổng fail-closed chặn xuất khi label_limit quá nhỏ làm cắt chữ Việt -> giữ nguyên tệp đích cũ
        out_dir = tmp_path / "blocked_out"
        out_dir.mkdir()
        existing = out_dir / "G032 Demo-offline.html"
        existing.write_text("BAN_CU_GIU_NGUYEN", encoding="utf-8")

        blocked = run_offline_export(
            store,
            out_dir,
            formats=["html", "svg"],
            root=root,
            project_id=project_id,
            project_name="G032 Demo",
            data_dir=data_dir,
            source=policy,
            layout=QualityLayoutOptions(label_limit=12),
        )
        assert blocked["cancelled"] is True
        assert blocked["destination_preserved"] is True
        assert blocked["results"] == []
        assert blocked["manifest"]["quality_gate"]["fail_closed_blocked"] is True
        assert existing.read_text(encoding="utf-8") == "BAN_CU_GIU_NGUYEN"
        assert [p.name for p in out_dir.iterdir()] == ["G032 Demo-offline.html"]
    finally:
        store.conn.close()


def test_offline_export_cancel_preserves_destination_and_cleans_staging(tmp_path: Path):
    """G032 Bước 05: hủy giữa chừng dọn sạch staging tạm và giữ nguyên tệp đích cũ."""
    from nexgraph_engine.analysis.export.offline_formats import run_offline_export
    from nexgraph_engine.analysis.policy import SourcePolicy

    store, root, data_dir, project_id, *_ = _build_g032_fixture(tmp_path)
    try:
        out_dir = tmp_path / "cancel_out"
        out_dir.mkdir()
        existing = out_dir / "G032 Demo-report.pdf"
        existing.write_bytes(b"OLD_PDF_BYTES")

        calls = 0

        def cancel_after_stage() -> bool:
            nonlocal calls
            calls += 1
            return calls >= 2

        res = run_offline_export(
            store,
            out_dir,
            formats=["html", "pdf"],
            root=root,
            project_id=project_id,
            project_name="G032 Demo",
            data_dir=data_dir,
            source=SourcePolicy(root),
            overwrite=True,
            cancel_check=cancel_after_stage,
        )
        assert res["cancelled"] is True
        assert res["destination_preserved"] is True
        assert res["results"] == []
        assert existing.read_bytes() == b"OLD_PDF_BYTES"
        assert [p.name for p in out_dir.iterdir()] == ["G032 Demo-report.pdf"]
    finally:
        store.conn.close()


@pytest.mark.slow
def test_export_api_g032_review_preview_offline_and_new_formats(api, tmp_path: Path):
    """Kiểm thử API HTTP /v1/projects/{pid}/export/{review,preview,offline} và 3 định dạng mới qua /export."""
    root = tmp_path / "api_g032"
    root.mkdir()
    (root / ".gitignore").write_text("private_dir/\n", encoding="utf-8")
    (root / "a.py").write_text(
        "from xu_ly_don_hang_tieng_viet import xu_ly_don_hang_tieng_viet_rat_dai_vuot_qua_36_ky_tu\n\n"
        "def entry():\n    return xu_ly_don_hang_tieng_viet_rat_dai_vuot_qua_36_ky_tu()\n",
        encoding="utf-8",
    )
    (root / "xu_ly_don_hang_tieng_viet.py").write_text(
        "def xu_ly_don_hang_tieng_viet_rat_dai_vuot_qua_36_ky_tu():\n    return 1\n",
        encoding="utf-8",
    )
    (root / "private_dir").mkdir()
    (root / "private_dir" / "secret.py").write_text("def secret_fn():\n    return 0\n", encoding="utf-8")

    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    r_review = api.post(f"/v1/projects/{pid}/export/review", json={"lang": "vi", "label_limit": 64})
    assert r_review.status_code == 200, r_review.text
    rev_body = r_review.json()
    assert rev_body["measured_geometry"] is True
    assert rev_body["stats"]["private_marker_count"] == 0

    r_preview = api.post(f"/v1/projects/{pid}/export/preview", json={"lang": "vi", "label_limit": 64})
    assert r_preview.status_code == 200, r_preview.text
    prev_body = r_preview.json()
    assert prev_body["manifest"]["external_network_requests"] == 0
    assert prev_body["manifest"]["private_marker_count"] == 0
    assert len(prev_body["formats"]) == 7

    out_dir = tmp_path / "api_out"
    out_dir.mkdir()
    r_off = api.post(
        f"/v1/projects/{pid}/export/offline",
        json={
            "formats": ["html", "handout", "pdf", "svg", "graphml", "gexf", "obsidian"],
            "out_dir": str(out_dir),
            "lang": "vi",
            "label_limit": 64,
        },
    )
    assert r_off.status_code == 200, r_off.text
    off_body = r_off.json()
    assert off_body["cancelled"] is False
    assert len(off_body["results"]) == 7

    # 3 định dạng mới cũng gọi được qua /export tiêu chuẩn
    for fmt in ("handout", "pdf", "gexf"):
        r_std = api.post(
            f"/v1/projects/{pid}/export",
            json={"format": fmt, "scope": {"kind": "all"}, "out_dir": str(out_dir), "lang": "vi"},
        )
        assert r_std.status_code == 200, r_std.text
        assert Path(r_std.json()["files"][0]).exists()

    # Kiểm soát fail-closed khi label_limit không đủ (review) và trả 422 khi strict quality_gate bị chặn
    r_blocked = api.post(
        f"/v1/projects/{pid}/export/review",
        json={"lang": "vi", "label_limit": 8},
    )
    assert r_blocked.status_code == 200
    assert r_blocked.json()["fail_closed_blocked"] is True
    assert any(i["code"] in ("LABEL_CLIPPED", "VIETNAMESE_LABEL_OVERFLOW") for i in r_blocked.json()["issues"])

    r_422 = api.post(
        f"/v1/projects/{pid}/export",
        json={
            "format": "handout",
            "scope": {"kind": "all"},
            "out_dir": str(out_dir),
            "quality_gate": True,
        },
    )
    assert r_422.status_code == 422
    assert r_422.json()["error"]["code"] == "quality_gate_blocked"


def test_quality_gate_blocks_shadowrootmode_entity_xss_and_invalid_svg_dimensions(tmp_path: Path):
    """Vá bảo mật HIGH & MEDIUM: chặn <template shadowrootmode>, entity-encoded XSS và SVG width='100%'."""
    from nexgraph_engine.analysis.export.quality_gate import review_diagram
    from nexgraph_engine.analysis.policy import SourcePolicy

    store, root, data_dir, project_id, *_ = _build_g032_fixture(tmp_path)
    try:
        policy = SourcePolicy(root)
        payloads = [
            (
                '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="t d" width="320" height="200">'
                '<title id="t">T</title><desc id="d">D</desc>'
                '<template shadowrootmode="open">bad</template></svg>'
            ),
            (
                '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="t d" width="320" height="200">'
                '<title id="t">T</title><desc id="d">D</desc>'
                '<text x="10" y="30">&#x3C;script&#x3E;alert(1)</text></svg>'
            ),
            (
                '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="t d" width="320" height="200">'
                '<title id="t">T</title><desc id="d">D</desc>'
                '<a href="&#x6a;avascript:alert(1)"><text x="10" y="30">x</text></a></svg>'
            ),
        ]
        for bad_svg in payloads:
            rev = review_diagram(
                store,
                root=root,
                project_id=project_id,
                data_dir=data_dir,
                source=policy,
                svg_text=bad_svg,
            )
            assert rev["fail_closed_blocked"] is True
            assert any(i["code"] == "EXTERNAL_URL_OR_UNSAFE_MARKUP" for i in rev["issues"])

        pct_svg = (
            '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="t d" width="100%" height="auto">'
            '<title id="t">T</title><desc id="d">D</desc></svg>'
        )
        rev_dim = review_diagram(
            store,
            root=root,
            project_id=project_id,
            data_dir=data_dir,
            source=policy,
            svg_text=pct_svg,
        )
        assert rev_dim["fail_closed_blocked"] is True
        assert any(
            i["code"] == "SVG_GEOMETRY_INVALID" and "invalid_svg_dimensions" in i["message"]
            for i in rev_dim["issues"]
        )
    finally:
        store.conn.close()


@pytest.mark.slow
def test_export_routes_cancel_on_client_disconnect(api, tmp_path: Path, monkeypatch):
    """Kiểm tra request.is_disconnected() hủy sạch /export/offline và /export trước khi ghi tệp đích."""
    import starlette.requests

    root = tmp_path / "disconnect_repo"
    root.mkdir()
    (root / "a.py").write_text("def entry():\n    return 1\n", encoding="utf-8")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    out_dir = tmp_path / "disconnect_out"
    out_dir.mkdir()
    existing = out_dir / "disconnect_repo-offline.html"
    existing.write_text("KEEP_OLD", encoding="utf-8")

    # 1. Ngắt kết nối ngay từ đầu trên /export/offline
    async def always_disconnected(self) -> bool:
        return True

    monkeypatch.setattr(starlette.requests.Request, "is_disconnected", always_disconnected)
    r_off = api.post(
        f"/v1/projects/{pid}/export/offline",
        json={"formats": ["html", "pdf"], "out_dir": str(out_dir), "overwrite": True},
    )
    assert r_off.status_code == 200, r_off.text
    body = r_off.json()
    assert body["cancelled"] is True
    assert body["destination_preserved"] is True
    assert body["results"] == []
    assert existing.read_text(encoding="utf-8") == "KEEP_OLD"
    assert [p.name for p in out_dir.iterdir()] == ["disconnect_repo-offline.html"]

    # 2. Ngắt kết nối ngay trước bước atomic rename publish trên /export
    calls = 0

    async def disconnect_before_publish(self) -> bool:
        nonlocal calls
        calls += 1
        return calls >= 2

    monkeypatch.setattr(starlette.requests.Request, "is_disconnected", disconnect_before_publish)
    r_std = api.post(
        f"/v1/projects/{pid}/export",
        json={"format": "json", "scope": {"kind": "all"}, "out_dir": str(out_dir)},
    )
    assert r_std.status_code == 200, r_std.text
    std_body = r_std.json()
    assert std_body["cancelled"] is True
    assert std_body["destination_preserved"] is True
    assert std_body["files"] == []
    assert [p.name for p in out_dir.iterdir()] == ["disconnect_repo-offline.html"]
