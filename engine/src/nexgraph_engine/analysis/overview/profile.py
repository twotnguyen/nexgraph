"""Xây dựng hồ sơ tổng quan dự án tất định, 100% offline từ đồ thị SQLite và tệp nguồn trong `root`."""
from __future__ import annotations

import posixpath
import re
from collections import Counter
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.flows.entry import detect_entry_points
from nexgraph_engine.analysis.report.health import compute_health
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_LOC_FILE_BYTES = 1_048_576
_MAX_CENTRAL_FILES = 5
_MAX_ENTRY_POINTS = 12
_MAX_EVIDENCE = 10

_DOC_OR_ASSET_LANGS = frozenset({
    "markdown", "docx", "pdf", "xlsx", "media", "image", "external", "google_workspace", "text",
})
_DOC_OR_ASSET_EXTS = frozenset({
    ".md", ".markdown", ".rst", ".txt", ".png", ".jpg", ".jpeg", ".gif", ".webp",
    ".svg", ".ico", ".pdf", ".docx", ".xlsx", ".mp3", ".mp4", ".wav", ".lock",
})
_TEST_DIRS = frozenset({"test", "tests", "__tests__", "spec", "specs", "e2e", "integration_test"})
_TEST_FILE_RE = re.compile(
    r"(^test_.*\.py$|_test\.(py|go|dart|rb|rs)$|\.(test|spec)\.[^.]+$|Tests?\.(java|cs|kt|php)$)",
    re.IGNORECASE,
)

_API_FRAMEWORKS = frozenset({
    "FastAPI", "Django", "Flask", "NestJS", "Express", "Fastify", "Hono",
    "ASP.NET Core", "Spring Boot", "Gin", "Fiber", "Echo", "Axum", "Actix Web",
})
_WEB_UI_FRAMEWORKS = frozenset({"React", "Next.js", "Vue", "Nuxt", "Svelte", "Angular"})
_DESKTOP_FRAMEWORKS = frozenset({"Electron", "Tauri"})
_MOBILE_FRAMEWORKS = frozenset({"Flutter"})

_INFRA_FILENAME_RE = re.compile(
    r"^(?:dockerfile.*|docker-compose.*\.ya?ml|\.env\.(?:example|sample|template)|\.gitlab-ci\.yml)$",
    re.IGNORECASE,
)

_HEALTH_SCOPE_NOTE = {
    "vi": (
        "Điểm sức khỏe kiến trúc (5 chiều đồ thị tĩnh offline: vòng phụ thuộc import, "
        "độ gắn kết cụm, nút quá tải, module mồ côi, mã chết)."
    ),
    "en": (
        "Architecture health score (5 offline graph dimensions: import cycles, "
        "community cohesion, god nodes, orphan modules, dead code)."
    ),
}

_CARD_LABELS = {
    "vi": {
        "arch": "Kiến trúc",
        "api": "API & Routes",
        "database": "Cơ sở dữ liệu",
        "flows": "Luồng thực thi",
        "map": "Bản đồ phụ thuộc",
        "graph": "Đồ thị tri thức",
        "report": "Báo cáo",
        "upgrades": "Đề xuất cải thiện",
        "c4": "Kiến trúc C4",
        "stack": "Tech stack",
        "infra": "Hạ tầng & Cấu hình",
        "screens": "Màn hình & UI",
        "history": "Lịch sử Git",
        "study": "Học dự án",
    },
    "en": {
        "arch": "Architecture",
        "api": "API & Routes",
        "database": "Database",
        "flows": "Execution Flows",
        "map": "Dependency Map",
        "graph": "Knowledge Graph",
        "report": "Report",
        "upgrades": "Improvements",
        "c4": "C4 Architecture",
        "stack": "Tech Stack",
        "infra": "Infra & Config",
        "screens": "Screens & UI",
        "history": "Git History",
        "study": "Study Project",
    },
}

_ENTRY_PRIORITY = {"main": 0, "route": 1, "cli": 2, "event": 3, "root": 4}


