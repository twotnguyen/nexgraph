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
import sqlite3
from collections.abc import Iterable, Mapping
from pathlib import Path
from nexgraph_engine.core.ids import node_id
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.indexing.graphify_ids import compute_id_graphify
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Edge, Node
from nexgraph_engine.indexing.cross_layer.ui_nav.common import _CompIntent, _NavIntent, _SKIP_DIR_NAMES, _ScreenDecl, _SymbolIndex, _UI_SCAN_LANGS, _UiCollector, _normalize_rel, _normalize_route, _read_text_safe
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


def _build_screen_node(decl: _ScreenDecl, sid: str) -> Node:
    meta = {"framework": decl.framework, "screen": decl.name}
    if decl.route_path is not None:
        meta["route_path"] = decl.route_path
    if decl.route_name is not None:
        meta["route_name"] = decl.route_name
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
    existing_ids: set[str],
    screen_ids: dict[tuple[str, str], str],
    new_nodes: list[Node],
    edges: list[Edge],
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
    if target_key is None:
        inferred_name = nav.target_screen_name or nav.target_route_name or _normalize_route(nav.target_route or "/")
        if inferred_name and nav.src_rel in collector.sym_index.file_ids:
            target_key = collector.register_screen(
                rel=nav.src_rel,
                name=inferred_name,
                route_path=nav.target_route,
                route_name=nav.target_route_name,
                framework=nav.framework,
                line_start=nav.line,
                line_end=nav.line,
            )
            fid = collector.sym_index.file_ids[nav.src_rel]
            sdecl = collector.screens[target_key]
            sid = node_id(nav.src_rel, sdecl.qname, NodeKind.SCREEN)
            screen_ids[target_key] = sid
            if sid not in existing_ids:
                existing_ids.add(sid)
                new_nodes.append(_build_screen_node(sdecl, sid))
                edges.append(Edge(source=fid, target=sid, type=EdgeType.DEFINES, origin=Origin.RESOLVER))
            conf = Confidence.INFERRED
    return (screen_ids.get(target_key) if target_key else None), conf


def _emit_declared_nodes(
    collector: _UiCollector,
    existing_ids: set[str],
    new_nodes: list[Node],
    edges: list[Edge],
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
            new_nodes.append(_build_screen_node(decl, sid))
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


def _resolve_comp_target(
    collector: _UiCollector,
    comp: _CompIntent,
    screen_ids: dict[tuple[str, str], str],
    widget_ids: dict[tuple[str, str], str],
) -> str | None:
    if comp.target_is_screen:
        cands = collector.screen_by_name.get(comp.target_name, [])
        if cands:
            return screen_ids.get(cands[0])
    chosen: str | None = None
    for key, wid in widget_ids.items():
        if key[1] == comp.target_name:
            chosen = wid
            if key[0] == comp.src_rel:
                return wid
    return chosen


def _emit_to_store(store: GraphStore, collector: _UiCollector) -> int:
    existing_ids = {str(r[0]) for r in store.conn.execute("SELECT id_nut FROM nut")}
    new_nodes: list[Node] = []
    edges: list[Edge] = []
    screen_ids, widget_ids = _emit_declared_nodes(collector, existing_ids, new_nodes, edges)

    for nav in collector.nav_intents:
        src_id, ev_line = _anchor_source(collector, screen_ids, widget_ids, nav.src_rel, nav.line, nav.src_hint)
        if src_id is None:
            continue
        nav_target_id, conf = _resolve_nav_target(collector, nav, existing_ids, screen_ids, new_nodes, edges)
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
) -> list[tuple[str, str]]:
    tep_rows = {
        str(r[0]): str(r[1])
        for r in store.conn.execute("SELECT duong_dan_tuong_doi, ngon_ngu FROM tep ORDER BY duong_dan_tuong_doi")
        if "://" not in str(r[0]) and str(r[0]) != "<external>"
    }
    if isinstance(files_by_lang, Mapping):
        selected: dict[str, str] = {}
        for lang, paths in files_by_lang.items():
            if lang not in _UI_SCAN_LANGS:
                continue
            for p in paths:
                norm = _normalize_rel(str(p))
                if norm and norm in tep_rows:
                    selected[norm] = lang
        return sorted(selected.items())
    if files_by_lang is not None:
        allow = {_normalize_rel(str(p)) for p in files_by_lang}
        return sorted((rel, lang) for rel, lang in tep_rows.items() if rel in allow and lang in _UI_SCAN_LANGS)
    return sorted((rel, lang) for rel, lang in tep_rows.items() if lang in _UI_SCAN_LANGS)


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
) -> None:
    is_nextjs_project = _is_nextjs_repo(texts)
    composable_names: set[str] = set()
    swift_views: set[str] = set()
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
        elif lang == "dart":
            _extract_flutter_ui(collector, rel, src_txt)
        elif lang in ("kotlin", "java"):
            _extract_android_code(collector, rel, src_txt, composable_names)
        elif lang == "xml":
            _extract_android_nav_xml(collector, rel, src_txt)
        elif lang == "swift":
            _extract_swiftui(collector, rel, src_txt, swift_views)


def resolve_ui_navigation(
    store_or_conn: GraphStore | sqlite3.Connection,
    root: Path,
    files_by_lang: Mapping[str, Iterable[str]] | Iterable[str] | None = None,
) -> int:
    """Quét và liên kết màn hình (`screen`), widget (`widget`), điều hướng (`NAVIGATES_TO`) và cấu thành (`COMPOSES`)."""
    store = store_or_conn if isinstance(store_or_conn, GraphStore) else GraphStore(store_or_conn)
    # Dọn dữ liệu UI resolver cũ TRƯỚC khi nạp _SymbolIndex để chạy lặp idempotent 100%
    store.conn.execute("DELETE FROM canh WHERE loai_con LIKE 'ui.%'")
    store.conn.execute("DELETE FROM nut WHERE nguon_goc = 'resolver' AND loai_nut IN ('screen', 'widget')")

    root_resolved = Path(root).resolve()
    files = _collect_target_files(store, files_by_lang)
    if not files:
        return 0

    texts = _load_texts(root_resolved, files)
    if not texts:
        return 0

    extra_nav_xml: dict[str, str] = {}
    if any(lang in ("kotlin", "java") for _, lang in files):
        seen_rels = {rel for rel, _ in files}
        for xrel in _discover_android_nav_xml_on_disk(root_resolved):
            if xrel not in seen_rels:
                xtxt = _read_text_safe(root_resolved, xrel)
                if xtxt:
                    extra_nav_xml[xrel] = xtxt

    sym_index = _SymbolIndex(store)
    collector = _UiCollector(sym_index, files, texts)
    _dispatch_extractors(collector, files, texts)

    for xrel, xtxt in sorted(extra_nav_xml.items()):
        _extract_android_nav_xml(collector, xrel, xtxt)

    return _emit_to_store(store, collector)
