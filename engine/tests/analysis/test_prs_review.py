import threading

import pytest

import gh_fake
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.analysis.prs.review import pr_detail_json, review_status_json
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.storage.store.graph_store import GraphStore

LIB = "def helper(x):\n    return x + 1\n\n\ndef orphan():\n    return 0\n\n\ndef kept():\n    return 1\n"
APP = ("from lib import helper, orphan, kept\n\n\ndef run():\n    a = orphan()\n    b = kept()\n"
       "    return helper(a + b)\n")
TEST = "from lib import helper\n\n\ndef test_helper():\n    assert helper(1) == 2\n"
README = "# Demo\n\nRun `helper()` to add one.\n"

HELPER_DIFF = """diff --git a/lib.py b/lib.py
--- a/lib.py
+++ b/lib.py
@@ -1 +1 @@
-def helper(x):
+def helper(x, y=1):
"""
APP_DIFF = """diff --git a/app.py b/app.py
--- a/app.py
+++ b/app.py
@@ -5,2 +5,1 @@ def run():
-    a = orphan()
-    b = kept()
+    b = kept() + 1
"""
README_DIFF = """diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -3 +3 @@
-Run `helper()` to add one.
+Run `helper()` to add two.
"""
VIEW = ('{"number": 9, "title": "Đổi helper", "state": "OPEN", "headRefName": "f9", "baseRefName": "main",'
        ' "author": {"login": "an"}, "isDraft": false, "reviewDecision": "", "statusCheckRollup": [],'
        ' "updatedAt": "2026-11-20T00:00:00Z", "url": "https://github.com/acme/demo/pull/9"}')


@pytest.fixture
def store(tmp_path):
    root = tmp_path / "Đồ án" / "py review"
    root.mkdir(parents=True)
    for name, text in {"lib.py": LIB, "app.py": APP, "test_lib.py": TEST, "README.md": README}.items():
        (root / name).write_text(text)
    s = GraphStore(open_graph_db(tmp_path / "g.db"))
    s.init_project(root.name, has_git=False)
    assert Indexer(s, root, on_progress=lambda e: None, cancel=threading.Event(), include_docs=True).run().state == "hoan_tat"
    yield s, root
    s.conn.close()


def detail(store, monkeypatch, diff):
    calls = gh_fake.install(monkeypatch, {("pr", "view", "9"): VIEW, ("pr", "diff", "9"): diff})
    return pr_detail_json(*store, 9), calls


def test_helper_change_selects_test_and_flags_stale_doc(store, monkeypatch):
    d, calls = detail(store, monkeypatch, HELPER_DIFF)
    assert ["pr", "diff", "--", "9"] in calls and not any("checkout" in c for c in calls)
    assert [n["label"] for n in d["changed_nodes"]] == ["helper"]
    assert any(i["node"]["label"] == "run" for i in d["impacted"])
    sel = d["test_selection"]
    assert sel["files"] == ["test_lib.py"] and sel["run_all"] is False
    assert sel["commands"] == ["python -m pytest test_lib.py"]
    assert [s["node"]["file"] for s in d["stale_docs"]] == ["README.md"] and d["stale_docs"][0]["symbols"] == ["helper"]
    assert d["cross_repo"] is None and d["pr"]["number"] == 9
    assert "Tài liệu có thể đã cũ" in d["comment"] and "python -m pytest test_lib.py" in d["comment"]


def test_doc_changed_in_same_pr_is_not_stale(store, monkeypatch):
    d, _ = detail(store, monkeypatch, HELPER_DIFF + README_DIFF)
    assert d["stale_docs"] == []


def test_removed_only_call_is_unreferenced_but_kept_call_is_not(store, monkeypatch):
    d, _ = detail(store, monkeypatch, APP_DIFF)
    assert [u["node"]["label"] for u in d["unreferenced"]] == ["orphan"]
    assert d["unreferenced"][0]["heuristic"] is True
    assert "không còn ai gọi (heuristic)" in d["comment"]


def test_untested_change_asks_to_run_all(store, monkeypatch):
    d, _ = detail(store, monkeypatch, APP_DIFF)
    assert [n["label"] for n in d["test_gaps"]] == ["run"]
    sel = d["test_selection"]
    assert sel["run_all"] is True and any("chưa tìm được test" in r for r in sel["reasons"])
    assert "Nên chạy toàn bộ test" in d["comment"]


def test_build_file_change_asks_to_run_all(store, monkeypatch):
    diff = HELPER_DIFF + "diff --git a/pyproject.toml b/pyproject.toml\n--- a/pyproject.toml\n+++ b/pyproject.toml\n@@ -1 +1 @@\n-a\n+b\n"
    d, _ = detail(store, monkeypatch, diff)
    assert d["test_selection"]["run_all"] is True and "pyproject.toml" in d["test_selection"]["reasons"][0]


def test_review_status_shape(store, monkeypatch):
    d, _ = detail(store, monkeypatch, APP_DIFF)
    st = review_status_json(d)
    assert st["gate"] == "advisory" and st["blocking_count"] == 0
    assert {f["kind"] for f in st["top_findings"]} == {"test_gap", "unreferenced"}
    assert st["advisory_count"] == len(st["top_findings"])


def test_bad_number_never_calls_gh(store, monkeypatch):
    calls = gh_fake.install(monkeypatch, {})
    with pytest.raises(ValueError):
        pr_detail_json(*store, "9 --repo evil/x")
    assert calls == []