def _is_test_file(rel: str, is_test_flag: int) -> bool:
    if is_test_flag:
        return True
    parts = rel.split("/")
    if any(p.lower() in _TEST_DIRS for p in parts[:-1]):
        return True
    return bool(_TEST_FILE_RE.search(parts[-1]))


def _is_doc_or_asset(rel: str, lang: str) -> bool:
    if lang.lower() in _DOC_OR_ASSET_LANGS:
        return True
    return posixpath.splitext(rel)[1].lower() in _DOC_OR_ASSET_EXTS


def _count_loc_safe(root: Path, rel_path: str) -> int:
    """Đếm dòng UTF-8 an toàn trong `root` (bỏ qua symlink, file nhị phân, file > MAX_LOC_FILE_BYTES)."""
    try:
        _, raw = read_contained_bytes(root, rel_path, max_bytes=MAX_LOC_FILE_BYTES)
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return 0
    if not raw or b"\x00" in raw:
        return 0
    text = raw.decode("utf-8", errors="replace")
    return len(text.splitlines())


def _infer_project_type(
    *,
    code_files: int,
    frameworks: list[str],
    secondary_tags: list[str],
    routes: int,
    screens: int,
    widgets: int,
    entry_points: list[dict[str, Any]],
    langs: Counter[str],
) -> str:
    if code_files == 0:
        return "unknown"
    fw_set = set(frameworks)
    if "Monorepo" in secondary_tags:
        return "monorepo"
    if (fw_set & _DESKTOP_FRAMEWORKS) or "Desktop App" in secondary_tags or any(
        t.startswith("Electron ") for t in secondary_tags
    ):
        return "desktop"
    if (fw_set & _MOBILE_FRAMEWORKS) or (
        (screens > 0 or widgets > 0)
        and not (fw_set & _WEB_UI_FRAMEWORKS)
        and bool(set(langs) & {"dart", "swift", "kotlin", "java"})
    ):
        return "mobile"
    if (fw_set & _API_FRAMEWORKS) or (
        routes > 0 and not (fw_set & _WEB_UI_FRAMEWORKS) and screens == 0
    ):
        return "backend"
    if (fw_set & _WEB_UI_FRAMEWORKS) or screens > 0 or widgets > 0:
        return "web"
    if "CLI" in secondary_tags or any(ep.get("kind") == "cli" for ep in entry_points):
        return "cli"
    return "library"


def _collect_entry_points(
    store: GraphStore,
    root: Path,
    keep_file: Callable[[str], bool] | None,
) -> list[dict[str, Any]]:
    raw_eps = detect_entry_points(store.conn, root)
    if not raw_eps:
        return []
    pks = [ep.pk for ep in raw_eps]
    marks = ",".join("?" * len(pks))
    loc_by_pk: dict[int, tuple[str | None, int | None]] = {}
    for r in store.conn.execute(
        f"SELECT n.ma_nut, t.duong_dan_tuong_doi AS file, n.dong_bat_dau AS line"
        f" FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.ma_nut IN ({marks})",
        pks,
    ):
        loc_by_pk[int(r["ma_nut"])] = (r["file"], r["line"])

    out: list[dict[str, Any]] = []
    for ep in raw_eps:
        rel_file, line = loc_by_pk.get(ep.pk, (None, None))
        if rel_file == EXTERNAL_FILE:
            continue
        if keep_file is not None and rel_file is not None and not keep_file(rel_file):
            continue
        out.append({
            "node_id": ep.node_id,
            "label": ep.label,
            "qualified_name": ep.qualified_name,
            "kind": ep.kind,
            "detail": ep.detail,
            "file": rel_file,
            "line": line,
        })
    out.sort(key=lambda item: (_ENTRY_PRIORITY.get(str(item["kind"]), 9), str(item["node_id"])))
    return out[:_MAX_ENTRY_POINTS]


