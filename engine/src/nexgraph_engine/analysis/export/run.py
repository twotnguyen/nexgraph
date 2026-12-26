"""Export đồ thị sang các định dạng của Graphify bằng hàm của bản vendor (spec F10 §3.4)."""
from __future__ import annotations

import glob
import json
import os
import re
import shutil
import tempfile
import time
import uuid
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from html import escape as html_escape
from pathlib import Path
from typing import Literal, get_args
from urllib.parse import urlsplit

from nexgraph_engine.analysis.bridge.to_nx import (EXPORT_NODE_LIMIT, OTHER_COMMUNITY, BridgeGraph, Scope, build_nx,
                                                   write_graph_json)
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.storage.store.graph_store import GraphStore

os.environ.setdefault("GRAPHIFY_BACKEND", "none")  # không bao giờ để Graphify tự dò claude-cli (spec F10 §5)

ExportFormat = Literal[
    "html", "callflow_html", "obsidian", "wiki", "svg", "graphml", "cypher", "json", "markdown",
    "canvas", "tree_html", "mermaid", "svg_deterministic", "static_site",
    "handout", "pdf", "gexf",
]
FORMATS: tuple[str, ...] = get_args(ExportFormat)
TREE_HTML_TOP_K_EDGES = 12
# Chỉ các scheme của driver đồ thị được phép: chặn file://, http:// (SSRF), v.v. (spec bảo mật export/push).
PUSH_SCHEMES: frozenset[str] = frozenset({"bolt", "bolt+s", "neo4j", "neo4j+s", "redis", "rediss"})
_TARGETS = {
    "html": "{p}-graph.html",
    "callflow_html": "{p}-callflow.html",
    "obsidian": "{p}-obsidian",
    "wiki": "{p}-wiki",
    "svg": "{p}-graph.svg",
    "graphml": "{p}.graphml",
    "cypher": "{p}-cypher.txt",
    "json": "{p}-graph.json",
    "markdown": "{p}-GRAPH_REPORT.md",
    "canvas": "{p}.canvas",
    "tree_html": "{p}-tree.html",
    "mermaid": "{p}-architecture.mmd",
    "svg_deterministic": "{p}-architecture.svg",
    "static_site": "{p}-site",
    "handout": "{p}-handout.html",
    "pdf": "{p}-report.pdf",
    "gexf": "{p}.gexf",
}


@dataclass
class ExportResult:
    files: list[str]
    truncated: bool
    collapsed_edges: int = 0


