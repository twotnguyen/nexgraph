"""Bộ đọc và chuẩn hoá báo cáo SARIF 2.1.0 ngoại tuyến cho hợp nhất chẩn đoán (G023 F08).

Chỉ đọc tệp/payload cục bộ, kiểm soát kích thước và containment trong `root` (tuyệt đối không
truy cập mạng hay mở tệp ngoài thư mục dự án). URI ngoài phạm vi được gắn cờ `in_scope=False`
để tầng hợp nhất đánh dấu `working_tree_status='out_of_scope'` (hoặc lọc bỏ qua `SourcePolicy`).
"""
from __future__ import annotations

import json
import urllib.parse
from pathlib import Path, PurePosixPath
from typing import Any

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.paths import UnsafeProjectPathError, read_contained_text

MAX_SARIF_BYTES = 16 * 1024 * 1024
MAX_SARIF_RESULTS = 5000

_SARIF_LEVEL_MAP = {
    "error": "error",
    "warning": "warning",
    "note": "info",
    "none": "hint",
}


def normalize_sarif_uri(
    raw_uri: str | None,
    root: Path,
    *,
    uri_base: str | None = None,
) -> tuple[str, bool]:
    """Chuẩn hoá URI trong SARIF về đường dẫn POSIX tương đối trong `root`.

    Trả `(normalized_path, in_scope)`. Mọi đường dẫn thoát `root` hoặc URI từ xa trả `in_scope=False`.
    """
    if not raw_uri or not isinstance(raw_uri, str):
        return "", False
    text = raw_uri.strip()
    if not text:
        return "", False

    lower = text.lower()
    if lower.startswith(("http://", "https://", "ftp://", "ssh://")):
        return text, False

    if text.startswith("%SRCROOT%/") or text.startswith("%SRCROOT%\\"):
        text = text[len("%SRCROOT%/"):]
    elif uri_base and not text.startswith(("file://", "/")) and not (len(text) > 1 and text[1] == ":"):
        base_clean = uri_base.strip().rstrip("/\\")
        if base_clean and not base_clean.startswith("%"):
            text = f"{base_clean}/{text.lstrip('/\\')}"

    canonical_root = Path(root).resolve()
    if lower.startswith("file://"):
        parsed = urllib.parse.urlparse(text)
        path_part = urllib.parse.unquote(parsed.path or "")
        if len(path_part) >= 3 and path_part[0] == "/" and path_part[2] == ":":
            path_part = path_part[1:]
        candidate = Path(path_part)
        try:
            resolved = candidate.resolve()
            if resolved.is_relative_to(canonical_root):
                rel = resolved.relative_to(canonical_root).as_posix()
                return (rel, True) if rel and rel != "." else ("", False)
        except (OSError, RuntimeError, ValueError):
            pass
        return text, False

    posix_norm = text.replace("\\", "/")
    if posix_norm.startswith("./"):
        posix_norm = posix_norm[2:]
    if posix_norm.startswith("/") or (len(posix_norm) >= 2 and posix_norm[1] == ":" and posix_norm[0].isalpha()):
        try:
            resolved = Path(posix_norm).resolve()
            if resolved.is_relative_to(canonical_root):
                rel = resolved.relative_to(canonical_root).as_posix()
                return (rel, True) if rel and rel != "." else ("", False)
        except (OSError, RuntimeError, ValueError):
            pass
        return text, False

    parts = PurePosixPath(posix_norm).parts
    if not parts or ".." in parts:
        return text, False
    clean = "/".join(p for p in parts if p not in ("", "."))
    if not clean:
        return "", False
    return clean, True


def _extract_run_revision(run: dict[str, Any]) -> str | None:
    vcp = run.get("versionControlProvenance")
    if isinstance(vcp, list):
        for item in vcp:
            if isinstance(item, dict):
                rev = item.get("revisionId") or item.get("revision")
                if isinstance(rev, str) and rev.strip():
                    return rev.strip()
    props = run.get("properties")
    if isinstance(props, dict):
        rev = props.get("revision") or props.get("commitSha") or props.get("commit_sha")
        if isinstance(rev, str) and rev.strip():
            return rev.strip()
    return None