def _file_edge_degrees(
    store: GraphStore,
    allowed_set: set[str],
) -> Counter[str]:
    degrees: Counter[str] = Counter()
    rows = store.conn.execute(
        "SELECT ts.duong_dan_tuong_doi AS src_file, td.duong_dan_tuong_doi AS dst_file, count(*) AS cnt"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE ns.ma_tep <> nd.ma_tep"
        "   AND c.loai_canh IN ('IMPORTS', 'CALLS', 'REFERENCES', 'INHERITS', 'IMPLEMENTS', 'USES_TYPE', 'HTTP_CALLS', 'HANDLES')"
        " GROUP BY ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi"
    ).fetchall()
    for r in rows:
        src_f, dst_f, cnt = str(r["src_file"]), str(r["dst_file"]), int(r["cnt"])
        if src_f in allowed_set and dst_f in allowed_set:
            degrees[src_f] += cnt
            degrees[dst_f] += cnt
    return degrees


def _count_allowed_tables(store: GraphStore, keep_file: Callable[[str], bool] | None) -> int:
    rows = store.conn.execute(
        "SELECT t.duong_dan_tuong_doi AS file FROM db_bang b LEFT JOIN tep t ON t.ma_tep = b.ma_tep"
    ).fetchall()
    if rows:
        return sum(
            1 for r in rows
            if r["file"] is None or (r["file"] != EXTERNAL_FILE and (keep_file is None or keep_file(str(r["file"]))))
        )
    nut_rows = store.conn.execute(
        "SELECT t.duong_dan_tuong_doi AS file FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut = ?",
        (NodeKind.TABLE.value,),
    ).fetchall()
    return sum(
        1 for r in nut_rows
        if r["file"] is None or (r["file"] != EXTERNAL_FILE and (keep_file is None or keep_file(str(r["file"]))))
    )


def _count_allowed_flows(store: GraphStore, keep_file: Callable[[str], bool] | None) -> int:
    rows = store.conn.execute(
        "SELECT t.duong_dan_tuong_doi AS file FROM luong l"
        " JOIN nut n ON n.ma_nut = l.ma_nut_vao LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
    ).fetchall()
    return sum(
        1 for r in rows
        if r["file"] is None or (r["file"] != EXTERNAL_FILE and (keep_file is None or keep_file(str(r["file"]))))
    )


def _preview_cards(
    *,
    locale: str,
    files_count: int,
    nodes_count: int,
    routes_count: int,
    tables_count: int,
    screens_count: int,
    widgets_count: int,
    flows_count: int,
    layers_count: int,
    frameworks: list[str],
    infra_count: int,
    health_score: int,
    anti_patterns_count: int,
    has_git: bool,
    snapshots_count: int,
    entry_points_count: int,
    central_files_count: int,
) -> list[dict[str, Any]]:
    labels = _CARD_LABELS[locale]
    en = locale == "en"

    def _card(cid: str, count: int, status: str, summary: str) -> dict[str, Any]:
        return {
            "id": cid,
            "label": labels[cid],
            "status": status,
            "count": count,
            "summary": summary,
        }

    return [
        _card(
            "arch",
            layers_count,
            "ready" if files_count > 0 else "empty",
            f"{layers_count} layers" if en else f"{layers_count} tầng",
        ),
        _card(
            "api",
            routes_count,
            "ready" if routes_count > 0 else "empty",
            f"{routes_count} endpoints" if en else f"{routes_count} endpoint",
        ),
        _card(
            "database",
            tables_count,
            "ready" if tables_count > 0 else "empty",
            f"{tables_count} tables" if en else f"{tables_count} bảng",
        ),
        _card(
            "flows",
            flows_count,
            "ready" if flows_count > 0 else "empty",
            f"{flows_count} flows" if en else f"{flows_count} luồng",
        ),
        _card(
            "map",
            files_count,
            "ready" if files_count > 0 else "empty",
            f"{files_count} files" if en else f"{files_count} tệp",
        ),
        _card(
            "graph",
            nodes_count,
            "ready" if nodes_count > 0 else "empty",
            f"{nodes_count} nodes" if en else f"{nodes_count} nút",
        ),
        _card(
            "report",
            health_score,
            "ready" if files_count > 0 else "empty",
            f"Score {health_score}/100" if en else f"Điểm {health_score}/100",
        ),
        _card(
            "upgrades",
            anti_patterns_count,
            "ready" if files_count > 0 else "empty",
            f"{anti_patterns_count} findings" if en else f"{anti_patterns_count} phát hiện",
        ),
        _card(
            "c4",
            layers_count,
            "ready" if files_count > 0 else "empty",
            f"{layers_count} components" if en else f"{layers_count} thành phần",
        ),
        _card(
            "stack",
            len(frameworks),
            "ready" if (frameworks or files_count > 0) else "empty",
            f"{len(frameworks)} frameworks" if en else f"{len(frameworks)} framework",
        ),
        _card(
            "infra",
            infra_count,
            "ready" if infra_count > 0 else "empty",
            f"{infra_count} config items" if en else f"{infra_count} mục cấu hình",
        ),
        _card(
            "screens",
            screens_count + widgets_count,
            "ready" if (screens_count + widgets_count) > 0 else "empty",
            f"{screens_count} screens" if en else f"{screens_count} màn hình",
        ),
        _card(
            "history",
            max(snapshots_count, 1 if has_git else 0),
            "ready" if has_git else "empty",
            ("Git available" if has_git else "No Git") if en else ("Có Git" if has_git else "Không có Git"),
        ),
        _card(
            "study",
            entry_points_count + central_files_count,
            "ready" if files_count > 0 else "empty",
            f"{entry_points_count} entry points" if en else f"{entry_points_count} điểm vào",
        ),
    ]


