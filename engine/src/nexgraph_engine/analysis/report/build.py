"""Báo cáo đồ thị kiểu GRAPH_REPORT của Graphify, tính từ SQLite qua cầu nối (spec F10 §3.3)."""
from __future__ import annotations

import logging
import os
import tempfile
from pathlib import Path

from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.bridge.to_nx import OTHER_COMMUNITY, BridgeGraph, build_nx, write_graph_json
from nexgraph_engine.analysis.diagnostics.multigraph import diagnose_store
from nexgraph_engine.analysis.query.common import edges_by_id, nodes_by_pk
from nexgraph_engine.analysis.query.contracts import edge_json, node_json
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.report.i18n import (
    check_lang,
    community_label,
    translate_questions,
    translate_surprising,
    warning_text,
)
from nexgraph_engine.analysis.changes.freshness import freshness
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.storage.store.graph_store import GraphStore

os.environ.setdefault("GRAPHIFY_BACKEND", "none")  # không bao giờ để Graphify tự dò claude-cli (spec F10 §5)

logger = logging.getLogger(__name__)

GOD_NODES = 10
GAP_ITEMS = 20
# Nút cô lập như Knowledge Gaps của Graphify (`report.py`, `_is_contains_only_ast_node`): không có láng giềng nào,
# hoặc đúng một láng giềng mà không chỉ qua cạnh chứa. Khai báo chỉ có cạnh chứa từ tệp/lớp là bình thường.
# Loại trừ nút nằm dưới tệp ảo `__(graphify-external)` (decorator/thư viện ngoài không phải lỗ hổng mã dự án).
_ISOLATED = ("FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
             " LEFT JOIN (SELECT ma_nut_nguon AS a, ma_nut_dich AS b, loai_canh AS t FROM canh"
             " UNION ALL SELECT ma_nut_dich, ma_nut_nguon, loai_canh FROM canh) nb ON nb.a = n.ma_nut"
             " WHERE n.loai_nut NOT IN ('file', 'directory', 'repository') AND n.la_kiem_thu = 0"
             " AND ifnull(t.duong_dan_tuong_doi, '') <> ? AND ifnull(t.duong_dan_tuong_doi, '') NOT LIKE '%://%'"
             " GROUP BY n.ma_nut HAVING count(DISTINCT nb.b) = 0"
             " OR (count(DISTINCT nb.b) = 1 AND sum(nb.t NOT IN ('CONTAINS', 'DEFINES')) > 0)")

_NON_STRUCTURAL_RELATIONS = frozenset({"contains", "tested_by"})


def _gaps(store: GraphStore, source: SourcePolicy | None = None) -> dict:
    q = store.conn.execute
    isolated_rows = q(
        f"SELECT n.ma_nut, ifnull(t.duong_dan_tuong_doi, '') {_ISOLATED} ORDER BY n.ma_nut",
        (EXTERNAL_FILE,),
    ).fetchall()
    isolated = [
        r[0]
        for r in isolated_rows
        if source is None or not r[1] or source.allows(str(r[1]))
    ]
    amb_rows = q(
        "SELECT c.ma_canh, ifnull(ts.duong_dan_tuong_doi, ''), ifnull(td.duong_dan_tuong_doi, '')"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.muc_tin_cay = 'AMBIGUOUS'"
        " ORDER BY c.diem_tin_cay, c.ma_canh"
    ).fetchall()
    allowed_amb = [
        r[0]
        for r in amb_rows
        if source is None or (
            (not r[1] or r[1] == EXTERNAL_FILE or source.allows(str(r[1])))
            and (not r[2] or r[2] == EXTERNAL_FILE or source.allows(str(r[2])))
        )
    ]
    return {"isolated": {"total": len(isolated), "nodes": [node_json(n) for n in nodes_by_pk(store, isolated[:GAP_ITEMS])]},
            "ambiguous_edges": {"total": len(allowed_amb),
                                "edges": [edge_json(e) for e in edges_by_id(store, allowed_amb[:GAP_ITEMS])]}}


def _structural_degree(bg: BridgeGraph, nid: str) -> int:
    """Đếm bậc cấu trúc (bỏ `contains`/`tested_by` và nút kiểm thử) khớp với `health.py`."""
    deg = 0
    for nb, edata in bg.G[nid].items():
        if bg.G.nodes[nb].get("is_test"):
            continue
        if edata.get("relation") in _NON_STRUCTURAL_RELATIONS:
            continue
        deg += 1
    return deg