def _driver_rule_map(run: dict[str, Any]) -> tuple[str | None, dict[str, dict[str, Any]], list[dict[str, Any]]]:
    tool = run.get("tool")
    if not isinstance(tool, dict):
        return None, {}, []
    driver = tool.get("driver")
    if not isinstance(driver, dict):
        return None, {}, []
    tool_name = str(driver.get("name") or "").strip() or None
    rules_list = driver.get("rules")
    if not isinstance(rules_list, list):
        return tool_name, {}, []
    by_id: dict[str, dict[str, Any]] = {}
    ordered: list[dict[str, Any]] = []
    for r in rules_list:
        if isinstance(r, dict):
            ordered.append(r)
            rid = r.get("id")
            if isinstance(rid, str) and rid.strip():
                by_id[rid.strip()] = r
    return tool_name, by_id, ordered


def _sarif_severity(result: dict[str, Any], rule_meta: dict[str, Any] | None) -> str:
    level = result.get("level")
    if not level and rule_meta is not None:
        default_cfg = rule_meta.get("defaultConfiguration")
        if isinstance(default_cfg, dict):
            level = default_cfg.get("level")
    return _SARIF_LEVEL_MAP.get(str(level or "warning").strip().lower(), "warning")


def _sarif_region(phys_loc: dict[str, Any]) -> tuple[int, int, int, int]:
    region = phys_loc.get("region")
    if not isinstance(region, dict):
        return 1, 1, 1, 1
    s_line = max(1, int(region.get("startLine") or 1))
    s_col = max(1, int(region.get("startColumn") or 1))
    e_line = max(s_line, int(region.get("endLine") or s_line))
    e_col = max(1, int(region.get("endColumn") or s_col))
    if e_line == s_line and e_col < s_col:
        e_col = s_col
    return s_line, s_col, e_line, e_col


def _extract_result_rule(
    res: dict[str, Any],
    rule_by_id: dict[str, dict[str, Any]],
    rules_ordered: list[dict[str, Any]],
) -> tuple[str | None, dict[str, Any] | None]:
    rule_id = res.get("ruleId")
    if isinstance(rule_id, str) and rule_id.strip():
        clean = rule_id.strip()
        return clean, rule_by_id.get(clean)
    r_idx = res.get("ruleIndex")
    if isinstance(r_idx, int) and 0 <= r_idx < len(rules_ordered):
        rule_meta = rules_ordered[r_idx]
        rid_val = rule_meta.get("id")
        return (str(rid_val).strip() if rid_val else None), rule_meta
    return None, None


def _extract_result_message(
    res: dict[str, Any],
    rule_meta: dict[str, Any] | None,
    rule_id: str | None,
) -> str:
    msg_obj = res.get("message")
    message = ""
    if isinstance(msg_obj, dict):
        message = str(msg_obj.get("text") or msg_obj.get("markdown") or "").strip()
    elif isinstance(msg_obj, str):
        message = msg_obj.strip()
    if not message and rule_meta is not None:
        short_desc = rule_meta.get("shortDescription")
        if isinstance(short_desc, dict):
            message = str(short_desc.get("text") or "").strip()
    return message or (rule_id or "SARIF finding")


