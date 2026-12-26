"""Tìm kiếm toàn văn trên `nut_fts` (nhãn, tên đầy đủ, chữ ký, tài liệu, từ khoá đã tách)."""
from __future__ import annotations

import re
import sqlite3

from nexgraph_engine.core.text.keywords import split_identifier
from nexgraph_engine.core.text.terms import drop_vi_stopwords, fold, has_vietnamese
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import Node

MAX_TERMS = 8
MAX_CANDIDATES = 500
# Trọng số cột theo thứ tự nhan, ten_day_du, chu_ky, tai_lieu, tu_khoa.
BM25_WEIGHTS = "10, 4, 3, 1, 5"


def build_match_query(q: str, any_terms: bool = False, *, fold_d: bool = False) -> str | None:
    """Biến chuỗi người dùng nhập thành truy vấn FTS5 an toàn: mọi từ nằm trong ngoặc kép nên toán tử không có nghĩa.
    any_terms=True (Hỏi graph): khớp từ nào cũng được, bm25 xếp nút khớp nhiều từ hiếm lên trước.

    Câu tiếng Việt: bỏ từ dừng cơ bản trước khi dựng truy vấn; token 2–3 ký tự CÓ DẤU tiếng Việt chỉ khớp
    nguyên từ (không thêm `*`) để `the`/`sao` không kéo về `other`/`saver` (A4-F4). Token không dấu
    (kể cả trong câu tiếng Việt) vẫn giữ tiền tố như main, để không mất recall (I3).
    Khi `fold_d=True`, mở rộng thêm dạng gập `đ` → `d` vì SQLite FTS5 `unicode61 remove_diacritics`
    không phân rã `đ` (U+0111) theo NFD.
    """
    terms: list[str] = []
    for token in drop_vi_stopwords(re.findall(r"\w+", q, re.UNICODE), q)[:MAX_TERMS]:
        parts = split_identifier(token)
        if not parts:  # chỉ gồm gạch dưới
            continue
        low = token.lower()
        suffix_star = "" if (len(parts) == 1 and len(low) < 4 and has_vietnamese(token)) else "*"
        if len(parts) == 1:
            folded = fold(low) if fold_d else low
            if folded and folded != low:
                terms.append(f'("{low}"{suffix_star} OR "{folded}"{suffix_star})')
            else:
                terms.append(f'"{low}"{suffix_star}')
        else:
            part_clauses = []
            for p in parts:
                fp = fold(p) if fold_d else p
                part_clauses.append(f'("{p}" OR "{fp}")' if fp and fp != p else f'"{p}"')
            folded = fold(low) if fold_d else low
            head = f'"{low}"* OR "{folded}"*' if folded and folded != low else f'"{low}"*'
            terms.append(f'({head} OR ({" AND ".join(part_clauses)}))')
    return (" OR " if any_terms else " AND ").join(terms) or None


def search(conn: sqlite3.Connection, q: str, *, kinds: set[NodeKind] | None = None,
           limit: int = 20, any_terms: bool = False) -> list[tuple[Node, float]]:
    match = build_match_query(q, any_terms, fold_d=True)
    if match is None:
        return []
    where, args = "nut_fts MATCH ? AND n.loai_nut <> 'repository'", [match]
    if kinds:
        where += f" AND n.loai_nut IN ({','.join('?' * len(kinds))})"
        args += sorted(k.value for k in kinds)
    try:
        rows = conn.execute(
            "SELECT n.*, t.duong_dan_tuong_doi AS file, t.ngon_ngu AS language"
            " FROM nut_fts JOIN nut n ON n.ma_nut = nut_fts.rowid LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            f" WHERE {where} ORDER BY bm25(nut_fts, {BM25_WEIGHTS}) LIMIT ?",
            [*args, min(limit * 5, MAX_CANDIDATES)]).fetchall()
    except sqlite3.OperationalError:
        return []
    needle = q.strip().casefold()
    scored: list[tuple[Node, float]] = []
    for rank, row in enumerate(rows):  # rows đã theo bm25 tăng dần (tốt nhất trước)
        node = GraphStore.row_to_node(row)
        label = node.label.casefold()
        tier = 2.0 if label == needle else 1.0 if label.startswith(needle) else 0.0
        score = tier + 1.0 / (1 + rank)
        if node.is_test:
            score *= 0.5
        scored.append((node, score))
    scored.sort(key=lambda p: -p[1])
    return scored[:limit]
