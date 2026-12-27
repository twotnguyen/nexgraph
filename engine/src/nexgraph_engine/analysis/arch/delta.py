"""Deterministic Architecture Delta comparison between two snapshots or Git refs (W2.5 / M4 G036 G07).

Clean-room design inspired by Archify (Apache-2.0 / MIT): compares `ArchView`
blocks and directed links to surface added/removed/changed components, newly
reversed dependency directions (`new_reverse_links`), newly created
block-level cycles (`new_cycle_links`), unique-only rename candidates (`renames`),
symbol changes, and capability changes. Falls back to fast read-only
`git show <sha>:<file>` import scanning when no saved snapshot exists, and
fails closed on missing `git`, non-Git repos, invalid refs, or shallow clones.
"""
from __future__ import annotations

import ast
import hashlib
import json
import posixpath
import re
import sqlite3
import subprocess
from collections import Counter, defaultdict
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import networkx as nx

from nexgraph_engine.analysis.arch.builder import CAPABILITY_RULES, ArchView, Block, Link, build_view
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, GENERATED_SUFFIXES, SKIP_DIRS, language_of
from nexgraph_engine.storage.store.graph_store import GraphStore

_GIT_TIMEOUT = 10
_MAX_FALLBACK_FILES = 400
_MAX_SYMBOL_DIFF_FILES = 120
_MAX_BATCH_BLOB_BYTES = 2 * 1024 * 1024
_SAFE_GIT_REF_RE = re.compile(r"^[A-Za-z0-9._/^~@{}][A-Za-z0-9._/^~@{}-]{0,127}$")
_SAFE_SCOPE_PREFIX_RE = re.compile(r"^[A-Za-z0-9._/-]{1,256}$")
_HEX_SHA_RE = re.compile(r"^[0-9a-fA-F]{40,64}$")
_PY_IMPORT_RE = re.compile(r"(?m)^\s*(?:from\s+(\.{0,3}[\w.]*)\s+import|import\s+([\w.,\s]+))")
_JS_IMPORT_RE = re.compile(
    r"""(?:import|export)\s+[\s\S]*?\bfrom\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)"""
)
_DART_IMPORT_RE = re.compile(r"""(?m)^\s*import\s+['"]([^'"]+)['"]""")
_GO_SINGLE_IMPORT_RE = re.compile(r"""(?m)^\s*import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"\s*$""")
_GO_BLOCK_IMPORT_RE = re.compile(r"""import\s*\(([\s\S]*?)\)""")
_RUST_USE_RE = re.compile(r"(?m)^\s*(?:pub\s+)?use\s+(crate|super|self)::([A-Za-z0-9_:]+)")
_RUST_MOD_RE = re.compile(r"(?m)^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;")
_JVM_IMPORT_RE = re.compile(r"(?m)^\s*import\s+(?:static\s+)?([A-Za-z0-9_.]+)")
_CS_USING_RE = re.compile(r"(?m)^\s*using\s+(?:static\s+)?(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?([A-Za-z0-9_.]+)\s*;")
_GENERIC_SYM_RE = re.compile(
    r"(?m)^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum|def|func|fn)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(\([^)]*\))?"
)
_VALID_SCOPE_MODES = frozenset({"folder", "blocks", "cluster", "community", "files", "file", "capability"})


@dataclass(frozen=True)
class ArchDelta:
    base_commit: str | None
    head_commit: str | None
    base_source: str
    head_source: str
    added_blocks: list[dict[str, Any]] = field(default_factory=list)
    removed_blocks: list[dict[str, Any]] = field(default_factory=list)
    changed_blocks: list[dict[str, Any]] = field(default_factory=list)
    added_links: list[dict[str, Any]] = field(default_factory=list)
    removed_links: list[dict[str, Any]] = field(default_factory=list)
    changed_links: list[dict[str, Any]] = field(default_factory=list)
    new_reverse_links: list[dict[str, Any]] = field(default_factory=list)
    new_cycle_links: list[dict[str, Any]] = field(default_factory=list)
    status: str = "ok"
    comparable: bool = True
    partial_reason: str | None = None
    scope: str | None = None
    renames: list[dict[str, Any]] = field(default_factory=list)
    symbol_changes: list[dict[str, Any]] = field(default_factory=list)
    capability_changes: list[dict[str, Any]] = field(default_factory=list)

    @property
    def new_cycle_link(self) -> bool:
        return len(self.new_cycle_links) > 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "base_commit": self.base_commit,
            "head_commit": self.head_commit,
            "base_sha": self.base_commit,
            "head_sha": self.head_commit,
            "status": self.status,
            "comparable": self.comparable,
            "partial_reason": self.partial_reason,
            "scope": self.scope,
            "base_source": self.base_source,
            "head_source": self.head_source,
            "renames": list(self.renames),
            "added_blocks": list(self.added_blocks),
            "removed_blocks": list(self.removed_blocks),
            "changed_blocks": list(self.changed_blocks),
            "added_links": list(self.added_links),
            "removed_links": list(self.removed_links),
            "changed_links": list(self.changed_links),
            "new_reverse_links": list(self.new_reverse_links),
            "new_cycle_link": self.new_cycle_link,
            "new_cycle_links": list(self.new_cycle_links),
            "symbol_changes": list(self.symbol_changes),
            "capability_changes": list(self.capability_changes),
            "summary": {
                "added_blocks": len(self.added_blocks),
                "removed_blocks": len(self.removed_blocks),
                "changed_blocks": len(self.changed_blocks),
                "added_links": len(self.added_links),
                "removed_links": len(self.removed_links),
                "changed_links": len(self.changed_links),
                "new_reverse_links": len(self.new_reverse_links),
                "new_cycle_links": len(self.new_cycle_links),
            },
        }


def _block_dict(b: Block) -> dict[str, Any]:
    return {
        "id": b.id,
        "label": b.label,
        "kind": b.kind,
        "size": b.size,
        "symbols": b.symbols,
        "drillable": b.drillable,
    }


def _link_dict(link: Link, *, is_reverse: bool = False, creates_cycle: bool = False) -> dict[str, Any]:
    return {
        "from": link.source,
        "to": link.target,
        "count": link.count,
        "types": dict(link.types),
        "is_reverse": is_reverse,
        "creates_cycle": creates_cycle,
    }


def _scc_pairs(links: list[Link]) -> set[tuple[str, str]]:
    """All directed (u, v) edges that belong to a strongly connected component of size >= 2."""
    g = nx.DiGraph()
    for link in links:
        g.add_edge(link.source, link.target)
    in_cycle: set[tuple[str, str]] = set()
    for comp in nx.strongly_connected_components(g):
        if len(comp) < 2:
            continue
        for u in comp:
            for v in g.successors(u):
                if v in comp:
                    in_cycle.add((u, v))
    return in_cycle


