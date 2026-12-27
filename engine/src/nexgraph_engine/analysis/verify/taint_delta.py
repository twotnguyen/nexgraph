"""Tính chênh lệch dòng dữ liệu taint giữa base và head theo cùng bộ luật G028 (G037 G04).

Nguyên tắc fail-closed:
- Không tự gán delta bằng 0 khi thiếu dữ liệu base hoặc head.
- Không đối chiếu khi khác phiên bản bộ luật (`rule_version`) hoặc khác phạm vi (`scope` / `files` / `entry`).
- Tôn trọng `SourcePolicy` trên mọi tệp nguồn được đọc.
"""
from __future__ import annotations

import hashlib
import re
import subprocess
from collections import Counter
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.changes.structural_delta import (
    git_ls_tree_files,
    git_show_batch_checked,
    is_safe_git_ref,
    resolve_git_sha,
)
from nexgraph_engine.analysis.policy import MAX_MODEL_SOURCE_BYTES, SourcePolicy, safe_project_path
from nexgraph_engine.analysis.taint.summary import trace_taint
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.paths import UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.storage.store.graph_store import GraphStore

G028_RULE_VERSION = "g028.v1"
_SUPPORTED_TAINT_EXTS = frozenset({".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"})
_MAX_SCAN_FILES = 200


def _norm_rel(path: str) -> str:
    cleaned = (path or "").strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if not cleaned or cleaned.startswith("/") or "\0" in cleaned or ".." in cleaned.split("/"):
        raise ValueError(f"Đường dẫn tệp không hợp lệ: {path!r}")
    return cleaned


def _norm_list(raw: list[str] | str | None) -> list[str]:
    if raw is None:
        return []
    if isinstance(raw, str):
        return [p.strip() for p in raw.split(",") if p.strip()]
    return [str(p).strip() for p in raw if str(p).strip()]


def build_rule_version(
    base_version: str = G028_RULE_VERSION,
    *,
    sources: list[str] | str | None = None,
    sinks: list[str] | str | None = None,
    sanitizers: list[str] | str | None = None,
) -> str:
    """Sinh mã phiên bản bộ luật ổn định từ `base_version` và tập nguồn/đích/làm sạch."""
    s_list = sorted(_norm_list(sources))
    k_list = sorted(_norm_list(sinks))
    z_list = sorted(_norm_list(sanitizers))
    if not (s_list or k_list or z_list):
        return base_version
    raw = "|".join([base_version, ",".join(s_list), ",".join(k_list), ",".join(z_list)])
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]
    return f"{base_version}:{digest}"


def _incomparable(
    reason: str,
    *,
    status: str = "incomparable",
    rule_version: str | None = None,
    rule_version_base: str | None = None,
    rule_version_head: str | None = None,
    scope_base: str | None = None,
    scope_head: str | None = None,
    gaps: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "comparable": False,
        "status": status,
        "incomparable_reason": reason,
        "rule_version": rule_version,
        "rule_version_base": rule_version_base,
        "rule_version_head": rule_version_head,
        "scope_base": scope_base,
        "scope_head": scope_head,
        "verdict_before": None,
        "verdict_after": None,
        "new_paths": [],
        "resolved_paths": [],
        "unchanged_count": 0,
        "removed_sanitizers": [],
        "added_sinks": [],
        "gaps": list(gaps or []),
    }