def safe_name(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .")
    return cleaned or "nexgraph"


def unique_dir(target: Path) -> Path:
    """Thư mục đích chưa tồn tại: `mkdir` nguyên tử, thêm `-2`, `-3`… khi đã có (GFY-09)."""
    for index in range(1, 1001):
        candidate = target if index == 1 else target.with_name(f"{target.name}-{index}")
        try:
            candidate.mkdir()
            return candidate
        except FileExistsError:
            continue
    raise OSError(f"Không tìm được tên trống cho {target.name}")


def _cleanup_stale_tmp(base: Path) -> None:
    """Dọn `.{tên}.*.tmp` do lần xuất trước bị kill (`finally` không chạy) — chỉ tệp cũ hơn 1 giờ.

    Tệp mới hơn có thể của tiến trình khác đang ghi vào cùng thư mục nên để nguyên.
    """
    cutoff = time.time() - _TMP_MAX_AGE_SECONDS
    for path in base.parent.glob(glob.escape(f".{base.name}.") + "*.tmp"):
        try:
            if path.stat().st_mtime < cutoff:
                path.unlink(missing_ok=True)
        except OSError:
            pass  # tệp vừa bị người khác dọn hoặc không xoá được: lần xuất sau dọn tiếp


def _link_or_copy(tmp: Path, candidate: Path) -> None:
    """Đặt `tmp` vào tên `candidate` mà không đè: hard link, lùi về `O_EXCL` + chép khi FS không hỗ trợ.

    FAT32/exFAT (USB, thẻ SD) và nhiều ổ mạng/SMB không có hard link → `os.link` ném ENOTSUP/EPERM/EXDEV.
    Khi đó giữ nguyên tắc "không đè": mở tên đích bằng `O_CREAT|O_EXCL` (FileExistsError nếu ai đó vừa tạo)
    rồi chép nội dung từ tệp tạm; chép hỏng giữa chừng thì xoá tên đích vừa giữ.
    """
    try:
        os.link(tmp, candidate)
        return
    except FileExistsError:
        raise
    except OSError:
        pass  # ENOTSUP/EPERM/EXDEV/EOPNOTSUPP/EINVAL: định dạng ổ không hỗ trợ hard link
    # FileExistsError ở đây phải nổi lên cho vòng lặp chọn tên khác, nên mở trước `try` bên dưới.
    handle = os.fdopen(os.open(candidate, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644), "wb")
    try:
        with handle as dst, open(tmp, "rb") as src:
            shutil.copyfileobj(src, dst)
    except BaseException:
        candidate.unlink(missing_ok=True)  # không để lại tệp dở khi chép hỏng
        raise


_TMP_MAX_AGE_SECONDS = 3600
_TITLE_TAG = re.compile(r"<title>.*?</title>", re.S)
# Trùng mặc định `max_sections` của graphify (`write_callflow_html`); mục lục của NexGraph chừa một mục gộp.
CALFLOW_MAX_SECTIONS = 15


def write_new_file(base: Path, writer) -> Path:
    """Ghi ra tên tạm rồi đặt sang tên chưa tồn tại (hard link, hoặc `O_EXCL` + chép).

    Không đè tệp cũ và không để lại tệp 0 byte nếu writer hỏng giữa chừng (GFY-09 minor 5).
    Tệp tạm của lần xuất bị kill trước đó (`finally` không chạy) được dọn khi bắt đầu xuất.
    """
    _cleanup_stale_tmp(base)
    stem, suffix = base.stem, base.suffix
    for index in range(1, 1001):
        candidate = base if index == 1 else base.with_name(f"{stem}-{index}{suffix}")
        if candidate.exists():
            continue
        tmp = base.with_name(f".{base.name}.{uuid.uuid4().hex}.tmp")
        try:
            writer(tmp)
            _link_or_copy(tmp, candidate)  # nguyên tử, FileExistsError nếu ai đó vừa tạo
            return candidate
        except FileExistsError:
            continue
        finally:
            tmp.unlink(missing_ok=True)
    raise OSError(f"Không tìm được tên trống cho {base.name}")


def _graph_commit(store: GraphStore) -> str | None:
    """Commit HEAD lúc lập chỉ mục (indexer ghi `commit_sha`), None khi dự án không có git."""
    run = store.last_completed_run()
    return run[1] if run and run[1] else None


def _callflow_sections(bg: BridgeGraph, lang: str) -> list[dict]:
    """Mục lục callflow theo cộng đồng thật của đồ thị (`bg.labels`), không theo archetype của graphify.

    `derive_sections_from_communities` của bản vendor gộp cộng đồng vào bộ từ khoá cứng của graphify
    ("Extraction Pipeline", "CLI & Skill Installers"…) nên dự án thường bị dán nhãn sai (A3b-P1 F1).
    Truyền `sections` cho `write_callflow_html` là đủ — không phải sửa mã vendored.
    """
    from nexgraph_engine.analysis.report.i18n import community_label
    ordered = sorted(((cid, members) for cid, members in bg.communities.items() if cid != OTHER_COMMUNITY),
                     key=lambda item: (-len(item[1]), str(item[0])))
    keep = ordered[:CALFLOW_MAX_SECTIONS - 2]  # chừa chỗ cho "Tổng quan" và mục gộp
    merged = [cid for cid, _ in ordered[len(keep):]]
    if OTHER_COMMUNITY in bg.communities:
        merged.append(OTHER_COMMUNITY)
    sections = [{"id": f"community-{cid}", "name": community_label(bg.labels.get(cid) or f"Cộng đồng {cid}", lang),
                 "communities": [str(cid)]} for cid, _ in keep]
    if merged:
        sections.append({"id": "other", "name": "Khác" if lang == "vi" else "Other",
                         "communities": [str(cid) for cid in merged]})
    return sections


_EXTERNAL_CDN_ASSETS: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(
            r"""\bsrc\s*=\s*(["'])https?://(?:unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com)/[^"']*vis-network[^"']*\1""",
            re.I,
        ),
        "vis-network-9.1.6.min.js",
    ),
    (
        re.compile(
            r"""\bsrc\s*=\s*(["'])https?://(?:cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)/[^"']*mermaid[^"']*\1""",
            re.I,
        ),
        "mermaid-11.min.js",
    ),
    (
        re.compile(
            r"""\bsrc\s*=\s*(["'])https?://(?:d3js\.org|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)/[^"']*d3(?:\.v\d+)?(?:\.min)?\.js\1""",
            re.I,
        ),
        "d3.v7.min.js",
    ),
)
_SCRIPT_TAG_OPEN_RE = re.compile(r"<script\b[^>]*>", re.I)
_INTEGRITY_CORS_RE = re.compile(r"""\s+\b(?:integrity|crossorigin)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)""", re.I)


def _find_local_graph_libs_dir() -> Path | None:
    env_dir = os.environ.get("NEXGRAPH_GRAPH_PAGES_LIBS_DIR")
    if env_dir:
        p = Path(env_dir)
        if p.is_dir():
            return p
    # Khi chạy từ mã nguồn trong monorepo `nexgraph/engine/src/...`
    here = Path(__file__).resolve()
    for parent in here.parents:
        cand = parent / "apps" / "desktop" / "resources" / "graph-pages"
        if cand.is_dir():
            return cand
    return None


