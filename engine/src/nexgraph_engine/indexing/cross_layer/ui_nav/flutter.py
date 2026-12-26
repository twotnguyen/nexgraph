"""Flutter: go_router, Navigator, MaterialApp routes, GetX.

Tách từ `ui_navigation_resolver.py`; xem docstring ở đó cho tổng quan.
"""
from __future__ import annotations

import re
from nexgraph_engine.core.schema.enums import Confidence, NodeKind
from nexgraph_engine.indexing.cross_layer.ui_nav.common import _CompIntent, _NavIntent, _SymbolIndex, _UiCollector, _balanced_block, _join_routes, _line_of


# --- Flutter patterns ---
_DART_CLASS_RE = re.compile(r"\bclass\s+([A-Z][A-Za-z0-9_]*)\b")
_FLUTTER_GOROUTE_RE = re.compile(r"\bGoRoute\s*\(")
_FLUTTER_SHELLROUTE_RE = re.compile(r"\bShellRoute\s*\(")
_FLUTTER_PATH_PROP_RE = re.compile(r"""\bpath\s*:\s*(['"])([^'"]+)\1""")
_FLUTTER_NAME_PROP_RE = re.compile(r"""\bname\s*:\s*(['"])([^'"]+)\1""")
_FLUTTER_BUILDER_TARGET_RE = re.compile(
    r"\b(?:builder|pageBuilder)\s*:\s*\([^)]*\)\s*(?:=>|\{[\s\S]{0,400}?return)\s*([\s\S]{0,300}?)(?:,|\n\s*\)|;|$)"
)
_FLUTTER_WIDGET_INST_RE = re.compile(r"\b(?:const\s+|new\s+)?([A-Z][A-Za-z0-9_]*)\s*\(")
_FLUTTER_MAT_ROUTE_ENTRY_RE = re.compile(
    r"""(['"]/[^'"]*['"])\s*:\s*\([^)]*\)\s*(?:=>|\{[\s\S]{0,160}?return)\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\("""
)
_FLUTTER_GETPAGE_RE = re.compile(r"\bGetPage\s*\(")
_FLUTTER_GET_PAGE_ARG_RE = re.compile(
    r"\bpage\s*:\s*(?:\(\)\s*(?:=>|\{[\s\S]{0,120}?return)\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(|([A-Z][A-Za-z0-9_]*)\.new\b)"
)
_FLUTTER_GO_CALL_RE = re.compile(
    r"""\b(?:context|GoRouter\.of\([^)]*\))\s*\.\s*(go|push|replace|goNamed|pushNamed)\s*\(\s*(['"])([^'"]+)\2"""
)
_FLUTTER_NAV_PUSH_RE = re.compile(
    r"\bNavigator\s*(?:\.\s*of\s*\([^)]*\))?\s*\.\s*(push|pushReplacement|pushAndRemoveUntil)\s*\("
)
_FLUTTER_NAV_NAMED_RE = re.compile(
    r"""\bNavigator\s*(?:\.\s*of\s*\([^)]*\))?\s*\.\s*(?:pushNamed|pushReplacementNamed|pushNamedAndRemoveUntil|popAndPushNamed)\s*\([^,]+,\s*(['"])([^'"]+)\1"""
)
_FLUTTER_GET_TO_RE = re.compile(
    r"\bGet\s*\.\s*(?:to|off|offAll)\s*\(\s*\(\)\s*=>\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\("
)
_FLUTTER_GET_NAMED_RE = re.compile(
    r"""\bGet\s*\.\s*(?:toNamed|offNamed|offAllNamed)\s*\(\s*(['"])([^'"]+)\1"""
)
_FLUTTER_SKIP_WIDGETS = frozenset({
    "BuildContext", "Widget", "Key", "MaterialPage", "CustomTransitionPage", "NoTransitionPage",
    "MaterialPageRoute", "CupertinoPageRoute", "PageRouteBuilder", "GoRoute", "ShellRoute",
    "GoRouter", "GetPage", "Scaffold", "Container", "Center", "Column", "Row", "Stack",
    "Text", "SizedBox", "Padding", "SafeArea", "Navigator", "Icon", "IconButton", "ElevatedButton",
    "TextButton", "AppBar", "ListView", "GridView", "Card", "Expanded", "Flexible", "Align",
    "Tween", "Offset", "CurvedAnimation", "SlideTransition", "Curves", "GlobalKey", "NavigatorState",
    "MaterialApp", "CupertinoApp", "GetMaterialApp", "State", "StatelessWidget", "StatefulWidget",
})


def _pick_flutter_widget(expr: str) -> str | None:
    for m in _FLUTTER_WIDGET_INST_RE.finditer(expr):
        cand = m.group(1)
        if cand not in _FLUTTER_SKIP_WIDGETS:
            return cand
    return None


