"""Android: Compose NavHost, navController, Intent và navigation XML.

Tách từ `ui_navigation_resolver.py`; xem docstring ở đó cho tổng quan.
"""
from __future__ import annotations

import re
from nexgraph_engine.core.schema.enums import Confidence
from nexgraph_engine.indexing.cross_layer.ui_nav.common import _CompIntent, _NavIntent, _UiCollector, _balanced_block, _line_of


# --- Android Compose / Navigation XML patterns ---
_COMPOSE_FUN_RE = re.compile(r"@Composable\s+(?:[a-z]+\s+)*fun\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(")
_ANDROID_NAVHOST_RE = re.compile(r"\bNavHost\s*\(")
_ANDROID_COMPOSABLE_ROUTE_RE = re.compile(
    r"""\bcomposable\s*(?:<\s*([A-Z][A-Za-z0-9_]*)\s*>|\(\s*(?:route\s*=\s*)?(['"])([^'"]+)\2[^)]*\))\s*\{"""
)
_ANDROID_NAVIGATE_CALL_RE = re.compile(
    r"""\b(?:navController\s*\.\s*)?navigate\s*\(\s*(['"])([^'"]+)\1"""
)
_ANDROID_INTENT_RE = re.compile(
    r"\bIntent\s*\([^,]+,\s*([A-Z][A-Za-z0-9_]*)(?:::class\.java|\.class)\s*\)"
)
_ANDROID_CALL_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\(")
_ANDROID_SKIP_CALLS = frozenset({
    "NavHost", "Column", "Row", "Box", "Surface", "Scaffold", "Text", "Button", "Icon",
    "IconButton", "Image", "Spacer", "LazyColumn", "LazyRow", "Card", "TopAppBar",
    "rememberNavController", "Modifier", "Intent", "Log", "Toast",
})
_XML_DEST_TAG_RE = re.compile(
    r"<(fragment|dialog|activity)\b([\s\S]*?)(?:/>|>([\s\S]*?)</\1>)",
    re.IGNORECASE,
)
_XML_ATTR_ID_RE = re.compile(r"""\bandroid:id\s*=\s*['"]@\+?id/([^'"]+)['"]""")
_XML_ATTR_NAME_RE = re.compile(r"""\bandroid:name\s*=\s*['"]([^'"]+)['"]""")
_XML_ACTION_DEST_RE = re.compile(r"""\bapp:destination\s*=\s*['"]@\+?id/([^'"]+)['"]""")


def _find_first_brace_after(text: str, start: int, limit: int = 400) -> int | None:
    end = min(len(text), start + limit)
    for i in range(start, end):
        if text[i] == "{":
            return i
    return None


def _extract_android_code(
    collector: _UiCollector,
    rel: str,
    text: str,
    composable_names: set[str],
) -> None:
    sym_idx = collector.sym_index

    # Xác định khoảng thân của từng @Composable fun trong tệp
    composable_spans: list[tuple[str, int, int]] = []
    for m in _COMPOSE_FUN_RE.finditer(text):
        fname = m.group(1)
        brace_idx = _find_first_brace_after(text, m.end() - 1, limit=500)
        ls = _line_of(text, m.start())
        if brace_idx is not None:
            blk = _balanced_block(text, brace_idx, "{", "}", limit=8000)
            le = _line_of(text, blk[1]) if blk is not None else ls
        else:
            le = ls
        composable_spans.append((fname, ls, le))

    def _enclosing_compose(line: int) -> str | None:
        for fname, ls, le in composable_spans:
            if ls <= line <= le:
                return fname
        enc = sym_idx.enclosing_at(rel, line)
        return enc.name if enc else None

    # 1. NavHost { composable("route") { Screen() } }
    if "NavHost" in text or "composable" in text:
        for m in _ANDROID_COMPOSABLE_ROUTE_RE.finditer(text):
            route_type = m.group(1)
            rpath = m.group(3) or route_type
            blk = _balanced_block(text, m.end() - 1, "{", "}", limit=3000)
            if blk is None:
                continue
            body = blk[0]
            target_screen: str | None = None
            for cm in _ANDROID_CALL_RE.finditer(body):
                cand = cm.group(1)
                if cand not in _ANDROID_SKIP_CALLS:
                    target_screen = cand
                    break
            if not target_screen and route_type:
                target_screen = route_type
            if not target_screen:
                continue
            t_rel, ls, le, b_nid = collector.resolve_screen_target(target_screen, rel)
            collector.register_screen(
                rel=t_rel,
                name=target_screen,
                route_path=rpath,
                route_name=None,
                framework="android",
                line_start=ls,
                line_end=le,
                backing_nid=b_nid,
            )
            line = _line_of(text, m.start())
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=line,
                    src_hint=_enclosing_compose(line),
                    target_name=target_screen,
                    subtype="ui.android.navhost",
                    framework="android",
                    target_is_screen=True,
                )
            )

    # 2. navController.navigate("...")
    for m in _ANDROID_NAVIGATE_CALL_RE.finditer(text):
        line = _line_of(text, m.start())
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=line,
                src_hint=_enclosing_compose(line),
                target_route=m.group(2),
                target_route_name=None,
                target_screen_name=None,
                subtype="ui.android.navigate",
                framework="android",
                confidence=Confidence.EXTRACTED,
                score=0.95,
            )
        )

    # 3. Classic Intent(this, DetailActivity::class.java)
    for m in _ANDROID_INTENT_RE.finditer(text):
        target_act = m.group(1)
        t_rel, ls, le, b_nid = collector.resolve_screen_target(target_act, rel)
        collector.register_screen(
            rel=t_rel,
            name=target_act,
            route_path=None,
            route_name=None,
            framework="android",
            line_start=ls,
            line_end=le,
            backing_nid=b_nid,
        )
        line = _line_of(text, m.start())
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=line,
                src_hint=_enclosing_compose(line),
                target_route=None,
                target_route_name=None,
                target_screen_name=target_act,
                subtype="ui.android.intent",
                framework="android",
                confidence=Confidence.EXTRACTED,
                score=0.9,
            )
        )

    # 4. Compose widget composition
    for fname, ls, le in composable_spans:
        body_lines = text.splitlines()[ls - 1 : le]
        body_text = "\n".join(body_lines)
        for cm in _ANDROID_CALL_RE.finditer(body_text):
            callee = cm.group(1)
            if callee == fname or callee in _ANDROID_SKIP_CALLS or callee not in composable_names:
                continue
            sym = sym_idx.resolve_symbol(callee, rel)
            if sym is None:
                continue
            collector.register_widget(
                rel=sym.rel,
                name=callee,
                framework="android",
                line_start=sym.start,
                line_end=sym.end,
            )
            call_line = ls + _line_of(body_text, cm.start()) - 1
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=call_line,
                    src_hint=fname,
                    target_name=callee,
                    subtype="ui.android.composes",
                    framework="android",
                    target_is_screen=False,
                )
            )