def _strip_external_cdn_scripts(
    target: Path,
    *,
    local_prefix: str = "./",
    copy_assets_dir: Path | None = None,
) -> None:
    """Thay mọi thẻ `<script src="https://...">` của vis-network/mermaid/d3 sang tệp cục bộ (0 CDN ngoài)."""
    text = target.read_text(encoding="utf-8")
    copied: set[str] = set()
    libs_dir = _find_local_graph_libs_dir() if copy_assets_dir is not None else None

    def _rewrite_open_tag(match: re.Match[str]) -> str:
        tag = match.group(0)
        for pat, asset_name in _EXTERNAL_CDN_ASSETS:
            if pat.search(tag):
                def _sub_src(m: re.Match[str], _asset: str = asset_name) -> str:
                    return f"src={m.group(1)}{local_prefix}{_asset}{m.group(1)}"

                tag = pat.sub(_sub_src, tag)
                tag = _INTEGRITY_CORS_RE.sub("", tag)
                copied.add(asset_name)
                break
        return tag

    updated = _SCRIPT_TAG_OPEN_RE.sub(_rewrite_open_tag, text)
    if updated != text:
        target.write_text(updated, encoding="utf-8")
    if copy_assets_dir is not None and libs_dir is not None:
        for asset_name in copied:
            src = libs_dir / asset_name
            dst = copy_assets_dir / asset_name
            if src.is_file() and not dst.exists():
                with suppress(OSError):
                    shutil.copyfile(src, dst)


def _rebrand_wiki_dir(wiki_dir: Path) -> None:
    """Thay đường dẫn thượng nguồn `Graphify-Labs/graphify` trong `index.md` wiki xuất ra bằng thương hiệu NexGraph."""
    idx = wiki_dir / "index.md"
    if not idx.is_file():
        return
    try:
        text = idx.read_text(encoding="utf-8")
    except OSError:
        return
    replaced = text.replace("https://github.com/Graphify-Labs/graphify", "NexGraph").replace(
        "[graphify](NexGraph)", "NexGraph"
    )
    if replaced != text:
        idx.write_text(replaced, encoding="utf-8")


def _retitle_html(target: Path, title: str) -> None:
    """Đặt `<title>` cho HTML do graphify sinh — `to_html` lấy tên tệp tạm làm tiêu đề (A3b-P1 F3).

    Hậu xử lý ở lớp NexGraph như `localize_callflow_html`, không thêm tham số vào mã vendored.
    Dùng callable: tên dự án có `\\`, `$`, `&`… là chuỗi thay thế hợp lệ (tên thư mục `QA\\Desktop`
    từng làm `re.subn` báo `bad escape \\D` rồi route export trả 500 — E9b-2, review-62).
    """
    text = target.read_text(encoding="utf-8")
    replacement = f"<title>{html_escape(title)}</title>"
    updated, count = _TITLE_TAG.subn(lambda _match: replacement, text, count=1)
    if count:
        target.write_text(updated, encoding="utf-8")


def validate_push_uri(uri: str) -> str:
    """Trả scheme hợp lệ của URI đẩy; ném ValueError cho mọi scheme khác (kể cả thiếu scheme)."""
    scheme = urlsplit(uri).scheme.lower()
    if scheme not in PUSH_SCHEMES:
        raise ValueError(f"Scheme không được phép: {scheme or '(thiếu)'}; cho phép: {', '.join(sorted(PUSH_SCHEMES))}")
    return scheme


class ExportCancelledError(RuntimeError):
    """Yêu cầu xuất bị hủy hoặc client ngắt kết nối trước khi công bố tệp đích."""