def _compute_capability_changes(base_view: ArchView, head_view: ArchView) -> list[dict[str, Any]]:
    def _caps_for(view: ArchView) -> dict[str, tuple[str, set[str], int]]:
        caps: dict[str, tuple[str, set[str], int]] = {}
        for rule_id, label_vi, _label_en, pattern in CAPABILITY_RULES:
            matched_ids = {b.id for b in view.blocks if pattern.search(f"{b.id} {b.label}")}
            if not matched_ids:
                continue
            link_weight = sum(
                l.count for l in view.links if l.source in matched_ids or l.target in matched_ids
            )
            caps[rule_id] = (label_vi, matched_ids, link_weight)
        return caps

    base_caps = _caps_for(base_view)
    head_caps = _caps_for(head_view)
    changes: list[dict[str, Any]] = []
    for cap_id in sorted(set(base_caps) | set(head_caps)):
        if cap_id not in base_caps:
            label, ids, _ = head_caps[cap_id]
            changes.append({
                "capability": cap_id,
                "label": label,
                "status": "added",
                "detail": f"+{len(ids)} khối",
            })
        elif cap_id not in head_caps:
            label, ids, _ = base_caps[cap_id]
            changes.append({
                "capability": cap_id,
                "label": label,
                "status": "removed",
                "detail": f"-{len(ids)} khối",
            })
        else:
            label, b_ids, b_w = base_caps[cap_id]
            _, h_ids, h_w = head_caps[cap_id]
            if b_ids != h_ids or b_w != h_w:
                changes.append({
                    "capability": cap_id,
                    "label": label,
                    "status": "changed",
                    "detail": f"khối {len(b_ids)}→{len(h_ids)}, liên kết {b_w}→{h_w}",
                })
    return changes


def arch_view_to_json(view: ArchView, commit_sha: str | None = None) -> str:
    payload = {
        "commit_sha": commit_sha or getattr(view, "commit_sha", None),
        "parent": list(view.parent) if view.parent else None,
        "blocks": [_block_dict(b) for b in view.blocks],
        "links": [{"from": l.source, "to": l.target, "count": l.count, "types": dict(l.types)} for l in view.links],
    }
    return json.dumps(payload, ensure_ascii=False)


def arch_view_from_json(raw: str, *, fallback_commit: str | None = None) -> ArchView:
    data = json.loads(raw)
    raw_parent = data.get("parent")
    parent = (str(raw_parent[0]), str(raw_parent[1])) if isinstance(raw_parent, list) and len(raw_parent) == 2 else None
    blocks = [
        Block(
            id=str(b["id"]),
            label=str(b["label"]),
            kind=str(b.get("kind", "directory")),
            size=int(b.get("size", 0)),
            symbols=int(b.get("symbols", 0)),
            drillable=bool(b.get("drillable", False)),
        )
        for b in data.get("blocks", [])
    ]
    links = [
        Link(
            source=str(l["from"]),
            target=str(l["to"]),
            count=int(l.get("count", 1)),
            types={str(k): int(v) for k, v in (l.get("types") or {}).items()},
        )
        for l in data.get("links", [])
    ]
    view = ArchView(parent=parent, blocks=blocks, links=links)
    commit_sha = data.get("commit_sha") or fallback_commit
    if commit_sha and hasattr(view, "commit_sha"):
        with suppress(AttributeError):
            object.__setattr__(view, "commit_sha", str(commit_sha))
    return view


def compute_arch_delta(
    base_view: ArchView,
    head_view: ArchView,
    *,
    base_commit: str | None = None,
    head_commit: str | None = None,
    base_source: str = "snapshot",
    head_source: str = "current",
    status: str = "ok",
    comparable: bool = True,
    partial_reason: str | None = None,
    scope: str | None = None,
    renames: list[dict[str, Any]] | None = None,
    symbol_changes: list[dict[str, Any]] | None = None,
    capability_changes: list[dict[str, Any]] | None = None,
) -> ArchDelta:
    """Pure deterministic delta between two `ArchView` snapshots."""
    b_commit = base_commit or getattr(base_view, "commit_sha", None)
    h_commit = head_commit or getattr(head_view, "commit_sha", None)

    base_blocks = {b.id: b for b in base_view.blocks}
    head_blocks = {b.id: b for b in head_view.blocks}

    added_blocks = [_block_dict(head_blocks[bid]) for bid in sorted(set(head_blocks) - set(base_blocks))]
    removed_blocks = [_block_dict(base_blocks[bid]) for bid in sorted(set(base_blocks) - set(head_blocks))]
    changed_blocks: list[dict[str, Any]] = []
    for bid in sorted(set(base_blocks) & set(head_blocks)):
        bb, hb = base_blocks[bid], head_blocks[bid]
        if bb.size != hb.size or bb.symbols != hb.symbols:
            changed_blocks.append({
                "id": bid,
                "label": hb.label,
                "kind": hb.kind,
                "old_size": bb.size,
                "new_size": hb.size,
                "old_symbols": bb.symbols,
                "new_symbols": hb.symbols,
            })

    base_links = {(l.source, l.target): l for l in base_view.links}
    head_links = {(l.source, l.target): l for l in head_view.links}

    base_cycle_edges = _scc_pairs(base_view.links)
    head_cycle_edges = _scc_pairs(head_view.links)

    added_links: list[dict[str, Any]] = []
    new_reverse_links: list[dict[str, Any]] = []
    new_cycle_links: list[dict[str, Any]] = []

    for pair in sorted(set(head_links) - set(base_links)):
        link = head_links[pair]
        src, dst = pair
        is_reverse = (dst, src) in base_links
        creates_cycle = pair in head_cycle_edges and pair not in base_cycle_edges
        item = _link_dict(link, is_reverse=is_reverse, creates_cycle=creates_cycle)
        added_links.append(item)
        if is_reverse:
            new_reverse_links.append(item)
        if creates_cycle:
            new_cycle_links.append(item)

    removed_links = [_link_dict(base_links[pair]) for pair in sorted(set(base_links) - set(head_links))]
    changed_links: list[dict[str, Any]] = []
    for pair in sorted(set(base_links) & set(head_links)):
        bl, hl = base_links[pair], head_links[pair]
        if bl.count != hl.count:
            changed_links.append({
                "from": hl.source,
                "to": hl.target,
                "old_count": bl.count,
                "new_count": hl.count,
                "delta": hl.count - bl.count,
                "types": dict(hl.types),
            })

    cap_changes = (
        list(capability_changes)
        if capability_changes is not None
        else _compute_capability_changes(base_view, head_view)
    )

    return ArchDelta(
        base_commit=b_commit,
        head_commit=h_commit,
        base_source=base_source,
        head_source=head_source,
        added_blocks=added_blocks,
        removed_blocks=removed_blocks,
        changed_blocks=changed_blocks,
        added_links=added_links,
        removed_links=removed_links,
        changed_links=changed_links,
        new_reverse_links=new_reverse_links,
        new_cycle_links=new_cycle_links,
        status=status,
        comparable=comparable,
        partial_reason=partial_reason,
        scope=scope,
        renames=list(renames or []),
        symbol_changes=list(symbol_changes or []),
        capability_changes=cap_changes,
    )


def _is_safe_git_ref(ref: str | None) -> bool:
    if not isinstance(ref, str) or not ref:
        return False
    if "\0" in ref or "\n" in ref or "\r" in ref:
        return False
    if ref.startswith("-") or ".." in ref or ":" in ref:
        return False
    return bool(_SAFE_GIT_REF_RE.fullmatch(ref))


def _parse_scope(scope: str | None) -> tuple[str, str | None, str | None]:
    """Return `(scope_mode, scope_prefix, normalized_scope_label)` or raise `ValueError`."""
    if scope is None:
        return "folder", None, None
    if not isinstance(scope, str) or "\0" in scope or "\n" in scope or "\r" in scope:
        raise ValueError("Phạm vi scope không hợp lệ")
    cleaned = scope.strip().replace("\\", "/")
    if not cleaned:
        return "folder", None, None
    if cleaned.startswith("-"):
        raise ValueError("Phạm vi scope không hợp lệ")
    low = cleaned.lower()
    if low in _VALID_SCOPE_MODES:
        if low in ("folder", "blocks"):
            return "folder", None, low
        if low in ("cluster", "community"):
            return "cluster", None, low
        if low in ("files", "file"):
            return "files", None, low
        return "capability", None, "capability"
    rel = cleaned.strip("/")
    if not rel or ".." in rel.split("/") or not _SAFE_SCOPE_PREFIX_RE.fullmatch(rel):
        raise ValueError("Phạm vi scope không hợp lệ")
    return "prefix", rel, rel


