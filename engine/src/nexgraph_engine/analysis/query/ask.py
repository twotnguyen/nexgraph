"""Hỏi graph không cần AI: chọn hạt giống và mở rộng BFS/DFS trong ngân sách token như `graphify query`.

Hạt giống chấm bằng chính hàm của Graphify (`serve.py`: tầng exact/prefix/substring nhân IDF, giảm ×0.3 cho
test/tài liệu/cấu hình, đảm bảo mỗi từ một hạt giống) trên đồ thị cầu nối, nên id nút là `id_nut`.
"""
from __future__ import annotations

from collections import deque
from typing import Literal

from nexgraph_engine.adapters.graphify.serve import (
    _RELATIONAL_INTENT_TERMS,
    _find_node_tiers,
    _pick_seeds,
    _query_name_refusal,
    _query_path_weight,
    _query_terms,
    _score_query,
    find_node_ambiguity,
)

from nexgraph_engine.analysis.bridge.to_nx import Scope, build_nx
from nexgraph_engine.analysis.flows.query import flows_for_nodes
from nexgraph_engine.analysis.query.common import edges_between, nodes_by_pk
from nexgraph_engine.analysis.query.contracts import edge_json, node_json
from nexgraph_engine.core.text.terms import (
    NO_MATCH_SUGGESTION,
    drop_vi_stopwords,
    has_vietnamese,
    has_words,
    seed_matches,
)
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.search import build_match_query

HUB_FLOOR = 50  # nút có bậc >= max(50, p99) không được mở rộng tiếp (trừ hạt giống), như `_bfs` của Graphify
_TYPES = ("CALLS", "IMPORTS", "INHERITS", "IMPLEMENTS", "REFERENCES", "USES_TYPE", "TESTED_BY", "DEFINES",
          "DOCUMENTS", "DEPENDS_ON", "SEMANTIC_RELATED", "COMPOSES", "NAVIGATES_TO",
          "HTTP_CALLS", "HANDLES")  # bỏ CONTAINS (cây thư mục)


def _to_canonical(ids: list[str], ext_to_internal: dict[str, str]) -> list[str]:
    """Ánh xạ ngược ID Graphify (kể cả hậu tố giải xung đột `_2`, `_3`) về `id_nut` chuẩn không trùng."""
    out: list[str] = []
    seen: set[str] = set()
    for nid in ids:
        canonical = ext_to_internal.get(nid, nid)
        if canonical not in seen:
            seen.add(canonical)
            out.append(canonical)
    return out