def export_graph(store: GraphStore, fmt: ExportFormat, scope: Scope, out_dir: Path, project_name: str,
                 *, lang: str = "en", id_mode: Literal["nexgraph", "graphify"] = "nexgraph",
                 source: SourcePolicy | None = None, root: Path | None = None,
                 project_id: str | None = None, data_dir: Path | None = None,
                 strict_quality_gate: bool = False,
                 cancel_check: Callable[[], bool] | None = None) -> ExportResult:
    from nexgraph_engine.adapters.graphify.export import export as gx
    from nexgraph_engine.analysis.export.offline_formats import (
        QualityGateBlockedError,
        build_filtered_export_data,
        has_non_overridable_errors,
    )
    from nexgraph_engine.analysis.report.i18n import check_lang
    if fmt not in FORMATS:
        raise ValueError(f"Định dạng không hỗ trợ: {fmt}")
    if cancel_check is not None and cancel_check():
        raise ExportCancelledError("Đã hủy xuất bản trước khi ghi tệp tạm.")
    lang = check_lang(lang, "en")  # HTML callflow theo ngôn ngữ của lần xuất (M2, review 23/11)
    effective_id_mode: Literal["nexgraph", "graphify"] = id_mode if fmt == "json" else "nexgraph"

    if strict_quality_gate:
        data = build_filtered_export_data(
            store,
            scope=scope,
            root=root,
            project_id=project_id,
            project_name=project_name,
            data_dir=data_dir,
            source=source,
            lang="vi" if lang == "vi" else "en",
        )
        gate = data.manifest["quality_gate"]
        if gate["fail_closed_blocked"] or has_non_overridable_errors(gate):
            raise QualityGateBlockedError("Cổng chất lượng sơ đồ (I04) đã chặn xuất bản.", gate)

    if cancel_check is not None and cancel_check():
        raise ExportCancelledError("Đã hủy xuất bản trước khi ghi staging.")

    directory = fmt in ("obsidian", "wiki", "static_site")
    base = Path(out_dir) / _TARGETS[fmt].format(p=safe_name(project_name))
    if directory:
        target = unique_dir(base)
        try:
            truncated, collapsed = _write(
                store, fmt, scope, target, project_name, gx,
                lang=lang, id_mode=effective_id_mode, source=source,
                root=root, project_id=project_id, data_dir=data_dir,
            )
            if cancel_check is not None and cancel_check():
                raise ExportCancelledError("Đã hủy xuất bản trước khi công bố thư mục đích.")
            return ExportResult([str(target)], truncated, collapsed)
        except BaseException:
            shutil.rmtree(target, ignore_errors=True)  # không để lại thư mục dở dang
            raise
    # Tệp đã tồn tại thì chọn tên mới; ghi tạm rồi link nên không đè và không để lại tệp 0 byte.
    holder: dict[str, int | bool] = {}

    def writer(tmp: Path) -> None:
        truncated, collapsed = _write(
            store, fmt, scope, tmp, project_name, gx,
            lang=lang, id_mode=effective_id_mode, source=source,
            root=root, project_id=project_id, data_dir=data_dir,
        )
        if cancel_check is not None and cancel_check():
            raise ExportCancelledError("Đã hủy xuất bản trước khi công bố tệp đích.")
        holder["truncated"] = truncated
        holder["collapsed_edges"] = collapsed

    target = write_new_file(base, writer)
    return ExportResult([str(target)], bool(holder["truncated"]), int(holder.get("collapsed_edges", 0)))


_WIKI_LINK_RE = re.compile(r'href="([^"]+?)\.md(#|")')
_WIKI_CSS = (
    "body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:56rem;padding:0 1rem;line-height:1.6}"
    "code{background:rgba(127,127,127,.18);padding:.1em .3em;border-radius:.3em}pre{overflow:auto}"
    "table{border-collapse:collapse}td,th{border:1px solid rgba(127,127,127,.4);padding:.2em .5em}"
)


def _render_wiki_html(wiki_dir: Path) -> None:
    """Dựng bản `.html` cạnh mỗi bài wiki `.md` (giữ nguyên .md gốc); HTML thô trong md bị escape, liên kết .md đổi sang .html."""
    from markdown_it import MarkdownIt

    md = MarkdownIt("commonmark", {"html": False, "linkify": False, "typographer": False})
    for md_file in sorted(wiki_dir.glob("*.md")):
        body = _WIKI_LINK_RE.sub(r'href="\1.html\2', md.render(md_file.read_text(encoding="utf-8")))
        title = html_escape(md_file.stem)
        (md_file.with_suffix(".html")).write_text(
            "<!DOCTYPE html>\n"
            f'<html lang="vi"><head><meta charset="utf-8"><title>{title}</title>'
            f"<style>{_WIKI_CSS}</style></head><body>{body}</body></html>\n",
            encoding="utf-8",
        )


def _static_site_index(project_name: str, callflow_name: str) -> str:
    """Trang gốc của site tĩnh: chỉ liên kết tương đối trong thư mục, không tài nguyên ngoài."""
    title = html_escape(project_name)
    return (
        "<!DOCTYPE html>\n"
        f'<html lang="vi"><head><meta charset="utf-8"><title>{title} — NexGraph</title>'
        f"<style>{_WIKI_CSS}</style></head><body>"
        f"<h1>{title}</h1><ul>"
        '<li><a href="wiki/index.html">Wiki tri thức</a></li>'
        '<li><a href="graph.html">Đồ thị tương tác</a></li>'
        f'<li><a href="{html_escape(callflow_name)}">Luồng gọi</a></li>'
        "</ul></body></html>\n"
    )


