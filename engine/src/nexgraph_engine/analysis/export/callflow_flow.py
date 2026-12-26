# Copyright 2026 Safi Shamsi and the Graphify contributors (original callflow HTML structure in graphify/callflow_html.py)
# Copyright 2026 Nguyễn Ngọc Tình, Nguyễn Hoàng Tùng, Võ Thành Đông (NexGraph modifications)
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
#
# Notice of modification (Apache-2.0 §4(b)):
# This file adapts callflow HTML flow-chain rendering from Graphify
# (`graphify/callflow_html.py`, v0.9.120, Apache-2.0; see
# `engine/third_party/graphify/NOTICE` and `NOTICE`), modified by the NexGraph
# authors to emit only graph-backed directed call chains and remove synthetic
# dotted fallback arrows.

"""Luồng gọi giữa các mục của HTML callflow — chỉ in quan hệ có thật trong đồ thị (E9b-1, review-62).

Mã vendored `graphify/callflow_html.py` suy mục lục thành luồng bằng hai fallback:
`derive_flow_chain` nối sang section kế tiếp khi section hiện tại không có cạnh đi ra, và
`generate_overview_graph` vẽ mũi tên nét đứt giữa hai section liền kề khi không có cạnh liên section.
Với mục lục dựng theo cộng đồng thật của NexGraph (A3b-P1 F1), hai fallback đó biến thứ tự sắp xếp
thành quan hệ không có trong đồ thị. Lớp NexGraph thay phần luồng ở đây — không sửa mã vendored:
chuỗi chỉ đi theo cạnh thật (đúng hướng, cộng trọng số), hết cạnh thì dừng; không có cạnh nào giữa
các mục thì ghi rõ và bỏ mũi tên nét đứt.
"""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from html import escape as html_escape

# `derive_flow_chain` của bản vendor cũng dừng ở 7 mục.
MAX_CHAIN = 7

_ARROW_CHAIN = re.compile(r'<div class="arrow-chain">.*?</div>', re.S)
_FLOW_TITLE = re.compile(r"<h4>(?:Core Flow|Luồng chính)</h4>")
# Chỉ `generate_overview_graph` sinh `-.->`, và chỉ khi nó không thấy cạnh liên section nào:
# mũi tên "ngụ ý" giữa hai mục liền kề, không phải cạnh của đồ thị.
_DOTTED_LINK = re.compile(r"^[ \t]*[A-Z0-9_]+ -\.-> [A-Z0-9_]+[ \t]*\n?", re.M)

_FLOW_HEADING = {"en": "Call Flow", "vi": "Luồng gọi"}
_NO_FLOW = {"en": "No call flow between communities.", "vi": "Không có luồng gọi giữa các nhóm."}


def _community_sections(sections: list[dict]) -> dict[int, str]:
    """Cộng đồng (kể cả -1) → id mục trong mục lục."""
    mapping: dict[int, str] = {}
    for section in sections:
        for cid in section.get("communities", []):
            mapping[int(cid)] = section["id"]
    return mapping


def section_edge_weights(bg, sections: list[dict]) -> dict[tuple[str, str], int]:
    """Cạnh thật giữa các mục: `(mục nguồn, mục đích) → tổng trọng số`, theo hướng lưu trong đồ thị.

    Dùng cùng bộ lọc `should_include_edge` của bản vendor để không tính cạnh AMBIGUOUS/tin cậy thấp.
    Không có `sections` (graphify tự suy mục lục) thì đếm theo cộng đồng, đủ để biết có luồng hay không.
    """
    from nexgraph_engine.adapters.graphify.analysis import should_include_edge

    by_community = _community_sections(sections) if sections else {cid: str(cid) for cid in bg.communities}
    community_of = {node: cid for cid, members in bg.communities.items() for node in members}
    weights: Counter[tuple[str, str]] = Counter()
    for src_node, tgt_node, data in bg.G.edges(data=True):
        if not should_include_edge(data):
            continue
        if str(data.get("relation") or "").upper() == "TESTED_BY":
            continue
        # `bg.G` là đồ thị vô hướng (`nx.Graph`), nên `(src_node, tgt_node)` có thể bị đảo so với hướng thật;
        # ưu tiên `_src`/`source` → `_tgt`/`target` đã lưu trên thuộc tính cạnh để giữ đúng chiều gọi.
        real_src = data.get("_src") or data.get("source") or src_node
        real_tgt = data.get("_tgt") or data.get("target") or tgt_node
        src_cid = community_of.get(real_src)
        tgt_cid = community_of.get(real_tgt)
        src = by_community.get(src_cid) if src_cid is not None else None
        tgt = by_community.get(tgt_cid) if tgt_cid is not None else None
        if src is None or tgt is None or src == tgt:
            continue
        weights[(src, tgt)] += int(data.get("weight", 1) or 1)
    return dict(weights)


def flow_chain(sections: list[dict], weights: dict[tuple[str, str], int]) -> list[str]:
    """Chuỗi mục theo cạnh thật: bắt đầu ở mục ít cạnh vào nhất, đi theo cạnh ra nặng nhất."""
    order = [section["id"] for section in sections]
    if not order:
        return []
    index = {sid: position for position, sid in enumerate(order)}
    outgoing: dict[str, Counter] = defaultdict(Counter)
    incoming: Counter[str] = Counter()
    for (src, tgt), count in weights.items():
        outgoing[src][tgt] += count
        incoming[tgt] += count
    current = min(order, key=lambda sid: (incoming.get(sid, 0), index[sid]))
    chain = [current]
    seen = {current}
    while len(chain) < min(MAX_CHAIN, len(order)):
        candidates = [(count, index[tgt], tgt) for tgt, count in outgoing.get(current, {}).items() if tgt not in seen]
        if not candidates:  # hết cạnh thật: dừng, không nối bừa sang mục kế tiếp
            break
        nxt = min(candidates, key=lambda item: (-item[0], item[1]))[2]
        chain.append(nxt)
        seen.add(nxt)
        current = nxt
    return chain


def apply_callflow_flow(html: str, bg, sections: list[dict], lang: str) -> str:
    """Thay thẻ luồng của HTML callflow bằng chuỗi suy từ cạnh thật, hoặc câu "không có luồng"."""
    lang = "vi" if lang == "vi" else "en"
    weights = section_edge_weights(bg, sections)
    html = _DOTTED_LINK.sub("", html)
    if not weights:
        heading = f"<h4>{html_escape(_FLOW_HEADING[lang])}</h4>"
        no_flow = f'<div class="arrow-chain">{html_escape(_NO_FLOW[lang])}</div>'
        html = _FLOW_TITLE.sub(lambda _: heading, html)
        return _ARROW_CHAIN.sub(lambda _: no_flow, html)
    if not sections:  # mục lục do graphify tự suy: chuỗi của nó cũng đi theo cạnh thật
        return html
    names = {section["id"]: section.get("name", section["id"]) for section in sections}
    text = " -> ".join(names.get(sid, sid) for sid in flow_chain(sections, weights))
    chain_html = f'<div class="arrow-chain">{html_escape(text)}</div>'
    return _ARROW_CHAIN.sub(lambda _: chain_html, html)
