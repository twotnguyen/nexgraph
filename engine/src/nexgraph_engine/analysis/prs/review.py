"""Review cục bộ của một PR trên đồ thị nhánh gốc: vùng ảnh hưởng, symbol đổi thiếu test, tài liệu cũ, code không
còn ai gọi (heuristic) và test nên chạy. Chỉ đọc; nhận xét chỉ để người dùng tự sao chép, không đăng lên GitHub."""
from __future__ import annotations

import json
import shlex
import stat
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from typing import Any

import yaml

from nexgraph_engine.analysis.impact.analyze import ImpactReport, analyze
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.prs import gh
from nexgraph_engine.analysis.prs.diff import DiffFile, parse_unified_diff, to_changeset
from nexgraph_engine.analysis.prs.listing import FIELDS, _json, parse_pr, pr_json, repo_info
from nexgraph_engine.analysis.query.ast_search import (
    MAX_RULE_BYTES,
    _SgRoot,
    _find_forbidden_rule_key,
    _matching_exemption,
    _run_rule_on_text,
    _validate_rule_clauses,
    find_in_text,
    lang_for_path,
    model_ast_text,
    normalize_lang,
)
from nexgraph_engine.analysis.query.contracts import node_json
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.paths import UnsafeProjectPathError, read_contained_text, resolve_contained_path
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, is_test_path, language_of
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

MAX_LISTED = 50
_SYMBOL_KINDS = ("function", "method", "class")
_BUILD_FILES = frozenset({
    "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "pyproject.toml", "setup.py", "setup.cfg",
    "requirements.txt", "uv.lock", "poetry.lock", "conftest.py", "pytest.ini", "tox.ini", "pubspec.yaml",
    "pubspec.lock", "go.mod", "go.sum", "cargo.toml", "cargo.lock", "pom.xml", "build.gradle", "build.gradle.kts",
})


def cross_repo_impact(store: GraphStore, changed: list[Node], data_dir: Path | None = None) -> list[dict] | None:
    """Tác động sang repo khác qua graph chung (W8); None khi chưa có graph chung."""
    if data_dir is None or not (data_dir / "global.db").is_file():
        return None
    from nexgraph_engine.analysis.global_graph import link
    pid = store.project_id()
    if pid is None:
        return None
    # Luôn lọc theo SourcePolicy hai đầu: nhận xét PR được dán ra ngoài hoặc đưa cho AI.
    return link.visible_cross_repo(data_dir, pid, link.cross_repo_impact(data_dir, pid, [n.id for n in changed]))


def _marks(items: list) -> str:
    return ",".join("?" * len(items))


_RULE_SEVERITIES = frozenset({"info", "warning", "error"})
_REACHABLE_EDGE_TYPES = ("CALLS", "IMPORTS", "INHERITS", "IMPLEMENTS", "DEPENDS_ON")
_REACHABLE_CAP = 20_000