def _write_offline_or_arch(
    store: GraphStore,
    fmt: ExportFormat,
    scope: Scope,
    target: Path,
    project_name: str,
    *,
    lang: str,
    source: SourcePolicy | None,
    root: Path | None,
    project_id: str | None,
    data_dir: Path | None,
) -> tuple[bool, int]:
    if fmt in ("handout", "pdf", "gexf"):
        from nexgraph_engine.analysis.export.offline_formats import (
            build_filtered_export_data,
            render_offline_gexf,
            render_offline_handout,
            render_offline_pdf,
        )

        data = build_filtered_export_data(
            store,
            scope=scope,
            root=root,
            project_id=project_id,
            project_name=project_name,
            data_dir=data_dir,
            source=source,
            lang="vi" if lang == "vi" else "en",
        )
        if fmt == "handout":
            target.write_text(render_offline_handout(data), encoding="utf-8")
        elif fmt == "pdf":
            target.write_bytes(render_offline_pdf(data))
        else:
            target.write_text(render_offline_gexf(data), encoding="utf-8")
        return False, 0
    from nexgraph_engine.analysis.arch.builder import build_view
    from nexgraph_engine.analysis.export.mermaid_arch import render_mermaid_arch
    from nexgraph_engine.analysis.export.svg_deterministic import render_deterministic_svg

    parent = scope.value if scope.kind == "community" else None
    keep_file = source.allows if source is not None else None
    view = build_view(store.conn, parent, commit_sha=_graph_commit(store), keep_file=keep_file)
    if fmt == "mermaid":
        target.write_text(render_mermaid_arch(view, project_name, lang=lang), encoding="utf-8")
    else:
        target.write_text(
            render_deterministic_svg(view, project_name, conn=store.conn, lang=lang),
            encoding="utf-8",
        )
    return False, 0


def _write(store: GraphStore, fmt: ExportFormat, scope: Scope, target: Path, project_name: str, gx,
           lang: str = "en", id_mode: Literal["nexgraph", "graphify"] = "nexgraph",
           source: SourcePolicy | None = None, root: Path | None = None,
           project_id: str | None = None, data_dir: Path | None = None) -> tuple[bool, int]:
    if fmt in ("handout", "pdf", "gexf", "mermaid", "svg_deterministic"):
        return _write_offline_or_arch(
            store, fmt, scope, target, project_name,
            lang=lang, source=source, root=root, project_id=project_id, data_dir=data_dir,
        )
    keep_file = source.allows if source is not None else None
    bg = build_nx(store, scope, keep_file=keep_file, id_mode=id_mode)
    if fmt == "markdown":
        from nexgraph_engine.analysis.report.build import lessons_for_report, render_report_markdown
        files = store.stats()["files"] if scope.kind == "all" else len({
            node["source_file"] for _, node in bg.G.nodes(data=True) if node["source_file"]
        })
        allowed = None if scope.kind == "all" else set(bg.G.nodes())
        lessons_data = lessons_for_report(store, allowed_nodes=allowed)
        target.write_text(
            render_report_markdown(bg, project_name, files, lang=lang, lessons_data=lessons_data),
            encoding="utf-8",
        )
    elif fmt == "html":
        from nexgraph_engine.adapters.graphify.export import to_html
        from nexgraph_engine.analysis.report.i18n import community_label
        labels = {cid: community_label(name, lang) for cid, name in bg.labels.items()}
        to_html(bg.G, bg.communities, str(target), community_labels=labels, node_limit=scope.limit)
        _retitle_html(target, f"{project_name} — NexGraph")
        _strip_external_cdn_scripts(target, local_prefix="./", copy_assets_dir=target.parent)
    elif fmt == "callflow_html":
        if bg.G.number_of_nodes() == 0:
            raise ValueError("Đồ thị chưa có nút nào để xuất callflow HTML")
        _write_callflow_from_bridge(
            bg, store, target, project_name, lang=lang, local_script_src="./mermaid-11.min.js",
            copy_assets_dir=target.parent,
        )
    elif fmt == "obsidian":
        gx.to_obsidian(bg.G, bg.communities, str(target), community_labels=bg.labels, cohesion=bg.cohesion)
        gx.to_canvas(bg.G, bg.communities, str(target / "graph.canvas"), community_labels=bg.labels)
    elif fmt == "canvas":
        from nexgraph_engine.adapters.graphify.export import to_canvas
        from nexgraph_engine.analysis.report.i18n import community_label
        labels = {cid: community_label(name, lang) for cid, name in bg.labels.items()}
        to_canvas(bg.G, bg.communities, str(target), community_labels=labels)
    elif fmt == "tree_html":
        from nexgraph_engine.adapters.graphify.export import write_tree_html
        from nexgraph_engine.analysis.report.i18n import community_label
        labels = {cid: community_label(name, lang) for cid, name in bg.labels.items()}
        bg_localized = BridgeGraph(G=bg.G, communities=bg.communities, labels=labels,
                                   cohesion=bg.cohesion, truncated=bg.truncated)
        with tempfile.TemporaryDirectory(prefix="nexgraph-tree-") as d:
            graph_json = Path(d) / "graph.json"
            write_graph_json(bg_localized, graph_json, project_name=project_name,
                             built_at_commit=_graph_commit(store))
            write_tree_html(graph_json, target, project_label=project_name, top_k_edges=TREE_HTML_TOP_K_EDGES)
        _retitle_html(target, f"{project_name} — NexGraph")
        _strip_external_cdn_scripts(target, local_prefix="./", copy_assets_dir=target.parent)
    elif fmt == "wiki":
        if bg.G.number_of_nodes() == 0 or not bg.communities:
            raise ValueError("Đồ thị chưa có cộng đồng nào để xuất wiki")
        from nexgraph_engine.adapters.graphify.analysis import god_nodes
        from nexgraph_engine.adapters.graphify.analysis import to_wiki
        to_wiki(bg.G, bg.communities, target, community_labels=bg.labels, cohesion=bg.cohesion,
                god_nodes_data=god_nodes(bg.G))
        _rebrand_wiki_dir(target)
    elif fmt == "static_site":
        if bg.G.number_of_nodes() == 0 or not bg.communities:
            raise ValueError("Đồ thị chưa có cộng đồng nào để xuất static_site")
        # Site tri thức tĩnh (Đợt 4): wiki (md gốc + bản html dựng tại chỗ), đồ thị và luồng gọi
        # trong một thư mục; index.html chỉ chứa liên kết tương đối, 0 CDN ngoài.
        from nexgraph_engine.adapters.graphify.analysis import god_nodes
        from nexgraph_engine.adapters.graphify.analysis import to_wiki
        from nexgraph_engine.adapters.graphify.export import to_html
        wiki_dir = target / "wiki"
        to_wiki(bg.G, bg.communities, wiki_dir, community_labels=bg.labels, cohesion=bg.cohesion,
                god_nodes_data=god_nodes(bg.G))
        _rebrand_wiki_dir(wiki_dir)
        _render_wiki_html(wiki_dir)
        to_html(bg.G, bg.communities, str(target / "graph.html"), community_labels=bg.labels,
                node_limit=scope.limit)
        _retitle_html(target / "graph.html", f"{project_name} — NexGraph")
        _strip_external_cdn_scripts(target / "graph.html", local_prefix="./", copy_assets_dir=target)
        callflow_name = f"{safe_name(project_name)}-callflow.html"
        _write_callflow_from_bridge(
            bg, store, target / callflow_name, project_name, lang=lang,
            local_script_src="./mermaid-11.min.js", copy_assets_dir=target,
        )
        (target / "index.html").write_text(_static_site_index(project_name, callflow_name), encoding="utf-8")
    elif fmt == "svg":
        gx.to_svg(bg.G, bg.communities, str(target), community_labels=bg.labels)
    elif fmt == "graphml":
        gx.to_graphml(bg.G, bg.communities, str(target))
    elif fmt == "cypher":
        gx.to_cypher(bg.G, str(target))
    elif fmt == "json":
        write_graph_json(bg, target)
    return bg.truncated, bg.collapsed_edges