def test_cross_repo_impact_uses_shared_graph_when_present(store, monkeypatch, tmp_path):
    from nexgraph_engine.analysis.global_graph import link
    seen = {}

    def fake(data_dir, project_id, node_ids):
        seen.update(data_dir=data_dir, project_id=project_id, node_ids=node_ids)
        return [{"project_id": "other", "node_id": "app.ts::main#function", "via": node_ids[0],
                 "type": "CALLS", "subtype": None, "file": "app.ts", "line": 3},
                {"project_id": "other", "node_id": "secret.ts::hidden#function", "via": node_ids[0],
                 "type": "CALLS", "subtype": None, "file": "secret.ts", "line": 1}]

    def visible(data_dir, project_id, entries, *, for_model=True):  # giả lập SourcePolicy của dự án kia
        return [e for e in entries if "hidden" not in e["node_id"]]

    monkeypatch.setattr(link, "cross_repo_impact", fake)
    monkeypatch.setattr(link, "visible_cross_repo", visible)
    gh_fake.install(monkeypatch, {("pr", "view", "9"): VIEW, ("pr", "diff", "9"): HELPER_DIFF})
    data_dir = tmp_path / "appdata"
    data_dir.mkdir()
    assert pr_detail_json(*store, 9, data_dir=data_dir)["cross_repo"] is None  # chưa có graph chung
    (data_dir / "global.db").touch()
    d = pr_detail_json(*store, 9, data_dir=data_dir)
    assert seen["project_id"] == store[0].project_id() and seen["node_ids"] == [n["id"] for n in d["changed_nodes"]]
    assert d["cross_repo"][0]["project_id"] == "other"
    assert "repo khác" in d["comment"]
    assert [c["node_id"] for c in d["cross_repo"]] == ["app.ts::main#function"] and "hidden" not in d["comment"]


def test_call_moved_to_another_file_is_not_unreferenced(store, monkeypatch):
    moved = ("diff --git a/lib2.py b/lib2.py\nnew file mode 100644\n--- /dev/null\n+++ b/lib2.py\n@@ -0,0 +1,2 @@\n"
             "+from lib import orphan\n+X = orphan()\n")
    d, _ = detail(store, monkeypatch, APP_DIFF + moved)
    assert d["unreferenced"] == []


def test_deleted_definition_is_not_unreferenced(store, monkeypatch):
    gone = ("diff --git a/lib.py b/lib.py\n--- a/lib.py\n+++ b/lib.py\n@@ -5,2 +4,0 @@\n"
            "-def orphan():\n-    return 0\n")
    d, _ = detail(store, monkeypatch, APP_DIFF + gone)
    assert d["unreferenced"] == []


def test_deleted_file_symbols_are_not_test_gaps(store, monkeypatch):
    deleted = ("diff --git a/app.py b/app.py\ndeleted file mode 100644\n--- a/app.py\n+++ /dev/null\n"
               "@@ -1,7 +0,0 @@\n" + "".join("-" + line + "\n" for line in APP.splitlines()))
    d, _ = detail(store, monkeypatch, deleted)
    assert "run" not in [n["label"] for n in d["test_gaps"]]


@pytest.mark.parametrize("state", ["MERGED", "CLOSED"])
def test_closed_or_merged_pr_status(store, monkeypatch, state):
    calls = gh_fake.install(monkeypatch, {("pr", "view", "9"): VIEW.replace('"OPEN"', f'"{state}"'),
                                          ("pr", "diff", "9"): HELPER_DIFF})
    assert pr_detail_json(*store, 9)["pr"]["status"] == state and calls


def test_monorepo_test_command_uses_the_nearest_package_manifest(tmp_path):
    from types import SimpleNamespace

    import json as _json

    from nexgraph_engine.analysis.prs.diff import DiffFile
    from nexgraph_engine.analysis.prs.review import select_tests

    web = tmp_path / "packages" / "web"
    (web / "src").mkdir(parents=True)
    (web / "package.json").write_text(_json.dumps({"devDependencies": {"vitest": "^2.1.0"}}), encoding="utf-8")
    api_pkg = tmp_path / "packages" / "api"
    (api_pkg / "tests").mkdir(parents=True)
    (api_pkg / "pyproject.toml").write_text("[tool.pytest.ini_options]\n", encoding="utf-8")
    (tmp_path / "package.json").write_text(_json.dumps({"devDependencies": {"jest": "^29.0.0"}}), encoding="utf-8")
    report = SimpleNamespace(tests=[], test_gaps=[], truncated=False)
    files = [DiffFile("packages/web/src/cart.test.ts"), DiffFile("packages/api/tests/test_cart.py")]
    sel = select_tests(tmp_path, report, files, False)
    assert sel["commands"] == [
        "cd packages/api && python -m pytest tests/test_cart.py",
        "cd packages/web && npx vitest run src/cart.test.ts",
    ]
    assert sel["run_all"] is False


def test_monorepo_hoisted_workspace_uses_the_root_runner(tmp_path):
    import json as _json
    from types import SimpleNamespace

    from nexgraph_engine.analysis.prs.diff import DiffFile
    from nexgraph_engine.analysis.prs.review import select_tests

    web = tmp_path / "packages" / "web"
    (web / "src").mkdir(parents=True)
    (web / "package.json").write_text(_json.dumps({"name": "web", "private": True}), encoding="utf-8")
    (tmp_path / "package.json").write_text(_json.dumps({"devDependencies": {"vitest": "^2.1.0"}}), encoding="utf-8")
    sel = select_tests(tmp_path, SimpleNamespace(tests=[], test_gaps=[], truncated=False),
                       [DiffFile("packages/web/src/cart.test.ts")], False)
    assert sel["commands"] == ["npx vitest run packages/web/src/cart.test.ts"]


