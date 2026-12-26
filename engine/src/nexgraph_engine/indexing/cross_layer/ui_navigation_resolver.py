"""Bộ phân giải UI & điều hướng tĩnh đa framework (M3-A, 0 USD, tất định).

Hỗ trợ 6 họ framework UI/Mobile:
1. React Router (`<Route>`, `createBrowserRouter`, `useNavigate`/`navigate`, `<Link to>`)
2. Next.js (App Router `app/**/page.*`, Pages Router `pages/**/*`, `<Link href>`, `router.push`)
3. Vue Router & Vue SFC (`createRouter`, `routes`, `<router-link>`, `router.push`, `<template>`)
4. Flutter (`go_router` `GoRoute`/`context.go`, `Navigator.push`/`pushNamed`, `MaterialApp`, `GetX`)
5. Android Navigation / Compose (`NavHost`/`composable`, `navController.navigate`, XML `<fragment>`/`<action>`)
6. SwiftUI (`NavigationStack`/`NavigationLink`/`.navigationDestination`)

Mọi nút `screen`/`widget` và cạnh `NAVIGATES_TO`/`COMPOSES` đều bảo toàn RB10, RB11, RB12, RB16, RB22.
"""
from __future__ import annotations

import json
import posixpath
import re
import sqlite3
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping
from dataclasses import replace
from pathlib import Path
from typing import Any

from nexgraph_engine.core.ids import node_id
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.core.text.sanitize import escape_display_identifier
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node
from nexgraph_engine.indexing.cross_layer.ui_nav.common import (
    _CompIntent,
    _NavIntent,
    _SKIP_DIR_NAMES,
    _ScreenDecl,
    _SymbolIndex,
    _UI_SCAN_LANGS,
    _UiCollector,
    _lang_family,
    _normalize_rel,
    _normalize_route,
    _read_text_safe,
)
from nexgraph_engine.indexing.index.discovery import is_test_path
from nexgraph_engine.indexing.cross_layer.ui_nav.web import _extract_react_and_next, _extract_vue_router_and_sfc, _is_nextjs_repo
from nexgraph_engine.indexing.cross_layer.ui_nav.flutter import _extract_flutter_ui
from nexgraph_engine.indexing.cross_layer.ui_nav.android import _COMPOSE_FUN_RE, _extract_android_code, _extract_android_nav_xml
from nexgraph_engine.indexing.cross_layer.ui_nav.swiftui import _SWIFT_VIEW_STRUCT_RE, _extract_swiftui


def _match_route(target_route: str, route_to_screen: dict[str, tuple[str, str]]) -> tuple[tuple[str, str] | None, Confidence]:
    norm = _normalize_route(target_route)
    if norm in route_to_screen:
        return route_to_screen[norm], Confidence.EXTRACTED
    # Khớp segment literal với segment tham số `{}` (vd `/tours/42` <-> `/tours/{}`)
    t_parts = [p for p in norm.split("/") if p]
    for pattern, key in sorted(route_to_screen.items()):
        p_parts = [p for p in pattern.split("/") if p]
        if len(p_parts) != len(t_parts):
            continue
        if all(pp == tp or pp == "{}" or tp == "{}" for pp, tp in zip(p_parts, t_parts, strict=True)):
            return key, Confidence.INFERRED
    return None, Confidence.INFERRED


def _build_screen_node(
    decl: _ScreenDecl,
    sid: str,
    unresolved_navs: list[dict[str, Any]] | None = None,
) -> Node:
    meta: dict[str, Any] = {"framework": decl.framework, "screen": decl.name}
    if decl.route_path is not None:
        meta["route_path"] = decl.route_path
    if decl.route_name is not None:
        meta["route_name"] = decl.route_name
    if unresolved_navs:
        meta["unresolved_navigation"] = unresolved_navs
    return Node(
        id=sid,
        kind=NodeKind.SCREEN,
        label=decl.name[:255],
        qualified_name=decl.qname[:1024],
        file=decl.rel,
        line_start=decl.line_start,
        line_end=decl.line_end,
        origin=Origin.RESOLVER,
        signature=decl.route_path[:2000] if decl.route_path else None,
        doc=json.dumps(meta, ensure_ascii=False, sort_keys=True),
        id_graphify=compute_id_graphify(decl.rel, decl.qname, NodeKind.SCREEN),
    )