def _write_callflow_from_bridge(bg: BridgeGraph, store: GraphStore, target: Path, project_name: str, *,
                                 lang: str = "en",
                                 local_script_src: str = "/_libs/mermaid-11.min.js",
                                 copy_assets_dir: Path | None = None) -> None:
    from nexgraph_engine.adapters.graphify.analysis import write_callflow_html
    from nexgraph_engine.analysis.export.callflow_flow import apply_callflow_flow
    from nexgraph_engine.analysis.export.callflow_i18n import localize_callflow_html
    from nexgraph_engine.analysis.export.callflow_security import harden_callflow_html
    from nexgraph_engine.analysis.report.i18n import community_label

    sections = _callflow_sections(bg, lang)
    localized_labels = {str(cid): community_label(name, lang) for cid, name in bg.labels.items()}
    with tempfile.TemporaryDirectory(prefix="nexgraph-callflow-") as d:
        graph = Path(d) / "graph.json"
        write_graph_json(bg, graph, project_name=project_name, built_at_commit=_graph_commit(store))
        labels = Path(d) / "labels.json"
        labels.write_text(json.dumps(localized_labels, ensure_ascii=False), encoding="utf-8")
        options: dict = {"labels": labels, "output": target, "lang": lang}
        if sections:  # graphify tự thêm mục "Tổng quan"; không có cộng đồng nào thì để nó tự suy
            sections_path = Path(d) / "sections.json"
            sections_path.write_text(json.dumps(sections, ensure_ascii=False), encoding="utf-8")
            options["sections"] = sections_path
        write_callflow_html(None, graph=graph, **options)
    html = target.read_text(encoding="utf-8")
    if lang == "vi":  # graphify chỉ có zh/en: dịch ở lớp NexGraph, không sửa mã vendored
        html = localize_callflow_html(html, lang)
    # Mục lục theo cộng đồng thật: bỏ luồng/mũi tên mà fallback của vendor suy từ thứ tự mục (E9b-1).
    html = apply_callflow_flow(html, bg, sections, lang)
    # H-05: khoá Mermaid strict + htmlLabels=false + thoát hai lần trong khối Mermaid + CSP meta (0 CDN).
    html = harden_callflow_html(html, local_script_src=local_script_src)
    target.write_text(html, encoding="utf-8")
    if copy_assets_dir is not None:
        libs_dir = _find_local_graph_libs_dir()
        if libs_dir is not None:
            src = libs_dir / "mermaid-11.min.js"
            dst = copy_assets_dir / "mermaid-11.min.js"
            if src.is_file() and not dst.exists():
                with suppress(OSError):
                    shutil.copyfile(src, dst)