def _flutter_enclosing_class(text: str, offset: int, sym_idx: _SymbolIndex, rel: str) -> str | None:
    line = _line_of(text, offset)
    enc = sym_idx.enclosing_at(rel, line)
    if enc is not None:
        return enc.name.split(".", 1)[0]
    best: str | None = None
    for cm in _DART_CLASS_RE.finditer(text):
        if cm.start() <= offset:
            best = cm.group(1)
        else:
            break
    return best


_FLUTTER_BUILDER_START_RE = re.compile(r"\b(?:builder|pageBuilder)\s*:")
_FLUTTER_RETURN_WIDGET_RE = re.compile(r"\breturn\s+(?:const\s+|new\s+)?([A-Z][A-Za-z0-9_]*)\s*\(")


def _builder_return_widget(head: str) -> str | None:
    """Builder thân dài (nhiều nhánh if/else trước `return`): lấy widget của `return` cuối trong builder."""
    bs = _FLUTTER_BUILDER_START_RE.search(head)
    if bs is None:
        return None
    names = [m.group(1) for m in _FLUTTER_RETURN_WIDGET_RE.finditer(head, bs.end())]
    names = [n for n in names if n not in _FLUTTER_SKIP_WIDGETS]
    return names[-1] if names else None


def _parse_goroute_tree(
    collector: _UiCollector,
    rel: str,
    full_text: str,
    chunk: str,
    base_offset: int,
    parent_path: str,
) -> None:
    """Duyệt đệ quy cây `GoRoute(path: ..., routes: [GoRoute(...)])` để nối prefix cha cho route lồng nhau."""
    sym_idx = collector.sym_index
    pos = 0
    while True:
        m = _FLUTTER_GOROUTE_RE.search(chunk, pos)
        if m is None:
            break
        blk = _balanced_block(chunk, m.end() - 1, "(", ")", limit=8000)
        if blk is None:
            pos = m.end()
            continue
        body, close_idx = blk
        pos = close_idx + 1
        routes_m = re.search(r"\broutes\s*:\s*\[", body)
        head = body[: routes_m.start()] if routes_m else body
        pm = _FLUTTER_PATH_PROP_RE.search(head)
        nm = _FLUTTER_NAME_PROP_RE.search(head)
        raw_path = pm.group(2) if pm else None
        full_path = _join_routes(parent_path, raw_path) if raw_path is not None else (parent_path or None)
        bm = _FLUTTER_BUILDER_TARGET_RE.search(head)
        widget_name = _pick_flutter_widget(bm.group(1)) if bm else None
        if not widget_name:
            widget_name = _builder_return_widget(head)
        if not widget_name:
            cm = re.search(r"\bchild\s*:\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(", head)
            if cm and cm.group(1) not in _FLUTTER_SKIP_WIDGETS:
                widget_name = cm.group(1)
        if widget_name:
            abs_off = base_offset + m.start()
            t_rel, ls, le, b_nid = collector.resolve_screen_target(widget_name, rel)
            collector.register_screen(
                rel=t_rel,
                name=widget_name,
                route_path=full_path,
                route_name=nm.group(2) if nm else None,
                framework="flutter",
                line_start=ls,
                line_end=le,
                backing_nid=b_nid,
            )
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=_line_of(full_text, abs_off),
                    src_hint=_flutter_enclosing_class(full_text, abs_off, sym_idx, rel),
                    target_name=widget_name,
                    subtype="ui.flutter.goroute",
                    framework="flutter",
                    target_is_screen=True,
                )
            )
        if routes_m:
            child_blk = _balanced_block(body, routes_m.end() - 1, "[", "]", limit=8000)
            if child_blk is not None:
                child_base = base_offset + m.end() + routes_m.end()
                _parse_goroute_tree(collector, rel, full_text, child_blk[0], child_base, full_path or parent_path)


