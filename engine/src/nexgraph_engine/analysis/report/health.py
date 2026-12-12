"""Deterministic offline Architecture Health Score (0–100) & anti-pattern report (W2.4).

Computes 5 transparent dimensions directly from SQLite:
- Import cycles (`import_cycles`)
- Community cohesion (`khoi_kien_truc.do_gan_ket`)
- God nodes (high fan-in/fan-out symbols)
- Orphan modules (isolated non-entry source files)
- Dead code ratio (5-pass `detect_dead_code`)
"""
from __future__ import annotations

import posixpath
import sqlite3
from typing import Any

from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.report.dead_code import detect_dead_code
from nexgraph_engine.core.ids import EXTERNAL_FILE

_WEIGHTS = {
    "cycles": 0.25,
    "cohesion": 0.25,
    "god_nodes": 0.20,
    "orphan_modules": 0.15,
    "dead_code": 0.15,
}

_GOD_DEGREE_MIN = 20
_ENTRY_BASENAMES = frozenset({
    "main.py", "__main__.py", "__init__.py", "app.py", "cli.py", "manage.py", "wsgi.py", "asgi.py",
    "index.ts", "index.tsx", "index.js", "index.jsx", "main.ts", "main.tsx", "app.ts", "app.tsx",
    "main.dart", "main.go", "main.rs", "lib.rs", "Program.cs", "Main.java",
})
_NON_CODE_LANGS = frozenset({
    "markdown", "json", "yaml", "toml", "ini", "text", "pdf", "docx", "xlsx", "image", "media", "external", "sql",
})


def _grade(score: int) -> str:
    if score >= 90:
        return "A"
    if score >= 80:
        return "B"
    if score >= 70:
        return "C"
    if score >= 60:
        return "D"
    return "F"


def _clamp_score(val: float) -> int:
    return max(0, min(100, round(val)))