def test_go_monorepo_command_is_relative_to_the_module(tmp_path):
    from types import SimpleNamespace

    from nexgraph_engine.analysis.prs.diff import DiffFile
    from nexgraph_engine.analysis.prs.review import select_tests

    api_pkg = tmp_path / "services" / "api"
    (api_pkg / "pkg").mkdir(parents=True)
    (api_pkg / "go.mod").write_text("module example.com/api\n", encoding="utf-8")
    (api_pkg / "pkg" / "x_test.go").write_text("package pkg\n", encoding="utf-8")
    sel = select_tests(tmp_path, SimpleNamespace(tests=[], test_gaps=[], truncated=False),
                       [DiffFile("services/api/pkg/x_test.go")], False)
    assert sel["commands"] == ["cd services/api && go test ./pkg"]


RULE_MAIN = "from lib import helper, orphan\n\n\n@app.get(\"/go\")\ndef handler():\n    return helper()\n"
RULE_LIB = "def helper():\n    exec(\"x\")\n    return 1\n\n\ndef orphan():\n    exec(\"y\")\n    return 0\n"
RULE_DIFF = """diff --git a/lib.py b/lib.py
--- a/lib.py
+++ b/lib.py
@@ -1,2 +1,3 @@
 def helper():
+    exec("x")
     return 1
"""


@pytest.fixture
def rule_store(tmp_path):
    root = tmp_path / "ruleproj"
    root.mkdir()
    (root / "main.py").write_text(RULE_MAIN, encoding="utf-8")
    (root / "lib.py").write_text(RULE_LIB, encoding="utf-8")
    rules = root / ".nexgraph" / "rules"
    rules.mkdir(parents=True)
    (rules / "no-exec.yml").write_text(
        "rule:\n  id: no-exec\n  pattern: exec($CMD)\n  severity: error\n", encoding="utf-8")
    (rules / "no-exec-soft.yaml").write_text(
        "id: no-exec-soft\npattern: exec($CMD)\nseverity: info\n", encoding="utf-8")
    s = GraphStore(open_graph_db(tmp_path / "g2.db"))
    s.init_project(root.name, has_git=False)
    assert Indexer(s, root, on_progress=lambda e: None, cancel=threading.Event()).run().state == "hoan_tat"
    yield s, root
    s.conn.close()


def test_rule_findings_reachable_and_severity(rule_store, monkeypatch):
    store, root = rule_store
    gh_fake.install(monkeypatch, {("pr", "view", "9"): VIEW, ("pr", "diff", "9"): RULE_DIFF})
    d = pr_detail_json(store, root, 9)
    got = {(r["rule_id"], r["line"]): r for r in d["rule_findings"]}
    # lib.py: dòng 2 trong helper (handler gọi tới), dòng 7 trong orphan (không ai gọi).
    assert got[("no-exec", 2)]["reachable"] is True and got[("no-exec", 2)]["severity"] == "error"
    assert got[("no-exec", 2)]["column"] == 5
    assert got[("no-exec-soft", 2)]["reachable"] is True and got[("no-exec-soft", 2)]["severity"] == "warning"
    assert got[("no-exec", 7)]["reachable"] is False and got[("no-exec", 7)]["severity"] == "warning"
    assert got[("no-exec-soft", 7)]["reachable"] is False and got[("no-exec-soft", 7)]["severity"] == "info"
    assert "Vi phạm luật AST" in d["comment"]


def test_no_rules_dir_means_empty_rule_findings(store, monkeypatch):
    d, _ = detail(store, monkeypatch, HELPER_DIFF)
    assert d["rule_findings"] == []


def test_pr_rules_report_exemptions_json_and_partial_errors(rule_store, tmp_path):
    """G023 D05: PR review hỗ trợ luật JSON/inside, exemption có lý do, và một luật hỏng không xóa kết quả luật đúng."""
    import json

    from nexgraph_engine.analysis.prs.diff import DiffFile
    from nexgraph_engine.analysis.prs.review import rule_findings_report

    store, root = rule_store
    rules_dir = root / ".nexgraph" / "rules"
    # Luật JSON hợp lệ kèm exemption ở dòng 7 (orphan)
    (rules_dir / "json-eval.json").write_text(
        json.dumps({
            "id": "no-exec-in-orphan-exempt",
            "language": "python",
            "severity": "error",
            "rule": {
                "pattern": "exec($CMD)",
                "inside": {"kind": "function_definition", "stopBy": "end"},
            },
            "exemptions": [
                {"file": "lib.py", "line": 7, "reason": "Hàm orphan đang chờ gỡ bỏ"},
            ],
        }),
        encoding="utf-8",
    )
    # Luật hỏng YAML + luật cố nhúng JS + luật fixture thoát thư mục
    (rules_dir / "broken.yml").write_text("rule:\n  id: [unclosed\n", encoding="utf-8")
    (rules_dir / "evil-js.yaml").write_text(
        "id: evil-js\npattern: exec($X)\nscript: 'require(\"fs\")'\n", encoding="utf-8",
    )
    outside = tmp_path / "outside"
    outside.mkdir()
    (rules_dir / "escape-fixture.yaml").write_text(
        "id: escape-fixture\npattern: exec($X)\nfixtures_dir: '../../../outside'\n", encoding="utf-8",
    )

    report = rule_findings_report(store, root, [DiffFile("lib.py")])
    assert report["files_scanned"] == 1
    assert report["rules_failed"] >= 3
    assert {e["rule_id"] for e in report["rule_errors"]} >= {"broken", "evil-js", "escape-fixture"}
    # Luật hợp lệ vẫn trả findings tại dòng 2 (`helper`), còn dòng 7 cho `no-exec-in-orphan-exempt` bị miễn trừ có lý do.
    assert any(f["rule_id"] == "no-exec-in-orphan-exempt" and f["line"] == 2 for f in report["findings"])
    assert not any(f["rule_id"] == "no-exec-in-orphan-exempt" and f["line"] == 7 for f in report["findings"])
    assert any(
        ex["rule_id"] == "no-exec-in-orphan-exempt" and ex["line"] == 7 and "chờ gỡ bỏ" in ex["exemption_reason"]
        for ex in report["exempted_findings"]
    )