def _extract_flutter_routes(collector: _UiCollector, rel: str, text: str) -> None:
    if "GoRoute" in text:
        _parse_goroute_tree(collector, rel, text, text, 0, "")

    if ":" in text and ("=>" in text or "return" in text):
        for m in _FLUTTER_MAT_ROUTE_ENTRY_RE.finditer(text):
            widget_name = m.group(2)
            if widget_name in _FLUTTER_SKIP_WIDGETS:
                continue
            t_rel, ls, le, b_nid = collector.resolve_screen_target(widget_name, rel)
            collector.register_screen(
                rel=t_rel,
                name=widget_name,
                route_path=m.group(1).strip("'\""),
                route_name=None,
                framework="flutter",
                line_start=ls,
                line_end=le,
                backing_nid=b_nid,
            )

    if "GetPage" in text:
        for m in _FLUTTER_GETPAGE_RE.finditer(text):
            blk = _balanced_block(text, m.end() - 1, "(", ")", limit=2000)
            if blk is None:
                continue
            nm = _FLUTTER_NAME_PROP_RE.search(blk[0])
            pm = _FLUTTER_GET_PAGE_ARG_RE.search(blk[0])
            if not nm or not pm:
                continue
            widget_name = pm.group(1) or pm.group(2)
            if not widget_name or widget_name in _FLUTTER_SKIP_WIDGETS:
                continue
            t_rel, ls, le, b_nid = collector.resolve_screen_target(widget_name, rel)
            collector.register_screen(
                rel=t_rel,
                name=widget_name,
                route_path=nm.group(2),
                route_name=None,
                framework="flutter",
                line_start=ls,
                line_end=le,
                backing_nid=b_nid,
            )


def _extract_flutter_nav_calls(collector: _UiCollector, rel: str, text: str) -> None:
    sym_idx = collector.sym_index
    for m in _FLUTTER_GO_CALL_RE.finditer(text):
        method, target = m.group(1), m.group(3)
        is_named = method.endswith("Named")
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=None if is_named else target,
                target_route_name=target if is_named else None,
                target_screen_name=None,
                subtype="ui.flutter.goroute",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.95,
            )
        )

    for m in _FLUTTER_NAV_PUSH_RE.finditer(text):
        blk = _balanced_block(text, m.end() - 1, "(", ")", limit=1500)
        if blk is None:
            continue
        target_widget = _pick_flutter_widget(blk[0])
        if not target_widget:
            continue
        t_rel, ls, le, b_nid = collector.resolve_screen_target(target_widget, rel)
        collector.register_screen(
            rel=t_rel,
            name=target_widget,
            route_path=None,
            route_name=None,
            framework="flutter",
            line_start=ls,
            line_end=le,
            backing_nid=b_nid,
        )
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=None,
                target_route_name=None,
                target_screen_name=target_widget,
                subtype="ui.flutter.navigator",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.95,
            )
        )

    for m in _FLUTTER_NAV_NAMED_RE.finditer(text):
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=m.group(2),
                target_route_name=None,
                target_screen_name=None,
                subtype="ui.flutter.navigator",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.9,
            )
        )

    for m in _FLUTTER_GET_TO_RE.finditer(text):
        target_widget = m.group(1)
        if target_widget in _FLUTTER_SKIP_WIDGETS:
            continue
        t_rel, ls, le, b_nid = collector.resolve_screen_target(target_widget, rel)
        collector.register_screen(
            rel=t_rel,
            name=target_widget,
            route_path=None,
            route_name=None,
            framework="flutter",
            line_start=ls,
            line_end=le,
            backing_nid=b_nid,
        )
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=None,
                target_route_name=None,
                target_screen_name=target_widget,
                subtype="ui.flutter.getx",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.95,
            )
        )

    for m in _FLUTTER_GET_NAMED_RE.finditer(text):
        collector.nav_intents.append(
            _NavIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=_flutter_enclosing_class(text, m.start(), sym_idx, rel),
                target_route=m.group(2),
                target_route_name=None,
                target_screen_name=None,
                subtype="ui.flutter.getx",
                framework="flutter",
                confidence=Confidence.EXTRACTED,
                score=0.9,
            )
        )


def _extract_flutter_widgets(collector: _UiCollector, rel: str, text: str) -> None:
    sym_idx = collector.sym_index
    for m in _FLUTTER_WIDGET_INST_RE.finditer(text):
        wname = m.group(1)
        if wname in _FLUTTER_SKIP_WIDGETS:
            continue
        sym = sym_idx.resolve_symbol(wname, rel, prefer_kinds=(NodeKind.WIDGET.value, NodeKind.CLASS.value))
        if sym is None or sym.kind != NodeKind.WIDGET.value:
            continue
        src_hint = _flutter_enclosing_class(text, m.start(), sym_idx, rel)
        if src_hint == wname:
            continue
        collector.register_widget(
            rel=sym.rel,
            name=wname,
            framework="flutter",
            line_start=sym.start,
            line_end=sym.end,
            existing_nid=sym.nid,
        )
        collector.comp_intents.append(
            _CompIntent(
                src_rel=rel,
                line=_line_of(text, m.start()),
                src_hint=src_hint,
                target_name=wname,
                subtype="ui.flutter.composes",
                framework="flutter",
                target_is_screen=False,
            )
        )


def _extract_flutter_ui(collector: _UiCollector, rel: str, text: str) -> None:
    _extract_flutter_routes(collector, rel, text)
    _extract_flutter_nav_calls(collector, rel, text)
    _extract_flutter_widgets(collector, rel, text)