def _parse_pr_rule_item(
    item: Any,
    *,
    fallback_id: str,
    rules_root: Path,
) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(item, dict):
        return None, "Cấu hình luật PR phải là mapping YAML/JSON"
    forbidden = _find_forbidden_rule_key(item)
    if forbidden is not None:
        return None, f"Không cho phép mã thực thi hoặc trường '{forbidden}' trong luật"
    raw_rule = item.get("rule")
    rule_map: dict[str, Any] = raw_rule if isinstance(raw_rule, dict) else item
    rule_id = str(item.get("id") or rule_map.get("id") or "").strip()
    if not rule_id:
        return None, f"Luật '{fallback_id}' thiếu `id`"

    rule_body = {
        k: v for k, v in rule_map.items()
        if k not in ("id", "language", "severity", "message", "version", "category")
    }
    if not rule_body and isinstance(item.get("pattern"), str) and item["pattern"].strip():
        rule_body = {"pattern": item["pattern"].strip()}
    if not rule_body:
        return None, f"Luật '{rule_id}' thiếu `pattern` hoặc khối `rule`"

    clause_err = _validate_rule_clauses(rule_body)
    if clause_err is not None:
        return None, f"Luật '{rule_id}': {clause_err}"

    raw_lang = item.get("language") or rule_map.get("language")
    norm_lang: str | None = None
    if raw_lang is not None:
        try:
            norm_lang = normalize_lang(str(raw_lang))
        except ValueError as exc:
            return None, f"Luật '{rule_id}': {exc}"
        if _SgRoot is not None:
            try:
                list(_SgRoot("", norm_lang).root().find_all({"rule": rule_body}))
            except (RuntimeError, ValueError, TypeError) as exc:
                return None, f"Luật '{rule_id}' không hợp lệ ({norm_lang}): {exc}"

    fixtures_dir = item.get("fixtures_dir")
    if fixtures_dir is not None:
        try:
            fdir = resolve_contained_path(rules_root, str(fixtures_dir), must_be_file=False)
            if not fdir.is_dir():
                return None, f"Luật '{rule_id}': thư mục fixture không tồn tại"
        except (FileNotFoundError, UnsafeProjectPathError) as exc:
            return None, f"Luật '{rule_id}' vi phạm containment fixture: {exc}"

    exemptions: list[dict[str, Any]] = []
    for idx, ex in enumerate(item.get("exemptions") or []):
        if not isinstance(ex, dict):
            return None, f"Luật '{rule_id}': exemption #{idx + 1} không hợp lệ"
        reason = str(ex.get("reason") or "").strip()
        if not reason:
            return None, f"Luật '{rule_id}': exemption #{idx + 1} thiếu `reason`"
        ex_file = ex.get("file")
        if ex_file is not None:
            ex_file_str = str(ex_file).strip().replace("\\", "/")
            if not ex_file_str or ex_file_str.startswith("/") or ".." in PurePosixPath(ex_file_str).parts:
                return None, f"Luật '{rule_id}': đường dẫn exemption không hợp lệ ({ex_file!r})"
            ex_file = ex_file_str
        exemptions.append({
            "id": str(ex.get("id") or f"{rule_id}:ex:{idx + 1}"),
            "rule_id": rule_id,
            "file": ex_file,
            "line": ex.get("line"),
            "reason": reason,
            "expires_at": ex.get("expires_at"),
        })

    severity = str(item.get("severity") or rule_map.get("severity") or "warning").strip().lower()
    return {
        "id": rule_id,
        "pattern": rule_body.get("pattern") if isinstance(rule_body.get("pattern"), str) else None,
        "rule": rule_body,
        "language": norm_lang,
        "severity": severity if severity in _RULE_SEVERITIES else "warning",
        "message": item.get("message") or rule_map.get("message"),
        "version": str(item.get("version") or "1.0.0"),
        "category": str(item.get("category") or "custom").strip().lower(),
        "exemptions": exemptions,
    }, None