def _git_probe(root: Path) -> tuple[str, bool]:
    """Return `(git_status, is_shallow)` where `git_status` in `{'ok', 'no_git', 'not_repo'}`."""
    try:
        proc = run_captured(
            safe_git_cmd(
                "rev-parse",
                "--is-inside-work-tree",
                "--is-shallow-repository",
                config=("core.quotepath=off",),
            ),
            cwd=root,
            env=safe_git_env(),
            timeout=_GIT_TIMEOUT,
        )
    except FileNotFoundError:
        return "no_git", False
    except (OSError, subprocess.SubprocessError):
        return "not_repo", False
    lines = [line.strip().lower() for line in proc.stdout.decode("utf-8", "replace").splitlines() if line.strip()]
    if proc.returncode != 0 or not lines or lines[0] != "true":
        return "not_repo", False
    is_shallow = len(lines) >= 2 and lines[1] == "true"
    return "ok", is_shallow


def _git_output(root: Path, *args: str) -> str | None:
    try:
        proc = run_captured(
            safe_git_cmd(*args, config=("core.quotepath=off",)),
            cwd=root,
            env=safe_git_env(),
            timeout=_GIT_TIMEOUT,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout.decode("utf-8", "replace")


def _parse_cat_file_batch(raw: bytes, specs: list[str]) -> dict[str, str]:
    """Parse binary-safe `git cat-file --batch` stdout into `{spec: utf8_text}`."""
    out: dict[str, str] = {}
    pos = 0
    total = len(raw)
    for spec in specs:
        if pos >= total:
            break
        nl = raw.find(b"\n", pos)
        if nl < 0:
            break
        header = raw[pos:nl].rstrip(b"\r").decode("utf-8", "replace")
        pos = nl + 1
        parts = header.split(" ")
        if len(parts) < 3 or not parts[-1].isdigit():
            continue
        obj_type = parts[-2]
        size = int(parts[-1])
        end = pos + size
        if end > total:
            break
        if obj_type == "blob" and size <= _MAX_BATCH_BLOB_BYTES:
            out[spec] = raw[pos:end].decode("utf-8", "replace")
        pos = end + (1 if end < total and raw[end : end + 1] == b"\n" else 0)
    return out


def _git_read_blobs_batch(root: Path, specs: list[str]) -> dict[str, str]:
    """Read many Git blobs in ONE `git cat-file --batch` subprocess (avoids N spawns on Windows)."""
    unique_specs = list(dict.fromkeys(s for s in specs if s and "\n" not in s and "\r" not in s and "\0" not in s))
    if not unique_specs:
        return {}
    stdin_bytes = ("\n".join(unique_specs) + "\n").encode("utf-8")
    try:
        proc = run_captured(
            safe_git_cmd("cat-file", "--batch", config=("core.quotepath=off",)),
            cwd=root,
            env=safe_git_env(),
            timeout=max(_GIT_TIMEOUT, 20),
            input_bytes=stdin_bytes,
        )
    except (OSError, subprocess.SubprocessError):
        return {}
    if proc.returncode != 0:
        return {}
    return _parse_cat_file_batch(proc.stdout, unique_specs)


def _parse_ls_tree_long_z(raw: str) -> list[tuple[str, str, int]]:
    """Parse `git ls-tree -r -l -z` output into `(path, oid, size)` tuples for blobs."""
    out: list[tuple[str, str, int]] = []
    for entry in raw.split("\0"):
        if not entry:
            continue
        meta, sep, path = entry.partition("\t")
        if not sep or not path:
            continue
        parts = meta.split()
        if len(parts) < 4 or parts[1] != "blob":
            continue
        oid = parts[2]
        size = int(parts[3]) if parts[3].isdigit() else 0
        out.append((path, oid, size))
    return out


def resolve_git_commit(root: Path, ref: str = "HEAD") -> str | None:
    if not _is_safe_git_ref(ref):
        return None
    out = _git_output(root, "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}")
    sha = out.strip() if out else ""
    return sha if len(sha) >= 40 and _HEX_SHA_RE.fullmatch(sha) else None


def _is_code_file(path: str) -> bool:
    if not path or "://" in path or path.endswith(GENERATED_SUFFIXES):
        return False
    parts = path.split("/")
    if set(parts[:-1]) & SKIP_DIRS:
        return False
    lang = language_of(path)
    return lang is not None and lang not in CONFIG_LANGUAGES


def _matches_scope_prefix(path: str, prefix: str | None) -> bool:
    if not prefix:
        return True
    return path == prefix or path.startswith(prefix + "/")


def _block_key_for_path(path: str, prefix: str) -> tuple[str, str, str]:
    rest = path[len(prefix) + 1 :] if prefix else path
    seg, sep, _ = rest.partition("/")
    if sep:
        bid = f"dir:{prefix}/{seg}" if prefix else f"dir:{seg}"
        return bid, seg, "directory"
    return f"file:{path}", posixpath.basename(path), "file"


def _resolve_js_spec(cur_dir: str, spec: str, all_files_set: set[str]) -> str | None:
    if not spec.startswith("."):
        return None
    resolved = posixpath.normpath(posixpath.join(cur_dir, spec))
    candidates = [resolved]
    # ESM TypeScript imports often specify `.js`/`.jsx`/`.mjs` pointing to `.ts`/`.tsx`/`.mts`
    for src_ext, alt_exts in ((".js", (".ts", ".tsx")), (".jsx", (".tsx",)), (".mjs", (".mts",)), (".cjs", (".cts",))):
        if resolved.endswith(src_ext):
            base = resolved[: -len(src_ext)]
            candidates.extend(base + alt for alt in alt_exts)
    for base in candidates:
        for ext in (
            "",
            ".ts",
            ".tsx",
            ".mts",
            ".cts",
            ".js",
            ".jsx",
            ".mjs",
            ".cjs",
            ".svelte",
            ".vue",
            "/index.ts",
            "/index.tsx",
            "/index.js",
            "/index.jsx",
        ):
            if base + ext in all_files_set:
                return base + ext
    return None


def _extract_py_imports(
    cur_dir: str,
    content: str,
    all_files_set: set[str],
    stem_index: dict[str, str],
) -> list[str]:
    targets: list[str] = []
    for m in _PY_IMPORT_RE.finditer(content):
        if m.group(1):
            mods = [m.group(1).strip()]
        else:
            raw_imp = (m.group(2) or "").split("#", 1)[0]
            mods = [part.strip().split()[0] for part in raw_imp.split(",") if part.strip()]
        for mod in mods:
            if not mod:
                continue
            if mod.startswith("."):
                dots = len(mod) - len(mod.lstrip("."))
                rel_mod = mod.lstrip(".")
                base_dir = cur_dir
                for _ in range(max(0, dots - 1)):
                    base_dir = posixpath.dirname(base_dir)
                cand_rel = posixpath.normpath(posixpath.join(base_dir, rel_mod.replace(".", "/"))) if rel_mod else base_dir
                for ext in (".py", "/__init__.py"):
                    if cand_rel + ext in all_files_set:
                        targets.append(cand_rel + ext)
                        break
                continue
            cand = mod.replace(".", "/")
            if cand in stem_index:
                targets.append(stem_index[cand])
            else:
                tail = cand.rsplit("/", 1)[-1]
                if tail in stem_index:
                    targets.append(stem_index[tail])
    return targets


def _extract_rust_imports(path: str, cur_dir: str, content: str, all_files_set: set[str]) -> list[str]:
    targets: list[str] = []
    src_root = cur_dir
    if "/src/" in f"/{path}":
        idx = f"/{path}".rfind("/src/")
        src_root = f"/{path}"[1 : idx + len("/src")]
    elif path.startswith("src/"):
        src_root = "src"
    for m in _RUST_MOD_RE.finditer(content):
        mod_name = m.group(1)
        for cand in (
            posixpath.normpath(posixpath.join(cur_dir, f"{mod_name}.rs")),
            posixpath.normpath(posixpath.join(cur_dir, mod_name, "mod.rs")),
        ):
            if cand in all_files_set:
                targets.append(cand)
                break
    for m in _RUST_USE_RE.finditer(content):
        scope_kw, rest_path = m.group(1), m.group(2)
        base_dir = src_root if scope_kw == "crate" else (posixpath.dirname(cur_dir) if scope_kw == "super" else cur_dir)
        segs = [s for s in rest_path.split("::") if s]
        for end in range(len(segs), 0, -1):
            rel_p = "/".join(segs[:end])
            hit_rs = next(
                (
                    cand
                    for cand in (
                        posixpath.normpath(posixpath.join(base_dir, f"{rel_p}.rs")),
                        posixpath.normpath(posixpath.join(base_dir, rel_p, "mod.rs")),
                    )
                    if cand in all_files_set
                ),
                None,
            )
            if hit_rs:
                targets.append(hit_rs)
                break
    return targets


def _extract_dir_suffix_imports(raw_paths: list[str], dir_index: dict[str, list[str]], *, sep: str) -> list[str]:
    targets: list[str] = []
    for raw in raw_paths:
        parts = [p for p in raw.strip(sep).split(sep) if p]
        for start in range(len(parts)):
            suffix = "/".join(parts[start:])
            hit = dir_index.get(suffix) or dir_index.get(suffix.lower())
            if hit:
                targets.append(hit[0])
                break
    return targets


def _extract_import_targets(
    path: str,
    content: str,
    all_files_set: set[str],
    stem_index: dict[str, str],
    dir_index: dict[str, list[str]] | None = None,
) -> list[str]:
    cur_dir = posixpath.dirname(path)
    if path.endswith(".py"):
        return _extract_py_imports(cur_dir, content, all_files_set, stem_index)
    if path.endswith((".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".svelte", ".vue")):
        targets: list[str] = []
        for m in _JS_IMPORT_RE.finditer(content):
            spec = (m.group(1) or m.group(2) or m.group(3) or "").strip()
            hit = _resolve_js_spec(cur_dir, spec, all_files_set)
            if hit:
                targets.append(hit)
        return targets
    if path.endswith(".dart"):
        return [
            resolved
            for m in _DART_IMPORT_RE.finditer(content)
            if not m.group(1).strip().startswith(("dart:", "package:"))
            and (resolved := posixpath.normpath(posixpath.join(cur_dir, m.group(1).strip()))) in all_files_set
        ]
    if path.endswith(".go") and dir_index:
        go_paths: list[str] = list(_GO_SINGLE_IMPORT_RE.findall(content))
        for blk in _GO_BLOCK_IMPORT_RE.findall(content):
            go_paths.extend(re.findall(r'"([^"]+)"', blk))
        return _extract_dir_suffix_imports(go_paths, dir_index, sep="/")
    if path.endswith(".rs"):
        return _extract_rust_imports(path, cur_dir, content, all_files_set)
    if path.endswith((".java", ".kt", ".kts")):
        jvm_targets: list[str] = []
        for m in _JVM_IMPORT_RE.finditer(content):
            parts = [p for p in m.group(1).strip().split(".") if p]
            if len(parts) < 2:
                continue
            cls_path = "/".join(parts)
            if cls_path in stem_index:
                jvm_targets.append(stem_index[cls_path])
            elif parts[-1] in stem_index:
                jvm_targets.append(stem_index[parts[-1]])
        return jvm_targets
    if path.endswith(".cs") and dir_index:
        return _extract_dir_suffix_imports([m.group(1).strip() for m in _CS_USING_RE.finditer(content)], dir_index, sep=".")
    return []


def _community_map_from_store(store: GraphStore | None) -> tuple[dict[str, str], dict[str, str]]:
    if store is None:
        return {}, {}
    file_to_comm: dict[str, str] = {}
    comm_labels: dict[str, str] = {}
    try:
        names = {int(r[0]): str(r[1]) for r in store.conn.execute("SELECT ma_khoi, ten FROM khoi_kien_truc")}
        for rel, cid in store.conn.execute(
            "SELECT t.duong_dan_tuong_doi, n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut = 'file' AND n.ma_khoi IS NOT NULL"
        ):
            cid_i = int(cid)
            bid = f"com:{cid_i}"
            file_to_comm[str(rel)] = bid
            comm_labels[bid] = names.get(cid_i, f"Cluster {cid_i}")
    except sqlite3.OperationalError:
        return {}, {}
    return file_to_comm, comm_labels


def _assign_git_blocks(
    files: list[str],
    *,
    scope_mode: str,
    scope_prefix: str | None,
    store: GraphStore | None,
) -> tuple[dict[str, list[str]], dict[str, tuple[str, str]], dict[str, str]]:
    block_files: dict[str, list[str]] = defaultdict(list)
    block_meta: dict[str, tuple[str, str]] = {}
    file_to_block: dict[str, str] = {}

    if scope_mode == "files":
        for f in files:
            bid = f"file:{f}"
            block_files[bid].append(f)
            block_meta[bid] = (posixpath.basename(f), "file")
            file_to_block[f] = bid
        return block_files, block_meta, file_to_block

    if scope_mode == "capability":
        for f in files:
            matched_cap: tuple[str, str] | None = None
            for rule_id, label_vi, _en, pattern in CAPABILITY_RULES:
                if pattern.search(f):
                    matched_cap = (rule_id, label_vi)
                    break
            bid, label = matched_cap or ("cap:other", "Khác")
            block_files[bid].append(f)
            block_meta[bid] = (label, "capability")
            file_to_block[f] = bid
        return block_files, block_meta, file_to_block

    if scope_mode == "cluster":
        file_to_comm, comm_labels = _community_map_from_store(store)
        for f in files:
            if f in file_to_comm:
                bid = file_to_comm[f]
                block_files[bid].append(f)
                block_meta[bid] = (comm_labels.get(bid, bid), "community")
                file_to_block[f] = bid
            else:
                top_seg = f.partition("/")[0] if "/" in f else f
                bid = f"dir:{top_seg}" if "/" in f else f"file:{f}"
                kind = "directory" if "/" in f else "file"
                block_files[bid].append(f)
                block_meta[bid] = (top_seg, kind)
                file_to_block[f] = bid
        return block_files, block_meta, file_to_block

    # Default folder / prefix mode
    prefix = scope_prefix or ""
    if not scope_prefix:
        while True:
            dirs: set[str] = set()
            loose = False
            for f in files:
                rest = f[len(prefix) + 1 :] if prefix else f
                seg, sep, _ = rest.partition("/")
                if sep:
                    dirs.add(seg)
                else:
                    loose = True
            if not loose and len(dirs) == 1:
                seg = next(iter(dirs))
                prefix = f"{prefix}/{seg}" if prefix else seg
                continue
            break

    for f in files:
        bid, label, kind = _block_key_for_path(f, prefix)
        block_files[bid].append(f)
        block_meta[bid] = (label, kind)
        file_to_block[f] = bid
    return block_files, block_meta, file_to_block


def build_view_from_git(
    root: Path,
    ref: str,
    *,
    scope_mode: str = "folder",
    scope_prefix: str | None = None,
    store: GraphStore | None = None,
    keep_file: Callable[[str], bool] | None = None,
    resolved_sha: str | None = None,
) -> tuple[ArchView | None, str | None]:
    """Fast read-only fallback: reconstruct an `ArchView` at `ref` via `git ls-tree` + batched `git cat-file`."""
    sha = resolved_sha or resolve_git_commit(root, ref)
    if not sha:
        return None, None
    tree_out = _git_output(root, "ls-tree", "-r", "-l", "-z", sha, "--")
    if tree_out is None:
        return None, sha
    entries = sorted(
        (
            (p, oid, size)
            for p, oid, size in _parse_ls_tree_long_z(tree_out)
            if _is_code_file(p)
            and _matches_scope_prefix(p, scope_prefix)
            and (keep_file is None or keep_file(p))
        ),
        key=lambda item: item[0],
    )
    if not entries:
        return ArchView(parent=None, blocks=[], links=[]), sha

    files = [p for p, _, _ in entries]
    block_files, block_meta, file_to_block = _assign_git_blocks(
        files, scope_mode=scope_mode, scope_prefix=scope_prefix, store=store,
    )

    all_files_set = set(files)
    stem_index: dict[str, str] = {}
    dir_index: dict[str, list[str]] = defaultdict(list)
    for f in files:
        stem = f.rsplit(".", 1)[0]
        stem_index[stem] = f
        stem_index.setdefault(posixpath.basename(stem), f)
        fdir = posixpath.dirname(f)
        if fdir:
            dir_index[fdir].append(f)
            dir_index[fdir.lower()].append(f)
            parts = fdir.split("/")
            for start in range(1, len(parts)):
                sub = "/".join(parts[start:])
                dir_index[sub].append(f)
                dir_index[sub.lower()].append(f)

    limited = entries[:_MAX_FALLBACK_FILES]
    blobs_by_oid = _git_read_blobs_batch(
        root,
        [oid for _, oid, size in limited if 0 < size <= _MAX_BATCH_BLOB_BYTES],
    )

    edge_counts: Counter[tuple[str, str]] = Counter()
    for f, oid, _ in limited:
        content = blobs_by_oid.get(oid)
        if not content:
            continue
        src_b = file_to_block[f]
        for dst_f in _extract_import_targets(f, content, all_files_set, stem_index, dir_index):
            dst_b = file_to_block.get(dst_f)
            if dst_b and dst_b != src_b:
                edge_counts[(src_b, dst_b)] += 1

    blocks = [
        Block(bid, block_meta[bid][0], block_meta[bid][1], len(fs), 0, block_meta[bid][1] != "file")
        for bid, fs in sorted(block_files.items(), key=lambda kv: (-len(kv[1]), block_meta[kv[0]][0]))
    ]
    links = [
        Link(s, d, c, {"IMPORTS": c})
        for (s, d), c in sorted(edge_counts.items(), key=lambda kv: (-kv[1], kv[0][0], kv[0][1]))
    ]
    return ArchView(parent=None, blocks=blocks, links=links), sha


def _build_scoped_view_from_store(
    conn: sqlite3.Connection,
    root: Path,
    *,
    scope_mode: str,
    scope_prefix: str | None,
    commit_sha: str | None,
    keep_file: Callable[[str], bool] | None = None,
) -> ArchView:
    if scope_mode == "folder" and scope_prefix is None and keep_file is None:
        return build_view(conn, None, root=root, commit_sha=commit_sha)

    files = [
        str(r[0])
        for r in conn.execute("SELECT duong_dan_tuong_doi FROM tep ORDER BY duong_dan_tuong_doi")
        if _is_code_file(str(r[0]))
        and _matches_scope_prefix(str(r[0]), scope_prefix)
        and (keep_file is None or keep_file(str(r[0])))
    ]
    if not files:
        return ArchView(parent=None, blocks=[], links=[], commit_sha=commit_sha)

    symbols = Counter(dict(conn.execute(
        "SELECT t.duong_dan_tuong_doi, count(*) FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut <> 'file' GROUP BY 1"
    ).fetchall()))

    store = GraphStore(conn)
    block_files, block_meta, file_to_block = _assign_git_blocks(
        files, scope_mode=scope_mode, scope_prefix=scope_prefix, store=store,
    )

    agg: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    for src_f, dst_f, etype, cnt in conn.execute(
        "SELECT ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi, c.loai_canh, count(*)"
        " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh IN ('IMPORTS', 'CALLS') AND ns.ma_tep <> nd.ma_tep GROUP BY 1, 2, 3"
    ):
        sb, db = file_to_block.get(str(src_f)), file_to_block.get(str(dst_f))
        if sb and db and sb != db:
            agg[(sb, db)][str(etype)] += int(cnt)

    blocks = [
        Block(
            bid,
            block_meta[bid][0],
            block_meta[bid][1],
            len(fs),
            sum(symbols[f] for f in fs),
            block_meta[bid][1] != "file",
        )
        for bid, fs in sorted(block_files.items(), key=lambda kv: (-len(kv[1]), block_meta[kv[0]][0]))
    ]
    links = [
        Link(s, d, sum(c.values()), dict(sorted(c.items())))
        for (s, d), c in sorted(agg.items(), key=lambda kv: (-sum(kv[1].values()), kv[0][0], kv[0][1]))
    ]
    return ArchView(parent=None, blocks=blocks, links=links, commit_sha=commit_sha)


def _extract_file_symbols(path: str, content: str) -> dict[str, tuple[str, str]]:
    """Return `{symbol_name: (signature, body_hash)}` deterministically without executing code."""
    syms: dict[str, tuple[str, str]] = {}
    if path.endswith(".py"):
        try:
            tree = ast.parse(content)
        except SyntaxError:
            tree = None
        if tree is not None:
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    args = [a.arg for a in node.args.posonlyargs + node.args.args]
                    if node.args.vararg:
                        args.append(f"*{node.args.vararg.arg}")
                    args.extend(a.arg for a in node.args.kwonlyargs)
                    if node.args.kwarg:
                        args.append(f"**{node.args.kwarg.arg}")
                    prefix = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
                    sig = f"{prefix}({', '.join(args)})"
                    body_dump = ast.dump(ast.Module(body=node.body, type_ignores=[]))
                    bhash = hashlib.sha256(body_dump.encode("utf-8")).hexdigest()[:16]
                    syms[node.name] = (sig, bhash)
                elif isinstance(node, ast.ClassDef):
                    bases = [ast.unparse(b) if hasattr(ast, "unparse") else "" for b in node.bases]
                    sig = f"class({', '.join(bases)})"
                    body_dump = ast.dump(ast.Module(body=node.body, type_ignores=[]))
                    bhash = hashlib.sha256(body_dump.encode("utf-8")).hexdigest()[:16]
                    syms[node.name] = (sig, bhash)
            return syms

    for m in _GENERIC_SYM_RE.finditer(content):
        name = m.group(1)
        sig = m.group(2) or ""
        syms[name] = (sig, hashlib.sha256(sig.encode("utf-8")).hexdigest()[:16])
    return syms


def _parse_diff_tree_z(
    raw: str,
    scope_prefix: str | None,
    keep_file: Callable[[str], bool] | None = None,
) -> tuple[list[tuple[str, str, str]], list[str], list[str], list[str]]:
    tokens = [t for t in raw.split("\0") if t]
    git_renames: list[tuple[str, str, str]] = []
    added: list[str] = []
    deleted: list[str] = []
    modified: list[str] = []
    idx = 0
    while idx < len(tokens):
        status = tokens[idx]
        idx += 1
        code = status[0]
        if code in ("R", "C"):
            if idx + 1 >= len(tokens):
                break
            old_p, new_p = tokens[idx], tokens[idx + 1]
            idx += 2
            if (
                code == "R"
                and (_is_code_file(old_p) or _is_code_file(new_p))
                and (_matches_scope_prefix(old_p, scope_prefix) or _matches_scope_prefix(new_p, scope_prefix))
                and (keep_file is None or (keep_file(old_p) and keep_file(new_p)))
            ):
                git_renames.append((status, old_p, new_p))
        else:
            if idx >= len(tokens):
                break
            path = tokens[idx]
            idx += 1
            if not _is_code_file(path) or not _matches_scope_prefix(path, scope_prefix):
                continue
            if keep_file is not None and not keep_file(path):
                continue
            if code == "A":
                added.append(path)
            elif code == "D":
                deleted.append(path)
            elif code in ("M", "T"):
                modified.append(path)
    return git_renames, added, deleted, modified


def _pair_renames(
    git_renames: list[tuple[str, str, str]],
    added: list[str],
    deleted: list[str],
    base_syms_by_file: dict[str, dict[str, tuple[str, str]]],
    head_syms_by_file: dict[str, dict[str, tuple[str, str]]],
    base_hashes: dict[str, str],
    head_hashes: dict[str, str],
) -> tuple[list[dict[str, Any]], list[tuple[str, str]], set[str], set[str]]:
    renames: list[dict[str, Any]] = []
    base_hash_freq = Counter(base_hashes.values())
    head_hash_freq = Counter(head_hashes.values())

    unique_renamed_pairs: list[tuple[str, str]] = []
    for status, old_p, new_p in git_renames:
        score = status[1:] or "100"
        bh = base_hashes.get(old_p, "")
        hh = head_hashes.get(new_p, "")
        ambiguous = (bool(bh) and base_hash_freq[bh] > 1) or (bool(hh) and head_hash_freq[hh] > 1)
        conf = "ambiguous" if ambiguous else "unique"
        b_names = sorted(base_syms_by_file.get(old_p, {}))
        h_names = sorted(head_syms_by_file.get(new_p, {}))
        renames.append({
            "old_path": old_p,
            "new_path": new_p,
            "old_symbol": b_names[0] if len(b_names) == 1 else None,
            "new_symbol": h_names[0] if len(h_names) == 1 else None,
            "confidence": conf,
            "evidence": f"git_rename:{score}%" if conf == "unique" else f"ambiguous_duplicate:{score}%",
        })
        if conf == "unique":
            unique_renamed_pairs.append((old_p, new_p))

    paired_del: set[str] = set()
    paired_add: set[str] = set()
    if deleted and added:
        cand_scores: dict[tuple[str, str], int] = {}
        for dp in deleted:
            dsyms = set(base_syms_by_file.get(dp, {}))
            if not dsyms:
                continue
            for ap in added:
                overlap = len(dsyms & set(head_syms_by_file.get(ap, {})))
                if overlap > 0:
                    cand_scores[(dp, ap)] = overlap
        for dp in deleted:
            matches = [(ap, sc) for (d_k, ap), sc in cand_scores.items() if d_k == dp]
            if not matches:
                continue
            max_sc = max(sc for _, sc in matches)
            best_aps = [ap for ap, sc in matches if sc == max_sc]
            if len(best_aps) == 1:
                ap = best_aps[0]
                rev_matches = [d_k for (d_k, a_k), sc in cand_scores.items() if a_k == ap and sc == max_sc]
                if len(rev_matches) == 1:
                    paired_del.add(dp)
                    paired_add.add(ap)
                    unique_renamed_pairs.append((dp, ap))
                    renames.append({
                        "old_path": dp,
                        "new_path": ap,
                        "old_symbol": None,
                        "new_symbol": None,
                        "confidence": "unique",
                        "evidence": f"symbol_overlap:{max_sc}",
                    })
                    continue
            for ap in best_aps:
                renames.append({
                    "old_path": dp,
                    "new_path": ap,
                    "old_symbol": None,
                    "new_symbol": None,
                    "confidence": "ambiguous",
                    "evidence": "ambiguous_symbol_candidates",
                })
    renames.sort(key=lambda item: (str(item["old_path"]), str(item["new_path"]), str(item["confidence"])))
    return renames, unique_renamed_pairs, paired_del, paired_add


def _collect_symbol_changes(
    unique_renamed_pairs: list[tuple[str, str]],
    modified: list[str],
    deleted: list[str],
    added: list[str],
    paired_del: set[str],
    paired_add: set[str],
    base_syms_by_file: dict[str, dict[str, tuple[str, str]]],
    head_syms_by_file: dict[str, dict[str, tuple[str, str]]],
) -> list[dict[str, Any]]:
    symbol_changes: list[dict[str, Any]] = []
    for old_p, new_p in unique_renamed_pairs:
        bs = base_syms_by_file.get(old_p, {})
        hs = head_syms_by_file.get(new_p, {})
        for name in sorted(set(bs) & set(hs)):
            symbol_changes.append({
                "status": "moved",
                "label": name,
                "qualified_name": f"{new_p}::{name}",
                "file": new_p,
                "old_file": old_p,
                "block_id": f"file:{new_p}",
            })
        for name in sorted(set(bs) - set(hs)):
            symbol_changes.append({
                "status": "removed",
                "label": name,
                "qualified_name": f"{old_p}::{name}",
                "file": old_p,
                "old_file": old_p,
                "block_id": f"file:{old_p}",
            })
        for name in sorted(set(hs) - set(bs)):
            symbol_changes.append({
                "status": "added",
                "label": name,
                "qualified_name": f"{new_p}::{name}",
                "file": new_p,
                "old_file": old_p,
                "block_id": f"file:{new_p}",
            })

    for p in modified:
        bs = base_syms_by_file.get(p, {})
        hs = head_syms_by_file.get(p, {})
        removed_names = sorted(set(bs) - set(hs))
        added_names = sorted(set(hs) - set(bs))
        renamed_old: set[str] = set()
        renamed_new: set[str] = set()
        if len(removed_names) == 1 and len(added_names) == 1:
            rn, an = removed_names[0], added_names[0]
            if bs[rn] == hs[an]:
                renamed_old.add(rn)
                renamed_new.add(an)
                symbol_changes.append({
                    "status": "renamed",
                    "label": f"{rn} -> {an}",
                    "qualified_name": f"{p}::{an}",
                    "file": p,
                    "old_file": p,
                    "block_id": f"file:{p}",
                })
        for name in sorted(set(bs) & set(hs)):
            if bs[name] != hs[name]:
                symbol_changes.append({
                    "status": "modified",
                    "label": name,
                    "qualified_name": f"{p}::{name}",
                    "file": p,
                    "old_file": p,
                    "block_id": f"file:{p}",
                })
        for name in removed_names:
            if name not in renamed_old:
                symbol_changes.append({
                    "status": "removed",
                    "label": name,
                    "qualified_name": f"{p}::{name}",
                    "file": p,
                    "old_file": p,
                    "block_id": f"file:{p}",
                })
        for name in added_names:
            if name not in renamed_new:
                symbol_changes.append({
                    "status": "added",
                    "label": name,
                    "qualified_name": f"{p}::{name}",
                    "file": p,
                    "old_file": p,
                    "block_id": f"file:{p}",
                })

    for p in deleted:
        if p not in paired_del:
            for name in sorted(base_syms_by_file.get(p, {})):
                symbol_changes.append({
                    "status": "removed",
                    "label": name,
                    "qualified_name": f"{p}::{name}",
                    "file": p,
                    "old_file": p,
                    "block_id": f"file:{p}",
                })
    for p in added:
        if p not in paired_add:
            for name in sorted(head_syms_by_file.get(p, {})):
                symbol_changes.append({
                    "status": "added",
                    "label": name,
                    "qualified_name": f"{p}::{name}",
                    "file": p,
                    "old_file": None,
                    "block_id": f"file:{p}",
                })
    return symbol_changes


def _detect_renames_and_symbols(
    root: Path,
    base_sha: str,
    head_sha: str,
    *,
    scope_prefix: str | None,
    keep_file: Callable[[str], bool] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    diff_raw = _git_output(
        root,
        "diff-tree",
        "--no-commit-id",
        "-r",
        "-M80%",
        "--name-status",
        "-z",
        base_sha,
        head_sha,
        "--",
    )
    if diff_raw is None:
        return [], []
    git_renames, added, deleted, modified = _parse_diff_tree_z(diff_raw, scope_prefix, keep_file=keep_file)

    base_syms_by_file: dict[str, dict[str, tuple[str, str]]] = {}
    head_syms_by_file: dict[str, dict[str, tuple[str, str]]] = {}
    base_hashes: dict[str, str] = {}
    head_hashes: dict[str, str] = {}

    base_paths: list[str] = []
    head_paths: list[str] = []
    for _, old_p, new_p in git_renames[:_MAX_SYMBOL_DIFF_FILES]:
        base_paths.append(old_p)
        head_paths.append(new_p)
    base_paths.extend(deleted[:_MAX_SYMBOL_DIFF_FILES])
    head_paths.extend(added[:_MAX_SYMBOL_DIFF_FILES])
    for p in modified[:_MAX_SYMBOL_DIFF_FILES]:
        base_paths.append(p)
        head_paths.append(p)

    unique_base = list(dict.fromkeys(base_paths))
    unique_head = list(dict.fromkeys(head_paths))
    blobs = _git_read_blobs_batch(
        root,
        [f"{base_sha}:{p}" for p in unique_base] + [f"{head_sha}:{p}" for p in unique_head],
    )

    for p in unique_base:
        text = blobs.get(f"{base_sha}:{p}", "")
        base_syms_by_file[p] = _extract_file_symbols(p, text)
        base_hashes[p] = hashlib.sha256(text.encode("utf-8")).hexdigest()
    for p in unique_head:
        text = blobs.get(f"{head_sha}:{p}", "")
        head_syms_by_file[p] = _extract_file_symbols(p, text)
        head_hashes[p] = hashlib.sha256(text.encode("utf-8")).hexdigest()

    renames, unique_renamed_pairs, paired_del, paired_add = _pair_renames(
        git_renames,
        added,
        deleted,
        base_syms_by_file,
        head_syms_by_file,
        base_hashes,
        head_hashes,
    )
    symbol_changes = _collect_symbol_changes(
        unique_renamed_pairs,
        modified,
        deleted,
        added,
        paired_del,
        paired_add,
        base_syms_by_file,
        head_syms_by_file,
    )
    return renames, symbol_changes


def _load_snapshot_by_sha(conn: sqlite3.Connection, ref: str) -> tuple[ArchView, str] | None:
    if not _is_safe_git_ref(ref):
        return None
    try:
        row = conn.execute(
            "SELECT commit_sha, kien_truc_json FROM anh_chup_kien_truc"
            " WHERE commit_sha = ? OR commit_sha LIKE ? ORDER BY tao_luc DESC LIMIT 1",
            (ref, f"{ref}%"),
        ).fetchone()
    except sqlite3.OperationalError:
        return None
    if not row:
        return None
    return arch_view_from_json(row[1], fallback_commit=row[0]), str(row[0])


def _load_previous_snapshot(conn: sqlite3.Connection, exclude_sha: str | None) -> tuple[ArchView, str] | None:
    try:
        if exclude_sha:
            row = conn.execute(
                "SELECT commit_sha, kien_truc_json FROM anh_chup_kien_truc"
                " WHERE commit_sha <> ? ORDER BY tao_luc DESC, ma_anh_chup DESC LIMIT 1",
                (exclude_sha,),
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT commit_sha, kien_truc_json FROM anh_chup_kien_truc"
                " ORDER BY tao_luc DESC, ma_anh_chup DESC LIMIT 1 OFFSET 1"
            ).fetchone()
    except sqlite3.OperationalError:
        return None
    if not row:
        return None
    return arch_view_from_json(row[1], fallback_commit=row[0]), str(row[0])


def persist_arch_snapshot(
    store: GraphStore,
    root: Path,
    *,
    commit_sha: str | None = None,
    max_keep: int = 20,
) -> int | None:
    """Capture and persist the current root `ArchView` into `anh_chup_kien_truc` (keeping <= `max_keep`)."""
    sha = (commit_sha or "").strip() or resolve_git_commit(root, "HEAD")
    if not sha or not (40 <= len(sha) <= 64):
        return None
    view = build_view(store.conn, None, root=root, commit_sha=sha)
    return store.save_arch_snapshot(sha, arch_view_to_json(view, sha), max_keep=max_keep)


def _fail_closed_delta(
    *,
    status: str,
    reason: str,
    base_commit: str | None = None,
    head_commit: str | None = None,
    base_source: str = "unavailable",
    head_source: str = "unavailable",
    scope: str | None = None,
) -> dict[str, Any]:
    return ArchDelta(
        base_commit=base_commit,
        head_commit=head_commit,
        base_source=base_source,
        head_source=head_source,
        status=status,
        comparable=False,
        partial_reason=reason,
        scope=scope,
    ).to_dict()


def _resolve_head_side(
    store: GraphStore,
    root_path: Path,
    *,
    head: str | None,
    parent: str | None,
    git_status: str,
    current_git_head: str | None,
    scope_mode: str,
    scope_prefix: str | None,
    scope_label: str | None,
    keep_file: Callable[[str], bool] | None = None,
) -> tuple[ArchView | None, str | None, str, dict[str, Any] | None]:
    conn = store.conn
    default_folder = scope_mode == "folder" and scope_prefix is None and parent is None and keep_file is None
    if head is not None:
        if git_status == "ok":
            resolved_head = current_git_head if head == "HEAD" and current_git_head else resolve_git_commit(root_path, head)
        else:
            resolved_head = None
        snap = _load_snapshot_by_sha(conn, resolved_head or head)
        if snap is not None and (default_folder or git_status != "ok"):
            return snap[0], snap[1], "snapshot", None
        if git_status != "ok":
            return None, None, "unavailable", _fail_closed_delta(
                status=git_status,
                reason="Thiếu git hoặc không phải kho Git" if git_status == "no_git" else "Không phải kho Git",
                scope=scope_label,
            )
        if resolved_head is None:
            return None, None, "unavailable", _fail_closed_delta(
                status="invalid_ref",
                reason=f"Không tìm thấy ref head: {head}",
                scope=scope_label,
            )
        if current_git_head is not None and resolved_head == current_git_head and parent is None:
            return (
                _build_scoped_view_from_store(
                    conn,
                    root_path,
                    scope_mode=scope_mode,
                    scope_prefix=scope_prefix,
                    commit_sha=resolved_head,
                    keep_file=keep_file,
                ),
                resolved_head,
                "current",
                None,
            )
        if parent is not None and (current_git_head is None or resolved_head == current_git_head):
            return build_view(conn, parent, root=root_path, commit_sha=resolved_head), resolved_head, "current", None
        hv, _ = build_view_from_git(
            root_path,
            resolved_head,
            scope_mode=scope_mode,
            scope_prefix=scope_prefix,
            store=store,
            keep_file=keep_file,
            resolved_sha=resolved_head,
        )
        return hv, resolved_head, "git_show", None

    if git_status == "ok" and current_git_head is not None:
        hv = (
            _build_scoped_view_from_store(
                conn,
                root_path,
                scope_mode=scope_mode,
                scope_prefix=scope_prefix,
                commit_sha=current_git_head,
                keep_file=keep_file,
            )
            if parent is None
            else build_view(conn, parent, root=root_path, commit_sha=current_git_head)
        )
        return hv, current_git_head, "current", None

    latest = _load_previous_snapshot(conn, None)
    if latest is not None and default_folder:
        return latest[0], latest[1], "snapshot", None
    if git_status != "ok":
        return None, None, "unavailable", _fail_closed_delta(
            status=git_status,
            reason="Thiếu công cụ git" if git_status == "no_git" else "Không phải kho Git",
            scope=scope_label,
        )
    return None, None, "unavailable", _fail_closed_delta(
        status="invalid_ref",
        reason="Kho Git chưa có commit HEAD",
        scope=scope_label,
    )


def _resolve_base_side(
    store: GraphStore,
    root_path: Path,
    *,
    base: str | None,
    head_commit: str | None,
    head_source: str,
    parent: str | None,
    git_status: str,
    is_shallow: bool,
    scope_mode: str,
    scope_prefix: str | None,
    scope_label: str | None,
    keep_file: Callable[[str], bool] | None = None,
) -> tuple[ArchView | None, str | None, str, dict[str, Any] | None]:
    conn = store.conn
    default_folder = scope_mode == "folder" and scope_prefix is None and parent is None and keep_file is None
    if base is not None:
        resolved_base = resolve_git_commit(root_path, base) if git_status == "ok" else None
        snap = _load_snapshot_by_sha(conn, resolved_base or base)
        if snap is not None and (default_folder or git_status != "ok"):
            return snap[0], snap[1], "snapshot", None
        if git_status != "ok":
            return None, None, "unavailable", _fail_closed_delta(
                status=git_status,
                reason="Thiếu công cụ git" if git_status == "no_git" else "Không phải kho Git",
                head_commit=head_commit,
                head_source=head_source,
                scope=scope_label,
            )
        if is_shallow:
            return None, None, "unavailable", _fail_closed_delta(
                status="shallow_clone",
                reason="Kho Git là shallow clone, thiếu lịch sử để so sánh kiến trúc",
                head_commit=head_commit,
                head_source=head_source,
                scope=scope_label,
            )
        if resolved_base is None:
            return None, None, "unavailable", _fail_closed_delta(
                status="invalid_ref",
                reason=f"Không tìm thấy ref base: {base}",
                head_commit=head_commit,
                head_source=head_source,
                scope=scope_label,
            )
        gv, gsha = build_view_from_git(
            root_path,
            resolved_base,
            scope_mode=scope_mode,
            scope_prefix=scope_prefix,
            store=store,
            keep_file=keep_file,
            resolved_sha=resolved_base,
        )
        if gv is None:
            return None, None, "unavailable", _fail_closed_delta(
                status="invalid_ref",
                reason=f"Không đọc được cây Git tại base: {base}",
                head_commit=head_commit,
                head_source=head_source,
                scope=scope_label,
            )
        return gv, gsha, "git_show", None

    snap = _load_previous_snapshot(conn, head_commit)
    if snap is not None and default_folder:
        return snap[0], snap[1], "snapshot", None
    if git_status != "ok":
        return None, None, "unavailable", _fail_closed_delta(
            status=git_status,
            reason="Thiếu công cụ git" if git_status == "no_git" else "Không phải kho Git",
            head_commit=head_commit,
            head_source=head_source,
            scope=scope_label,
        )
    if is_shallow:
        return None, None, "unavailable", _fail_closed_delta(
            status="shallow_clone",
            reason="Kho Git là shallow clone, thiếu lịch sử để so sánh với mốc trước",
            head_commit=head_commit,
            head_source=head_source,
            scope=scope_label,
        )
    parent_ref = f"{head_commit}~1" if head_commit and _is_safe_git_ref(head_commit) else "HEAD~1"
    gv, gsha = build_view_from_git(
        root_path,
        parent_ref,
        scope_mode=scope_mode,
        scope_prefix=scope_prefix,
        store=store,
        keep_file=keep_file,
    )
    if gv is None:
        return None, None, "unavailable", _fail_closed_delta(
            status="missing_snapshot",
            reason="Không có bản chụp trước hoặc commit cha để so sánh",
            head_commit=head_commit,
            head_source=head_source,
            scope=scope_label,
        )
    return gv, gsha, "git_show", None


def arch_delta_for_project(
    store: GraphStore,
    root: Path,
    *,
    base: str | None = None,
    head: str | None = None,
    parent: str | None = None,
    scope: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Compute Architecture Delta for a project using saved snapshots or fast `git show` fallback."""
    root_path = Path(root)

    try:
        scope_mode, scope_prefix, scope_label = _parse_scope(scope)
    except ValueError as exc:
        return _fail_closed_delta(status="invalid_scope", reason=str(exc))

    if base is not None and not _is_safe_git_ref(base):
        return _fail_closed_delta(status="invalid_ref", reason="Ref base không hợp lệ", scope=scope_label)
    if head is not None and not _is_safe_git_ref(head):
        return _fail_closed_delta(status="invalid_ref", reason="Ref head không hợp lệ", scope=scope_label)

    git_status, is_shallow = _git_probe(root_path)
    current_git_head = resolve_git_commit(root_path, "HEAD") if git_status == "ok" else None

    head_view, head_commit, head_source, head_err = _resolve_head_side(
        store,
        root_path,
        head=head,
        parent=parent,
        git_status=git_status,
        current_git_head=current_git_head,
        scope_mode=scope_mode,
        scope_prefix=scope_prefix,
        scope_label=scope_label,
        keep_file=keep_file,
    )
    if head_err is not None:
        return head_err
    if head_view is None:
        return _fail_closed_delta(
            status="missing_snapshot",
            reason="Không dựng được kiến trúc tại mốc head",
            head_commit=head_commit,
            scope=scope_label,
        )

    base_view, base_commit, base_source, base_err = _resolve_base_side(
        store,
        root_path,
        base=base,
        head_commit=head_commit,
        head_source=head_source,
        parent=parent,
        git_status=git_status,
        is_shallow=is_shallow,
        scope_mode=scope_mode,
        scope_prefix=scope_prefix,
        scope_label=scope_label,
        keep_file=keep_file,
    )
    if base_err is not None:
        return base_err
    assert base_view is not None

    renames: list[dict[str, Any]] = []
    symbol_changes: list[dict[str, Any]] = []
    if (
        git_status == "ok"
        and base_commit
        and head_commit
        and not is_shallow
        and (base_source != "snapshot" or resolve_git_commit(root_path, base_commit))
        and (head_source != "snapshot" or resolve_git_commit(root_path, head_commit))
    ):
        renames, symbol_changes = _detect_renames_and_symbols(
            root_path, base_commit, head_commit, scope_prefix=scope_prefix, keep_file=keep_file,
        )

    delta = compute_arch_delta(
        base_view,
        head_view,
        base_commit=base_commit,
        head_commit=head_commit,
        base_source=base_source,
        head_source=head_source,
        status="ok",
        comparable=True,
        partial_reason=None,
        scope=scope_label,
        renames=renames,
        symbol_changes=symbol_changes,
    )
    return delta.to_dict()
