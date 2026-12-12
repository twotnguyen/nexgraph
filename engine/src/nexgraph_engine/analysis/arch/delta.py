"""Deterministic Architecture Delta comparison between two snapshots or Git refs (W2.5).

Clean-room design inspired by Archify (Apache-2.0 / MIT): compares `ArchView`
blocks and directed links to surface added/removed/changed components, newly
reversed dependency directions (`new_reverse_links`), and newly created
block-level cycles (`new_cycle_link`). Falls back to fast read-only
`git show <sha>:<file>` import scanning when no saved snapshot exists for a PR base.
"""
from __future__ import annotations

import json
import posixpath
import re
import sqlite3
import subprocess
from collections import Counter, defaultdict
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import networkx as nx

from nexgraph_engine.analysis.arch.builder import ArchView, Block, Link, build_view
from nexgraph_engine.core.subprocesses import run_captured, safe_git_cmd, safe_git_env
from nexgraph_engine.indexing.index.discovery import CONFIG_LANGUAGES, GENERATED_SUFFIXES, SKIP_DIRS, language_of
from nexgraph_engine.storage.store.graph_store import GraphStore

_GIT_TIMEOUT = 10
_MAX_FALLBACK_FILES = 400
_PY_IMPORT_RE = re.compile(r"(?m)^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))")
_JS_IMPORT_RE = re.compile(r"""(?:import|export)\s+[^'"]*?from\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)""")
_DART_IMPORT_RE = re.compile(r"""(?m)^\s*import\s+['"]([^'"]+)['"]""")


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

    @property
    def new_cycle_link(self) -> bool:
        return len(self.new_cycle_links) > 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "base_commit": self.base_commit,
            "head_commit": self.head_commit,
            "base_source": self.base_source,
            "head_source": self.head_source,
            "added_blocks": list(self.added_blocks),
            "removed_blocks": list(self.removed_blocks),
            "changed_blocks": list(self.changed_blocks),
            "added_links": list(self.added_links),
            "removed_links": list(self.removed_links),
            "changed_links": list(self.changed_links),
            "new_reverse_links": list(self.new_reverse_links),
            "new_cycle_link": self.new_cycle_link,
            "new_cycle_links": list(self.new_cycle_links),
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
    )


def _git_output(root: Path, *args: str) -> str | None:
    if not (root / ".git").exists():
        return None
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


def resolve_git_commit(root: Path, ref: str = "HEAD") -> str | None:
    out = _git_output(root, "rev-parse", "--verify", f"{ref}^{{commit}}")
    sha = out.strip() if out else ""
    return sha if len(sha) >= 40 else None


def _is_code_file(path: str) -> bool:
    if not path or path.endswith(GENERATED_SUFFIXES):
        return False
    parts = path.split("/")
    if set(parts[:-1]) & SKIP_DIRS:
        return False
    lang = language_of(path)
    return lang is not None and lang not in CONFIG_LANGUAGES


def _block_key_for_path(path: str, prefix: str) -> tuple[str, str, str]:
    rest = path[len(prefix) + 1 :] if prefix else path
    seg, sep, _ = rest.partition("/")
    if sep:
        bid = f"dir:{prefix}/{seg}" if prefix else f"dir:{seg}"
        return bid, seg, "directory"
    return f"file:{path}", posixpath.basename(path), "file"


def _extract_import_targets(path: str, content: str, all_files_set: set[str], stem_index: dict[str, str]) -> list[str]:
    targets: list[str] = []
    cur_dir = posixpath.dirname(path)
    if path.endswith(".py"):
        for m in _PY_IMPORT_RE.finditer(content):
            mod = (m.group(1) or m.group(2) or "").strip()
            if not mod:
                continue
            cand = mod.replace(".", "/")
            if cand in stem_index:
                targets.append(stem_index[cand])
            else:
                # Match suffix segments (e.g. `from pkg.mod import x`)
                tail = cand.rsplit("/", 1)[-1]
                if tail in stem_index:
                    targets.append(stem_index[tail])
    elif path.endswith((".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")):
        for m in _JS_IMPORT_RE.finditer(content):
            spec = (m.group(1) or m.group(2) or "").strip()
            if not spec.startswith("."):
                continue
            resolved = posixpath.normpath(posixpath.join(cur_dir, spec))
            for ext in ("", ".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.js"):
                if resolved + ext in all_files_set:
                    targets.append(resolved + ext)
                    break
    elif path.endswith(".dart"):
        for m in _DART_IMPORT_RE.finditer(content):
            spec = m.group(1).strip()
            if spec.startswith("dart:") or spec.startswith("package:"):
                continue
            resolved = posixpath.normpath(posixpath.join(cur_dir, spec))
            if resolved in all_files_set:
                targets.append(resolved)
    return targets