def _anchor_source(
    collector: _UiCollector,
    screen_ids: dict[tuple[str, str], str],
    widget_ids: dict[tuple[str, str], str],
    rel: str,
    line: int,
    hint: str | None,
) -> tuple[str | None, int]:
    if hint and (rel, hint) in screen_ids:
        sdecl = collector.screens[(rel, hint)]
        return screen_ids[(rel, hint)], min(max(line, sdecl.line_start), sdecl.line_end)
    if hint and (rel, hint) in widget_ids:
        wdecl = collector.widgets.get((rel, hint))
        if wdecl is not None:
            return widget_ids[(rel, hint)], min(max(line, wdecl.line_start), wdecl.line_end)
    enc = collector.sym_index.enclosing_at(rel, line)
    if enc is not None:
        if (rel, enc.name) in screen_ids:
            sdecl = collector.screens[(rel, enc.name)]
            return screen_ids[(rel, enc.name)], min(max(line, sdecl.line_start), sdecl.line_end)
        owner = enc.name.split(".", 1)[0]
        if (rel, owner) in screen_ids:
            sdecl = collector.screens[(rel, owner)]
            return screen_ids[(rel, owner)], min(max(line, sdecl.line_start), sdecl.line_end)
    containing = [
        (key, sdecl)
        for key, sdecl in collector.screens.items()
        if key[0] == rel and sdecl.line_start <= line <= sdecl.line_end and key in screen_ids
    ]
    if containing:
        key, sdecl = min(containing, key=lambda item: (item[1].line_end - item[1].line_start, item[1].line_start))
        return screen_ids[key], line
    if enc is not None:
        return enc.nid, min(max(line, enc.start), enc.end)
    fid = collector.sym_index.file_ids.get(rel)
    return (fid, max(1, line)) if fid is not None else (None, max(1, line))


def _resolve_nav_target(
    collector: _UiCollector,
    nav: _NavIntent,
    screen_ids: dict[tuple[str, str], str],
) -> tuple[str | None, Confidence]:
    target_key: tuple[str, str] | None = None
    conf = nav.confidence
    if nav.target_route_name and nav.target_route_name in collector.route_name_to_screen:
        target_key = collector.route_name_to_screen[nav.target_route_name]
    elif nav.target_route:
        target_key, matched_conf = _match_route(nav.target_route, collector.route_to_screen)
        if target_key is not None:
            conf = matched_conf
    if target_key is None and nav.target_screen_name:
        cands = collector.screen_by_name.get(nav.target_screen_name, [])
        if cands:
            target_key = cands[0]
    # Không đoán hay tự bịa nút màn hình mới khi đích điều hướng không giải được.
    return (screen_ids.get(target_key) if target_key else None), conf


def _emit_declared_nodes(
    collector: _UiCollector,
    existing_ids: set[str],
    new_nodes: list[Node],
    edges: list[Edge],
    unresolved_by_screen: dict[tuple[str, str], list[dict[str, Any]]] | None = None,
) -> tuple[dict[tuple[str, str], str], dict[tuple[str, str], str]]:
    screen_ids: dict[tuple[str, str], str] = {}
    widget_ids: dict[tuple[str, str], str] = {}

    for key, decl in sorted(collector.screens.items()):
        fid = collector.sym_index.file_ids.get(decl.rel)
        if fid is None:
            continue
        sid = node_id(decl.rel, decl.qname, NodeKind.SCREEN)
        screen_ids[key] = sid
        if sid not in existing_ids:
            existing_ids.add(sid)
            new_nodes.append(_build_screen_node(decl, sid, (unresolved_by_screen or {}).get(key)))
            edges.append(Edge(source=fid, target=sid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))
        if decl.backing_nid and decl.backing_nid != sid and decl.backing_nid in existing_ids:
            edges.append(
                Edge(
                    source=sid,
                    target=decl.backing_nid,
                    type=EdgeType.COMPOSES,
                    subtype=f"ui.{decl.framework}.backing",
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.95,
                    origin=Origin.RESOLVER,
                    line=decl.line_start,
                )
            )

    for key, wdecl in sorted(collector.widgets.items()):
        ast_w = collector.sym_index.ast_widgets.get(key)
        if ast_w is not None:
            widget_ids[key] = ast_w.nid
            continue
        fid = collector.sym_index.file_ids.get(wdecl.rel)
        if fid is None:
            continue
        wid = node_id(wdecl.rel, wdecl.qname, NodeKind.WIDGET)
        widget_ids[key] = wid
        if wid not in existing_ids:
            existing_ids.add(wid)
            meta = {"framework": wdecl.framework, "widget": wdecl.name}
            new_nodes.append(
                Node(
                    id=wid,
                    kind=NodeKind.WIDGET,
                    label=wdecl.name[:255],
                    qualified_name=wdecl.qname[:1024],
                    file=wdecl.rel,
                    line_start=wdecl.line_start,
                    line_end=wdecl.line_end,
                    origin=Origin.RESOLVER,
                    doc=json.dumps(meta, ensure_ascii=False, sort_keys=True),
                    id_graphify=compute_id_graphify(wdecl.rel, wdecl.qname, NodeKind.WIDGET),
                )
            )
            edges.append(Edge(source=fid, target=wid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))

    return screen_ids, widget_ids