def _parse_sarif_result(
    res: dict[str, Any],
    root_path: Path,
    *,
    tool_name: str | None,
    rule_by_id: dict[str, dict[str, Any]],
    rules_ordered: list[dict[str, Any]],
    orig_bases: dict[str, Any],
    run_rev: str | None,
) -> dict[str, Any]:
    rule_id, rule_meta = _extract_result_rule(res, rule_by_id, rules_ordered)
    message = _extract_result_message(res, rule_meta, rule_id)
    severity = _sarif_severity(res, rule_meta)
    locs = res.get("locations")
    if not isinstance(locs, list) or not locs:
        return {
            "origin": "sarif",
            "file": "",
            "in_scope": False,
            "raw_uri": None,
            "start_line": 1,
            "start_col": 1,
            "end_line": 1,
            "end_col": 1,
            "severity": severity,
            "rule_id": rule_id,
            "code": tool_name,
            "message": message,
            "revision": run_rev,
        }
    first_loc = locs[0] if isinstance(locs[0], dict) else {}
    phys = first_loc.get("physicalLocation")
    phys_dict = phys if isinstance(phys, dict) else {}
    art = phys_dict.get("artifactLocation")
    art_dict = art if isinstance(art, dict) else {}
    raw_uri = art_dict.get("uri")
    base_id = art_dict.get("uriBaseId")
    uri_base_val: str | None = None
    if isinstance(base_id, str):
        base_entry = orig_bases.get(base_id)
        if isinstance(base_entry, dict):
            uri_base_val = base_entry.get("uri")
    norm_path, in_scope = normalize_sarif_uri(raw_uri, root_path, uri_base=uri_base_val)
    s_line, s_col, e_line, e_col = _sarif_region(phys_dict)
    return {
        "origin": "sarif",
        "file": norm_path,
        "in_scope": in_scope,
        "raw_uri": raw_uri if isinstance(raw_uri, str) else None,
        "start_line": s_line,
        "start_col": s_col,
        "end_line": e_line,
        "end_col": e_col,
        "severity": severity,
        "rule_id": rule_id,
        "code": tool_name,
        "message": message,
        "revision": run_rev,
    }


def parse_sarif_report(
    payload: str | dict[str, Any],
    root: Path,
    *,
    default_revision: str | None = None,
) -> list[dict[str, Any]]:
    """Phân tích báo cáo SARIF 2.1.0 thành danh sách bản ghi chẩn đoán đã chuẩn hoá."""
    if isinstance(payload, str):
        if len(payload.encode("utf-8", errors="replace")) > MAX_SARIF_BYTES:
            raise ValueError(f"Báo cáo SARIF vượt giới hạn {MAX_SARIF_BYTES} byte")
        data = json.loads(payload)
    elif isinstance(payload, dict):
        data = payload
    else:
        raise ValueError("Dữ liệu SARIF phải là JSON string hoặc object")

    if not isinstance(data, dict):
        raise ValueError("SARIF gốc phải là JSON object")
    runs = data.get("runs")
    if not isinstance(runs, list):
        raise ValueError("SARIF thiếu mảng `runs`")

    root_path = Path(root)
    out: list[dict[str, Any]] = []
    for run in runs:
        if not isinstance(run, dict):
            continue
        tool_name, rule_by_id, rules_ordered = _driver_rule_map(run)
        run_rev = _extract_run_revision(run) or default_revision
        raw_bases = run.get("originalUriBaseIds")
        orig_bases = raw_bases if isinstance(raw_bases, dict) else {}
        results = run.get("results")
        if not isinstance(results, list):
            continue
        for res in results:
            if len(out) >= MAX_SARIF_RESULTS:
                return out
            if isinstance(res, dict):
                out.append(_parse_sarif_result(
                    res, root_path,
                    tool_name=tool_name, rule_by_id=rule_by_id, rules_ordered=rules_ordered,
                    orig_bases=orig_bases, run_rev=run_rev,
                ))
    return out


def load_sarif_file(
    root: Path,
    rel_path: str,
    *,
    source: SourcePolicy | None = None,
    default_revision: str | None = None,
) -> list[dict[str, Any]]:
    """Đọc tệp SARIF nằm chặt trong `root` (chống traversal/symlink, tôn trọng `SourcePolicy`)."""
    root_path = Path(root)
    if source is not None:
        resolved = source.resolve(rel_path)
        raw_text = source.read(rel_path, resolved).decode("utf-8", errors="replace")
    else:
        try:
            _, raw_text = read_contained_text(root_path, rel_path, max_bytes=MAX_SARIF_BYTES)
        except (FileNotFoundError, UnsafeProjectPathError) as exc:
            raise ValueError(f"Không đọc được tệp SARIF {rel_path!r}: {exc}") from exc
    return parse_sarif_report(raw_text, root_path, default_revision=default_revision)