def _god_nodes(store: GraphStore, bg: BridgeGraph, labels: dict[int, str] | None = None) -> list[dict]:
    from nexgraph_engine.adapters.graphify.analysis import god_nodes

    candidates: list[tuple[int, int, str]] = []
    seen: set[str] = set()
    for g in god_nodes(bg.G, top_n=max(GOD_NODES * 5, 50)):
        nid = g["id"]
        if nid in seen:
            continue
        seen.add(nid)
        attrs = bg.G.nodes[nid]
        if attrs.get("is_test") or attrs.get("kind") == "file":  # test và tệp làm nhiễu xếp hạng (danh-gia-repo-lon.md)
            continue
        sdeg = _structural_degree(bg, nid)
        candidates.append((sdeg, int(g["degree"]), nid))

    use_structural = any(sdeg > 0 for sdeg, _, _ in candidates)
    candidates.sort(key=lambda item: (-(item[0] if use_structural else item[1]), -item[1], item[2]))

    out = []
    for sdeg, raw_deg, nid in candidates:
        node = store.get_node(nid)
        if node is None:
            continue
        attrs = bg.G.nodes[nid]
        cid = attrs.get("community")
        nd = node_json(node)
        has_comm = cid is not None and cid != OTHER_COMMUNITY
        if has_comm and nd.get("community") is None:
            nd["community"] = cid
        entry: dict[str, object] = {
            "node": nd,
            "degree": sdeg if use_structural else raw_deg,
            "community": f"com:{cid}" if has_comm else None,
            "community_label": labels.get(cid) if (has_comm and labels is not None) else None,
        }
        out.append(entry)
        if len(out) == GOD_NODES:
            break
    return out


def _benchmark(bg: BridgeGraph, warnings: list[str], lang: str) -> dict | None:
    if bg.G.number_of_nodes() == 0:
        return None
    from nexgraph_engine.adapters.graphify.analysis import run_benchmark
    with tempfile.TemporaryDirectory(prefix="nexgraph-bench-") as d:
        path = Path(d) / "graph.json"
        try:
            write_graph_json(bg, path)
            r = run_benchmark(graph_path=str(path))
        except Exception as exc:  # benchmark chỉ là mục phụ của báo cáo
            logger.warning("Không chạy được benchmark của báo cáo", exc_info=True)
            # Mục benchmark biến mất khỏi báo cáo thì người dùng phải biết vì sao (ENG-07/M3).
            warnings.append(warning_text("benchmark_failed", lang, detail=f"{type(exc).__name__}: {exc}"))
            return None
    if "error" in r:
        logger.warning("Benchmark trả lỗi: %s", str(r["error"])[:300])
        warnings.append(warning_text("benchmark_error", lang, detail=str(r["error"])[:300]))
        return None
    return {"corpus_tokens": r["corpus_tokens"], "graph_tokens": r["avg_query_tokens"], "reduction": r["reduction_ratio"]}