def _extract_android_nav_xml(collector: _UiCollector, xml_rel: str, text: str) -> None:
    if "<navigation" not in text and "app:destination" not in text:
        return
    sym_idx = collector.sym_index
    id_to_screen: dict[str, tuple[str, str]] = {}
    actions: list[tuple[str, str, int]] = []  # (src_frag_id, dest_frag_id, line)
    xml_in_tep = xml_rel in sym_idx.file_ids

    for m in _XML_DEST_TAG_RE.finditer(text):
        attrs = m.group(2)
        inner = m.group(3) or ""
        id_m = _XML_ATTR_ID_RE.search(attrs)
        name_m = _XML_ATTR_NAME_RE.search(attrs)
        if not id_m:
            continue
        frag_id = id_m.group(1)
        fq_name = name_m.group(1) if name_m else frag_id
        short_name = fq_name.rsplit(".", 1)[-1]
        tag_line = _line_of(text, m.start())

        sym = sym_idx.resolve_symbol(short_name, xml_rel)
        if sym is not None:
            key = collector.register_screen(
                rel=sym.rel,
                name=short_name,
                route_path=f"@{frag_id}",
                route_name=frag_id,
                framework="android",
                line_start=sym.start,
                line_end=sym.end,
                backing_nid=sym.nid,
            )
        elif xml_in_tep:
            key = collector.register_screen(
                rel=xml_rel,
                name=short_name,
                route_path=f"@{frag_id}",
                route_name=frag_id,
                framework="android",
                line_start=tag_line,
                line_end=tag_line,
            )
        else:
            continue
        id_to_screen[frag_id] = key

        inner_start = m.start(3) if m.lastindex and m.lastindex >= 3 else m.start()
        for am in _XML_ACTION_DEST_RE.finditer(inner):
            dest_id = am.group(1)
            actions.append((frag_id, dest_id, _line_of(text, inner_start + am.start())))

    for src_fid, dest_fid, line in actions:
        src_key = id_to_screen.get(src_fid)
        dest_key = id_to_screen.get(dest_fid)
        if src_key and dest_key:
            src_decl = collector.screens[src_key]
            collector.nav_intents.append(
                _NavIntent(
                    src_rel=src_decl.rel,
                    line=src_decl.line_start if src_decl.rel != xml_rel else line,
                    src_hint=src_decl.name,
                    target_route=None,
                    target_route_name=dest_fid,
                    target_screen_name=collector.screens[dest_key].name,
                    subtype="ui.android.nav_xml",
                    framework="android",
                    confidence=Confidence.EXTRACTED,
                    score=0.95,
                )
            )
