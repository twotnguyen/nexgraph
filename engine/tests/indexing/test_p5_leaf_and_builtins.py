"""TDD hồi quy cho lỗi `line_end` hàm lá (phát hiện P0) và lỗi builtin TS/JS (P5, Phụ lục A)."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.pipeline.legacy_refresh import refresh_project
from nexgraph_engine.storage.store.graph_store import GraphStore

GIT = ["git", "-c", "user.email=test@example.invalid", "-c", "user.name=test", "-c", "commit.gpgsign=false"]


def _init_git(root: Path) -> None:
    if shutil.which("git") is None:
        pytest.skip("cần git trong PATH")
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=root, check=True)
    subprocess.run([*GIT, "add", "-A"], cwd=root, check=True)
    subprocess.run([*GIT, "commit", "-qm", "init"], cwd=root, check=True)


def _create_appendix_a1_ts(root: Path, fn_name: str = "hash") -> None:
    """Dự án mẫu Phụ lục A.1 (TypeScript) từ bản đánh giá 3."""
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "test").mkdir(parents=True, exist_ok=True)
    (root / "package.json").write_text('{"name":"t","version":"1.0.0"}\n', encoding="utf-8")
    (root / "src" / "crypto.ts").write_text(
        f"// src/crypto.ts\n"
        f"export function {fn_name}(s: string): string {{\n"
        f"  return String(s.length)\n"
        f"}}\n"
        f"export const salt = (s: string): string => s + '!'\n"
        f"export class Hasher {{\n"
        f"  static digest(s: string): string {{ return {fn_name}(s) }}\n"
        f"  run(s: string): string {{ return {fn_name}(s) }}\n"
        f"}}\n",
        encoding="utf-8",
    )
    (root / "src" / "auth.ts").write_text(
        f"// src/auth.ts\n"
        f"import {{ {fn_name}, salt, Hasher }} from './crypto'\n"
        f"export class AuthService {{\n"
        f"  login(user: string, pass: string): boolean {{\n"
        f"    const h = {fn_name}(pass)\n"
        f"    return h === user\n"
        f"  }}\n"
        f"  check(user: string): boolean {{\n"
        f"    return this.login(user, user)\n"
        f"  }}\n"
        f"  salted(p: string): string {{ return salt(p) }}\n"
        f"  viaStatic(p: string): string {{ return Hasher.digest(p) }}\n"
        f"}}\n"
        f"export function topLevelLogin(u: string, p: string): boolean {{\n"
        f"  return {fn_name}(p) === u\n"
        f"}}\n"
        f"export class Controller {{\n"
        f"  constructor(private readonly hasher: Hasher) {{}}\n"
        f"  handle(p: string): string {{ return this.hasher.run(p) }}\n"
        f"}}\n",
        encoding="utf-8",
    )
    (root / "test" / "auth.spec.ts").write_text(
        "// test/auth.spec.ts\n"
        "import { AuthService, topLevelLogin } from '../src/auth'\n"
        "describe('AuthService', () => {\n"
        "  it('login works', () => {\n"
        "    const svc = new AuthService()\n"
        "    expect(svc.login('abc', 'xyz')).toBe(true)\n"
        "  })\n"
        "})\n"
        "test('top level', () => {\n"
        "  expect(topLevelLogin('3', 'abc')).toBe(true)\n"
        "})\n",
        encoding="utf-8",
    )


def _create_appendix_a1_js_cjs(root: Path, fn_name: str = "hash") -> None:
    """Dự án mẫu Phụ lục A.1 (JavaScript CommonJS)."""
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "test").mkdir(parents=True, exist_ok=True)
    (root / "package.json").write_text('{"name":"t-cjs","version":"1.0.0"}\n', encoding="utf-8")
    (root / "src" / "crypto.js").write_text(
        f"// src/crypto.js\n"
        f"function {fn_name}(s) {{\n"
        f"  return String(s.length)\n"
        f"}}\n"
        f"const salt = (s) => s + '!'\n"
        f"class Hasher {{\n"
        f"  static digest(s) {{ return {fn_name}(s) }}\n"
        f"  run(s) {{ return {fn_name}(s) }}\n"
        f"}}\n"
        f"module.exports = {{ {fn_name}, salt, Hasher }}\n",
        encoding="utf-8",
    )
    (root / "src" / "auth.js").write_text(
        f"// src/auth.js\n"
        f"const {{ {fn_name}, salt, Hasher }} = require('./crypto')\n"
        f"class AuthService {{\n"
        f"  login(user, pass) {{\n"
        f"    const h = {fn_name}(pass)\n"
        f"    return h === user\n"
        f"  }}\n"
        f"  check(user) {{\n"
        f"    return this.login(user, user)\n"
        f"  }}\n"
        f"  salted(p) {{ return salt(p) }}\n"
        f"  viaStatic(p) {{ return Hasher.digest(p) }}\n"
        f"}}\n"
        f"function topLevelLogin(u, p) {{\n"
        f"  return {fn_name}(p) === u\n"
        f"}}\n"
        f"module.exports = {{ AuthService, topLevelLogin }}\n",
        encoding="utf-8",
    )
    (root / "test" / "auth.test.js").write_text(
        "const { AuthService, topLevelLogin } = require('../src/auth')\n"
        "test('login', () => {\n"
        "  const svc = new AuthService()\n"
        "  expect(svc.login('3', 'abc')).toBe(true)\n"
        "  expect(topLevelLogin('3', 'abc')).toBe(true)\n"
        "})\n",
        encoding="utf-8",
    )


def _calls(conn) -> set[tuple[str, str]]:
    return {
        (row[0], row[1])
        for row in conn.execute(
            "SELECT ns.ten_day_du, nd.ten_day_du FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'CALLS'"
        )
    }


def test_leaf_function_line_end_detects_body_edit_in_changes_ts_and_py(api, tmp_path, monkeypatch):
    """Phát hiện P0: sửa dòng trong thân hàm lá phải xuất hiện trong `changed_nodes` và `impacted`."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "legacy")
    # 1. TypeScript (dùng tên thường `digest` để cô lập lỗi `line_end` khỏi lỗi builtin `hash`)
    ts_root = tmp_path / "ts_leaf"
    _create_appendix_a1_ts(ts_root, fn_name="digest")
    _init_git(ts_root)
    pid = api.open(ts_root)["project_id"]
    assert api.index(pid)["state"] == "done"

    conn = open_graph_db(ts_root / ".nexgraph" / "graph.db")
    try:
        row = conn.execute(
            "SELECT dong_bat_dau, dong_ket_thuc FROM nut WHERE id_nut = 'src/crypto.ts::digest#function'"
        ).fetchone()
        assert row is not None and row[0] == 2 and row[1] == 4, dict(row) if row else None
    finally:
        conn.close()

    crypto = ts_root / "src" / "crypto.ts"
    crypto.write_text(crypto.read_text(encoding="utf-8").replace("s.length)", "s.length + 1)"), encoding="utf-8")
    changes = api.get(f"/v1/projects/{pid}/changes").json()
    changed_ids = {n["id"] for n in changes["changed_nodes"]}
    impacted_ids = {i["node"]["id"] for i in changes["impacted"]}
    assert "src/crypto.ts::digest#function" in changed_ids, changes
    assert "src/auth.ts::AuthService.login#method" in impacted_ids, changes
    assert "src/auth.ts::topLevelLogin#function" in impacted_ids, changes

    # 2. Python hàm lá
    py_root = tmp_path / "py_leaf"
    py_root.mkdir()
    (py_root / "crypto.py").write_text(
        "def hash_pw(s: str) -> str:\n"
        "    return str(len(s))\n",
        encoding="utf-8",
    )
    (py_root / "auth.py").write_text(
        "from crypto import hash_pw\n\n"
        "def login(u: str, p: str) -> bool:\n"
        "    return hash_pw(p) == u\n",
        encoding="utf-8",
    )
    _init_git(py_root)
    py_pid = api.open(py_root)["project_id"]
    assert api.index(py_pid)["state"] == "done"
    (py_root / "crypto.py").write_text(
        "def hash_pw(s: str) -> str:\n"
        "    return str(len(s) + 1)\n",
        encoding="utf-8",
    )
    py_changes = api.get(f"/v1/projects/{py_pid}/changes").json()
    assert "crypto.py::hash_pw#function" in {n["id"] for n in py_changes["changed_nodes"]}, py_changes
    assert "auth.py::login#function" in {i["node"]["id"] for i in py_changes["impacted"]}, py_changes