def report_json(store: GraphStore, root: Path, source: SourcePolicy | None = None,
                sources_dir: Path | None = None, *, lang: str = "en",
                out_dir: Path | None = None) -> dict:
    """`lang="en"` giữ nguyên chuỗi Graphify (hành vi cũ); `lang="vi"` dịch ở lớp NexGraph."""
    lang = check_lang(lang, "en")  # lang sai phải ném ValueError như build_tour (M3, review 23/11)
    from nexgraph_engine.adapters.graphify.analysis import suggest_questions, surprising_connections
    bg = build_nx(store, keep_file=source.allows if source else None)
    labels = {cid: community_label(name, lang) for cid, name in bg.labels.items()}
    communities = [{"id": f"com:{cid}", "label": labels[cid], "size": len(members),
                    "cohesion": bg.cohesion[cid]}
                   for cid, members in sorted(bg.communities.items()) if cid != OTHER_COMMUNITY]
    surprising = translate_surprising(
        [{"source": s["source"], "target": s["target"], "source_files": s.get("source_files", []),
          "relation": s.get("relation", ""), "why": s.get("why") or s.get("note", "")}
         for s in surprising_connections(bg.G, bg.communities, top_n=5)], lang)
    # `suggest_questions` nhận nhãn đã dịch như danh sách `communities`; nhãn thô trong CSDL là tiếng Việt
    # (`Khác`, `Cụm quanh X`) nên câu hỏi EN từng lộ `Should \`Khác\` be split...` (A3b-P3 Minor i18n).
    questions = translate_questions(
        [{"question": q["question"], "why": q.get("why", "")}
         for q in suggest_questions(bg.G, bg.communities, labels, top_n=7)], lang)
    warnings: list[str] = []
    diagnostics = diagnose_store(store, max_examples=5)
    raw_hyperedges = store.list_hyperedges()
    hyperedges: list[dict[str, object]] = []
    for he in raw_hyperedges:
        if source is not None and he.file and not source.allows(he.file):
            continue
        if source is not None and not all(nid in bg.G for nid in he.nodes):
            continue
        hyperedges.append({
            "id": he.id,
            "label": he.label,
            "relation": he.relation,
            "nodes": list(he.nodes),
            "confidence": he.confidence.value,
            "confidence_score": he.confidence_score,
            "origin": he.origin.value,
            "rationale": he.rationale,
            "file": he.file,
        })
    if source is not None:
        diagnostics = {
            **diagnostics,
            "top_examples": [
                ex for ex in diagnostics["top_examples"]
                if ex["source"] in bg.G and ex["target"] in bg.G
            ],
        }
    raw_cycles = import_cycles(store.conn)
    if source is not None:
        visible_cycles = [
            c for c in raw_cycles.get("cycles", [])
            if c.get("files") and all(source.allows(str(f)) for f in c["files"])
        ]
        cycles_out = {**raw_cycles, "cycles": visible_cycles, "total": len(visible_cycles)}
    else:
        cycles_out = raw_cycles
    return {"god_nodes": _god_nodes(store, bg, labels), "communities": communities, "surprising": surprising,
            "questions": questions, "benchmark": _benchmark(bg, warnings, lang), "truncated": bg.truncated,
            "warnings": warnings,
            "cycles": cycles_out, "freshness": freshness(store, root, sources_dir, out_dir=out_dir, source=source),
            "gaps": _gaps(store, source=source),
            "diagnostics": diagnostics, "hyperedge_count": len(hyperedges), "hyperedges": hyperedges}


AUDIT_FILES = 50