def _load_pr_rules_with_errors(
    root: Path,
    source: SourcePolicy | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """Đọc luật ast-grep từ `.nexgraph/rules/*.yml|*.yaml|*.json`, kiểm containment & tách `rule_errors`."""
    base = source.root if source is not None else Path(root).resolve()
    nexgraph_dir = base / ".nexgraph"
    rules_dir = nexgraph_dir / "rules"
    rules_policy: SourcePolicy | None = None
    try:
        if not stat.S_ISDIR(nexgraph_dir.lstat().st_mode) or not stat.S_ISDIR(rules_dir.lstat().st_mode):
            return [], []
        resolved_rules = rules_dir.resolve(strict=True)
        if (
            not resolved_rules.is_relative_to(base)
            or tuple(p.lower() for p in resolved_rules.relative_to(base).parts) != (".nexgraph", "rules")
        ):
            return [], [{"rule_id": "<rules_dir>", "error": "Thư mục .nexgraph/rules nằm ngoài phạm vi dự án"}]
    except OSError:
        return [], []
    if source is not None:
        rules_policy = SourcePolicy(resolved_rules)

    paths = sorted({*rules_dir.glob("*.yml"), *rules_dir.glob("*.yaml"), *rules_dir.glob("*.json")})
    out: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    for path in paths:
        try:
            if stat.S_ISLNK(path.lstat().st_mode):
                errors.append({"rule_id": path.stem, "error": f"Từ chối tệp luật symlink: {path.name}"})
                continue
            if rules_policy is not None:
                raw = rules_policy.read(path.name, rules_policy.root / path.name).decode("utf-8", "replace")
            else:
                _, raw = read_contained_text(resolved_rules, path.name, max_bytes=MAX_RULE_BYTES)
            data = json.loads(raw) if path.suffix.lower() == ".json" else yaml.safe_load(raw)
        except (ApiError, OSError, UnsafeProjectPathError, ValueError, json.JSONDecodeError, yaml.YAMLError) as exc:
            errors.append({"rule_id": path.stem, "error": str(exc)})
            continue
        if data is None:
            continue
        items = data if isinstance(data, list) else [data]
        for idx, item in enumerate(items):
            fallback = f"{path.stem}_{idx + 1}" if len(items) > 1 else path.stem
            parsed, err = _parse_pr_rule_item(item, fallback_id=fallback, rules_root=resolved_rules)
            if err is not None or parsed is None:
                rid = str(item.get("id") or fallback) if isinstance(item, dict) else fallback
                errors.append({"rule_id": rid, "error": err or "Luật không hợp lệ"})
            else:
                out.append(parsed)
    return out, errors


def _load_pr_rules(root: Path, source: SourcePolicy | None = None) -> list[dict]:
    """Đọc luật ast-grep từ `.nexgraph/rules/*.yml|*.yaml|*.json` dưới gốc dự án."""
    rules, _errors = _load_pr_rules_with_errors(root, source)
    return rules


def _reachable_pks(store: GraphStore, root: Path) -> set[int]:
    """Khoá nội bộ tới được từ các điểm vào (route/main/event... theo `flows.entry`).

    Lan theo cạnh CALLS/IMPORTS/INHERITS/IMPLEMENTS/DEPENDS_ON chiều ra bằng BFS có trần
    `_REACHABLE_CAP` nút; không có điểm vào nào thì tập rỗng (mọi finding đều không tới được).
    """
    from nexgraph_engine.analysis.flows.entry import detect_entry_points

    seen = {entry.pk for entry in detect_entry_points(store.conn, root)}
    frontier = sorted(seen)
    marks = ",".join("?" * len(_REACHABLE_EDGE_TYPES))
    while frontier and len(seen) < _REACHABLE_CAP:
        nxt: set[int] = set()
        for i in range(0, len(frontier), 500):
            chunk = frontier[i:i + 500]
            rows = store.conn.execute(
                "SELECT DISTINCT ma_nut_dich FROM canh"
                f" WHERE ma_nut_nguon IN ({_marks(chunk)}) AND loai_canh IN ({marks})",
                [*chunk, *_REACHABLE_EDGE_TYPES])
            nxt.update(row[0] for row in rows)
        frontier = sorted(nxt - seen)
        seen.update(frontier)
    return seen


def _containing_pks(store: GraphStore, file: str, line: int) -> list[int]:
    """Khoá nút chứa vị trí `file:line` (mọi nút lồng nhau đều tính, kể cả hàm chứa)."""
    rows = store.conn.execute(
        "SELECT n.ma_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.dong_bat_dau IS NOT NULL AND n.dong_bat_dau <= ?"
        " AND (n.dong_ket_thuc IS NULL OR n.dong_ket_thuc >= ?)",
        (file, line, line))
    return [row[0] for row in rows]


def _scan_pr_file_for_rule(
    code: str,
    rule: dict[str, Any],
    lang: str,
) -> list[dict[str, Any]]:
    if rule.get("pattern") and set(rule.get("rule") or {}) <= {"pattern"}:
        return find_in_text(code, str(rule["pattern"]), lang)
    return _run_rule_on_text(code, rule, lang)


def rule_findings_report(
    store: GraphStore,
    root: Path,
    files: list[DiffFile],
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Quét luật `.nexgraph/rules` trên các tệp PR, tách riêng `findings`, `exempted_findings`, `rule_errors`."""
    rules, rule_errors = _load_pr_rules_with_errors(root, source)
    if not rules and not rule_errors:
        return {
            "findings": [],
            "exempted_findings": [],
            "rule_errors": [],
            "rules_evaluated": 0,
            "rules_failed": 0,
            "files_scanned": 0,
        }
    reachable = _reachable_pks(store, root) if rules else set()
    findings: list[dict[str, Any]] = []
    exempted_findings: list[dict[str, Any]] = []
    files_scanned = 0
    for f in files:
        if f.status == "D":
            continue
        lang = lang_for_path(f.path)
        if lang is None:
            continue
        if source is not None:
            code = model_ast_text(source, f.path)
            if code is None:
                continue
        else:
            path = Path(root) / f.path
            try:
                if not path.is_file():
                    continue
                code = path.read_text("utf-8", "replace")
            except OSError:
                continue
        files_scanned += 1
        for rule in rules:
            if rule.get("language") and rule["language"] != lang:
                continue
            try:
                hits = _scan_pr_file_for_rule(code, rule, lang)
            except RuntimeError:
                return {
                    "findings": [],
                    "exempted_findings": [],
                    "rule_errors": rule_errors,
                    "rules_evaluated": 0,
                    "rules_failed": len(rule_errors),
                    "files_scanned": files_scanned,
                }
            except ValueError as exc:
                if rule.get("language") == lang:
                    rule_errors.append({"rule_id": rule["id"], "error": str(exc)})
                continue
            for hit in hits:
                is_reachable = any(pk in reachable for pk in _containing_pks(store, f.path, hit["line"]))
                severity = rule["severity"]
                if (is_reachable and severity == "info") or (not is_reachable and severity == "error"):
                    severity = "warning"
                ex = _matching_exemption(rule, f.path, hit["line"])
                if ex is not None:
                    exempted_findings.append({
                        "rule_id": rule["id"],
                        "file": f.path,
                        "line": hit["line"],
                        "column": hit["column"],
                        "severity": severity,
                        "reachable": is_reachable,
                        "exempted": True,
                        "exemption_reason": ex["reason"],
                    })
                else:
                    findings.append({
                        "rule_id": rule["id"],
                        "file": f.path,
                        "line": hit["line"],
                        "column": hit["column"],
                        "severity": severity,
                        "reachable": is_reachable,
                    })
    findings.sort(key=lambda r: (r["file"], r["line"], r["column"], r["rule_id"]))
    exempted_findings.sort(key=lambda r: (r["file"], r["line"], r["column"], r["rule_id"]))
    return {
        "findings": findings[:MAX_LISTED],
        "exempted_findings": exempted_findings[:MAX_LISTED],
        "rule_errors": rule_errors,
        "rules_evaluated": len(rules) + len({e["rule_id"] for e in rule_errors}),
        "rules_failed": len({e["rule_id"] for e in rule_errors}),
        "files_scanned": files_scanned,
    }


def rule_findings(store: GraphStore, root: Path, files: list[DiffFile],
                  source: SourcePolicy | None = None) -> list[dict]:
    """Finding luật `.nexgraph/rules` trên các tệp đã đổi của PR: `{rule_id, file, line, column, severity, reachable}`.

    `reachable` đúng khi nút chứa vị trí finding thuộc tập tới được từ điểm vào của đồ thị
    (xem `_reachable_pks`). Điều chỉnh độ nghiêm trọng: giữ nguyên severity của luật, trừ
    tới được + `info` -> `warning` và không tới được + `error` -> `warning`. Sắp theo
    (file, line, column, rule_id) và cắt ở `MAX_LISTED`. Thiếu ast-grep thì trả [] (luật bỏ qua).
    """
    return rule_findings_report(store, root, files, source)["findings"]


def stale_docs(store: GraphStore, changed: list[Node], diff_paths: set[str],
               allows_node: Callable[[str], bool] = lambda _: True) -> list[dict]:
    """Mục tài liệu có cạnh DOCUMENTS tới symbol đổi, trong khi tệp tài liệu không nằm trong diff."""
    ids = [n.id for n in changed][:900]
    if not ids:
        return []
    rows = store.conn.execute(
        "SELECT c.ma_nut_nguon AS doc, s.id_nut AS sym, s.nhan AS label FROM canh c"
        " JOIN nut s ON s.ma_nut = c.ma_nut_dich"
        f" WHERE c.loai_canh = 'DOCUMENTS' AND s.id_nut IN ({_marks(ids)}) ORDER BY c.ma_canh", ids).fetchall()
    by_doc: dict[int, list[str]] = {}
    for r in rows:
        if allows_node(r["sym"]):  # tên symbol của tệp bị loại khỏi AI không được lọt qua danh sách chữ
            by_doc.setdefault(r["doc"], []).append(r["label"])
    docs = store.nodes_by_pk(list(by_doc))
    pk_of = dict(zip(list(by_doc), docs, strict=True))
    out: list[dict[str, Any]] = [{"node": node_json(d), "symbols": sorted(set(by_doc[pk]))}
                                 for pk, d in pk_of.items() if d.file not in diff_paths]
    return sorted(out, key=lambda x: (x["node"]["file"] or "", x["node"]["line_start"] or 0))[:MAX_LISTED]


def unreferenced(store: GraphStore, files: list[DiffFile]) -> list[dict]:
    """Symbol mà mọi cạnh CALLS/REFERENCES đi vào đều nằm trên dòng bị PR bỏ (hoặc trong tệp bị xoá).
    Heuristic: tên đích còn xuất hiện ở một dòng thêm bất kỳ của PR thì coi như lời gọi còn (có thể đã chuyển tệp);
    symbol có dòng định nghĩa bị PR xoá thì chính nó bị xoá, không báo."""
    conn = store.conn
    deleted = {f.path for f in files if f.status == "D"}
    by_path = {(f.old_path or f.path): f for f in files if f.status != "A"}
    added = "\n".join(line for f in files for line in f.added)
    removed_edges: set[int] = set()
    candidates: set[int] = set()
    for path, f in by_path.items():
        if f.status != "D" and not f.removed:
            continue
        for r in conn.execute(
                "SELECT c.ma_canh, c.ma_nut_dich, c.dong_bang_chung, d.nhan AS label FROM canh c"
                " JOIN nut s ON s.ma_nut = c.ma_nut_nguon JOIN tep t ON t.ma_tep = s.ma_tep"
                " JOIN nut d ON d.ma_nut = c.ma_nut_dich"
                " WHERE t.duong_dan_tuong_doi = ? AND c.loai_canh IN ('CALLS', 'REFERENCES')", (path,)):
            if f.status == "D" or (r["dong_bang_chung"] in f.removed and r["label"].rsplit(".", 1)[-1] not in added):
                removed_edges.add(r["ma_canh"])
                candidates.add(r["ma_nut_dich"])
    if not candidates:
        return []
    pks = sorted(candidates)[:900]
    still: set[int] = set()
    for r in conn.execute(
            f"SELECT ma_canh, ma_nut_dich FROM canh WHERE ma_nut_dich IN ({_marks(pks)})"
            " AND loai_canh IN ('CALLS', 'REFERENCES')", pks):
        if r["ma_canh"] not in removed_edges:
            still.add(r["ma_nut_dich"])
    nodes = [n for n in store.nodes_by_pk([pk for pk in pks if pk not in still])
             if n.kind.value in _SYMBOL_KINDS and not n.is_test and n.file not in deleted
             and not (n.file in by_path and n.line_start in by_path[n.file].removed)]
    nodes.sort(key=lambda n: (n.file or "", n.line_start or 0, n.id))
    return [{"node": node_json(n), "heuristic": True} for n in nodes[:MAX_LISTED]]


_MANIFEST_NAMES = ("package.json", "pubspec.yaml", "pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg",
                   "setup.py", "go.mod")


def _manifest_rel(base: Path, directory: Path, name: str) -> str | None:
    try:
        rel = (directory / name).relative_to(base).as_posix()
    except ValueError:
        return None
    return None if rel in ("", ".") else rel


def _has_manifest(base: Path, directory: Path, name: str,
                  allows: Callable[[str], bool], source: SourcePolicy | None) -> bool:
    rel = _manifest_rel(base, directory, name)
    if rel is None:
        return False
    if source is not None:
        try:
            target = source.resolve(rel)
            return stat.S_ISREG(target.lstat().st_mode)
        except (ApiError, OSError):
            return False
    return allows(rel) and (directory / name).is_file()


def _read_manifest(base: Path, directory: Path, name: str,
                   allows: Callable[[str], bool], source: SourcePolicy | None) -> str | None:
    rel = _manifest_rel(base, directory, name)
    if rel is None:
        return None
    if source is not None:
        try:
            return source.read(rel, source.resolve(rel)).decode("utf-8", "replace")
        except (ApiError, OSError):
            return None
    if not allows(rel):
        return None
    try:
        return (directory / name).read_text("utf-8", "replace")
    except OSError:
        return None


def _package_dir(root: Path, rel: str,
                 allows: Callable[[str], bool] = lambda _: True,
                 source: SourcePolicy | None = None) -> Path:
    """Thư mục package gần nhất có manifest (monorepo); gốc dự án khi không có."""
    base = source.root if source is not None else Path(root).resolve()
    try:
        current = (base / rel).parent.resolve()
    except OSError:
        return base
    if not current.is_relative_to(base):
        return base
    while True:
        if any(_has_manifest(base, current, name, allows, source) for name in _MANIFEST_NAMES):
            return current
        if current == base:
            return base
        current = current.parent


def _runner_for(base: Path, package: Path, ext: str,
                allows: Callable[[str], bool] = lambda _: True,
                source: SourcePolicy | None = None) -> str | None:
    def mentions(name: str, word: str) -> bool:
        text = _read_manifest(base, package, name, allows, source)
        return text is not None and word in text
    if ext == ".py":
        return "python -m pytest"
    if ext in _JS_EXTS:
        return "npx vitest run" if mentions("package.json", "vitest") else (
            "npx jest" if mentions("package.json", "jest") else "npm test --")
    if ext == ".dart":
        return "flutter test" if mentions("pubspec.yaml", "flutter") else "dart test"
    return None


_JS_EXTS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts")
_PY_MANIFESTS = ("pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg", "setup.py")


def _declared_runner(base: Path, directory: Path, ext: str,
                     allows: Callable[[str], bool] = lambda _: True,
                     source: SourcePolicy | None = None) -> str | None:
    """Runner mà manifest của *directory* khai báo; None nếu manifest không khai báo gì.

    Dùng để dò ngược lên gốc: workspace hoisted (pnpm/npm/yarn) thường chỉ khai `vitest`/`jest` ở gốc.
    """
    if ext == ".py":
        return "python -m pytest" if any(
            _has_manifest(base, directory, name, allows, source) for name in _PY_MANIFESTS) else None
    if ext in _JS_EXTS:
        text = _read_manifest(base, directory, "package.json", allows, source)
    elif ext == ".dart":
        text = _read_manifest(base, directory, "pubspec.yaml", allows, source)
    else:
        return None
    if text is None:
        return None
    if ext == ".dart":
        return "flutter test" if "flutter" in text else "dart test"
    return "npx vitest run" if "vitest" in text else "npx jest" if "jest" in text else None


def _runner_scope(root: Path, rel: str, ext: str,
                  allows: Callable[[str], bool] = lambda _: True,
                  source: SourcePolicy | None = None) -> tuple[str, Path] | None:
    """(runner, thư mục chạy): dò runner từ package gần nhất ngược lên gốc, chạy ở nơi khai báo runner.

    Nhờ vậy repo một package giữ nguyên lệnh cũ, package tự khai runner thì `cd` vào package,
    còn workspace hoisted (chỉ gốc khai vitest/jest) thì chạy từ gốc như trước bản sửa GFY-07.
    """
    base = source.root if source is not None else Path(root).resolve()
    package = _package_dir(base, rel, allows, source)
    current = package
    while True:
        runner = _declared_runner(base, current, ext, allows, source)
        if runner is not None:
            return runner, current
        if current == base:
            break
        current = current.parent
    runner = _runner_for(base, package, ext, allows, source)  # không manifest nào khai báo: giữ mặc định cũ
    return (runner, package) if runner is not None else None


def _module_dir(root: Path, rel: str,
                allows: Callable[[str], bool] = lambda _: True,
                source: SourcePolicy | None = None) -> Path:
    """Thư mục module Go gần nhất (có `go.mod`); gốc dự án khi không có."""
    base = source.root if source is not None else Path(root).resolve()
    try:
        current = (base / rel).parent.resolve()
    except OSError:
        return base
    if not current.is_relative_to(base):
        return base
    while True:
        if _has_manifest(base, current, "go.mod", allows, source):
            return current
        if current == base:
            return base
        current = current.parent


def select_tests(root: Path, report: ImpactReport, files: list[DiffFile], truncated: bool,
                 allows: Callable[[str], bool] = lambda _: True,
                 source: SourcePolicy | None = None) -> dict:
    """Tệp test nên chạy và lệnh gợi ý; `run_all` khi không chắc, kèm lý do. `allows` bỏ tệp bị loại khỏi AI."""
    if source is not None:
        allows = source.allows
    tests = {t.file for t in report.tests if t.file and allows(t.file)}
    files = [f for f in files if allows(f.path) and (f.old_path is None or allows(f.old_path))]
    tests |= {f.path for f in files if f.status != "D" and is_test_path(f.path)}
    reasons: list[str] = []
    if truncated:
        reasons.append("Diff hoặc vùng ảnh hưởng bị cắt bớt")
    build = sorted(f.path for f in files if PurePosixPath(f.path).name.lower() in _BUILD_FILES
                   or language_of(f.path) in CONFIG_LANGUAGES)
    if build:
        reasons.append("Tệp cấu hình hoặc build thay đổi: " + ", ".join(build[:5]))
    code = [f for f in files if language_of(f.path) is not None and language_of(f.path) not in CONFIG_LANGUAGES
            and not is_test_path(f.path)]
    if any(f.status == "A" for f in code):
        reasons.append("Có tệp mã mới chưa nằm trong đồ thị")
    if report.test_gaps:
        reasons.append(f"{len(report.test_gaps)} symbol đổi chưa tìm được test")
    if code and not tests:
        reasons.append("Không tìm được test nào liên quan tới thay đổi")
    commands: list[str] = []
    groups: dict[tuple[str, Path], list[str]] = {}
    go_dirs: dict[Path, set[str]] = {}
    root = source.root if source is not None else Path(root).resolve()

    def local(package: Path, path: str) -> str:
        prefix = package.relative_to(root).as_posix()
        return str(PurePosixPath(path).relative_to(prefix)) if prefix != "." else path

    for t in sorted(tests):
        ext = PurePosixPath(t).suffix.lower()
        if ext == ".go":
            module = _module_dir(root, t, allows, source)
            module_rel = module.relative_to(root).as_posix()
            parent = PurePosixPath(t).parent
            inside = parent.relative_to(module_rel) if module_rel != "." and parent.is_relative_to(module_rel) else parent
            go_dirs.setdefault(module, set()).add("./" + str(inside))
            continue
        scope = _runner_scope(root, t, ext, allows, source)
        if scope is None:
            reasons.append(f"Chưa biết lệnh chạy test cho {t}")
            continue
        runner, run_dir = scope
        groups.setdefault((runner, run_dir), []).append(t)
    for (runner, package), items in groups.items():
        command = f"{runner} {' '.join(shlex.quote(local(package, i)) for i in items)}"
        if package != root:  # monorepo: chạy trong đúng package để config/manifest của nó có hiệu lực
            command = f"cd {shlex.quote(package.relative_to(root).as_posix())} && {command}"
        commands.append(command)
    for package, dirs in go_dirs.items():
        command = "go test " + " ".join(shlex.quote(d) for d in sorted(dirs))
        if package != root:
            command = f"cd {shlex.quote(package.relative_to(root).as_posix())} && {command}"
        commands.append(command)
    return {"files": sorted(tests), "commands": commands, "run_all": bool(reasons), "reasons": reasons}


def _loc(n: dict) -> str:
    return f"{n['file']}:{n['line_start']}" if n.get("file") and n.get("line_start") else (n.get("file") or "")


def comment_markdown(d: dict) -> str:
    pr = d["pr"]
    out = [f"## Review cục bộ: PR #{pr['number']} {pr['title']}", "",
           f"Trạng thái: {pr['status']} · CI: {pr['ci']} · Review: {pr['review'] or 'chưa có'}", "",
           f"### Vùng ảnh hưởng ({len(d['impacted'])} nút)"]
    out += [f"- `{i['node']['label']}` ({_loc(i['node'])}), điểm {i['score']:.2f}, {i['hops']} bước"
            for i in d["impacted"][:10]] or ["- Không có"]
    if d["test_gaps"]:
        out += ["", "### Symbol đổi chưa có test"] + [f"- `{n['label']}` ({_loc(n)})" for n in d["test_gaps"][:20]]
    if d["stale_docs"]:
        out += ["", "### Tài liệu có thể đã cũ"] + [
            f"- {_loc(s['node'])} mục \"{s['node']['label']}\" nhắc {', '.join(f'`{x}`' for x in s['symbols'])}"
            for s in d["stale_docs"][:20]]
    if d["unreferenced"]:
        out += ["", "### Code có thể không còn ai gọi (heuristic)"] + [
            f"- `{u['node']['label']}` ({_loc(u['node'])})" for u in d["unreferenced"][:20]]
    if d.get("rule_findings"):
        out += ["", "### Vi phạm luật AST (.nexgraph/rules)"] + [
            f"- `{r['rule_id']}` ({r['file']}:{r['line']}), mức {r['severity']}, "
            f"{'tới được từ điểm vào' if r['reachable'] else 'không tới được từ điểm vào'}"
            for r in d["rule_findings"][:20]]
    if d.get("cross_repo"):
        out += ["", "### Ảnh hưởng sang repo khác (graph chung, suy luận)"] + [
            f"- `{c['node_id']}` ở dự án {c['project_id']} phụ thuộc `{c['via']}`" for c in d["cross_repo"][:20]]
    sel = d["test_selection"]
    out += ["", "### Test nên chạy"]
    if sel["run_all"]:
        out.append("- Nên chạy toàn bộ test: " + "; ".join(sel["reasons"]))
    out += [f"- `{c}`" for c in sel["commands"]] or ([] if sel["run_all"] else ["- Không có test liên quan"])
    out += ["", "_Tạo từ đồ thị cục bộ của NexGraph, chưa đăng lên GitHub._"]
    return "\n".join(out)


def pr_detail_json(store: GraphStore, root: Path, number: object, *, repo: str | None = None,
                   model: ModelGraph | None = None, data_dir: Path | None = None) -> dict:
    """`model` (đường MCP / header model): lọc mọi thứ theo SourcePolicy trước khi dựng nhận xét từ bản đã lọc.

    H-03: kiểm cú pháp và đối chiếu `repo` với remote dự án (`cwd=root`), chèn `--` trước tham số PR.
    """
    n = gh.pr_number(number)
    gh.check_repo_syntax(repo)
    info = repo_info(root)
    gh.verify_repo(repo, info.get("repo"))
    base = info["default_branch"]
    view = _json(root, ["pr", "view", "--json", FIELDS, "--", str(n)])
    pr = parse_pr(view, base)
    files = parse_unified_diff(gh.run_gh(root, ["pr", "diff", "--", str(n)]))
    allows = model.source.allows if model is not None else (lambda _: True)
    if model is not None:
        # Lọc cả hai tên trước khi tính ảnh hưởng và đếm test thiếu trong chuỗi giải thích.
        files = [f for f in files if allows(f.path) and (f.old_path is None or allows(f.old_path))]
    cs = to_changeset(files)
    report = analyze(store.conn, cs)
    truncated = cs.truncated or report.truncated
    diff_paths = {f.path for f in files} | {f.old_path for f in files if f.old_path}
    deleted = {f.path for f in files if f.status == "D"}
    allows_node = model.allows_node if model is not None else (lambda _: True)
    detail: dict[str, Any] = {
        "pr": pr_json(pr, view.get("url"), view.get("state")),
        "changed_files": [{"path": f.path, "status": f.status, "old_path": f.old_path} for f in files],
        "changed_nodes": [node_json(x) for x in report.changed_nodes],
        "impacted": [{"node": node_json(i.node), "score": i.score, "hops": i.hops} for i in report.impacted],
        "tests": [node_json(x) for x in report.tests],
        "test_gaps": [node_json(x) for x in report.test_gaps if x.file not in deleted],  # symbol bị xoá không cần test
        "stale_docs": stale_docs(store, report.changed_nodes, diff_paths, allows_node),
        "unreferenced": unreferenced(store, files),
        "test_selection": select_tests(root, report, files, truncated, allows,
                                       model.source if model is not None else None),
        "rule_findings": rule_findings(store, root, files, model.source if model is not None else None),
        "cross_repo": cross_repo_impact(store, report.changed_nodes, data_dir),
        "truncated": truncated,
    }
    if model is not None:
        detail = model.filter(detail)
    detail["comment"] = comment_markdown(detail)  # dựng từ bản đã lọc
    return detail


def review_status_json(detail: dict) -> dict:
    """Dạng `review_status` của bản cloud. Mọi phát hiện cục bộ chỉ là khuyến nghị, không chặn merge."""
    findings = ([{"kind": "test_gap", "message": f"{n['label']} đổi nhưng chưa có test", "file": n["file"]}
                 for n in detail["test_gaps"]]
                + [{"kind": "stale_doc", "message": f"Mục \"{s['node']['label']}\" có thể đã cũ", "file": s["node"]["file"]}
                   for s in detail["stale_docs"]]
                + [{"kind": "unreferenced", "message": f"{u['node']['label']} có thể không còn ai gọi",
                    "file": u["node"]["file"]} for u in detail["unreferenced"]]
                + [{"kind": "rule", "message": f"Luật {r['rule_id']} vi phạm tại {r['file']}:{r['line']}",
                    "file": r["file"]} for r in detail.get("rule_findings", [])])
    return {"pr": detail["pr"]["number"], "status": detail["pr"]["status"],
            "gate": "advisory" if findings else "pass", "blocking_count": 0, "advisory_count": len(findings),
            "top_findings": findings[:10], "test_selection": detail["test_selection"]}