def write_pipeline_graph_json(store: GraphStore, out_dir: Path, project_name: str, *,
                              id_mode: Literal["nexgraph", "graphify"] = "graphify",
                              lang: str = "vi", built_at_commit: str | None = None) -> Path | None:
    """F1: dựng lại riêng `graph.json` từ SQLite (dùng khi tệp xuất Graphify bị mất).

    `id_mode="graphify"` giữ đúng hệ ID của lần nhập Graphify để MCP/công cụ ngoài không thấy
    ID nội bộ của đường nhóm; trả `None` khi đồ thị rỗng.
    """
    from nexgraph_engine.analysis.report.i18n import community_label

    bg = build_nx(store, Scope(limit=EXPORT_NODE_LIMIT), id_mode=id_mode)
    if bg.G.number_of_nodes() == 0:
        return None
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    labels = {cid: community_label(name, lang) for cid, name in bg.labels.items()}
    bg_localized = BridgeGraph(G=bg.G, communities=bg.communities, labels=labels,
                               cohesion=bg.cohesion, truncated=bg.truncated)
    commit = built_at_commit if built_at_commit is not None else _graph_commit(store)
    target = out / "graph.json"
    _replace_atomic(target, lambda tmp: write_graph_json(
        bg_localized, tmp, project_name=project_name, built_at_commit=commit))
    return target


def write_pipeline_graph_html(store: GraphStore, out_dir: Path, project_name: str, *, lang: str = "vi") -> bool:
    """Dựng lại `.nexgraph/graph.html` từ SQLite một cách nguyên tử (ghi tệp tạm rồi `os.replace`, BUG-06)."""
    from nexgraph_engine.adapters.graphify.export import to_html
    from nexgraph_engine.analysis.report.i18n import community_label

    bg = build_nx(store, Scope(limit=EXPORT_NODE_LIMIT))
    if bg.G.number_of_nodes() == 0:
        return False
    labels = {cid: community_label(name, lang) for cid, name in bg.labels.items()}
    target = Path(out_dir) / "graph.html"
    written = False

    def _write(tmp: Path) -> None:
        nonlocal written
        written = bool(to_html(bg.G, bg.communities, str(tmp), community_labels=labels, node_limit=EXPORT_NODE_LIMIT))
        if not written:
            raise RuntimeError("to_html không ghi tệp")
        _retitle_html(tmp, f"{project_name} — NexGraph")
        _strip_external_cdn_scripts(tmp, local_prefix="/_libs/")

    try:
        _replace_atomic(target, _write)
    except RuntimeError:
        return False
    return written


def write_pipeline_callflow_html(store: GraphStore, out_dir: Path, project_name: str, *, lang: str = "vi") -> Path | None:
    """Dựng lại `.nexgraph/<tên>-callflow.html` theo cộng đồng thật + tiếng Việt (không dùng archetype vendor)."""
    bg = build_nx(store, Scope(limit=EXPORT_NODE_LIMIT))
    if bg.G.number_of_nodes() == 0:
        return None
    out = Path(out_dir)
    target = out / f"{safe_name(project_name)}-callflow.html"
    tmp = out / f".{target.name}.{uuid.uuid4().hex}.tmp"
    try:
        _write_callflow_from_bridge(bg, store, tmp, project_name, lang=lang)
        for stale in out.glob("*-callflow.html"):
            if stale != target:
                stale.unlink(missing_ok=True)
        os.replace(tmp, target)
        return target
    finally:
        tmp.unlink(missing_ok=True)


def _replace_atomic(target: Path, writer) -> None:
    """Ghi ra tệp tạm cùng thư mục rồi `os.replace` để desktop không bao giờ đọc phải trang ghi dở."""
    tmp = target.with_name(f".{target.name}.{uuid.uuid4().hex}.tmp")
    try:
        writer(tmp)
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)


class PagesIncompleteError(RuntimeError):
    """F3: bộ trang dựng thiếu tệp bắt buộc — không được công bố một phần."""

    def __init__(self, message: str, warnings: list[str] | None = None) -> None:
        super().__init__(message)
        self.warnings = list(warnings or [])