def _dir_distance(src_rel: str, dst_rel: str) -> tuple[int, str]:
    src_parts = posixpath.dirname(src_rel).split("/") if "/" in src_rel else []
    dst_parts = posixpath.dirname(dst_rel).split("/") if "/" in dst_rel else []
    common = 0
    for a, b in zip(src_parts, dst_parts, strict=False):
        if a == b:
            common += 1
        else:
            break
    return ((len(src_parts) - common) + (len(dst_parts) - common), dst_rel)


def _resolve_comp_target(
    collector: _UiCollector,
    comp: _CompIntent,
    screen_ids: dict[tuple[str, str], str],
    widget_ids: dict[tuple[str, str], str],
) -> str | None:
    src_fam = _lang_family(comp.src_rel)
    imports = collector.js_imports.get(comp.src_rel, {})
    imp_rel = imports.get(comp.target_name)

    if comp.target_is_screen:
        cands = [
            k for k in collector.screen_by_name.get(comp.target_name, [])
            if src_fam is None or _lang_family(k[0]) == src_fam
        ]
        if cands:
            for k in cands:
                if k[0] == comp.src_rel or (imp_rel and k[0] == imp_rel):
                    return screen_ids.get(k)
            best = min(cands, key=lambda k: _dir_distance(comp.src_rel, k[0]))
            return screen_ids.get(best)

    matching_widgets = [
        (key, wid)
        for key, wid in widget_ids.items()
        if key[1] == comp.target_name and (src_fam is None or _lang_family(key[0]) == src_fam)
    ]
    if not matching_widgets:
        return None
    for key, wid in matching_widgets:
        if key[0] == comp.src_rel:
            return wid
    if imp_rel:
        for key, wid in matching_widgets:
            if key[0] == imp_rel:
                return wid
    best_key, best_wid = min(matching_widgets, key=lambda item: _dir_distance(comp.src_rel, item[0][0]))
    return best_wid


_SVELTE_PAGE_RE = re.compile(r"(?:^|/)(?:src/)?routes(?P<subpath>(?:/[^/]+)*)/\+page\.svelte$")
_SVELTE_SCRIPT_RE = re.compile(r"<script\b[^>]*>([\s\S]*?)</script>", re.IGNORECASE)
_SVELTE_STYLE_RE = re.compile(r"<style\b[^>]*>([\s\S]*?)</style>", re.IGNORECASE)
_SVELTE_GOTO_STR_RE = re.compile(r"""\bgoto\s*\(\s*(['"`])([^'"`$]+)\1""")
_SVELTE_LINK_HREF_RE = re.compile(r"""<a\b[^>]*?\bhref\s*=\s*(['"])([^'"]+)\1""")
_SVELTE_TAG_RE = re.compile(r"<([A-Z][A-Za-z0-9_]*)\b(?:\s|/|>)")