# =================================================================================================
# G038 (G05, G11) · Fixture 4 PR (P1..P4), ma trận xung đột, tour đọc diff & hunk_da_doc
# =================================================================================================

BILLING_API = (
    "def pay(amount):\n"
    "    return amount * 100\n\n\n"
    "def refund(amount):\n"
    "    return -amount\n"
)
BILLING_CALLER = (
    "from billing.api import pay\n"
    "from billing.helper import format_currency\n\n\n"
    "def checkout(total):\n"
    "    label = format_currency(total)\n"
    "    return pay(total), label\n"
)
BILLING_HELPER = (
    "from billing.api import refund\n\n\n"
    "def format_currency(v):\n"
    "    return f'{v} VND'\n\n\n"
    "def cancel_note():\n"
    "    return refund(1)\n"
)
FMT_TARGET = "def pretty(a, b):\n    return (a + b)\n"
LOCK_INITIAL = (
    "{\n"
    '  "name": "demo",\n'
    '  "packages": {\n'
    '    "node_modules/lodash": {\n'
    '      "version": "4.17.20"\n'
    "    }\n"
    "  }\n"
    "}\n"
)

P1_DIFF = """diff --git a/src/billing/api.py b/src/billing/api.py
--- a/src/billing/api.py
+++ b/src/billing/api.py
@@ -1,2 +1,2 @@
-def pay(amount):
+def pay(amount, currency):
     return amount * 100
"""
P2_DIFF = """diff --git a/src/formatter.py b/src/formatter.py
--- a/src/formatter.py
+++ b/src/formatter.py
@@ -1,2 +1,2 @@
-def pretty(a, b):
-    return (a + b)
+def pretty( a,  b ):
+    return ( a + b )
"""
P3_DIFF = """diff --git a/src/billing/helper.py b/src/billing/helper.py
--- a/src/billing/helper.py
+++ b/src/billing/helper.py
@@ -4,2 +4,2 @@ def format_currency(v):
 def format_currency(v):
-    return f'{v} VND'
+    return f'{v} đ'
"""
P4_DIFF = """diff --git a/package-lock.json b/package-lock.json
--- a/package-lock.json
+++ b/package-lock.json
@@ -4,3 +4,3 @@
     "node_modules/lodash": {
-      "version": "4.17.20"
+      "version": "4.17.21"
     }
"""


@pytest.fixture
def four_pr_repo(tmp_path):
    """Dựng repo trong thư mục cha mang tên `secret-auth-test` (`#1221`) với 4 PR chuẩn G038."""
    root = tmp_path / "secret-auth-test" / "repo"
    (root / "src" / "billing").mkdir(parents=True)
    (root / "tests").mkdir(parents=True)
    (root / "src" / "billing" / "__init__.py").write_text("", encoding="utf-8")
    (root / "src" / "billing" / "api.py").write_text(BILLING_API, encoding="utf-8")
    (root / "src" / "billing" / "caller.py").write_text(BILLING_CALLER, encoding="utf-8")
    (root / "src" / "billing" / "helper.py").write_text(BILLING_HELPER, encoding="utf-8")
    (root / "src" / "formatter.py").write_text(FMT_TARGET, encoding="utf-8")
    (root / "package-lock.json").write_text(LOCK_INITIAL, encoding="utf-8")
    (root / "tests" / "test_formatter.py").write_text(
        "from src.formatter import pretty\n\n\ndef test_pretty():\n    assert pretty(1, 2) == 3\n",
        encoding="utf-8",
    )

    store = GraphStore(open_graph_db(tmp_path / "four_pr_graph.db"))
    store.init_project("four_pr_repo", has_git=True)
    res = Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event(), include_config=True).run()
    assert res.state == "hoan_tat"

    # Bảo đảm api.py và helper.py thuộc cùng một cộng đồng để kiểm chứng `sameCluster` vs `sharedHunks`.
    rows = store.conn.execute(
        "SELECT DISTINCT n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi IN ('src/billing/api.py', 'src/billing/helper.py')"
        " AND n.ma_khoi IS NOT NULL"
    ).fetchall()
    if not rows:
        store.add_community("billing", 0.9, ["src/billing/api.py", "src/billing/caller.py", "src/billing/helper.py"])
        store.commit()
    else:
        cid = int(rows[0][0])
        store.conn.execute(
            "UPDATE nut SET ma_khoi = ? WHERE ma_tep IN ("
            "SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi IN "
            "('src/billing/api.py', 'src/billing/caller.py', 'src/billing/helper.py'))",
            (cid,),
        )
        store.commit()

    yield store, root
    store.conn.close()