def build_view_from_git(root: Path, ref: str) -> tuple[ArchView | None, str | None]:
    """Fast read-only fallback: reconstruct an `ArchView` at `ref` via `git ls-tree` + `git show`."""
    sha = resolve_git_commit(root, ref)
    if not sha:
        return None, None
    tree_out = _git_output(root, "ls-tree", "-r", "--name-only", sha)
    if tree_out is None:
        return None, sha
    files = sorted(p for p in tree_out.splitlines() if _is_code_file(p))
    if not files:
        return ArchView(parent=None, blocks=[], links=[]), sha

    # Collapse single-child root prefix identically to ArchBuilder._partition
    prefix = ""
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

    block_files: dict[str, list[str]] = defaultdict(list)
    block_meta: dict[str, tuple[str, str]] = {}
    file_to_block: dict[str, str] = {}
    for f in files:
        bid, label, kind = _block_key_for_path(f, prefix)
        block_files[bid].append(f)
        block_meta[bid] = (label, kind)
        file_to_block[f] = bid

    all_files_set = set(files)
    stem_index: dict[str, str] = {}
    for f in files:
        stem = f.rsplit(".", 1)[0]
        stem_index[stem] = f
        stem_index.setdefault(posixpath.basename(stem), f)

    edge_counts: Counter[tuple[str, str]] = Counter()
    for f in files[:_MAX_FALLBACK_FILES]:
        content = _git_output(root, "show", f"{sha}:{f}")
        if not content:
            continue
        src_b = file_to_block[f]
        for dst_f in _extract_import_targets(f, content, all_files_set, stem_index):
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


def _load_snapshot_by_sha(conn: sqlite3.Connection, ref: str) -> tuple[ArchView, str] | None:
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


def arch_delta_for_project(
    store: GraphStore,
    root: Path,
    *,
    base: str | None = None,
    head: str | None = None,
    parent: str | None = None,
) -> dict[str, Any]:
    """Compute Architecture Delta for a project using saved snapshots or fast `git show` fallback."""
    conn = store.conn
    head_commit = resolve_git_commit(root, head) if head else resolve_git_commit(root, "HEAD")

    head_source = "current"
    if head:
        snap = _load_snapshot_by_sha(conn, head_commit or head)
        if snap is not None:
            head_view, head_commit = snap
            head_source = "snapshot"
        else:
            head_view = build_view(conn, parent, root=root, commit_sha=head_commit)
    else:
        head_view = build_view(conn, parent, root=root, commit_sha=head_commit)

    base_view: ArchView | None = None
    base_commit: str | None = None
    base_source = "empty"

    if base:
        resolved_base = resolve_git_commit(root, base) or base
        snap = _load_snapshot_by_sha(conn, resolved_base)
        if snap is not None:
            base_view, base_commit = snap
            base_source = "snapshot"
        else:
            gv, gsha = build_view_from_git(root, base)
            if gv is not None:
                base_view, base_commit = gv, gsha
                base_source = "git_show"
    else:
        snap = _load_previous_snapshot(conn, head_commit)
        if snap is not None:
            base_view, base_commit = snap
            base_source = "snapshot"
        else:
            gv, gsha = build_view_from_git(root, "HEAD~1")
            if gv is not None:
                base_view, base_commit = gv, gsha
                base_source = "git_show"

    if base_view is None:
        base_view = ArchView(parent=None, blocks=[], links=[])
        base_source = "empty"

    delta = compute_arch_delta(
        base_view,
        head_view,
        base_commit=base_commit,
        head_commit=head_commit,
        base_source=base_source,
        head_source=head_source,
    )
    return delta.to_dict()
