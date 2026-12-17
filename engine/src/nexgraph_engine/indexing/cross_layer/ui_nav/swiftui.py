"""SwiftUI: NavigationStack, NavigationLink, navigationDestination.

Tách từ `ui_navigation_resolver.py`; xem docstring ở đó cho tổng quan.
"""
from __future__ import annotations

import re
from nexgraph_engine.core.schema.enums import Confidence
from nexgraph_engine.indexing.cross_layer.ui_nav.common import _CompIntent, _NavIntent, _UiCollector, _balanced_block, _line_of


# --- SwiftUI patterns ---
_SWIFT_VIEW_STRUCT_RE = re.compile(
    r"\b(?:public\s+|internal\s+|private\s+)?struct\s+([A-Z][A-Za-z0-9_]*)\s*:\s*[^{]*\bView\b[^{]*\{"
)
_SWIFT_NAV_LINK_TRAILING_RE = re.compile(r"\bNavigationLink\b[^{;\n]*\{")
_SWIFT_NAV_LINK_DEST_RE = re.compile(
    r"\bNavigationLink\s*\([^)]*\bdestination\s*:\s*([A-Z][A-Za-z0-9_]*)\s*\("
)
_SWIFT_NAV_DEST_MOD_RE = re.compile(
    r"\.\s*(?:navigationDestination|sheet|fullScreenCover|popover)\s*\([^{]*\)\s*\{"
)
_SWIFT_VIEW_CALL_RE = re.compile(r"\b([A-Z][A-Za-z0-9_]*)\s*\(")
_SWIFT_SKIP_VIEWS = frozenset({
    "NavigationStack", "NavigationView", "NavigationSplitView", "NavigationLink",
    "VStack", "HStack", "ZStack", "List", "Form", "Section", "Group", "ScrollView",
    "Text", "Image", "Button", "Label", "Spacer", "Divider", "EmptyView", "Color",
    "ForEach", "GeometryReader", "TabView", "Alert", "Sheet", "View", "AnyView",
    "String", "Int", "Double", "Bool", "Date", "UUID", "URL",
})



def _collect_swiftui_nav_targets(vname: str, ls: int, body: str) -> list[tuple[str, int, str]]:
    nav_targets: list[tuple[str, int, str]] = []
    for pat, subtype in (
        (_SWIFT_NAV_LINK_TRAILING_RE, "ui.swiftui.navigation_link"),
        (_SWIFT_NAV_DEST_MOD_RE, "ui.swiftui.destination"),
    ):
        for nm in pat.finditer(body):
            blk = _balanced_block(body, nm.end() - 1, "{", "}", limit=2000)
            if blk is None:
                continue
            for cm in _SWIFT_VIEW_CALL_RE.finditer(blk[0]):
                cand = cm.group(1)
                if cand not in _SWIFT_SKIP_VIEWS and cand != vname:
                    nav_targets.append((cand, ls + _line_of(body, nm.start()) - 1, subtype))
                    break
    for nm in _SWIFT_NAV_LINK_DEST_RE.finditer(body):
        cand = nm.group(1)
        if cand not in _SWIFT_SKIP_VIEWS and cand != vname:
            nav_targets.append((cand, ls + _line_of(body, nm.start()) - 1, "ui.swiftui.navigation_link"))
    return nav_targets


def _extract_swiftui(
    collector: _UiCollector,
    rel: str,
    text: str,
    swift_views: set[str],
) -> None:
    sym_idx = collector.sym_index
    view_spans: list[tuple[str, int, int, str]] = []
    for m in _SWIFT_VIEW_STRUCT_RE.finditer(text):
        vname = m.group(1)
        blk = _balanced_block(text, m.end() - 1, "{", "}", limit=8000)
        ls = _line_of(text, m.start())
        le = _line_of(text, blk[1]) if blk is not None else ls
        body = blk[0] if blk is not None else ""
        view_spans.append((vname, ls, le, body))
        if "NavigationStack" in body or "NavigationView" in body or "NavigationSplitView" in body or vname.endswith("Screen"):
            sym = sym_idx.resolve_symbol(vname, rel)
            collector.register_screen(
                rel=rel,
                name=vname,
                route_path=None,
                route_name=None,
                framework="swiftui",
                line_start=sym.start if sym else ls,
                line_end=sym.end if sym else le,
                backing_nid=sym.nid if sym else None,
            )

    for vname, ls, le, body in view_spans:
        if not body:
            continue
        nav_targets = _collect_swiftui_nav_targets(vname, ls, body)
        if nav_targets:
            src_sym = sym_idx.resolve_symbol(vname, rel)
            collector.register_screen(
                rel=rel,
                name=vname,
                route_path=None,
                route_name=None,
                framework="swiftui",
                line_start=src_sym.start if src_sym else ls,
                line_end=src_sym.end if src_sym else le,
                backing_nid=src_sym.nid if src_sym else None,
            )
        nav_target_names = {t[0] for t in nav_targets}
        for target_view, line, subtype in nav_targets:
            t_rel, tls, tle, b_nid = collector.resolve_screen_target(target_view, rel)
            collector.register_screen(
                rel=t_rel,
                name=target_view,
                route_path=None,
                route_name=None,
                framework="swiftui",
                line_start=tls,
                line_end=tle,
                backing_nid=b_nid,
            )
            collector.nav_intents.append(
                _NavIntent(
                    src_rel=rel,
                    line=line,
                    src_hint=vname,
                    target_route=None,
                    target_route_name=None,
                    target_screen_name=target_view,
                    subtype=subtype,
                    framework="swiftui",
                    confidence=Confidence.EXTRACTED,
                    score=0.95,
                )
            )

        for cm in _SWIFT_VIEW_CALL_RE.finditer(body):
            cand = cm.group(1)
            if cand == vname or cand in _SWIFT_SKIP_VIEWS or cand in nav_target_names or cand not in swift_views:
                continue
            sym = sym_idx.resolve_symbol(cand, rel)
            if sym is None:
                continue
            collector.register_widget(
                rel=sym.rel,
                name=cand,
                framework="swiftui",
                line_start=sym.start,
                line_end=sym.end,
            )
            collector.comp_intents.append(
                _CompIntent(
                    src_rel=rel,
                    line=ls + _line_of(body, cm.start()) - 1,
                    src_hint=vname,
                    target_name=cand,
                    subtype="ui.swiftui.composes",
                    framework="swiftui",
                    target_is_screen=False,
                )
            )