def _collect_file_inventory(
    conn: Any,
    root_path: Path,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[int, str], list[str], list[tuple[str, str]], int, int, dict[str, int], list[dict[str, Any]], Counter[str]]:
    file_rows = conn.execute(
        "SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu, la_kiem_thu FROM tep ORDER BY duong_dan_tuong_doi"
    ).fetchall()

    allowed_ids: dict[int, str] = {}
    allowed_files: list[str] = []
    code_files: list[tuple[str, str]] = []
    test_file_count = 0
    infra_file_count = 0
    for r in file_rows:
        rel = str(r["duong_dan_tuong_doi"])
        if rel == EXTERNAL_FILE or (keep_file is not None and not keep_file(rel)):
            continue
        f_lang = str(r["ngon_ngu"])
        allowed_ids[int(r["ma_tep"])] = rel
        allowed_files.append(rel)
        base = posixpath.basename(rel)
        if _INFRA_FILENAME_RE.match(base) or rel.startswith((".github/workflows/", "k8s/", "deploy/")):
            infra_file_count += 1
        if _is_test_file(rel, int(r["la_kiem_thu"])):
            test_file_count += 1
            continue
        if not _is_doc_or_asset(rel, f_lang):
            code_files.append((rel, f_lang))

    loc_by_file: dict[str, int] = {}
    lang_files: Counter[str] = Counter()
    lang_loc: Counter[str] = Counter()
    for code_rel, f_lang in code_files:
        loc = _count_loc_safe(root_path, code_rel)
        loc_by_file[code_rel] = loc
        lang_files[f_lang] += 1
        lang_loc[f_lang] += loc

    total_loc = sum(lang_loc.values())
    total_code_files = len(code_files)
    languages_breakdown: list[dict[str, Any]] = []
    for f_lang in sorted(lang_files, key=lambda item: (-lang_loc[item], -lang_files[item], item)):
        loc_val = int(lang_loc[f_lang])
        files_val = int(lang_files[f_lang])
        if total_loc > 0:
            pct = round(loc_val * 100.0 / total_loc, 1)
        elif total_code_files > 0:
            pct = round(files_val * 100.0 / total_code_files, 1)
        else:
            pct = 0.0
        languages_breakdown.append({"language": f_lang, "files": files_val, "loc": loc_val, "pct": pct})

    return (
        allowed_ids,
        allowed_files,
        code_files,
        test_file_count,
        infra_file_count,
        loc_by_file,
        languages_breakdown,
        lang_files,
    )