# Dynamic navigation expression patterns across frameworks
_DYN_NAV_CALL_RE = re.compile(
    r"""\b(?:navigate|goto|router\.(?:push|replace)|history\.(?:push|replace)|\$?router\.(?:push|replace)|context\.(?:go|push)|navController\.navigate)\s*\(\s*([^)\n,;]+)"""
)
_DYN_FLUTTER_NAMED_RE = re.compile(r"""\bNavigator\.pushNamed\s*\(\s*[^,\n]+,\s*([^)\n,]+)""")
_DYN_JSX_LINK_RE = re.compile(r"""<(?:Link|NavLink|Navigate|a)\b[^>]*?\b(?:to|href)\s*=\s*\{\s*([^}\n]+)\s*\}""")
_STATIC_STR_RE = re.compile(r"""^(['"])([^'"`]*)\1$""")
_TEMPLATE_LIT_RE = re.compile(r"""^`([^`]*)`$""")
_TEMPLATE_EXPR_RE = re.compile(r"""\$\{([^}]+)\}""")
_INT_LIT_RE = re.compile(r"""^[+-]?\d+$""")


def _svelte_component_name(rel: str) -> str:
    base = posixpath.basename(rel).rsplit(".", 1)[0]
    if base == "+page":
        parent = posixpath.basename(posixpath.dirname(rel))
        if not parent or parent == "routes":
            return "RootPage"
        clean = re.sub(r"[\[\]()]", "", parent)
        return (clean[:1].upper() + clean[1:] if clean else "Index") + "Page"
    return base[:1].upper() + base[1:] if base else "SvelteComponent"


def _svelte_page_route(rel: str) -> str | None:
    m = _SVELTE_PAGE_RE.search(rel)
    if not m:
        return None
    sub = m.group("subpath") or ""
    segs: list[str] = []
    for s in sub.split("/"):
        if not s or (s.startswith("(") and s.endswith(")")):
            continue
        if s.startswith("[") and s.endswith("]"):
            segs.append("{}")
        else:
            segs.append(s)
    return "/" + "/".join(segs)


def _extract_svelte_ui(collector: _UiCollector, rel: str, text: str) -> None:
    collector.index_js_imports(rel, text)
    sym_idx = collector.sym_index
    imports = collector.js_imports.get(rel, {})
    comp_name = _svelte_component_name(rel)
    page_route = _svelte_page_route(rel)
    line_count = collector.line_counts.get(rel, 1)

    if page_route is not None:
        collector.register_screen(
            rel=rel,
            name=comp_name,
            route_path=page_route,
            route_name=None,
            framework="sveltekit",
            line_start=1,
            line_end=line_count,
        )

    for sm in _SVELTE_SCRIPT_RE.finditer(text):
        body = sm.group(1)
        base_off = sm.start(1)
        for gm in _SVELTE_GOTO_STR_RE.finditer(body):
            target = gm.group(2).strip()
            if not target or target.startswith(("http://", "https://", "mailto:", "#")):
                continue
            line = text.count("\n", 0, base_off + gm.start()) + 1
            collector.nav_intents.append(
                _NavIntent(
                    src_rel=rel,
                    line=line,
                    src_hint=comp_name,
                    target_route=target,
                    target_route_name=None,
                    target_screen_name=None,
                    subtype="ui.sveltekit.goto",
                    framework="sveltekit",
                    confidence=Confidence.EXTRACTED,
                    score=0.9,
                )
            )

    markup = _SVELTE_STYLE_RE.sub("", _SVELTE_SCRIPT_RE.sub("", text))
    for lm in _SVELTE_LINK_HREF_RE.finditer(markup):
        href = lm.group(2).strip()
        if not href or href.startswith(("http://", "https://", "mailto:", "#")):
            continue
        pos = text.find(lm.group(0))
        line = text.count("\n", 0, max(0, pos)) + 1
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=line,
                src_hint=comp_name,
                target_route=href,
                target_route_name=None,
                target_screen_name=None,
                subtype="ui.sveltekit.link",
                framework="sveltekit",
                confidence=Confidence.EXTRACTED,
                score=0.95,
            )
        )

    for tm in _SVELTE_TAG_RE.finditer(markup):
        tag = tm.group(1)
        if tag == comp_name:
            continue
        resolved = sym_idx.resolve_symbol(tag, rel, imports=imports)
        w_rel = resolved.rel if resolved else imports.get(tag)
        if not w_rel:
            continue
        ls = resolved.start if resolved else 1
        le = resolved.end if resolved else collector.line_counts.get(w_rel, 1)
        pos = text.find(tm.group(0))
        line = text.count("\n", 0, max(0, pos)) + 1
        collector.register_widget(rel=w_rel, name=tag, framework="svelte", line_start=ls, line_end=le)
        collector.comp_intents.append(
            _CompIntent(
                src_rel=rel,
                line=line,
                src_hint=comp_name,
                target_name=tag,
                subtype="ui.svelte.component",
                framework="svelte",
                target_is_screen=False,
            )
        )