def test_leaf_function_line_end_updates_on_legacy_refresh(tmp_path, index_project):
    """`refresh_project` cũng cập nhật `line_end` thực khi thân hàm lá kéo dài."""
    root = tmp_path / "refresh_leaf"
    root.mkdir()
    (root / "leaf.ts").write_text(
        "export function leaf(x: number): number {\n"
        "  return x\n"
        "}\n",
        encoding="utf-8",
    )
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"
    node = store.get_node("leaf.ts::leaf#function")
    assert node is not None and (node.line_start, node.line_end) == (1, 3)

    (root / "leaf.ts").write_text(
        "export function leaf(x: number): number {\n"
        "  const a = x + 1\n"
        "  const b = a * 2\n"
        "  return b\n"
        "}\n",
        encoding="utf-8",
    )
    ref = refresh_project(store, root)
    assert ref.changed == 1
    node = store.get_node("leaf.ts::leaf#function")
    assert node is not None and (node.line_start, node.line_end) == (1, 5)


def test_appendix_a1_ts_builtin_hash_calls_and_impact(api, tmp_path, monkeypatch):
    """P5 Phụ lục A.1 (TypeScript): lời gọi `hash()` từ phương thức, hàm cấp cao và cùng tệp đều có cạnh và impact."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "legacy")
    root = tmp_path / "a1_ts_hash"
    _create_appendix_a1_ts(root, fn_name="hash")
    _init_git(root)
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        edges = _calls(conn)
    finally:
        conn.close()

    assert ("AuthService.login", "hash") in edges, edges
    assert ("topLevelLogin", "hash") in edges, edges
    assert ("Hasher.digest", "hash") in edges, edges
    assert ("Hasher.run", "hash") in edges, edges
    assert ("AuthService.check", "AuthService.login") in edges, edges
    assert ("AuthService.salted", "salt") in edges, edges
    assert ("AuthService.viaStatic", "Hasher.digest") in edges, edges
    assert ("Controller.handle", "Hasher.run") in edges, edges

    # Sửa dòng 3 trong thân `hash` → vùng ảnh hưởng phải báo đủ người gọi và test
    crypto = root / "src" / "crypto.ts"
    crypto.write_text(crypto.read_text(encoding="utf-8").replace("s.length)", "s.length + 1)"), encoding="utf-8")
    changes = api.get(f"/v1/projects/{pid}/changes").json()
    changed_ids = {n["id"] for n in changes["changed_nodes"]}
    impacted_ids = {i["node"]["id"] for i in changes["impacted"]}
    test_files = {t["file"] for t in changes["tests"]}
    assert "src/crypto.ts::hash#function" in changed_ids, changes
    assert {
        "src/auth.ts::AuthService.login#method",
        "src/auth.ts::topLevelLogin#function",
        "src/crypto.ts::Hasher.digest#method",
        "src/crypto.ts::Hasher.run#method",
    } <= impacted_ids, impacted_ids
    assert "test/auth.spec.ts" in test_files, changes


def test_appendix_a1_js_cjs_builtin_hash_calls_and_impact(api, tmp_path, monkeypatch):
    """P5 Phụ lục A.1 (JavaScript CommonJS): `require('./crypto')` + gọi `hash()` đều có cạnh và impact."""
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "legacy")
    root = tmp_path / "a1_js_cjs_hash"
    _create_appendix_a1_js_cjs(root, fn_name="hash")
    _init_git(root)
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    conn = open_graph_db(root / ".nexgraph" / "graph.db")
    try:
        edges = _calls(conn)
    finally:
        conn.close()

    assert ("AuthService.login", "hash") in edges, edges
    assert ("topLevelLogin", "hash") in edges, edges
    assert ("Hasher.digest", "hash") in edges, edges
    assert ("Hasher.run", "hash") in edges, edges

    crypto = root / "src" / "crypto.js"
    crypto.write_text(crypto.read_text(encoding="utf-8").replace("s.length)", "s.length + 1)"), encoding="utf-8")
    changes = api.get(f"/v1/projects/{pid}/changes").json()
    assert "src/crypto.js::hash#function" in {n["id"] for n in changes["changed_nodes"]}, changes
    impacted_ids = {i["node"]["id"] for i in changes["impacted"]}
    assert {
        "src/auth.js::AuthService.login#method",
        "src/auth.js::topLevelLogin#function",
    } <= impacted_ids, impacted_ids


def test_appendix_a2_ts_builtin_isolation_all_eight_calls(tmp_path, index_project):
    """P5 Phụ lục A.2 (`src/use.ts`): cả 4 lời gọi tới `hash` lẫn 4 lời gọi tới `other` đều có cạnh CALLS."""
    root = tmp_path / "a2_ts_builtin"
    (root / "src").mkdir(parents=True)
    (root / "src" / "lib.ts").write_text(
        "export function hash(s: string): string {\n  return s + '!'\n}\n"
        "export function other(s: string): string {\n  return s + '?'\n}\n",
        encoding="utf-8",
    )
    (root / "src" / "use.ts").write_text(
        "import { hash, other } from './lib'\n"
        "export function topConst(): string { const h = hash('x'); return h }\n"
        "export function topReturn(): string { return hash('x') }\n"
        "export function topLet(): string { let h = other('x'); return h }\n"
        "export class K {\n"
        "  mConst(): string { const h = hash('x'); return h }\n"
        "  mReturn(): string { return hash('x') }\n"
        "  mOtherConst(): string { const v = other('x'); return v }\n"
        "  mExpr(): void { other('x') }\n"
        "}\n"
        "export const arrowConst = (): string => { const h = other('x'); return h }\n",
        encoding="utf-8",
    )
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"
    edges = _calls(store.conn)
    expected = {
        ("topConst", "hash"),
        ("topReturn", "hash"),
        ("K.mConst", "hash"),
        ("K.mReturn", "hash"),
        ("topLet", "other"),
        ("K.mOtherConst", "other"),
        ("K.mExpr", "other"),
        ("arrowConst", "other"),
    }
    assert expected <= edges, edges


def test_unimported_js_builtin_does_not_link_to_unrelated_symbol(tmp_path, index_project):
    """Không tự tạo cạnh giả từ builtin JS như `String(x)` tới hàm trùng tên ở tệp khác khi không import."""
    root = tmp_path / "no_fp_builtin"
    (root / "src").mkdir(parents=True)
    (root / "src" / "weird.ts").write_text("export function String(x: unknown): string { return '' }\n", encoding="utf-8")
    (root / "src" / "caller.ts").write_text(
        "export function format(n: number): string {\n  return String(n)\n}\n",
        encoding="utf-8",
    )
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"
    assert ("format", "String") not in _calls(store.conn)