def _collect_node_counts(
    conn: Any,
    allowed_ids: dict[int, str],
) -> tuple[Counter[str], dict[str, int]]:
    symbols_per_file: Counter[str] = Counter()
    counts = {
        "functions": 0,
        "routes": 0,
        "screens": 0,
        "widgets": 0,
        "test_symbols": 0,
        "config_keys": 0,
        "allowed_nodes": 0,
    }
    server_route_pks = {
        int(row[0])
        for row in conn.execute(
            "SELECT c.ma_nut_dich, nh.ma_tep FROM canh c"
            " JOIN nut nh ON nh.ma_nut = c.ma_nut_nguon"
            " WHERE c.loai_canh = 'HANDLES'"
        )
        if row[1] is None or int(row[1]) in allowed_ids
    }
    for r in conn.execute("SELECT ma_nut, ma_tep, loai_nut, la_kiem_thu FROM nut"):
        ma_tep = r["ma_tep"]
        kind = str(r["loai_nut"])
        if ma_tep is None:
            if kind in (NodeKind.REPOSITORY.value, NodeKind.DIRECTORY.value):
                counts["allowed_nodes"] += 1
            continue
        file_rel = allowed_ids.get(int(ma_tep))
        if file_rel is None:
            continue
        counts["allowed_nodes"] += 1
        if kind != NodeKind.FILE.value:
            symbols_per_file[file_rel] += 1
        is_test = bool(r["la_kiem_thu"])
        if kind in (NodeKind.FUNCTION.value, NodeKind.METHOD.value):
            counts["test_symbols" if is_test else "functions"] += 1
        elif kind == NodeKind.TEST.value:
            counts["test_symbols"] += 1
        elif kind == NodeKind.ROUTE.value:
            if int(r["ma_nut"]) in server_route_pks:
                counts["routes"] += 1
        elif kind == NodeKind.SCREEN.value:
            counts["screens"] += 1
        elif kind == NodeKind.WIDGET.value:
            counts["widgets"] += 1
        elif kind == NodeKind.CONFIG_KEY.value:
            counts["config_keys"] += 1
    return symbols_per_file, counts


def _collect_overview_evidence(
    entry_points: list[dict[str, Any]],
    pattern_evidence: list[dict[str, Any]],
    keep_file: Callable[[str], bool] | None,
) -> list[dict[str, Any]]:
    evidence: list[dict[str, Any]] = []
    seen_ev: set[tuple[str, int, str]] = set()
    for ep in entry_points[:4]:
        if ep["file"] and ep["line"]:
            key = (str(ep["file"]), int(ep["line"]), str(ep["label"]))
            if key not in seen_ev:
                seen_ev.add(key)
                evidence.append({"file": ep["file"], "line": int(ep["line"]), "label": ep["label"]})
    for ev in pattern_evidence:
        path = str(ev.get("path") or "")
        if not path or (keep_file is not None and not keep_file(path)):
            continue
        label = str(ev.get("label") or "")
        key = (path, 1, label)
        if key not in seen_ev and len(evidence) < _MAX_EVIDENCE:
            seen_ev.add(key)
            evidence.append({"file": path, "line": 1, "label": label})
    return evidence