def _collect_dynamic_nav_intents(
    collector: _UiCollector,
    rel: str,
    lang: str,
    text: str,
    dynamic_records: list[tuple[str, int, str, str]],
) -> None:
    """Nhận diện biểu thức điều hướng động/template; không đoán bừa màn đích khi chưa giải được."""
    fw = "sveltekit" if lang == "svelte" else ("flutter" if lang == "dart" else "react_router")
    candidates: list[tuple[int, str]] = []
    for m in _DYN_NAV_CALL_RE.finditer(text):
        candidates.append((m.start(), m.group(1).strip()))
    if lang == "dart":
        for m in _DYN_FLUTTER_NAMED_RE.finditer(text):
            candidates.append((m.start(), m.group(1).strip()))
    if lang in ("typescript", "javascript", "vue", "svelte"):
        for m in _DYN_JSX_LINK_RE.finditer(text):
            candidates.append((m.start(), m.group(1).strip()))

    seen_lines: set[tuple[int, str]] = set()
    for offset, expr in candidates:
        if not expr or _STATIC_STR_RE.match(expr) or _INT_LIT_RE.match(expr):
            continue
        if expr.startswith("{") and ("name:" in expr or "path:" in expr):
            continue
        line = text.count("\n", 0, max(0, offset)) + 1
        if (line, expr) in seen_lines:
            continue
        seen_lines.add((line, expr))

        m_tpl = _TEMPLATE_LIT_RE.match(expr)
        if m_tpl:
            tpl_body = m_tpl.group(1)
            # Chỉ thử ghép tĩnh nếu đầu template là `/` cố định (không phải `${base}/...`)
            if tpl_body.startswith("/"):
                norm_tpl = _normalize_route(_TEMPLATE_EXPR_RE.sub("{}", tpl_body))
                target_key, _ = _match_route(norm_tpl, collector.route_to_screen)
                if target_key is not None:
                    enc = collector.sym_index.enclosing_at(rel, line)
                    collector.nav_intents.append(
                        _NavIntent(
                            src_rel=rel,
                            line=line,
                            src_hint=enc.name if enc else None,
                            target_route=norm_tpl,
                            target_route_name=None,
                            target_screen_name=None,
                            subtype=f"ui.{fw}.dynamic",
                            framework=fw,
                            confidence=Confidence.INFERRED,
                            score=0.75,
                        )
                    )
                    continue
        dynamic_records.append((rel, line, escape_display_identifier(expr[:160]), "dynamic_target"))