def _install_four_prs(monkeypatch):
    import json

    items = [
        {
            "number": 101,
            "title": "P1: đổi chữ ký pay() thiếu test",
            "state": "OPEN",
            "headRefName": "p1",
            "baseRefName": "main",
            "author": {"login": "dev1"},
            "isDraft": False,
            "reviewDecision": "",
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
            "updatedAt": gh_fake.recent(),
            "url": "https://github.com/acme/demo/pull/101",
            "files": [{"path": "src/billing/api.py"}],
        },
        {
            "number": 102,
            "title": "P2: chỉ format",
            "state": "OPEN",
            "headRefName": "p2",
            "baseRefName": "main",
            "author": {"login": "dev2"},
            "isDraft": False,
            "reviewDecision": "",
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
            "updatedAt": gh_fake.recent(),
            "url": "https://github.com/acme/demo/pull/102",
            "files": [{"path": "src/formatter.py"}],
        },
        {
            "number": 103,
            "title": "P3: cùng cụm P1 không chồng dòng",
            "state": "OPEN",
            "headRefName": "p3",
            "baseRefName": "main",
            "author": {"login": "dev3"},
            "isDraft": False,
            "reviewDecision": "",
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
            "updatedAt": gh_fake.recent(),
            "url": "https://github.com/acme/demo/pull/103",
            "files": [{"path": "src/billing/helper.py"}],
        },
        {
            "number": 104,
            "title": "P4: nâng version lockfile",
            "state": "OPEN",
            "headRefName": "p4",
            "baseRefName": "main",
            "author": {"login": "dev4"},
            "isDraft": False,
            "reviewDecision": "",
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
            "updatedAt": gh_fake.recent(),
            "url": "https://github.com/acme/demo/pull/104",
            "files": [{"path": "package-lock.json"}],
        },
    ]
    diffs = {101: P1_DIFF, 102: P2_DIFF, 103: P3_DIFF, 104: P4_DIFF}
    views = {
        str(it["number"]): json.dumps({
            **it,
            "baseRefOid": "a" * 40,
            "headRefOid": chr(ord("b") + idx) * 40,
        })
        for idx, it in enumerate(items)
    }
    responses: dict[tuple[str, ...], str] = {("pr", "list"): json.dumps(items)}
    for num_str, vjson in views.items():
        responses[("pr", "view", num_str)] = vjson
    for num_int, dtxt in diffs.items():
        responses[("pr", "diff", str(num_int))] = dtxt
    gh_fake.install(monkeypatch, responses)
    return diffs


def test_pr_overlap_requires_hunk(four_pr_repo, monkeypatch):
    """P1 và P3 cùng cụm nhưng không chồng dòng -> sameCluster=True, sharedHunks=0; chồng hunk thật -> sharedHunks>=1."""
    from nexgraph_engine.analysis.prs.listing import list_prs_json, triage_prs

    store, root = four_pr_repo
    diffs = _install_four_prs(monkeypatch)
    triage = triage_prs(store, root, diffs_by_pr=diffs)

    # Thứ tự ưu tiên: P1 (101) cao nhất do gãy API + thiếu test; P2 (102, format-only) thấp nhất.
    ranked_nums = [it["pr"]["number"] for it in triage["items"]]
    assert ranked_nums[0] == 101
    assert ranked_nums[-1] == 102
    assert ranked_nums.index(103) < ranked_nums.index(102)

    # Kiểm ma trận xung đột {P1_P3: {sameCluster: true, sharedHunks: 0}}.
    cells = {(c["pr_a"], c["pr_b"]): c for c in triage["conflict_matrix"]}
    p1_p3 = cells[(101, 103)]
    assert p1_p3["sameCluster"] is True
    assert p1_p3["sharedHunks"] == 0
    assert p1_p3["advisory_only"] is True

    # Trong legacy `conflicts` của list_prs_json, (101, 103) chỉ cùng cụm nên KHÔNG là xung đột trực tiếp.
    listing = list_prs_json(store, root, diffs_by_pr=diffs)
    assert all((c["a"], c["b"]) != (101, 103) for c in listing["conflicts"])

    # Khi thêm PR 105 chạm ĐÚNG hunk dòng 1..2 của api.py -> sharedHunks >= 1; PR 106 chạm dòng 5..6 disjoint -> sharedHunks == 0.
    p5_overlap = P1_DIFF.replace("currency", "tax")
    p6_disjoint = """diff --git a/src/billing/api.py b/src/billing/api.py
--- a/src/billing/api.py
+++ b/src/billing/api.py
@@ -5,2 +5,2 @@
 def refund(amount):
-    return -amount
+    return -amount * 1
"""
    extra_listing = {
        **listing,
        "prs": [
            *listing["prs"],
            {**listing["prs"][0], "number": 105, "title": "P5 chồng hunk"},
            {**listing["prs"][0], "number": 106, "title": "P6 cùng file khác dòng"},
        ],
    }
    triage2 = triage_prs(
        store,
        root,
        listing=extra_listing,
        diffs_by_pr={**diffs, 105: p5_overlap, 106: p6_disjoint},
    )
    cells2 = {(c["pr_a"], c["pr_b"]): c for c in triage2["conflict_matrix"]}
    assert cells2[(101, 105)]["sharedHunks"] >= 1
    assert cells2[(101, 105)]["advisory_only"] is False
    assert cells2[(101, 106)]["sharedHunks"] == 0
    assert cells2[(101, 106)]["shared_files"] == ["src/billing/api.py"]