def build_overview(
    store: GraphStore,
    root: Path,
    *,
    project_id: str = "",
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Dựng hồ sơ tổng quan dự án: danh tính, ngôn ngữ/LOC, số liệu, điểm bắt đầu, thẻ xem trước và bằng chứng."""
    locale = "en" if lang == "en" else "vi"
    root_path = Path(root)
    conn = store.conn

    (
        allowed_ids,
        allowed_files,
        code_files,
        test_file_count,
        infra_file_count,
        loc_by_file,
        languages_breakdown,
        lang_files,
    ) = _collect_file_inventory(conn, root_path, keep_file)

    symbols_per_file, counts = _collect_node_counts(conn, allowed_ids)
    total_loc = sum(loc_by_file.values())
    tables_count = _count_allowed_tables(store, keep_file)
    tests_count = counts["test_symbols"] or test_file_count

    pattern_info = detect_arch_pattern(store, root_path, lang=locale, keep_file=keep_file)
    health = compute_health(conn)
    entry_points = _collect_entry_points(store, root_path, keep_file)

    degrees = _file_edge_degrees(store, set(allowed_files))
    central_files = [
        {
            "file": rel,
            "language": f_lang,
            "loc": loc_by_file.get(rel, 0),
            "degree": degrees.get(rel, 0),
            "symbols": symbols_per_file.get(rel, 0),
        }
        for rel, f_lang in sorted(
            code_files,
            key=lambda pair: (-degrees.get(pair[0], 0), -loc_by_file.get(pair[0], 0), pair[0]),
        )[:_MAX_CENTRAL_FILES]
    ]

    flows_count = _count_allowed_flows(store, keep_file)
    communities_count = int(conn.execute("SELECT count(*) FROM khoi_kien_truc").fetchone()[0])
    snapshots_count = int(conn.execute("SELECT count(*) FROM anh_chup_kien_truc").fetchone()[0])
    recommended_tour_available = bool(flows_count > 0 or communities_count > 0 or central_files)

    project_type = _infer_project_type(
        code_files=len(code_files),
        frameworks=pattern_info["frameworks"],
        secondary_tags=pattern_info["secondary_tags"],
        routes=counts["routes"],
        screens=counts["screens"],
        widgets=counts["widgets"],
        entry_points=entry_points,
        langs=lang_files,
    )

    anti_patterns_count = sum(
        1
        for item in health["anti_patterns"]
        if item.get("file") is None or (keep_file is None or keep_file(str(item["file"])))
    )
    preview_cards = _preview_cards(
        locale=locale,
        files_count=len(allowed_files),
        nodes_count=counts["allowed_nodes"],
        routes_count=counts["routes"],
        tables_count=tables_count,
        screens_count=counts["screens"],
        widgets_count=counts["widgets"],
        flows_count=flows_count,
        layers_count=len(pattern_info["layers"]),
        frameworks=pattern_info["frameworks"],
        infra_count=infra_file_count + counts["config_keys"],
        health_score=int(health["score"]),
        anti_patterns_count=anti_patterns_count,
        has_git=(root_path / ".git").exists(),
        snapshots_count=snapshots_count,
        entry_points_count=len(entry_points),
        central_files_count=len(central_files),
    )

    evidence = _collect_overview_evidence(entry_points, pattern_info["evidence"], keep_file)
    resolved_pid = project_id or store.project_id() or ""
    confidence = "EXTRACTED" if (code_files and counts["allowed_nodes"] > 0) else "INFERRED"

    return {
        "project_id": resolved_pid,
        "project_name": root_path.name,
        "identity": {
            "project_type": project_type,
            "languages": languages_breakdown,
            "frameworks": list(pattern_info["frameworks"]),
            "arch_pattern": {
                "pattern": pattern_info["primary_id"],
                "label": pattern_info["primary_name"],
                "confidence": pattern_info["confidence"],
                "summary": pattern_info["summary"],
                "score": pattern_info["score"],
                "violations_count": pattern_info["violations_count"],
            },
        },
        "metrics": {
            "files": len(allowed_files),
            "loc": total_loc,
            "functions": counts["functions"],
            "routes": counts["routes"],
            "tables": tables_count,
            "screens": counts["screens"],
            "tests": tests_count,
            "health_score": int(health["score"]),
            "health_grade": str(health["grade"]),
            "health_scope_note": _HEALTH_SCOPE_NOTE[locale],
        },
        "start_here": {
            "entry_points": entry_points,
            "central_files": central_files,
            "recommended_tour_available": recommended_tour_available,
        },
        "preview_cards": preview_cards,
        "confidence": confidence,
        "evidence": evidence,
    }