def compute_health(conn: sqlite3.Connection) -> dict[str, Any]:
    """Compute deterministic 0–100 Architecture Health Score and actionable anti-patterns."""
    total_files = int(
        conn.execute(
            "SELECT count(*) FROM tep WHERE duong_dan_tuong_doi <> ?",
            (EXTERNAL_FILE,),
        ).fetchone()[0]
    )
    total_symbols = int(
        conn.execute(
            "SELECT count(*) FROM nut WHERE loai_nut NOT IN ('file', 'directory', 'repository')"
        ).fetchone()[0]
    )

    anti_patterns: list[dict[str, Any]] = []

    # 1. Import cycles
    cyc_data = import_cycles(conn, limit=50)
    cycles = cyc_data["cycles"]
    cycle_count = int(cyc_data["total"])
    cycle_files = {f for c in cycles for f in c["files"]}
    cycle_file_ratio = len(cycle_files) / max(total_files, 1)
    cycle_penalty = min(100.0, cycle_file_ratio * 180.0 + cycle_count * 6.0)
    cycle_score = _clamp_score(100.0 - cycle_penalty)
    for cyc in cycles[:10]:
        fs = cyc["files"]
        anti_patterns.append({
            "kind": "import_cycle",
            "severity": "high" if cyc["size"] >= 4 else "medium",
            "title": f"Vòng phụ thuộc ({cyc['size']} tệp)",
            "message": " → ".join(fs[:5]) + (" → ..." if len(fs) > 5 else f" → {fs[0]}"),
            "file": fs[0] if fs else None,
            "line": 1,
            "node_id": f"{fs[0]}#file" if fs else None,
            "files": fs,
        })

    # 2. Community cohesion
    comm_rows = conn.execute(
        "SELECT ma_khoi, ten, do_gan_ket FROM khoi_kien_truc ORDER BY do_gan_ket ASC, ma_khoi ASC"
    ).fetchall()
    if comm_rows:
        avg_cohesion = sum(float(r[2]) for r in comm_rows) / len(comm_rows)
        cohesion_score = _clamp_score(avg_cohesion * 100.0)
        for cid, cname, coh in comm_rows:
            if float(coh) < 0.35:
                sample = conn.execute(
                    "SELECT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                    " WHERE n.ma_khoi = ? AND n.loai_nut = 'file' ORDER BY t.duong_dan_tuong_doi LIMIT 1",
                    (cid,),
                ).fetchone()
                sample_file = sample[0] if sample else None
                anti_patterns.append({
                    "kind": "low_cohesion",
                    "severity": "medium",
                    "title": f"Cụm gắn kết thấp: {cname}",
                    "message": f"Độ gắn kết {round(float(coh), 2)} (< 0.35) — nên tách ranh giới module rõ hơn.",
                    "file": sample_file,
                    "line": 1 if sample_file else None,
                    "node_id": f"{sample_file}#file" if sample_file else None,
                })
    else:
        avg_cohesion = 0.75
        cohesion_score = 75

    # 3. God nodes (symbols with excessive CALLS/IMPORTS/REFERENCES degree)
    deg_rows = conn.execute(
        "SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi, n.dong_bat_dau,"
        " (SELECT count(*) FROM canh c WHERE (c.ma_nut_nguon = n.ma_nut OR c.ma_nut_dich = n.ma_nut)"
        "  AND c.loai_canh IN ('CALLS', 'IMPORTS', 'REFERENCES', 'USES_TYPE')) AS deg"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut NOT IN ('file', 'directory', 'repository') AND n.la_kiem_thu = 0"
        " AND t.duong_dan_tuong_doi <> ?"
        " ORDER BY deg DESC, n.id_nut ASC",
        (EXTERNAL_FILE,),
    ).fetchall()
    god_rows = [r for r in deg_rows if int(r[4]) >= _GOD_DEGREE_MIN]
    god_node_count = len(god_rows)
    god_node_ratio = god_node_count / max(total_symbols, 1)
    god_penalty = min(100.0, god_node_ratio * 400.0 + god_node_count * 4.0)
    god_score = _clamp_score(100.0 - god_penalty)
    for nid, label, rel, line_start, deg in god_rows[:10]:
        anti_patterns.append({
            "kind": "god_node",
            "severity": "high" if int(deg) >= 40 else "medium",
            "title": f"Nút quá tải (God node): {label}",
            "message": f"Tham gia {deg} cạnh phụ thuộc — điểm nghẽn có nguy cơ lan truyền rộng.",
            "file": rel,
            "line": line_start or 1,
            "node_id": nid,
        })

    # 4. Orphan modules (code files with 0 cross-file edges when repo has >= 4 files)
    orphan_rows: list[tuple[str, str]] = []
    if total_files >= 4:
        connected_files = {
            r[0]
            for r in conn.execute(
                "SELECT DISTINCT ts.duong_dan_tuong_doi FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
                " WHERE ns.ma_tep <> nd.ma_tep"
                " AND c.loai_canh IN ('IMPORTS', 'CALLS', 'INHERITS', 'IMPLEMENTS', 'REFERENCES', 'HTTP_CALLS', 'HANDLES')"
                " UNION"
                " SELECT DISTINCT td.duong_dan_tuong_doi FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " JOIN tep td ON td.ma_tep = nd.ma_tep"
                " WHERE ns.ma_tep <> nd.ma_tep"
                " AND c.loai_canh IN ('IMPORTS', 'CALLS', 'INHERITS', 'IMPLEMENTS', 'REFERENCES', 'HTTP_CALLS', 'HANDLES')"
            )
        }
        for rel, lang, is_test in conn.execute(
            "SELECT duong_dan_tuong_doi, ngon_ngu, la_kiem_thu FROM tep"
            " WHERE duong_dan_tuong_doi <> ? ORDER BY duong_dan_tuong_doi",
            (EXTERNAL_FILE,),
        ):
            if is_test or lang in _NON_CODE_LANGS:
                continue
            if posixpath.basename(rel) in _ENTRY_BASENAMES:
                continue
            if rel not in connected_files:
                orphan_rows.append((rel, lang))

    orphan_module_count = len(orphan_rows)
    orphan_module_ratio = orphan_module_count / max(total_files, 1)
    orphan_penalty = min(100.0, orphan_module_ratio * 150.0)
    orphan_score = _clamp_score(100.0 - orphan_penalty)
    for rel, _lang in orphan_rows[:10]:
        anti_patterns.append({
            "kind": "orphan_module",
            "severity": "low",
            "title": f"Module mồ côi: {posixpath.basename(rel)}",
            "message": f"Tệp `{rel}` không có liên kết nhập/gọi với bất kỳ tệp nào khác.",
            "file": rel,
            "line": 1,
            "node_id": f"{rel}#file",
        })

    # 5. Dead code
    dead = detect_dead_code(conn, limit=50)
    dead_code_count = int(dead["total"])
    scanned_symbols = int(dead["scanned_symbols"])
    dead_code_ratio = dead_code_count / max(scanned_symbols, 1)
    dead_penalty = min(100.0, dead_code_ratio * 160.0)
    dead_score = _clamp_score(100.0 - dead_penalty)
    for item in dead["items"][:10]:
        anti_patterns.append({
            "kind": "dead_code",
            "severity": "low",
            "title": f"Hàm chưa thấy nơi gọi: {item['label']}",
            "message": f"`{item['qualified_name']}` vượt qua 5 lượt lọc mà không có người gọi trong đồ thị.",
            "file": item["file"],
            "line": item["line_start"] or 1,
            "node_id": item["node_id"],
        })

    breakdown = {
        "cycles": {"score": cycle_score, "penalty": 100 - cycle_score, "weight": _WEIGHTS["cycles"]},
        "cohesion": {"score": cohesion_score, "penalty": 100 - cohesion_score, "weight": _WEIGHTS["cohesion"]},
        "god_nodes": {"score": god_score, "penalty": 100 - god_score, "weight": _WEIGHTS["god_nodes"]},
        "orphan_modules": {"score": orphan_score, "penalty": 100 - orphan_score, "weight": _WEIGHTS["orphan_modules"]},
        "dead_code": {"score": dead_score, "penalty": 100 - dead_score, "weight": _WEIGHTS["dead_code"]},
    }
    overall = _clamp_score(sum(d["score"] * d["weight"] for d in breakdown.values()))

    sev_rank = {"high": 0, "medium": 1, "low": 2}
    anti_patterns.sort(key=lambda a: (sev_rank.get(str(a["severity"]), 3), str(a["kind"]), str(a.get("file") or ""), int(a.get("line") or 0)))

    return {
        "score": overall,
        "grade": _grade(overall),
        "metrics": {
            "total_files": total_files,
            "total_symbols": total_symbols,
            "cycle_count": cycle_count,
            "cycle_file_ratio": round(cycle_file_ratio, 4),
            "avg_cohesion": round(avg_cohesion, 4),
            "god_node_count": god_node_count,
            "god_node_ratio": round(god_node_ratio, 4),
            "orphan_module_count": orphan_module_count,
            "orphan_module_ratio": round(orphan_module_ratio, 4),
            "dead_code_count": dead_code_count,
            "dead_code_ratio": round(dead_code_ratio, 4),
        },
        "breakdown": breakdown,
        "anti_patterns": anti_patterns,
    }