def test_triage_risk_breakdown_and_parent_dir_1221(four_pr_repo, monkeypatch):
    """Giải trình risk_breakdown tách biệt yếu tố và không cộng khống từ thư mục cha `secret-auth-test/`."""
    from nexgraph_engine.analysis.prs.listing import triage_prs

    store, root = four_pr_repo
    diffs = _install_four_prs(monkeypatch)
    triage = triage_prs(store, root, diffs_by_pr=diffs)
    by_num = {it["pr"]["number"]: it for it in triage["items"]}

    p1 = by_num[101]
    p2 = by_num[102]
    assert p1["priority_score"] > p2["priority_score"]
    assert p1["risk_level"] in ("HIGH", "CRITICAL")
    assert p2["risk_level"] == "LOW"

    bd1 = {b["factor"]: b for b in p1["risk_breakdown"]}
    assert bd1["callers"]["measured"] is True and bd1["callers"]["contribution"] > 0
    assert bd1["tests"]["measured"] is True and bd1["tests"]["contribution"] > 0
    # Thư mục cha là `secret-auth-test/` nhưng relative path là `src/billing/api.py` -> security_path == 0.
    assert bd1["security_path"]["contribution"] == 0.0
    assert bd1["security_path"]["relative_paths"] == []

    # Khi đường dẫn TƯƠNG ĐỐI thật sự chứa `auth`/`token` -> security_path tăng điểm.
    sec_listing = {
        "repo": "acme/demo",
        "base": "main",
        "prs": [{
            "number": 201,
            "title": "Đụng auth",
            "status": "READY",
            "ci": "SUCCESS",
            "review": None,
            "days_old": 1,
            "author": "sec",
            "nodes_affected": 1,
            "files": ["src/auth/token.py"],
        }],
    }
    sec_triage = triage_prs(store, root, listing=sec_listing)
    sec_bd = {b["factor"]: b for b in sec_triage["items"][0]["risk_breakdown"]}
    assert sec_bd["security_path"]["contribution"] > 0
    assert sec_bd["security_path"]["relative_paths"] == ["src/auth/token.py"]


def test_unmeasured_pr_is_not_masked_as_low_risk(tmp_path):
    """Khi đồ thị rỗng / thiếu dữ liệu, trả UNMEASURED + unmeasured_factors thay vì gán điểm thấp."""
    from nexgraph_engine.analysis.prs.listing import triage_prs

    root = tmp_path / "empty_repo"
    root.mkdir()
    empty_store = GraphStore(open_graph_db(tmp_path / "empty.db"))
    empty_store.init_project("empty_repo", has_git=False)
    try:
        listing = {
            "repo": "acme/empty",
            "base": "main",
            "prs": [{
                "number": 1,
                "title": "Chưa index",
                "status": "READY",
                "ci": "SUCCESS",
                "review": None,
                "days_old": 1,
                "author": "dev",
                "nodes_affected": 0,
                "files": ["src/unknown.py"],
            }],
        }
        triage = triage_prs(empty_store, root, listing=listing)
        item = triage["items"][0]
        assert item["risk_level"] == "UNMEASURED"
        assert item["priority_score"] is None
        assert set(item["unmeasured_factors"]) >= {"scope", "callers", "tests", "coverage"}
    finally:
        empty_store.conn.close()


def test_pr_detail_risk_and_review_first_tour_with_hidden_reopen(four_pr_repo, monkeypatch):
    """Kiểm `sections='risk'` và `view='review_first'` trên P1, P2 (format), P4 (lockfile + version)."""
    store, root = four_pr_repo
    _install_four_prs(monkeypatch)

    # 1. Không truyền tham số mới -> giữ tập khóa cũ (không rò `diff_tour` hay `risk`).
    d_legacy = pr_detail_json(store, root, 101)
    assert "diff_tour" not in d_legacy and "risk" not in d_legacy

    # 2. P1 với `sections='risk'` và `view='review_first'`: có chữ ký gãy + caller + hunk signature order=1.
    d_p1 = pr_detail_json(store, root, 101, sections="risk", view="review_first", goal="correctness")
    assert d_p1["risk"]["risk_level"] in ("HIGH", "CRITICAL")
    assert any(s["breaking_kind"] == "arity_required_added" for s in d_p1["risk"]["signature_diff"])
    tour1 = d_p1["diff_tour"]
    assert tour1["hunks"][0]["kind"] == "signature"
    assert tour1["hunks"][0]["order"] == 1
    assert len(tour1["hunks"][0]["hunk_digest"]) == 64

    # 3. P2 (format-only): ẩn mặc định, mở lại được khi `include_hidden=True`.
    d_p2_hidden = pr_detail_json(store, root, 102, view="review_first")
    assert d_p2_hidden["diff_tour"]["hunks"] == []
    assert d_p2_hidden["diff_tour"]["hidden_counts"] == {"format": 1, "lockfile": 0}
    d_p2_open = pr_detail_json(store, root, 102, view="review_first", include_hidden=True)
    assert len(d_p2_open["diff_tour"]["hunks"]) == 1
    assert d_p2_open["diff_tour"]["hunks"][0]["kind"] == "format"
    assert d_p2_open["diff_tour"]["hunks"][0]["hidden_by_default"] is True

    # 4. P4 (lockfile-only): ẩn mặc định nhưng vẫn giữ chi tiết version trong hidden_hunks và khi mở lại.
    d_p4_hidden = pr_detail_json(store, root, 104, view="review_first")
    assert d_p4_hidden["diff_tour"]["hunks"] == []
    assert d_p4_hidden["diff_tour"]["hidden_counts"] == {"format": 0, "lockfile": 1}
    hidden_p4 = d_p4_hidden["diff_tour"]["hidden_hunks"][0]
    assert hidden_p4["kind"] == "lockfile"
    assert hidden_p4["lockfile_package_deltas"] == [
        {"name": "lodash", "old_version": "4.17.20", "new_version": "4.17.21", "ecosystem": "npm"}
    ]
    d_p4_open = pr_detail_json(store, root, 104, view="review_first", include_hidden=True)
    assert len(d_p4_open["diff_tour"]["hunks"]) == 1
    assert d_p4_open["diff_tour"]["hunks"][0]["lockfile_package_deltas"][0]["new_version"] == "4.17.21"