def write_pipeline_pages(store: GraphStore, out_dir: Path, project_name: str, *, lang: str = "vi",
                         id_mode: Literal["nexgraph", "graphify"] = "nexgraph") -> list[str]:
    """Dựng trọn bộ trang Sơ đồ + `graph.json` + `GRAPH_TREE.html` từ SQLite trong MỘT lần `build_nx` (P2 & P3).

    F3: chỉ trả về khi **đủ cả bốn** tệp (`graph.json`, `graph.html`, `*-callflow.html`, `GRAPH_TREE.html`)
    và đều đọc được. Thiếu/lỗi bất kỳ bước nào thì ném `PagesIncompleteError` sau khi dọn tệp dở trong
    staging, để caller giữ nguyên bộ hoàn chỉnh gần nhất thay vì công bố một bộ trộn.
    """
    from nexgraph_engine.adapters.graphify.export import to_html, write_tree_html
    from nexgraph_engine.analysis.report.i18n import community_label

    bg = build_nx(store, Scope(limit=EXPORT_NODE_LIMIT), id_mode=id_mode)
    if bg.G.number_of_nodes() == 0:
        raise PagesIncompleteError("Đồ thị rỗng: chưa có bộ trang hoàn chỉnh")
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    labels = {cid: community_label(name, lang) for cid, name in bg.labels.items()}
    bg_localized = BridgeGraph(G=bg.G, communities=bg.communities, labels=labels,
                               cohesion=bg.cohesion, truncated=bg.truncated)
    commit = _graph_commit(store)
    errors: list[str] = []
    graph_json = out / "graph.json"
    graph_html = out / "graph.html"
    callflow_target = out / f"{safe_name(project_name)}-callflow.html"
    tree_target = out / "GRAPH_TREE.html"

    try:
        _replace_atomic(graph_json, lambda tmp: write_graph_json(
            bg_localized, tmp, project_name=project_name, built_at_commit=commit))
    except Exception as exc:
        errors.append(f"Không dựng được graph.json từ SQLite: {exc}")

    try:
        def _write_html(tmp: Path) -> None:
            written = to_html(bg.G, bg.communities, str(tmp), community_labels=labels, node_limit=EXPORT_NODE_LIMIT)
            if not written:
                raise RuntimeError("to_html không ghi tệp")
            _retitle_html(tmp, f"{project_name} — NexGraph")
            _strip_external_cdn_scripts(tmp, local_prefix="/_libs/")

        _replace_atomic(graph_html, _write_html)
    except Exception as exc:
        errors.append(f"Không dựng được graph.html đủ cộng đồng: {exc}")

    try:
        def _write_callflow(tmp: Path) -> None:
            _write_callflow_from_bridge(bg, store, tmp, project_name, lang=lang)

        _replace_atomic(callflow_target, _write_callflow)
    except Exception as exc:
        errors.append(f"Không dựng được trang luồng gọi: {exc}")

    if not errors:
        try:
            _replace_atomic(
                tree_target,
                lambda tmp: write_tree_html(
                    graph_json, tmp, project_label=project_name, top_k_edges=TREE_HTML_TOP_K_EDGES
                ),
            )
        except Exception as exc:
            errors.append(f"Không dựng được GRAPH_TREE.html: {exc}")

    if not errors:
        for path, label in ((graph_json, "graph.json"), (graph_html, "graph.html"),
                            (callflow_target, "trang luồng gọi"), (tree_target, "GRAPH_TREE.html")):
            if not path.is_file() or path.is_symlink() or path.stat().st_size == 0:
                errors.append(f"Thiếu {label} trong bộ trang dựng ra")
        if not errors:
            try:
                data = json.loads(graph_json.read_text(encoding="utf-8"))
                if not isinstance(data, dict) or not isinstance(data.get("nodes", []), list):
                    errors.append("graph.json không đúng định dạng node-link")
            except (OSError, ValueError) as exc:
                errors.append(f"graph.json không đọc được: {exc}")

    if errors:
        # Không để lại nửa bộ trong staging: caller bỏ cả thư mục này và giữ bộ cũ.
        for path in (graph_json, graph_html, callflow_target, tree_target):
            with suppress(OSError):
                path.unlink(missing_ok=True)
        raise PagesIncompleteError("; ".join(errors), warnings=errors)

    return []


def push_graph(store: GraphStore, target: Literal["neo4j", "falkordb"], uri: str, user: str | None,
               password: str | None, scope: Scope) -> dict:
    """Mật khẩu chỉ dùng cho lần đẩy này; không lưu, không ghi log (spec F10 §4.3)."""
    validate_push_uri(uri)  # chặn file://, http(s)://... trước khi đưa URI cho driver
    from nexgraph_engine.adapters.graphify.export import push_to_falkordb, push_to_neo4j
    bg = build_nx(store, scope)
    if target == "neo4j":
        counts = push_to_neo4j(bg.G, uri, user or "neo4j", password or "", communities=bg.communities)
    else:
        counts = push_to_falkordb(bg.G, uri, user, password, communities=bg.communities)
    return {"nodes": counts.get("nodes", 0), "edges": counts.get("edges", 0), "truncated": bg.truncated}