def _git_show_text(root: Path, ref: str, rel_path: str) -> str | None:
    if not is_safe_git_ref(ref) or "\0" in rel_path:
        return None
    try:
        out = run_captured(
            safe_git_cmd("show", "--no-textconv", "--end-of-options", f"{ref}:{rel_path}"),
            cwd=root,
            env=safe_git_env(),
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if out.returncode != 0:
        return None
    return out.stdout.decode("utf-8", "replace")


def _read_disk_text(
    root: Path,
    rel_path: str,
    source_policy: SourcePolicy | None,
    *,
    canonical_root: Path | None = None,
    verified_dirs: set[Path] | None = None,
) -> str | None:
    try:
        norm = _norm_rel(rel_path)
    except ValueError:
        return None
    if source_policy is not None:
        if not source_policy.allows(norm):
            return None
        try:
            target = source_policy.resolve(norm)
            if not target.is_file():
                return None
            return source_policy.read(norm, target).decode("utf-8", "replace")
        except (ApiError, OSError):
            return None
    try:
        safe_project_path(root, norm)
        _, text = read_contained_text(
            root,
            norm,
            max_bytes=MAX_MODEL_SOURCE_BYTES,
            canonical_root=canonical_root,
            verified_dirs=verified_dirs,
        )
        return text
    except (ApiError, FileNotFoundError, UnsafeProjectPathError, OSError, ValueError):
        return None


def _collect_disk_code_files(root: Path, source_policy: SourcePolicy | None) -> list[str]:
    out: list[str] = []
    if not root.is_dir():
        return out
    for ext in sorted(_SUPPORTED_TAINT_EXTS):
        for p in root.rglob(f"*{ext}"):
            if p.is_symlink() or not p.is_file():
                continue
            try:
                rel = p.relative_to(root).as_posix()
            except ValueError:
                continue
            if source_policy is not None and not source_policy.allows(rel):
                continue
            out.append(rel)
            if len(out) >= _MAX_SCAN_FILES:
                return sorted(set(out))
    return sorted(set(out))


def _filter_texts_by_policy(
    texts: dict[str, str],
    source_policy: SourcePolicy | None,
) -> dict[str, str]:
    filtered: dict[str, str] = {}
    for rel, content in texts.items():
        norm = _norm_rel(rel)
        if source_policy is not None and not source_policy.allows(norm):
            raise PermissionError(f"Nguồn bị chặn bởi chính sách truy cập: {norm}")
        filtered[norm] = content
    return filtered


def _gather_taint_candidate_files(
    store: GraphStore | None,
    root: Path,
    *,
    files: list[str] | None,
    base_sha: str,
    head_sha: str | None,
    source_policy: SourcePolicy | None,
) -> list[str]:
    if files is not None:
        selected: list[str] = []
        for f in files:
            norm = _norm_rel(f)
            if source_policy is not None and not source_policy.allows(norm):
                raise PermissionError(f"Nguồn bị chặn bởi chính sách truy cập: {norm}")
            selected.append(norm)
        return sorted(set(selected))[:_MAX_SCAN_FILES]

    def _keep(rel: str) -> bool:
        return Path(rel).suffix.lower() in _SUPPORTED_TAINT_EXTS and (
            source_policy is None or source_policy.allows(rel)
        )

    candidate_set = {p for p in (git_ls_tree_files(root, base_sha) or []) if _keep(p)}
    if head_sha is not None:
        candidate_set.update(p for p in (git_ls_tree_files(root, head_sha) or []) if _keep(p))
    else:
        candidate_set.update(_collect_disk_code_files(root, source_policy))
    if store is not None:
        candidate_set.update(rel for rel in store.file_records() if _keep(rel))
    return sorted(candidate_set)[:_MAX_SCAN_FILES]


def _load_git_pair_texts(
    store: GraphStore | None,
    root: Path,
    *,
    files: list[str] | None,
    base_ref: str | None,
    head_ref: str | None,
    source_policy: SourcePolicy | None,
) -> tuple[dict[str, str] | None, dict[str, str] | None, str | None, str]:
    if not (Path(root) / ".git").exists():
        return None, None, "Thiếu dữ liệu base (không phải kho Git và chưa truyền base_texts).", "missing_base"

    eff_base = base_ref or "HEAD"
    base_sha = resolve_git_sha(root, eff_base) if is_safe_git_ref(eff_base) else None
    if base_sha is None:
        return None, None, f"Không tìm thấy commit base ({eff_base}); không tự gán delta bằng 0.", "missing_base"

    head_sha: str | None = None
    if head_ref is not None and head_ref not in ("working_tree", "worktree", "INDEX"):
        head_sha = resolve_git_sha(root, head_ref) if is_safe_git_ref(head_ref) else None
        if head_sha is None:
            return None, None, f"Không tìm thấy commit head ({head_ref}); không tự gán delta bằng 0.", "missing_head"

    selected = _gather_taint_candidate_files(
        store, root, files=files, base_sha=base_sha, head_sha=head_sha, source_policy=source_policy,
    )
    base_raw_map, base_err = git_show_batch_checked(root, base_sha, selected)
    if base_err is not None:
        return None, None, base_err, "missing_base"
    base_texts: dict[str, str] = {
        rel: raw.decode("utf-8", "replace") for rel, raw in base_raw_map.items()
    }
    head_texts: dict[str, str] = {}
    if head_sha is not None:
        head_raw_map, head_err = git_show_batch_checked(root, head_sha, selected)
        if head_err is not None:
            return None, None, head_err, "missing_head"
        for rel, raw in head_raw_map.items():
            head_texts[rel] = raw.decode("utf-8", "replace")
    else:
        canonical_root = Path(root).resolve(strict=False)
        verified_dirs: set[Path] = set()
        for rel in selected:
            h_txt = _read_disk_text(
                root,
                rel,
                source_policy,
                canonical_root=canonical_root,
                verified_dirs=verified_dirs,
            )
            if h_txt is not None:
                head_texts[rel] = h_txt

    if not base_texts:
        return None, None, "Không đọc được tệp mã nguồn phía base; không tự gán delta bằng 0.", "missing_base"
    if not head_texts:
        return None, None, "Không đọc được tệp mã nguồn phía head; không tự gán delta bằng 0.", "missing_head"
    return base_texts, head_texts, None, "ok"


def _path_structural_key(path_item: dict[str, Any]) -> tuple[Any, ...]:
    steps = path_item.get("steps") or []
    step_sig = tuple(
        (
            str(s.get("file") or ""),
            str(s.get("kind") or ""),
            str(s.get("binding_name") or ""),
            tuple(s.get("property_path") or ()),
        )
        for s in steps
    )
    return (step_sig, str(path_item.get("branch_reason") or ""))


def _diff_taint_paths(
    base_paths: list[dict[str, Any]],
    head_paths: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    base_reaching = [p for p in base_paths if p.get("reaches_sink")]
    head_reaching = [p for p in head_paths if p.get("reaches_sink")]

    used_base: set[int] = set()
    used_head: set[int] = set()

    # Pass 1: exact path ID match
    base_by_id = {p["id"]: idx for idx, p in enumerate(base_reaching) if p.get("id")}
    for h_idx, hp in enumerate(head_reaching):
        b_idx = base_by_id.get(hp.get("id"))
        if b_idx is not None and b_idx not in used_base:
            used_base.add(b_idx)
            used_head.add(h_idx)

    # Pass 2: structural path signature match (tolerates line shifts)
    for h_idx, hp in enumerate(head_reaching):
        if h_idx in used_head:
            continue
        h_key = _path_structural_key(hp)
        for b_idx, bp in enumerate(base_reaching):
            if b_idx in used_base:
                continue
            if _path_structural_key(bp) == h_key:
                used_base.add(b_idx)
                used_head.add(h_idx)
                break

    new_paths = [hp for idx, hp in enumerate(head_reaching) if idx not in used_head]
    resolved_paths = [bp for idx, bp in enumerate(base_reaching) if idx not in used_base]
    return new_paths, resolved_paths, len(used_head)


def _count_call_occurrences(texts: dict[str, str], symbols: Iterable[str]) -> Counter[tuple[str, str]]:
    counts: Counter[tuple[str, str]] = Counter()
    names = [s.rsplit("::", 1)[-1].split(":")[0].strip() for s in symbols if s.strip()]
    if not names:
        return counts
    patterns = {n: re.compile(rf"\b{re.escape(n)}\s*\(") for n in set(names)}
    for rel, content in texts.items():
        for name, pat in patterns.items():
            hits = len(pat.findall(content))
            if hits:
                counts[(rel, name)] += hits
    return counts


def _detect_san_and_sink_changes(
    base_texts: dict[str, str] | None,
    head_texts: dict[str, str] | None,
    sanitizers: list[str] | str | None,
    sinks: list[str] | str | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    if base_texts is None or head_texts is None:
        return [], []
    san_list = _norm_list(sanitizers)
    sink_list = _norm_list(sinks)
    base_san = _count_call_occurrences(base_texts, san_list)
    head_san = _count_call_occurrences(head_texts, san_list)
    removed_sanitizers: list[dict[str, Any]] = []
    for (rel, name), b_cnt in sorted(base_san.items()):
        h_cnt = head_san.get((rel, name), 0)
        if h_cnt < b_cnt:
            removed_sanitizers.append({
                "file": rel,
                "sanitizer": name,
                "base_count": b_cnt,
                "head_count": h_cnt,
            })

    base_sinks = _count_call_occurrences(base_texts, sink_list)
    head_sinks = _count_call_occurrences(head_texts, sink_list)
    added_sinks: list[dict[str, Any]] = []
    for (rel, name), h_cnt in sorted(head_sinks.items()):
        b_cnt = base_sinks.get((rel, name), 0)
        if h_cnt > b_cnt:
            added_sinks.append({
                "file": rel,
                "sink": name,
                "base_count": b_cnt,
                "head_count": h_cnt,
            })
    return removed_sanitizers, added_sinks


def _filter_result_by_policy(
    res: dict[str, Any],
    source_policy: SourcePolicy | None,
) -> dict[str, Any]:
    if source_policy is None:
        return res
    allowed_paths = []
    for p in res.get("paths") or []:
        steps = p.get("steps") or []
        if all(not st.get("file") or source_policy.allows(str(st["file"])) for st in steps):
            allowed_paths.append(p)
    allowed_gaps = [
        g for g in res.get("gaps") or []
        if not g.get("file") or source_policy.allows(str(g["file"]))
    ]
    return {**res, "paths": allowed_paths, "gaps": allowed_gaps}


def compute_taint_delta(
    store: GraphStore | None,
    root: Path,
    *,
    sources: list[str] | str | None = None,
    sinks: list[str] | str | None = None,
    sanitizers: list[str] | str | None = None,
    scope: str = "project",
    files: list[str] | None = None,
    entry: str | None = None,
    base_ref: str | None = None,
    head_ref: str | None = None,
    base_texts: dict[str, str] | None = None,
    head_texts: dict[str, str] | None = None,
    base_result: dict[str, Any] | None = None,
    head_result: dict[str, Any] | None = None,
    rule_version: str = G028_RULE_VERSION,
    rule_version_base: str | None = None,
    rule_version_head: str | None = None,
    scope_base: str | None = None,
    scope_head: str | None = None,
    files_base: list[str] | None = None,
    files_head: list[str] | None = None,
    entry_base: str | None = None,
    entry_head: str | None = None,
    max_depth: int = 8,
    max_paths: int = 50,
    max_iterations: int = 64,
    source_policy: SourcePolicy | None = None,
) -> dict[str, Any]:
    """So sánh kết quả phân tích taint G028 giữa bản base và head theo cùng bộ luật & phạm vi."""
    eff_rv = build_rule_version(rule_version, sources=sources, sinks=sinks, sanitizers=sanitizers)
    rv_base = rule_version_base or (base_result.get("rule_version") if base_result else None) or eff_rv
    rv_head = rule_version_head or (head_result.get("rule_version") if head_result else None) or eff_rv
    sb = scope_base or (base_result.get("scope") if base_result else None) or scope
    sh = scope_head or (head_result.get("scope") if head_result else None) or scope

    if rv_base != rv_head:
        return _incomparable(
            f"Khác phiên bản bộ luật taint ({rv_base} != {rv_head}); không thể đối chiếu.",
            status="rule_version_mismatch",
            rule_version=rv_head,
            rule_version_base=rv_base,
            rule_version_head=rv_head,
            scope_base=sb,
            scope_head=sh,
        )

    norm_fb = sorted(_norm_rel(f) for f in files_base) if files_base is not None else None
    norm_fh = sorted(_norm_rel(f) for f in files_head) if files_head is not None else None
    if (
        sb != sh
        or ((norm_fb is None) != (norm_fh is None))
        or (norm_fb is not None and norm_fb != norm_fh)
        or (entry_base != entry_head)
    ):
        return _incomparable(
            f"Hai lần phân tích khác phạm vi ({sb} vs {sh}); báo chưa đối chiếu.",
            status="scope_mismatch",
            rule_version=rv_base,
            rule_version_base=rv_base,
            rule_version_head=rv_head,
            scope_base=sb,
            scope_head=sh,
        )

    if base_result is not None or head_result is not None:
        if base_result is None or head_result is None:
            missing_side = "base" if base_result is None else "head"
            return _incomparable(
                f"Thiếu kết quả taint phía {missing_side}; không tự gán delta bằng 0.",
                status=f"missing_{missing_side}",
                rule_version=rv_base,
                rule_version_base=rv_base,
                rule_version_head=rv_head,
                scope_base=sb,
                scope_head=sh,
            )
        b_res = _filter_result_by_policy(base_result, source_policy)
        h_res = _filter_result_by_policy(head_result, source_policy)
        eff_b_texts: dict[str, str] | None = None
        eff_h_texts: dict[str, str] | None = None
    else:
        src_list = _norm_list(sources)
        snk_list = _norm_list(sinks)
        if not src_list or not snk_list:
            return _incomparable(
                "Chưa cung cấp đặc tả sources/sinks cho G028 taint delta (fail-closed).",
                status="missing_spec",
                rule_version=rv_base,
                rule_version_base=rv_base,
                rule_version_head=rv_head,
                scope_base=sb,
                scope_head=sh,
            )

        if base_texts is not None and head_texts is not None:
            eff_b_texts = _filter_texts_by_policy(base_texts, source_policy)
            eff_h_texts = _filter_texts_by_policy(head_texts, source_policy)
        elif base_texts is not None or head_texts is not None:
            missing_side = "base" if base_texts is None else "head"
            return _incomparable(
                f"Thiếu mã nguồn taint phía {missing_side}; không tự gán delta bằng 0.",
                status=f"missing_{missing_side}",
                rule_version=rv_base,
                rule_version_base=rv_base,
                rule_version_head=rv_head,
                scope_base=sb,
                scope_head=sh,
            )
        else:
            eff_b_texts, eff_h_texts, err_msg, err_status = _load_git_pair_texts(
                store,
                Path(root),
                files=files,
                base_ref=base_ref,
                head_ref=head_ref,
                source_policy=source_policy,
            )
            if err_msg is not None or eff_b_texts is None or eff_h_texts is None:
                return _incomparable(
                    err_msg or "Thiếu dữ liệu taint base/head.",
                    status=err_status,
                    rule_version=rv_base,
                    rule_version_base=rv_base,
                    rule_version_head=rv_head,
                    scope_base=sb,
                    scope_head=sh,
                )

        b_files = [f for f in (files or sorted(eff_b_texts)) if _norm_rel(f) in eff_b_texts]
        h_files = [f for f in (files or sorted(eff_h_texts)) if _norm_rel(f) in eff_h_texts]
        b_res = trace_taint(
            store,
            Path(root),
            sources=src_list,
            sinks=snk_list,
            sanitizers=sanitizers,
            scope=sb,
            files=b_files,
            entry=entry,
            max_depth=max_depth,
            max_paths=max_paths,
            max_iterations=max_iterations,
            source_policy=source_policy,
            text_overrides=eff_b_texts,
        )
        h_res = trace_taint(
            store,
            Path(root),
            sources=src_list,
            sinks=snk_list,
            sanitizers=sanitizers,
            scope=sh,
            files=h_files,
            entry=entry,
            max_depth=max_depth,
            max_paths=max_paths,
            max_iterations=max_iterations,
            source_policy=source_policy,
            text_overrides=eff_h_texts,
        )

    new_paths, resolved_paths, unchanged_cnt = _diff_taint_paths(
        list(b_res.get("paths") or []),
        list(h_res.get("paths") or []),
    )
    removed_sanitizers, added_sinks = _detect_san_and_sink_changes(
        eff_b_texts,
        eff_h_texts,
        sanitizers,
        sinks,
    )
    merged_gaps = list(b_res.get("gaps") or [])
    seen_gaps = {(g.get("kind"), g.get("file"), g.get("line"), g.get("symbol")) for g in merged_gaps}
    for g in h_res.get("gaps") or []:
        gkey = (g.get("kind"), g.get("file"), g.get("line"), g.get("symbol"))
        if gkey not in seen_gaps:
            seen_gaps.add(gkey)
            merged_gaps.append(g)

    return {
        "comparable": True,
        "status": "ok",
        "incomparable_reason": None,
        "rule_version": rv_base,
        "rule_version_base": rv_base,
        "rule_version_head": rv_head,
        "scope_base": sb,
        "scope_head": sh,
        "verdict_before": b_res.get("verdict"),
        "verdict_after": h_res.get("verdict"),
        "new_paths": new_paths,
        "resolved_paths": resolved_paths,
        "unchanged_count": unchanged_cnt,
        "removed_sanitizers": removed_sanitizers,
        "added_sinks": added_sinks,
        "gaps": merged_gaps,
    }