def test_hunk_da_doc_persistence_invalidates_on_head_sha_or_content_change(four_pr_repo, monkeypatch, tmp_path):
    """Lưu dấu đã đọc theo `(project_id, repo_key, base_sha, head_sha, file_path, hunk_digest)` trong `app.db`."""
    from nexgraph_engine.analysis.prs.review import clear_pr_read_hunks, mark_pr_hunk_read_state
    from nexgraph_engine.core.schema.db import open_app_db

    store, root = four_pr_repo
    _install_four_prs(monkeypatch)
    app_conn = open_app_db(tmp_path / "app.db")
    try:
        pid = store.project_id()
        assert pid is not None
        base_sha = "a" * 40
        head_sha_v1 = "b" * 40
        head_sha_v2 = "c" * 40

        d1 = pr_detail_json(
            store, root, 101,
            view="review_first",
            app_conn=app_conn,
            base_sha=base_sha,
            head_sha=head_sha_v1,
            repo_key="acme/demo",
        )
        hunk = d1["diff_tour"]["hunks"][0]
        assert hunk["read"] is False and d1["diff_tour"]["read_count"] == 0

        # Đánh dấu đã đọc trên head_sha_v1
        marked = mark_pr_hunk_read_state(
            app_conn,
            project_id=pid,
            repo_key="acme/demo",
            base_sha=base_sha,
            head_sha=head_sha_v1,
            file_path=hunk["file_path"],
            hunk_digest=hunk["hunk_digest"],
            read=True,
        )
        assert marked["read"] is True and marked["read_at"] >= 0

        # Mở lại đúng cặp SHA + nội dung -> read=True
        d1_again = pr_detail_json(
            store, root, 101,
            view="review_first",
            app_conn=app_conn,
            base_sha=base_sha,
            head_sha=head_sha_v1,
            repo_key="acme/demo",
        )
        assert d1_again["diff_tour"]["hunks"][0]["read"] is True
        assert d1_again["diff_tour"]["read_count"] == 1

        # Đổi head_sha (push commit mới lên PR) -> tự mất dấu đã đọc cũ
        d2_new_head = pr_detail_json(
            store, root, 101,
            view="review_first",
            app_conn=app_conn,
            base_sha=base_sha,
            head_sha=head_sha_v2,
            repo_key="acme/demo",
        )
        assert d2_new_head["diff_tour"]["hunks"][0]["read"] is False
        assert d2_new_head["diff_tour"]["read_count"] == 0

        # Đổi nội dung hunk dù giữ nguyên head_sha_v1 -> digest khác -> tự mất dấu đã đọc cũ
        changed_diff = P1_DIFF.replace("currency", "currency_code")
        d3_new_digest = pr_detail_json(
            store, root, 101,
            view="review_first",
            app_conn=app_conn,
            base_sha=base_sha,
            head_sha=head_sha_v1,
            repo_key="acme/demo",
            diff_text=changed_diff,
            pr_meta={
                "number": 101, "title": "P1", "state": "OPEN", "headRefName": "p1", "baseRefName": "main",
                "author": {"login": "dev1"}, "isDraft": False, "reviewDecision": "", "statusCheckRollup": [],
                "updatedAt": gh_fake.recent(), "repo": "acme/demo",
            },
        )
        assert d3_new_digest["diff_tour"]["hunks"][0]["hunk_digest"] != hunk["hunk_digest"]
        assert d3_new_digest["diff_tour"]["hunks"][0]["read"] is False

        # Bỏ đánh dấu & xóa toàn bộ theo PR
        unmarked = mark_pr_hunk_read_state(
            app_conn,
            project_id=pid,
            repo_key="acme/demo",
            base_sha=base_sha,
            head_sha=head_sha_v1,
            file_path=hunk["file_path"],
            hunk_digest=hunk["hunk_digest"],
            read=False,
        )
        assert unmarked["read"] is False and unmarked["removed"] is True
        assert clear_pr_read_hunks(app_conn, project_id=pid, repo_key="acme/demo") == 0
    finally:
        app_conn.close()