def _emit_to_store(
    store: GraphStore,
    collector: _UiCollector,
    dynamic_records: list[tuple[str, int, str, str]] | None = None,
) -> int:
    existing_ids = {str(r[0]) for r in store.conn.execute("SELECT id_nut FROM nut")}
    new_nodes: list[Node] = []
    edges: list[Edge] = []
    screen_ids, widget_ids = _emit_declared_nodes(collector, existing_ids, new_nodes, edges)
    unresolved_by_screen_id: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for nav in collector.nav_intents:
        src_id, ev_line = _anchor_source(collector, screen_ids, widget_ids, nav.src_rel, nav.line, nav.src_hint)
        if src_id is None:
            continue
        nav_target_id, conf = _resolve_nav_target(collector, nav, screen_ids)
        if nav_target_id and nav_target_id != src_id:
            edges.append(
                Edge(
                    source=src_id,
                    target=nav_target_id,
                    type=EdgeType.NAVIGATES_TO,
                    subtype=nav.subtype[:50],
                    confidence=conf,
                    confidence_score=nav.score if conf == Confidence.EXTRACTED else min(nav.score, 0.8),
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )
        elif nav_target_id is None:
            raw_expr = nav.target_route or nav.target_route_name or nav.target_screen_name or ""
            if raw_expr:
                unresolved_by_screen_id[src_id].append({
                    "expression": escape_display_identifier(raw_expr),
                    "reason": "dynamic_target" if ".dynamic" in nav.subtype else "unresolved",
                    "file": nav.src_rel,
                    "line": ev_line,
                })

    for dyn_rel, dyn_line, dyn_expr, dyn_reason in (dynamic_records or ()):
        src_id, ev_line = _anchor_source(collector, screen_ids, widget_ids, dyn_rel, dyn_line, None)
        if src_id is not None:
            unresolved_by_screen_id[src_id].append({
                "expression": dyn_expr,
                "reason": dyn_reason,
                "file": dyn_rel,
                "line": ev_line,
            })

    for comp in collector.comp_intents:
        src_id, ev_line = _anchor_source(collector, screen_ids, widget_ids, comp.src_rel, comp.line, comp.src_hint)
        if src_id is None:
            continue
        comp_target_id = _resolve_comp_target(collector, comp, screen_ids, widget_ids)
        if comp_target_id and comp_target_id != src_id:
            edges.append(
                Edge(
                    source=src_id,
                    target=comp_target_id,
                    type=EdgeType.COMPOSES,
                    subtype=comp.subtype[:50],
                    confidence=Confidence.EXTRACTED,
                    confidence_score=0.9,
                    origin=Origin.RESOLVER,
                    line=ev_line,
                )
            )

    if unresolved_by_screen_id:
        for idx, node in enumerate(new_nodes):
            if node.id in unresolved_by_screen_id:
                meta = json.loads(node.doc) if node.doc else {}
                items = unresolved_by_screen_id[node.id]
                dedup_items: list[dict[str, Any]] = []
                seen_u: set[tuple[str, str, int | None]] = set()
                for it in items:
                    uk = (str(it.get("expression") or ""), str(it.get("reason") or ""), it.get("line"))
                    if uk not in seen_u:
                        seen_u.add(uk)
                        dedup_items.append(it)
                meta["unresolved_navigation"] = dedup_items
                new_nodes[idx] = replace(node, doc=json.dumps(meta, ensure_ascii=False, sort_keys=True))

    if new_nodes:
        store.add_nodes(new_nodes)

    deduped: list[Edge] = []
    seen: set[tuple[str, str, str, int | None, int | None]] = set()
    for e in edges:
        k = (e.source, e.target, e.type.value, e.line, e.col)
        if k not in seen:
            seen.add(k)
            deduped.append(e)
    return store.add_edges(deduped) if deduped else 0


def _collect_target_files(
    store: GraphStore,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None,
    keep_file: Callable[[str], bool] | None = None,
) -> list[tuple[str, str]]:
    scan_langs = _UI_SCAN_LANGS | {"svelte"}
    tep_rows = {
        str(r[0]): str(r[1])
        for r in store.conn.execute(
            "SELECT duong_dan_tuong_doi, ngon_ngu FROM tep WHERE la_kiem_thu = 0 ORDER BY duong_dan_tuong_doi"
        )
        if "://" not in str(r[0])
        and str(r[0]) != "<external>"
        and not is_test_path(str(r[0]))
        and (keep_file is None or keep_file(str(r[0])))
    }
    if isinstance(files_by_lang, Mapping):
        selected: dict[str, str] = {}
        for lang, paths in files_by_lang.items():
            if lang not in scan_langs:
                continue
            for p in paths:
                norm = _normalize_rel(str(p))
                if norm and norm in tep_rows:
                    selected[norm] = lang
        return sorted(selected.items())
    if files_by_lang is not None:
        allow = {_normalize_rel(str(p)) for p in files_by_lang}
        return sorted((rel, lang) for rel, lang in tep_rows.items() if rel in allow and lang in scan_langs)
    return sorted((rel, lang) for rel, lang in tep_rows.items() if lang in scan_langs)


def _discover_android_nav_xml_on_disk(root: Path) -> list[str]:
    """Tìm các tệp `**/res/navigation/*.xml` an toàn trong `root` (bỏ symlink và thư mục build)."""
    found: list[str] = []
    try:
        for nav_dir in root.rglob("navigation"):
            if nav_dir.is_symlink() or not nav_dir.is_dir():
                continue
            if nav_dir.parent.name != "res":
                continue
            rel_parts = nav_dir.relative_to(root).parts
            if any(p in _SKIP_DIR_NAMES for p in rel_parts):
                continue
            for xml_file in sorted(nav_dir.glob("*.xml")):
                if xml_file.is_symlink() or not xml_file.is_file():
                    continue
                resolved = xml_file.resolve()
                if not resolved.is_relative_to(root):
                    continue
                found.append(xml_file.relative_to(root).as_posix())
    except OSError:
        return []
    return sorted(set(found))


def _load_texts(root: Path, files: list[tuple[str, str]]) -> dict[str, str]:
    texts: dict[str, str] = {}
    for rel, _lang in files:
        txt = _read_text_safe(root, rel)
        if txt:
            texts[rel] = txt
    return texts


def _dispatch_extractors(
    collector: _UiCollector,
    files: list[tuple[str, str]],
    texts: dict[str, str],
    *,
    root: Path | None = None,
) -> list[tuple[str, int, str, str]]:
    is_nextjs_project = _is_nextjs_repo(texts, root=root)
    composable_names: set[str] = set()
    swift_views: set[str] = set()
    dynamic_records: list[tuple[str, int, str, str]] = []
    for rel, lang in files:
        txt = texts.get(rel, "")
        if lang == "kotlin":
            composable_names.update(m.group(1) for m in _COMPOSE_FUN_RE.finditer(txt))
        elif lang == "swift":
            swift_views.update(m.group(1) for m in _SWIFT_VIEW_STRUCT_RE.finditer(txt))

    for rel, lang in files:
        src_txt = texts.get(rel)
        if not src_txt:
            continue
        if lang in ("typescript", "javascript"):
            _extract_react_and_next(collector, rel, src_txt, is_nextjs_project=is_nextjs_project)
            if "vue-router" in src_txt or "createRouter" in src_txt or "VueRouter" in src_txt:
                _extract_vue_router_and_sfc(collector, rel, src_txt, is_sfc=False)
        elif lang == "vue":
            _extract_vue_router_and_sfc(collector, rel, src_txt, is_sfc=True)
        elif lang == "svelte":
            _extract_svelte_ui(collector, rel, src_txt)
        elif lang == "dart":
            _extract_flutter_ui(collector, rel, src_txt)
        elif lang in ("kotlin", "java"):
            _extract_android_code(collector, rel, src_txt, composable_names)
        elif lang == "xml":
            _extract_android_nav_xml(collector, rel, src_txt)
        elif lang == "swift":
            _extract_swiftui(collector, rel, src_txt, swift_views)
        _collect_dynamic_nav_intents(collector, rel, lang, src_txt, dynamic_records)
    return dynamic_records


def resolve_ui_navigation(
    store_or_conn: GraphStore | sqlite3.Connection,
    root: Path,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None = None,
    *,
    keep_file: Callable[[str], bool] | None = None,
) -> int:
    """Quét và liên kết màn hình (`screen`), widget (`widget`), điều hướng (`NAVIGATES_TO`) và cấu thành (`COMPOSES`)."""
    store = store_or_conn if isinstance(store_or_conn, GraphStore) else GraphStore(store_or_conn)
    # Dọn dữ liệu UI resolver cũ TRƯỚC khi nạp _SymbolIndex để chạy lặp idempotent 100%
    store.conn.execute("DELETE FROM canh WHERE loai_con LIKE 'ui.%'")
    store.conn.execute("DELETE FROM nut WHERE nguon_goc = 'resolver' AND loai_nut IN ('screen', 'widget')")

    root_resolved = Path(root).resolve()
    files = _collect_target_files(store, files_by_lang, keep_file=keep_file)
    if not files:
        return 0

    texts = _load_texts(root_resolved, files)
    if not texts:
        return 0

    extra_nav_xml: dict[str, str] = {}
    if any(lang in ("kotlin", "java") for _, lang in files):
        seen_rels = {rel for rel, _ in files}
        for xrel in _discover_android_nav_xml_on_disk(root_resolved):
            if xrel not in seen_rels and (keep_file is None or keep_file(xrel)):
                xtxt = _read_text_safe(root_resolved, xrel)
                if xtxt:
                    extra_nav_xml[xrel] = xtxt

    sym_index = _SymbolIndex(store)
    collector = _UiCollector(sym_index, files, texts)
    dynamic_records = _dispatch_extractors(collector, files, texts, root=root_resolved)

    for xrel, xtxt in sorted(extra_nav_xml.items()):
        _extract_android_nav_xml(collector, xrel, xtxt)

    return _emit_to_store(store, collector, dynamic_records=dynamic_records)