def _cost(label: str, qname: str, file: str | None) -> int:
    return max(1, (len(label) + len(qname) + len(file or "")) // 4)  # ~4 ký tự một token, như Graphify


def _node_matches(G, node_id: str, terms: list[str]) -> bool:
    data = G.nodes[node_id]
    return seed_matches(data.get("label", ""), data.get("qualified_name", "") or data.get("qname", ""),
                        data.get("source_file", ""), terms)


def _seed_ids(G, question: str) -> tuple[list[str], list[str]]:
    """(hạt giống, ứng viên trùng tên). Câu hỏi là đúng tên của nhiều nút ở nhiều tệp thì không chọn bừa."""
    if _query_name_refusal(G, question):
        # Trùng ở nhiều tệp: mỗi tệp một ứng viên; trùng trong một tệp (nhiều `build` của widget): cả tầng thắng.
        source_exact, exact, _, _ = _find_node_tiers(G, question)
        return [], find_node_ambiguity(G, question) or source_exact or exact
    terms = _query_terms(question)
    vietnamese = has_vietnamese(question)
    content = drop_vi_stopwords(terms, question) if vietnamese else terms
    if vietnamese and not content:
        return [], []
    # Chấm điểm bằng MỌI từ như main (hư từ vẫn có thể là hạt giống hợp lệ, vd `tim_nguoi_dung`
    # khi hỏi "người dùng đăng nhập thế nào"); chỉ lọc hạt giống theo từ có nghĩa để bỏ chuỗi con rác.
    qs = _score_query(G, terms, collect_per_term_seeds=True, path_weight=_query_path_weight(terms))
    best = qs.best_seed_by_term
    intent = {t for t in best if t in _RELATIONAL_INTENT_TERMS}
    if intent and any(t not in _RELATIONAL_INTENT_TERMS for t in terms):  # "calls", "uses"… không làm hạt giống
        best = {t: nid for t, nid in best.items() if t not in intent}
    seeds = _pick_seeds(qs.ranked, G=G, best_seed_by_term=best, term_order=qs.term_order)
    if vietnamese:
        # Chỉ nhận hạt giống khớp theo ranh giới từ/định danh: bỏ kiểu `thế` → `the` trong `other`.
        seeds = [node_id for node_id in seeds if _node_matches(G, node_id, content)]
    return seeds, []


def _hubs(G) -> set[str]:
    degrees = sorted(d for _, d in G.degree())
    threshold = max(HUB_FLOOR, degrees[int(len(degrees) * 0.99)]) if degrees else HUB_FLOOR
    return {n for n, d in G.degree() if d >= threshold}


def _no_match() -> dict:
    return {"seeds": [], "nodes": [], "edges": [], "flows": [], "truncated": False, "ambiguous": [],
            "suggestion": NO_MATCH_SUGGESTION}


def ask_graph(store: GraphStore, question: str, depth: int = 2, budget: int = 2000,
              mode: Literal["bfs", "dfs"] = "bfs") -> dict:
    if build_match_query(question) is None:
        if has_words(question):  # toàn từ dừng: gợi ý cách hỏi, không ném lỗi cụt
            return _no_match()
        raise ValueError("Câu hỏi không có từ nào tìm được")
    # shortcut: dựng lại đồ thị cầu nối mỗi câu hỏi (~9 ms/1.000 cạnh); repo trên ~100.000 cạnh thì cache G theo lần index.
    # Dùng `id_mode="graphify"` để chấm điểm hạt giống khớp 100% với Graphify rồi ánh xạ ngược về `id_nut` chuẩn.
    bg = build_nx(store, Scope(limit=10**9), id_mode="graphify")
    raw_seeds, raw_rivals = _seed_ids(bg.G, question)
    rivals = _to_canonical(raw_rivals, bg.ext_to_internal)
    if rivals:
        return {"seeds": [], "nodes": [], "edges": [], "flows": [], "truncated": False,
                "ambiguous": [node_json(n) for n in (store.get_node(r) for r in rivals) if n is not None]}
    seed_ids = _to_canonical(raw_seeds, bg.ext_to_internal)
    if not seed_ids:
        return _no_match()
    seeds = [n for n in (store.get_node(i) for i in seed_ids) if n is not None]
    hubs = {bg.ext_to_internal.get(nid, nid) for nid in _hubs(bg.G)} - set(seed_ids)
    conn = store.conn
    marks_t = ",".join("?" * len(_TYPES))
    taken: list[int] = []
    spent, truncated = 0, False
    queue: deque[tuple[int, int]] = deque((store.pk_of(n.id), 0) for n in seeds)
    seen = {pk for pk, _ in queue}
    while queue:
        pk, d = queue.popleft() if mode == "bfs" else queue.pop()
        row = conn.execute("SELECT n.nhan, n.ten_day_du, t.duong_dan_tuong_doi, n.id_nut FROM nut n"
                           " LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.ma_nut = ?", (pk,)).fetchone()
        cost = _cost(row[0], row[1], row[2])
        if spent + cost > budget:
            truncated = True
            break
        spent += cost
        taken.append(pk)
        if d >= depth or row[3] in hubs:
            continue
        for r in conn.execute(
                f"SELECT ma_nut_dich FROM canh WHERE ma_nut_nguon = ? AND loai_canh IN ({marks_t})"
                f" UNION SELECT ma_nut_nguon FROM canh WHERE ma_nut_dich = ? AND loai_canh IN ({marks_t})",
                [pk, *_TYPES, pk, *_TYPES]):
            if r[0] not in seen:
                seen.add(r[0])
                queue.append((r[0], d + 1))
    seed_pks = [store.pk_of(n.id) for n in seeds]
    flows = flows_for_nodes(store, seed_pks, limit=3)
    return {"seeds": [node_json(n) for n in seeds], "nodes": [node_json(n) for n in nodes_by_pk(store, taken)],
            "edges": [edge_json(e) for e in edges_between(store, taken, _TYPES)], "flows": flows,
            "truncated": truncated, "ambiguous": []}