def test_source_policy_filters_excluded_files_in_triage_and_tour(four_pr_repo, monkeypatch):
    """SourcePolicy / ModelGraph loại tệp mật khỏi cả `triage_prs`, `risk`, và `diff_tour`."""
    from nexgraph_engine.analysis.policy import SourcePolicy
    from nexgraph_engine.analysis.prs.listing import triage_prs
    from nexgraph_engine.analysis.query.model_view import ModelGraph

    store, root = four_pr_repo
    diffs = _install_four_prs(monkeypatch)
    secret_diff = (
        "diff --git a/src/secrets.py b/src/secrets.py\n"
        "--- a/src/secrets.py\n+++ b/src/secrets.py\n"
        "@@ -1 +1 @@\n-TOKEN='a'\n+TOKEN='b'\n"
    )
    policy = SourcePolicy(root, ["src/secrets.py", "src/billing/helper.py"])
    model = ModelGraph(store, root, source=policy)

    d = pr_detail_json(
        store,
        root,
        101,
        model=model,
        sections="risk",
        view="review_first",
        diff_text=P1_DIFF + "\n" + secret_diff,
        pr_meta={
            "number": 101, "title": "P1", "state": "OPEN", "headRefName": "p1", "baseRefName": "main",
            "author": {"login": "dev1"}, "isDraft": False, "reviewDecision": "", "statusCheckRollup": [],
            "updatedAt": gh_fake.recent(), "repo": "acme/demo",
        },
    )
    assert all(h["file_path"] != "src/secrets.py" for h in d["diff_tour"]["hunks"])
    assert "secrets.py" not in d["comment"]
    sec_bd = next(b for b in d["risk"]["risk_breakdown"] if b["factor"] == "security_path")
    assert "src/secrets.py" not in (sec_bd.get("relative_paths") or [])

    triage = triage_prs(store, root, model=model, diffs_by_pr=diffs)
    p3_item = next(it for it in triage["items"] if it["pr"]["number"] == 103)
    assert p3_item["pr"]["files"] == []


def test_triage_prs_degraded_redacts_gh_stderr_for_model(four_pr_repo, monkeypatch):
    """Security LOW #1: khi model != None và degraded, không lộ stderr của gh vào availability/warnings."""
    from nexgraph_engine.analysis.prs import gh
    from nexgraph_engine.analysis.prs.listing import triage_prs
    from nexgraph_engine.analysis.query.model_view import ModelGraph

    store, root = four_pr_repo
    gh_fake.install(
        monkeypatch,
        {("pr", "list"): gh.GhError("gh_failed", "stderr-secret: /private/internal/path")},
    )
    model = ModelGraph(store, root)
    res = triage_prs(store, root, model=model, allow_degraded_availability=True)
    assert res["availability"]["available"] is False
    assert res["availability"]["reason"] == "gh_failed"
    assert "stderr-secret" not in res["availability"]["error"]
    assert "internal/path" not in res["availability"]["error"]
    assert res["warnings"] == [res["availability"]["error"]]


def test_app_db_read_errors_surface_warnings_in_triage_and_detail(four_pr_repo, monkeypatch, tmp_path):
    """Silent Failure MEDIUM #7: app.db lỗi khi đọc luật kiến trúc hoặc hunk_da_doc phải báo cảnh báo rõ ràng."""
    from nexgraph_engine.analysis.prs.listing import triage_prs

    store, root = four_pr_repo
    diffs = _install_four_prs(monkeypatch)
    bad_data_dir = tmp_path / "bad_appdata"
    bad_data_dir.mkdir()
    (bad_data_dir / "app.db").write_text("not a valid sqlite database", encoding="utf-8")

    triage = triage_prs(store, root, diffs_by_pr=diffs, data_dir=bad_data_dir)
    assert "arch_rules_error" in triage
    assert any("app.db" in w for w in triage["warnings"])

    detail = pr_detail_json(
        store,
        root,
        101,
        sections="risk",
        view="review_first",
        data_dir=bad_data_dir,
    )
    assert detail["diff_tour"]["read_state_available"] is False
    assert "app_db_error" in detail["diff_tour"]
    assert any("app.db" in w for w in detail["diff_tour"]["warnings"])
    assert "arch_rules_error" in detail["risk"]
    assert len(detail["warnings"]) >= 2


def test_rule_findings_report_preserves_partial_findings_on_runtime_error(rule_store, monkeypatch):
    """Silent Failure MEDIUM #7: RuntimeError ở một luật không xóa sạch findings của các luật trước đó."""
    from nexgraph_engine.analysis.prs import review as review_mod
    from nexgraph_engine.analysis.prs.diff import DiffFile

    store, root = rule_store
    real_scan = review_mod._scan_pr_file_for_rule

    def flaky_scan(code, rule, lang):
        if rule["id"] == "no-exec-soft":
            raise RuntimeError("ast-grep crashed on rule")
        return real_scan(code, rule, lang)

    monkeypatch.setattr(review_mod, "_scan_pr_file_for_rule", flaky_scan)
    report = review_mod.rule_findings_report(store, root, [DiffFile("lib.py")])
    assert any(f["rule_id"] == "no-exec" for f in report["findings"])
    assert any(
        e["rule_id"] == "no-exec-soft" and "ast-grep crashed" in e["error"]
        for e in report["rule_errors"]
    )
    assert report["rules_failed"] >= 1