def audit_json(store: GraphStore, source: SourcePolicy | None = None) -> dict:
    """Tỉ lệ cạnh EXTRACTED/INFERRED/AMBIGUOUS và lỗi phân tích theo loại (resource `audit`)."""
    q = store.conn.execute
    if source is None:
        counts = dict(q("SELECT muc_tin_cay, count(*) FROM canh GROUP BY muc_tin_cay").fetchall())
        by_kind = dict(q("SELECT loai, count(*) FROM loi_phan_tich GROUP BY loai").fetchall())
        files = [{"file": r[0], "kind": r[1], "detail": r[2]} for r in q(
            "SELECT t.duong_dan_tuong_doi, l.loai, l.chi_tiet FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
            " ORDER BY t.duong_dan_tuong_doi, l.loai LIMIT ?", (AUDIT_FILES,))]
    else:
        counts = {}
        for conf, s_file, d_file in q(
            "SELECT c.muc_tin_cay, ifnull(ts.duong_dan_tuong_doi, ''), ifnull(td.duong_dan_tuong_doi, '')"
            " FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
            " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        ):
            if ((s_file and s_file != EXTERNAL_FILE and not source.allows(str(s_file)))
                    or (d_file and d_file != EXTERNAL_FILE and not source.allows(str(d_file)))):
                continue
            counts[conf] = counts.get(conf, 0) + 1
        by_kind = {}
        files = []
        for fpath, kind, detail in q(
            "SELECT t.duong_dan_tuong_doi, l.loai, l.chi_tiet FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
            " ORDER BY t.duong_dan_tuong_doi, l.loai"
        ):
            if not source.allows(str(fpath)):
                continue
            by_kind[kind] = by_kind.get(kind, 0) + 1
            if len(files) < AUDIT_FILES:
                files.append({"file": fpath, "kind": kind, "detail": detail})
    total = sum(counts.values())
    by_conf = {c: {"count": counts.get(c, 0), "ratio": round(counts.get(c, 0) / total, 4) if total else 0.0}
               for c in ("EXTRACTED", "INFERRED", "AMBIGUOUS")}
    diag = diagnose_store(store, max_examples=5)
    if source is not None:
        bg = build_nx(store, keep_file=source.allows)
        diag = {
            **diag,
            "top_examples": [
                ex for ex in diag["top_examples"]
                if ex["source"] in bg.G and ex["target"] in bg.G
            ],
        }
    return {"edges": total, "by_confidence": by_conf,
            "parse_errors": {"total": sum(by_kind.values()), "by_kind": by_kind, "files": files},
            "multigraph_diagnostics": diag}


def lessons_for_report(
    store: GraphStore,
    source: SourcePolicy | None = None,
    *,
    allowed_nodes: set[str] | None = None,
) -> dict | None:
    """Tổng hợp bài học từ `ky_uc` (`aggregate_lessons`) để đưa vào `GRAPH_REPORT.md` (CH-13).

    Trả None khi chưa có bài học nào (giữ nguyên báo cáo cho dự án chưa đánh giá).
    Khi có `source` (`SourcePolicy`) hoặc `allowed_nodes` (xuất theo phạm vi), lọc sạch dữ liệu ngoài biên.
    """
    from nexgraph_engine.analysis.memory import lessons, source_filter

    allows = source_filter(source, store.conn) if source is not None else None
    agg = lessons(store.conn, allows=allows)
    preferred = list(agg.get("preferred") or [])
    tentative = list(agg.get("tentative") or [])
    contested = list(agg.get("contested") or [])
    dead_ends = list(agg.get("dead_ends") or [])
    corrections = list(agg.get("corrections") or [])
    labels = dict(agg.get("labels") or {})

    if allowed_nodes is not None:
        preferred = [e for e in preferred if e.get("node") in allowed_nodes]
        tentative = [e for e in tentative if e.get("node") in allowed_nodes]
        contested = [e for e in contested if e.get("node") in allowed_nodes]
        dead_ends = [d for d in dead_ends if any(n in allowed_nodes for n in d.get("nodes") or [])]
        corrections = [c for c in corrections if any(n in allowed_nodes for n in c.get("nodes") or [])]

    if not (preferred or tentative or contested or dead_ends or corrections):
        return None
    return {
        "preferred": preferred,
        "tentative": tentative,
        "contested": contested,
        "dead_ends": dead_ends,
        "corrections": corrections,
        "labels": labels,
    }


def _render_lessons_markdown(lessons_data: dict | None, lang: str) -> str:
    """Dựng mục `## Lessons Learned` (EN) / `## Bài học rút ra` (VI) cho `GRAPH_REPORT.md`."""
    if not lessons_data:
        return ""
    preferred = lessons_data.get("preferred") or []
    tentative = lessons_data.get("tentative") or []
    contested = lessons_data.get("contested") or []
    corrections = lessons_data.get("corrections") or []
    dead_ends = lessons_data.get("dead_ends") or []
    if not (preferred or tentative or contested or corrections or dead_ends):
        return ""
    labels: dict[str, str] = lessons_data.get("labels") or {}
    vi = lang == "vi"

    def _lbl(nid: str) -> str:
        return labels.get(nid) or nid

    lines: list[str] = ["", "## Bài học rút ra" if vi else "## Lessons Learned"]
    if preferred:
        lines += [
            "",
            "**Nguồn ưu tiên**" if vi else "**Preferred sources**",
        ]
        for e in preferred[:10]:
            nid = str(e.get("node") or "")
            uses = e.get("uses", 0)
            score = e.get("score", 0)
            if vi:
                lines.append(f"- `{_lbl(nid)}` ({uses}× hữu ích, điểm={score})")
            else:
                lines.append(f"- `{_lbl(nid)}` ({uses}× useful, score={score})")
    if tentative:
        lines += [
            "",
            "**Nguồn tiềm năng**" if vi else "**Tentative sources**",
        ]
        for e in tentative[:10]:
            nid = str(e.get("node") or "")
            uses = e.get("uses", 0)
            score = e.get("score", 0)
            if vi:
                lines.append(f"- `{_lbl(nid)}` ({uses}× xác nhận, điểm={score})")
            else:
                lines.append(f"- `{_lbl(nid)}` ({uses}× corroborated, score={score})")
    if contested:
        lines += [
            "",
            "**Nguồn cần kiểm chứng lại**" if vi else "**Contested sources**",
        ]
        for e in contested[:10]:
            nid = str(e.get("node") or "")
            verdict = e.get("verdict") or "mixed"
            score = e.get("score", 0)
            if vi:
                lines.append(f"- `{_lbl(nid)}` (kết luận={verdict}, điểm={score})")
            else:
                lines.append(f"- `{_lbl(nid)}` (verdict={verdict}, score={score})")
    if corrections:
        lines += [
            "",
            "**Đính chính từ đánh giá**" if vi else "**Corrections**",
        ]
        for c in corrections[:10]:
            q = str(c.get("question") or "").strip()
            corr = str(c.get("correction") or "").strip()
            nodes = ", ".join(f"`{_lbl(n)}`" for n in c.get("nodes") or [])
            suffix = f" ({nodes})" if nodes else ""
            lines.append(f'- "{q}": {corr}{suffix}')
    if dead_ends:
        lines += [
            "",
            "**Ngõ cụt đã biết**" if vi else "**Known dead ends**",
        ]
        for d in dead_ends[:10]:
            q = str(d.get("question") or "").strip()
            nodes = ", ".join(f"`{_lbl(n)}`" for n in d.get("nodes") or [])
            lines.append(f'- "{q}"' + (f" -> {nodes}" if nodes else ""))
    return "\n".join(lines)


def report_markdown(store: GraphStore, project_name: str, source: SourcePolicy | None = None, *,
                    lang: str = "en") -> str:
    if source is not None:
        visible_files = sum(
            1
            for r in store.conn.execute(
                "SELECT duong_dan_tuong_doi FROM tep"
                " WHERE duong_dan_tuong_doi <> ? AND duong_dan_tuong_doi NOT LIKE '%://%'",
                (EXTERNAL_FILE,),
            )
            if source.allows(str(r[0]))
        )
    else:
        visible_files = store.stats()["files"]
    return render_report_markdown(
        build_nx(store, keep_file=source.allows if source else None),
        project_name,
        visible_files,
        lang=lang,
        lessons_data=lessons_for_report(store, source=source),
    )


def render_report_markdown(
    bg: BridgeGraph,
    project_name: str,
    files: int,
    *,
    lang: str = "en",
    lessons_data: dict | None = None,
) -> str:
    """`lang="vi"` dịch báo cáo như tab Báo cáo (A3b-P1 F4); `en` giữ nguyên chuỗi Graphify.

    Câu hỏi gợi ý/lý do dịch bằng `report/i18n.py` như route `/report`; tiêu đề mục và câu khung dịch
    bằng `report/markdown_i18n.py`. Nhãn cụm lưu tiếng Việt nên được dịch trước khi sinh câu hỏi.
    """
    from nexgraph_engine.adapters.graphify.analysis import god_nodes, suggest_questions, surprising_connections
    from nexgraph_engine.adapters.graphify.analysis import generate

    from nexgraph_engine.analysis.report.markdown_i18n import localize_markdown
    from nexgraph_engine.core.text.rebrand import replace_phrases

    lang = check_lang(lang, "en")
    if bg.G.number_of_nodes() == 0:
        if lang == "vi":
            empty = (
                f"# Báo cáo đồ thị — {project_name}\n\n"
                f"## Tóm tắt\n- {files} tệp · 0 nút · 0 cạnh\n\n"
                "Chưa có ký hiệu mã nguồn nào được lập chỉ mục trong đồ thị.\n"
            )
        else:
            empty = (
                f"# Graph Report — {project_name}\n\n"
                f"## Summary\n- {files} files · 0 nodes · 0 edges\n\n"
                "No code symbols have been indexed into the graph yet.\n"
            )
        lessons_block = _render_lessons_markdown(lessons_data, lang)
        return (empty.rstrip("\n") + "\n" + lessons_block + "\n") if lessons_block else empty
    labels = {cid: community_label(name, lang) for cid, name in bg.labels.items()}
    questions = translate_questions(
        [{key: q[key] for key in ("type", "question", "why") if key in q}
         for q in suggest_questions(bg.G, bg.communities, labels)], lang)
    md = generate(bg.G, bg.communities, bg.cohesion, labels, god_nodes(bg.G),
                  surprising_connections(bg.G, bg.communities),
                  {"total_files": files, "total_words": 0}, {"input": 0, "output": 0}, project_name,
                  suggested_questions=questions)
    # NexGraph không đếm từ và không gọi LLM: bỏ hai số mà Graphify sẽ in ra như thật.
    lines = []
    for line in md.splitlines():
        if line.startswith("- Token cost:"):
            continue
        if line.startswith(f"- {files} files · ~"):
            line = f"- {files} files"
        lines.append(line)
    # ADR 0025: đổi câu mẫu nhắc lệnh của vendor TRƯỚC khi dịch (bản dịch khớp câu tiếng Anh đã đổi).
    trailing_nl = "\n" if md.endswith("\n") else ""
    text, _ = replace_phrases("\n".join(lines) + trailing_nl)
    out = localize_markdown(text, lang)
    lessons_block = _render_lessons_markdown(lessons_data, lang)
    if lessons_block:
        out = out.rstrip("\n") + "\n" + lessons_block + trailing_nl
    return out
