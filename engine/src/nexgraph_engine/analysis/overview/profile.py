"""Xây dựng hồ sơ tổng quan dự án tất định, 100% offline từ đồ thị SQLite và tệp nguồn trong `root`."""
from __future__ import annotations

import posixpath
import re
from collections import Counter, defaultdict, deque
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.pattern import detect_arch_pattern
from nexgraph_engine.analysis.flows.entry import detect_entry_points
from nexgraph_engine.analysis.query.topo import TopoGoal, topo_json
from nexgraph_engine.analysis.report.health import compute_health
from nexgraph_engine.core.ids import EXTERNAL_FILE, file_node_id
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_LOC_FILE_BYTES = 1_048_576
_MAX_CENTRAL_FILES = 5
_MAX_ENTRY_POINTS = 12
_MAX_FEATURE_GROUPS = 24
_MAX_GROUP_NODES = 60
_MAX_EVIDENCE = 10
_MONOREPO_ROOT_DIRS = frozenset({"apps", "packages", "services", "crates", "libs"})
_FEATURE_SLICE_RE = re.compile(r"(?:^|/)(features|modules|domains|slices)/([^/]+)/", re.IGNORECASE)
_GENERIC_ROUTE_SEGS = frozenset({"api", "v1", "v2", "v3", "rest", "graphql", "public", "internal"})
_GENERIC_DIR_SEGS = frozenset({
    "src", "lib", "app", "source", "controllers", "controller", "routes", "route",
    "routers", "api", "handlers", "services", "service", "screens", "pages", "views",
})

_DOC_OR_ASSET_LANGS = frozenset({
    "markdown", "docx", "pdf", "xlsx", "html", "media", "image", "external", "google_workspace", "text", "config",
})
_DOC_OR_ASSET_EXTS = frozenset({
    ".md", ".markdown", ".rst", ".txt", ".html", ".htm", ".png", ".jpg", ".jpeg", ".gif", ".webp",
    ".svg", ".ico", ".pdf", ".docx", ".xlsx", ".mp3", ".mp4", ".wav", ".lock",
})
_TEST_DIRS = frozenset({
    "test", "tests", "__tests__", "spec", "specs", "e2e", "integration_test",
    "fixtures", "__fixtures__", "testdata", "evals", "conformance", "benchmarks",
})
_TEST_FILE_RE = re.compile(
    r"(^test[_-].*\.(?:py|ts|tsx|js|jsx|mjs)$|_tests?\.(?:py|go|dart|rb|rs)$|^(?:tests?|spec)\.(?:rs|js|ts)$|\.(?:test|spec)\.[^.]+$|Tests?\.(?:java|cs|kt|php)$)",
    re.IGNORECASE,
)
_NON_UI_SCREEN_EXTS = frozenset({
    ".rs", ".py", ".pyi", ".go", ".c", ".h", ".cpp", ".cc", ".cxx", ".hpp",
    ".r", ".pas", ".pp", ".sol", ".php", ".rb", ".sh", ".bash", ".ps1", ".sql",
})
_UI_TEMPLATE_SUFFIXES = (".blade.php", ".html.erb", ".erb", ".twig", ".ejs", ".hbs", ".njk")
_DISK_DOC_EXTS = frozenset({".md", ".markdown", ".mdx", ".rst"})

_API_FRAMEWORKS = frozenset({
    "FastAPI", "Django", "Flask", "NestJS", "Express", "Fastify", "Hono",
    "ASP.NET Core", "Spring Boot", "Gin", "Fiber", "Echo", "Axum", "Actix Web",
    "Ktor", "Laravel", "Ruby on Rails", "Vapor", "Rocket",
})
_WEB_UI_FRAMEWORKS = frozenset({"React", "Next.js", "Vue", "Nuxt", "Svelte", "SvelteKit", "Angular", "SolidJS", "SolidStart", "Astro"})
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

_ENTRY_PRIORITY = {"main": 0, "route": 1, "cli": 2, "event": 3, "public_api": 4, "root": 5}
_PUBLIC_API_ENTRY_FILES = frozenset({"__init__.py", "index.ts", "index.tsx", "index.js", "lib.rs", "mod.rs"})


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


def _read_loc_and_text_safe(
    root: Path,
    rel_path: str,
    *,
    canonical_root: Path | None = None,
    verified_dirs: set[Path] | None = None,
) -> tuple[int, str | None]:
    """Đọc tệp nguồn UTF-8 một lần an toàn trong `root` để đếm LOC và tái sử dụng cho phân tích dead-code."""
    try:
        _, raw = read_contained_bytes(
            root,
            rel_path,
            max_bytes=MAX_LOC_FILE_BYTES,
            canonical_root=canonical_root,
            verified_dirs=verified_dirs,
        )
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        return 0, None
    if not raw or b"\x00" in raw:
        return 0, None
    text = raw.decode("utf-8", errors="replace")
    if text.startswith("\ufeff"):
        text = text[1:]
    return len(text.splitlines()), text


def _count_loc_safe(root: Path, rel_path: str) -> int:
    """Đếm dòng UTF-8 an toàn trong `root` (bỏ qua symlink, file nhị phân, file > MAX_LOC_FILE_BYTES)."""
    loc, _ = _read_loc_and_text_safe(root, rel_path)
    return loc


def _infer_project_type(
    *,
    code_files: int,
    doc_files: int = 0,
    frameworks: list[str],
    secondary_tags: list[str],
    routes: int,
    screens: int,
    widgets: int,
    entry_points: list[dict[str, Any]],
    langs: Counter[str],
) -> str:
    if code_files == 0:
        return "docs" if doc_files > 0 else "unknown"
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
    has_backend = bool(fw_set & _API_FRAMEWORKS) or routes > 0
    has_web_ui = bool(fw_set & _WEB_UI_FRAMEWORKS) or screens > 0 or widgets > 0
    if has_backend and has_web_ui:
        return "fullstack"
    if has_backend:
        return "backend"
    if has_web_ui:
        return "web"
    if "CLI" in secondary_tags or any(ep.get("kind") == "cli" for ep in entry_points):
        return "cli"
    return "library"


def _is_allowed_rel(rel: str | None, keep_file: Callable[[str], bool] | None) -> bool:
    if rel is None:
        return True
    if rel == EXTERNAL_FILE or "://" in rel:
        return False
    return keep_file is None or keep_file(rel)


def _monorepo_package_of(rel: str | None) -> str | None:
    if not rel:
        return None
    parts = rel.split("/")
    if len(parts) >= 3 and parts[0].lower() in _MONOREPO_ROOT_DIRS:
        return f"{parts[0]}/{parts[1]}"
    return None


def _allocate_proportional_budget(counts: dict[str, int], budget: int) -> dict[str, int]:
    """Phân bổ ngân sách tỷ lệ cho từng gói monorepo, đảm bảo mọi gói có ít nhất 1 suất khi đủ ngân sách."""
    active = {pkg: cnt for pkg, cnt in counts.items() if cnt > 0}
    if not active or budget <= 0:
        return {}
    if sum(active.values()) <= budget:
        return dict(active)
    if len(active) >= budget:
        top = sorted(active, key=lambda p: (-active[p], p))[:budget]
        return {pkg: (1 if pkg in top else 0) for pkg in active}

    alloc = dict.fromkeys(active, 1)
    rem = budget - len(active)
    extra_cap = {pkg: cnt - 1 for pkg, cnt in active.items()}
    total_cap = sum(extra_cap.values())
    if total_cap > 0 and rem > 0:
        remainders: list[tuple[float, int, str]] = []
        for pkg in sorted(active):
            exact = rem * extra_cap[pkg] / total_cap
            whole = min(extra_cap[pkg], int(exact))
            alloc[pkg] += whole
            remainders.append((exact - whole, extra_cap[pkg] - whole, pkg))
        leftover = budget - sum(alloc.values())
        for _, _, pkg in sorted(remainders, key=lambda t: (-t[0], -t[1], t[2])):
            if leftover <= 0:
                break
            if alloc[pkg] < active[pkg]:
                alloc[pkg] += 1
                leftover -= 1
    return alloc


def _collect_server_route_entries(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
) -> list[dict[str, Any]]:
    rows = store.conn.execute(
        "SELECT nh.ma_nut AS handler_pk, nh.id_nut AS handler_id, nh.nhan AS handler_label,"
        " nh.ten_day_du AS handler_qname, nh.dong_bat_dau AS handler_line,"
        " th.duong_dan_tuong_doi AS handler_file,"
        " nr.nhan AS route_label, c.loai_con AS subtype"
        " FROM canh c"
        " JOIN nut nh ON nh.ma_nut = c.ma_nut_nguon"
        " JOIN nut nr ON nr.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep th ON th.ma_tep = nh.ma_tep"
        " LEFT JOIN tep tr ON tr.ma_tep = nr.ma_tep"
        " WHERE c.loai_canh = 'HANDLES' AND nr.loai_nut = 'route' AND nh.la_kiem_thu = 0"
        " ORDER BY th.duong_dan_tuong_doi, nh.dong_bat_dau, nh.id_nut"
    ).fetchall()
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for r in rows:
        hfile = r["handler_file"]
        if not _is_allowed_rel(hfile, keep_file):
            continue
        nid = str(r["handler_id"])
        if nid in seen:
            continue
        seen.add(nid)
        out.append({
            "node_id": nid,
            "label": str(r["handler_label"]),
            "qualified_name": str(r["handler_qname"]),
            "kind": "route",
            "detail": str(r["route_label"]),
            "file": hfile,
            "line": r["handler_line"],
        })
    return out


def _collect_public_api_entries(
    store: GraphStore,
    code_files: list[tuple[str, str]],
    keep_file: Callable[[str], bool] | None,
    existing_ids: set[str],
) -> list[dict[str, Any]]:
    code_set = {rel for rel, _ in code_files}
    if not code_set:
        return []
    in_deg: Counter[int] = Counter()
    for src_file, dst_pk in store.conn.execute(
        "SELECT ts.duong_dan_tuong_doi, c.ma_nut_dich FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " WHERE c.loai_canh IN ('CALLS', 'IMPORTS', 'REFERENCES')"
        "   AND c.ma_nut_nguon <> c.ma_nut_dich AND ns.la_kiem_thu = 0"
    ):
        if _is_allowed_rel(src_file, keep_file):
            in_deg[int(dst_pk)] += 1

    candidates: list[tuple[tuple[int, int, int, str, int, str], dict[str, Any]]] = []
    for r in store.conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau,"
        " t.duong_dan_tuong_doi AS file"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut IN ('function', 'class', 'method') AND n.la_kiem_thu = 0"
    ):
        rel = str(r["file"])
        if rel not in code_set or not _is_allowed_rel(rel, keep_file):
            continue
        nid = str(r["id_nut"])
        if nid in existing_ids:
            continue
        label = str(r["nhan"])
        bare = label.removesuffix("()").strip()
        short_name = bare.rsplit(".", 1)[-1].rsplit("::", 1)[-1]
        if not short_name or short_name.startswith("_") or short_name in ("constructor", "__init__"):
            continue
        base = posixpath.basename(rel).lower()
        is_surface = base in _PUBLIC_API_ENTRY_FILES or rel.count("/") <= 1
        kind_rank = 0 if r["loai_nut"] in ("function", "class") else 1
        deg = in_deg.get(int(r["ma_nut"]), 0)
        line = int(r["dong_bat_dau"] or 1)
        sort_key = (0 if is_surface else 1, -deg, kind_rank, rel, line, nid)
        candidates.append((
            sort_key,
            {
                "node_id": nid,
                "label": label,
                "qualified_name": str(r["ten_day_du"]),
                "kind": "public_api",
                "detail": f"public {r['loai_nut']}",
                "file": rel,
                "line": line,
            },
        ))
    candidates.sort(key=lambda pair: pair[0])
    return [item for _, item in candidates[: _MAX_ENTRY_POINTS * 2]]


def _collect_entry_points(
    store: GraphStore,
    root: Path,
    keep_file: Callable[[str], bool] | None,
    *,
    code_files: list[tuple[str, str]] | None = None,
    prioritize_public_api: bool = False,
    is_monorepo: bool = False,
    raw_eps: list[Any] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, int]] | None]:
    if raw_eps is None:
        raw_eps = detect_entry_points(store.conn, root)
    loc_by_pk: dict[int, tuple[str | None, int | None]] = {}
    if raw_eps:
        pks = [ep.pk for ep in raw_eps]
        marks = ",".join("?" * len(pks))
        for r in store.conn.execute(
            f"SELECT n.ma_nut, t.duong_dan_tuong_doi AS file, n.dong_bat_dau AS line"
            f" FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep WHERE n.ma_nut IN ({marks})",
            pks,
        ):
            loc_by_pk[int(r["ma_nut"])] = (r["file"], r["line"])

    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for ep in raw_eps:
        rel_file, line = loc_by_pk.get(ep.pk, (None, None))
        if rel_file == EXTERNAL_FILE or not _is_allowed_rel(rel_file, keep_file):
            continue
        seen_ids.add(ep.node_id)
        out.append({
            "node_id": ep.node_id,
            "label": ep.label,
            "qualified_name": ep.qualified_name,
            "kind": ep.kind,
            "detail": ep.detail,
            "file": rel_file,
            "line": line,
        })

    for srv in _collect_server_route_entries(store, keep_file):
        if srv["node_id"] not in seen_ids:
            seen_ids.add(srv["node_id"])
            out.append(srv)

    if prioritize_public_api and code_files:
        for pub in _collect_public_api_entries(store, code_files, keep_file, seen_ids):
            if pub["node_id"] not in seen_ids:
                seen_ids.add(pub["node_id"])
                out.append(pub)

    if not out:
        return [], None

    def _entry_sort_key(item: dict[str, Any]) -> tuple[int, int, str, int, str]:
        bare = str(item.get("label") or "").removesuffix("()").strip()
        short_name = bare.rsplit(".", 1)[-1].rsplit("::", 1)[-1]
        is_private_root = int(
            item.get("kind") == "root"
            and bool(short_name)
            and short_name.startswith("_")
            and short_name != "__main__"
        )
        return (
            _ENTRY_PRIORITY.get(str(item["kind"]), 9),
            is_private_root,
            str(item.get("file") or ""),
            int(item.get("line") or 0),
            str(item["node_id"]),
        )

    out.sort(key=_entry_sort_key)

    by_pkg: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for item in out:
        pkg = _monorepo_package_of(item.get("file"))
        by_pkg[pkg or "_root"].append(item)
    named_pkgs = sorted(p for p in by_pkg if p != "_root")
    if not (is_monorepo or len(named_pkgs) >= 2) or len(named_pkgs) < 2:
        return out[:_MAX_ENTRY_POINTS], None

    pkg_counts = {pkg: len(by_pkg[pkg]) for pkg in by_pkg}
    alloc = _allocate_proportional_budget(pkg_counts, _MAX_ENTRY_POINTS)
    balanced: list[dict[str, Any]] = []
    for pkg in sorted(by_pkg, key=lambda p: (p == "_root", p)):
        take = alloc.get(pkg, 0)
        if take > 0:
            balanced.extend(by_pkg[pkg][:take])
    balanced.sort(
        key=lambda item: (
            _ENTRY_PRIORITY.get(str(item["kind"]), 9),
            _monorepo_package_of(item.get("file")) or "",
            str(item["node_id"]),
        )
    )
    pkg_files: Counter[str] = Counter()
    for rel, _ in code_files or ():
        pkg = _monorepo_package_of(rel)
        if pkg:
            pkg_files[pkg] += 1
    budgets = {
        pkg: {
            "available_entries": pkg_counts[pkg],
            "allocated": alloc.get(pkg, 0),
            "files": pkg_files.get(pkg, 0),
        }
        for pkg in named_pkgs
    }
    return balanced[:_MAX_ENTRY_POINTS], budgets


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
            "ready" if layers_count > 0 else "empty",
            f"{layers_count} components" if en else f"{layers_count} thành phần",
        ),
        _card(
            "stack",
            len(frameworks),
            "ready" if frameworks else "empty",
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


_INFRA_SKIP_DIRS = frozenset({".git", ".nexgraph", "node_modules", ".venv", "venv", "dist", "build", "out", "__pycache__", ".next"})


def _scan_disk_infra_files(
    root_path: Path,
    keep_file: Callable[[str], bool] | None,
    seen: set[str],
) -> None:
    """Bổ sung tệp hạ tầng/CI trên đĩa (Dockerfile, docker-compose, .github/workflows/*) ngoài bảng `tep`."""
    if not root_path.is_dir():
        return
    for pattern_dir in (".github/workflows", "k8s", "deploy"):
        sub = root_path / pattern_dir
        if not sub.is_dir() or sub.is_symlink():
            continue
        try:
            for item in sub.iterdir():
                if item.is_file() and not item.is_symlink() and item.suffix.lower() in (".yml", ".yaml"):
                    rel = item.relative_to(root_path).as_posix()
                    if keep_file is None or keep_file(rel):
                        seen.add(rel)
        except OSError:
            continue
    try:
        top_dirs = [root_path, *[p for p in root_path.iterdir() if p.is_dir() and not p.is_symlink() and p.name not in _INFRA_SKIP_DIRS]]
    except OSError:
        return
    for depth_dir in top_dirs:
        try:
            for item in depth_dir.iterdir():
                if item.is_file() and not item.is_symlink() and _INFRA_FILENAME_RE.match(item.name):
                    rel = item.relative_to(root_path).as_posix()
                    if keep_file is None or keep_file(rel):
                        seen.add(rel)
        except OSError:
            continue


def _collect_file_inventory(
    conn: Any,
    root_path: Path,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[int, str], list[str], list[tuple[str, str]], int, int, dict[str, int], list[dict[str, Any]], Counter[str], dict[str, str]]:
    file_rows = conn.execute(
        "SELECT ma_tep, duong_dan_tuong_doi, ngon_ngu, la_kiem_thu FROM tep ORDER BY duong_dan_tuong_doi"
    ).fetchall()

    allowed_ids: dict[int, str] = {}
    allowed_files: list[str] = []
    code_files: list[tuple[str, str]] = []
    test_file_count = 0
    infra_files_seen: set[str] = set()
    for r in file_rows:
        rel = str(r["duong_dan_tuong_doi"])
        if rel == EXTERNAL_FILE or "://" in rel or (keep_file is not None and not keep_file(rel)):
            continue
        f_lang = str(r["ngon_ngu"])
        allowed_ids[int(r["ma_tep"])] = rel
        allowed_files.append(rel)
        base = posixpath.basename(rel)
        if _INFRA_FILENAME_RE.match(base) or rel.startswith((".github/workflows/", "k8s/", "deploy/")):
            infra_files_seen.add(rel)
        if _is_test_file(rel, int(r["la_kiem_thu"])):
            test_file_count += 1
            continue
        if not _is_doc_or_asset(rel, f_lang):
            code_files.append((rel, f_lang))

    _scan_disk_infra_files(root_path, keep_file, infra_files_seen)
    infra_file_count = len(infra_files_seen)

    canonical_root = root_path.resolve()
    verified_dirs: set[Path] = set()
    loc_by_file: dict[str, int] = {}
    file_texts: dict[str, str] = {}
    lang_files: Counter[str] = Counter()
    lang_loc: Counter[str] = Counter()
    for code_rel, f_lang in code_files:
        loc, text = _read_loc_and_text_safe(
            root_path,
            code_rel,
            canonical_root=canonical_root,
            verified_dirs=verified_dirs,
        )
        loc_by_file[code_rel] = loc
        if text is not None:
            file_texts[code_rel] = text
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
        file_texts,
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
            "SELECT c.ma_nut_dich, nh.ma_tep, nh.la_kiem_thu, th.duong_dan_tuong_doi"
            " FROM canh c"
            " JOIN nut nh ON nh.ma_nut = c.ma_nut_nguon"
            " LEFT JOIN tep th ON th.ma_tep = nh.ma_tep"
            " WHERE c.loai_canh = 'HANDLES' AND nh.la_kiem_thu = 0"
        )
        if (row[1] is None or int(row[1]) in allowed_ids)
        and (row[3] is None or not _is_test_file(str(row[3]), int(row[2] or 0)))
    }
    for r in conn.execute("SELECT ma_nut, ma_tep, loai_nut, ten_day_du, la_kiem_thu FROM nut"):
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
        is_test = _is_test_file(file_rel, int(r["la_kiem_thu"] or 0))
        if kind in (NodeKind.FUNCTION.value, NodeKind.METHOD.value):
            counts["test_symbols" if is_test else "functions"] += 1
        elif kind == NodeKind.TEST.value:
            counts["test_symbols"] += 1
        elif kind == NodeKind.ROUTE.value:
            qname = str(r["ten_day_du"] or "")
            if (
                not is_test
                and int(r["ma_nut"]) in server_route_pks
                and not qname.startswith(("__fw_route__NEXT_PAGE__", "__fw_route__NEXT_ACTION__", "__fw_route__FLUTTER__"))
            ):
                counts["routes"] += 1
        elif kind == NodeKind.SCREEN.value:
            low_rel = file_rel.lower()
            ext = posixpath.splitext(low_rel)[1]
            if not is_test and (low_rel.endswith(_UI_TEMPLATE_SUFFIXES) or ext not in _NON_UI_SCREEN_EXTS):
                counts["screens"] += 1
        elif kind == NodeKind.WIDGET.value:
            low_rel = file_rel.lower()
            ext = posixpath.splitext(low_rel)[1]
            if not is_test and (low_rel.endswith(_UI_TEMPLATE_SUFFIXES) or ext not in _NON_UI_SCREEN_EXTS):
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


def _slug_feature(raw: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (raw or "").strip().lower()).strip("-")
    return slug or "core"


def _humanize_feature(slug: str) -> str:
    words = [w for w in re.split(r"[-_./]+", slug) if w]
    return " ".join(w.capitalize() for w in words) if words else "Core"


def _route_identity(label: str, qualified_name: str) -> tuple[str, str]:
    qname = qualified_name or ""
    if qname.startswith("__route__"):
        rest = qname[len("__route__"):]
        meth, sep, rpath = rest.partition("__")
        if sep and meth and rpath:
            return meth.upper(), rpath
    parts = (label or "").strip().split(None, 1)
    if len(parts) == 2:
        return parts[0].upper(), parts[1]
    return "ANY", (label or "/").strip() or "/"


def _module_stem(file_rel: str | None, fallback_label: str | None = None) -> str:
    if file_rel:
        match = _FEATURE_SLICE_RE.search(file_rel)
        if match:
            return match.group(2).lower()
        parts = [p for p in file_rel.split("/") if p]
        for seg in reversed(parts[:-1]):
            if seg.lower() not in _GENERIC_DIR_SEGS and seg.lower() not in _MONOREPO_ROOT_DIRS:
                return seg.lower()
        stem = posixpath.splitext(parts[-1])[0].split(".")[0].lower()
        if stem and stem not in ("index", "main", "app", "routes", "router", "urls"):
            return stem
    return _slug_feature(fallback_label or "core")


def _route_feature_key(
    route_path: str,
    handler_file: str | None,
    handler_label: str,
    *,
    is_monorepo: bool,
    locale: str,
) -> tuple[str, str, str]:
    segs = [s for s in route_path.split("/") if s and not s.startswith((":", "{"))]
    while segs and segs[0].lower() in _GENERIC_ROUTE_SEGS:
        segs.pop(0)
    pkg = _monorepo_package_of(handler_file) if is_monorepo else None
    if segs and segs[0].lower() not in ("health", "ping", "status"):
        slug = _slug_feature(segs[0])
        rationale = (
            f"Grouped by verified HTTP route prefix '/{segs[0]}'"
            if locale == "en"
            else f"Gom từ tiền tố HTTP route đã xác minh '/{segs[0]}'"
        )
    else:
        slug = _slug_feature(_module_stem(handler_file, handler_label))
        rationale = (
            f"Grouped by verified route handler module '{slug}'"
            if locale == "en"
            else f"Gom từ mô-đun handler route đã xác minh '{slug}'"
        )
    gid = f"{pkg}:{slug}" if pkg else slug
    name = f"{pkg.split('/')[-1]} / {_humanize_feature(slug)}" if pkg else _humanize_feature(slug)
    return gid, name, rationale


def _load_allowed_flows_for_groups(
    conn: Any,
    keep_file: Callable[[str], bool] | None,
) -> list[dict[str, Any]]:
    disallowed: set[int] = set()
    if keep_file is not None:
        for sr in conn.execute(
            "SELECT b.ma_luong, tn.duong_dan_tuong_doi AS sf, tg.duong_dan_tuong_doi AS cf"
            " FROM buoc_luong b JOIN nut bn ON bn.ma_nut = b.ma_nut"
            " LEFT JOIN tep tn ON tn.ma_tep = bn.ma_tep"
            " LEFT JOIN nut bg ON bg.ma_nut = b.ma_nut_goi"
            " LEFT JOIN tep tg ON tg.ma_tep = bg.ma_tep"
        ):
            fid = int(sr["ma_luong"])
            if fid in disallowed:
                continue
            if not _is_allowed_rel(sr["sf"], keep_file) or not _is_allowed_rel(sr["cf"], keep_file):
                disallowed.add(fid)

    flows: list[dict[str, Any]] = []
    for r in conn.execute(
        "SELECT l.ma_luong, l.ma_nut_vao, l.ten, l.loai_vao, l.mo_ta_vao,"
        " n.id_nut, n.nhan, n.dong_bat_dau, t.duong_dan_tuong_doi AS file"
        " FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " ORDER BY l.diem DESC, l.ten, l.ma_luong"
    ):
        fid = int(r["ma_luong"])
        if fid in disallowed or r["file"] == EXTERNAL_FILE or not _is_allowed_rel(r["file"], keep_file):
            continue
        flows.append({
            "id": fid,
            "entry_pk": int(r["ma_nut_vao"]),
            "node_id": str(r["id_nut"]),
            "name": str(r["ten"]),
            "kind": str(r["loai_vao"]),
            "detail": r["mo_ta_vao"],
            "file": r["file"],
            "line": int(r["dong_bat_dau"] or 1),
        })
    return flows


def _load_group_graph_tables(
    conn: Any,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[int, dict[str, Any]], dict[int, list[int]], dict[int, list[dict[str, Any]]], dict[int, list[int]]]:
    nodes_by_pk: dict[int, dict[str, Any]] = {}
    for r in conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.dong_bat_dau, n.la_kiem_thu,"
        " t.duong_dan_tuong_doi AS file"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
    ):
        rel = r["file"]
        if rel == EXTERNAL_FILE or not _is_allowed_rel(rel, keep_file):
            continue
        nodes_by_pk[int(r["ma_nut"])] = {
            "pk": int(r["ma_nut"]),
            "node_id": str(r["id_nut"]),
            "kind": str(r["loai_nut"]),
            "label": str(r["nhan"]),
            "file": rel,
            "line": int(r["dong_bat_dau"] or 1),
            "is_test": bool(r["la_kiem_thu"]),
        }

    adj: dict[int, list[int]] = defaultdict(list)
    for src, dst in conn.execute(
        "SELECT c.ma_nut_nguon, c.ma_nut_dich FROM canh c"
        " WHERE c.loai_canh IN ('CALLS', 'HTTP_CALLS', 'HANDLES', 'NAVIGATES_TO')"
        " ORDER BY COALESCE(c.thu_tu_goi, 2147483647) ASC, c.dong_bang_chung ASC, c.ma_canh ASC"
    ):
        s_pk, d_pk = int(src), int(dst)
        if s_pk in nodes_by_pk and d_pk in nodes_by_pk and s_pk != d_pk:
            adj[s_pk].append(d_pk)

    db_meta_by_pk: dict[int, tuple[str, str]] = {}
    for r in conn.execute(
        "SELECT b.ma_nut, b.ten_bang, b.ten_day_du, t.duong_dan_tuong_doi AS file"
        " FROM db_bang b LEFT JOIN tep t ON t.ma_tep = b.ma_tep WHERE b.ma_nut IS NOT NULL"
    ):
        if _is_allowed_rel(r["file"], keep_file):
            db_meta_by_pk[int(r["ma_nut"])] = (str(r["ten_bang"]), str(r["ten_day_du"]))

    tables_by_src: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for r in conn.execute(
        "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_con FROM canh c"
        " WHERE c.loai_canh = 'REFERENCES'"
    ):
        s_pk, d_pk = int(r["ma_nut_nguon"]), int(r["ma_nut_dich"])
        src_node = nodes_by_pk.get(s_pk)
        dst_node = nodes_by_pk.get(d_pk)
        if src_node is None or dst_node is None:
            continue
        sub = str(r["loai_con"] or "")
        if dst_node["kind"] != NodeKind.TABLE.value and sub not in ("reads_table", "writes_table", "migrates_table"):
            continue
        short_name, full_name = db_meta_by_pk.get(d_pk, (dst_node["label"], dst_node["label"]))
        tables_by_src[s_pk].append({
            "node_id": dst_node["node_id"],
            "name": short_name,
            "full_name": full_name,
            "file": dst_node["file"],
            "line": dst_node["line"],
        })

    tests_by_src: dict[int, list[int]] = defaultdict(list)
    for src, dst in conn.execute("SELECT ma_nut_nguon, ma_nut_dich FROM canh WHERE loai_canh = 'TESTED_BY'"):
        s_pk, d_pk = int(src), int(dst)
        if s_pk in nodes_by_pk and d_pk in nodes_by_pk:
            tests_by_src[s_pk].append(d_pk)

    return nodes_by_pk, adj, tables_by_src, tests_by_src


def _bfs_group_pks(
    entry_pks: list[int],
    nodes_by_pk: dict[int, dict[str, Any]],
    adj: dict[int, list[int]],
) -> set[int]:
    visited: set[int] = set()
    queue: deque[tuple[int, int]] = deque()
    for epk in entry_pks:
        if epk in nodes_by_pk and epk not in visited:
            visited.add(epk)
            queue.append((epk, 0))
    while queue and len(visited) < _MAX_GROUP_NODES:
        cur, depth = queue.popleft()
        if depth >= 4:
            continue
        for nxt in adj.get(cur, ()):
            if nxt not in visited and nxt in nodes_by_pk and not nodes_by_pk[nxt]["is_test"]:
                visited.add(nxt)
                queue.append((nxt, depth + 1))
                if len(visited) >= _MAX_GROUP_NODES:
                    break
    return visited


def _trace_group_members(
    entry_pks: list[int],
    seed_nodes: list[dict[str, Any]],
    nodes_by_pk: dict[int, dict[str, Any]],
    adj: dict[int, list[int]],
    tables_by_src: dict[int, list[dict[str, Any]]],
    tests_by_src: dict[int, list[int]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], set[str]]:
    visited = _bfs_group_pks(entry_pks, nodes_by_pk, adj)
    group_nodes: list[dict[str, Any]] = []
    seen_node_ids: set[str] = set()

    def _add_node(item: dict[str, Any]) -> None:
        nid = str(item["node_id"])
        if nid not in seen_node_ids:
            seen_node_ids.add(nid)
            group_nodes.append(item)

    for sn in seed_nodes:
        _add_node(sn)

    for pk in sorted(visited):
        nd = nodes_by_pk[pk]
        _add_node({
            "node_id": nd["node_id"],
            "label": nd["label"],
            "kind": nd["kind"],
            "file": nd["file"],
            "line": nd["line"],
            "role": "entry" if pk in entry_pks else "callee",
        })

    tables_out: list[dict[str, Any]] = []
    seen_tables: set[str] = set()
    tests_out: list[dict[str, Any]] = []
    seen_tests: set[str] = set()
    for pk in sorted(visited):
        for tbl in tables_by_src.get(pk, ()):
            tnid = str(tbl["node_id"])
            if tnid not in seen_tables:
                seen_tables.add(tnid)
                tables_out.append(tbl)
            _add_node({
                "node_id": tnid, "label": tbl["name"], "kind": NodeKind.TABLE.value,
                "file": tbl["file"], "line": tbl["line"], "role": "data",
            })
        for tpk in tests_by_src.get(pk, ()):
            tnd = nodes_by_pk.get(tpk)
            if tnd is None:
                continue
            tnid = tnd["node_id"]
            if tnid not in seen_tests:
                seen_tests.add(tnid)
                tests_out.append({
                    "node_id": tnid, "label": tnd["label"], "file": tnd["file"], "line": tnd["line"],
                })
            _add_node({
                "node_id": tnid, "label": tnd["label"], "kind": tnd["kind"],
                "file": tnd["file"], "line": tnd["line"], "role": "test",
            })

    return group_nodes, tables_out, tests_out, seen_node_ids


def _empty_feature_bucket(
    gid: str,
    name: str,
    kind: str,
    rationale: str,
    confidence: str,
    pkg: str | None,
) -> dict[str, Any]:
    return {
        "id": f"feature:{gid}",
        "name": name,
        "kind": kind,
        "rationale": rationale,
        "confidence": confidence,
        "package": pkg,
        "entry_pks": [],
        "seed_nodes": [],
        "entry_points": [],
        "routes": [],
        "screens": [],
        "seen_ep_ids": set(),
    }


def _populate_route_buckets(
    buckets: dict[str, dict[str, Any]],
    route_rows: list[Any],
    *,
    is_monorepo: bool,
    locale: str,
) -> set[int]:
    covered: set[int] = set()
    for r in route_rows:
        meth, rpath = _route_identity(str(r["route_label"]), str(r["route_qname"]))
        hfile = r["handler_file"]
        gid, gname, rationale = _route_feature_key(
            rpath, hfile, str(r["handler_label"]), is_monorepo=is_monorepo, locale=locale
        )
        if gid not in buckets:
            buckets[gid] = _empty_feature_bucket(
                gid, gname, "api_feature", rationale, "EXTRACTED", _monorepo_package_of(hfile)
            )
        b = buckets[gid]
        hpk = int(r["handler_pk"])
        covered.add(hpk)
        if hpk not in b["entry_pks"]:
            b["entry_pks"].append(hpk)
        hid = str(r["handler_id"])
        if hid not in b["seen_ep_ids"]:
            b["seen_ep_ids"].add(hid)
            b["entry_points"].append({
                "node_id": hid, "label": str(r["handler_label"]), "kind": "route",
                "file": hfile, "line": int(r["handler_line"] or 1),
            })
        b["routes"].append({
            "id": str(r["route_id"]), "method": meth, "path": rpath,
            "file": r["route_file"], "line": int(r["route_line"] or 1),
        })
        b["seed_nodes"].append({
            "node_id": str(r["route_id"]), "label": f"{meth} {rpath}", "kind": NodeKind.ROUTE.value,
            "file": r["route_file"], "line": int(r["route_line"] or 1), "role": "entry",
        })
    return covered


def _populate_screen_and_flow_buckets(
    buckets: dict[str, dict[str, Any]],
    screen_rows: list[Any],
    extra_entries: list[tuple[int, str, str, str | None, int, str]],
    covered: set[int],
    *,
    is_monorepo: bool,
    locale: str,
) -> None:
    for sr in screen_rows:
        sfile = sr["file"]
        stem = _slug_feature(_module_stem(sfile, str(sr["nhan"])))
        pkg = _monorepo_package_of(sfile) if is_monorepo else None
        gid = f"{pkg}:{stem}" if pkg else stem
        gname = f"{pkg.split('/')[-1]} / {_humanize_feature(stem)}" if pkg else _humanize_feature(stem)
        rationale = (
            f"Grouped by UI screen '{sr['nhan']}'"
            if locale == "en"
            else f"Gom từ màn hình giao diện '{sr['nhan']}'"
        )
        if gid not in buckets:
            buckets[gid] = _empty_feature_bucket(
                gid, gname, "screen_feature", rationale, "EXTRACTED", _monorepo_package_of(sfile)
            )
        b = buckets[gid]
        spk = int(sr["ma_nut"])
        covered.add(spk)
        if spk not in b["entry_pks"]:
            b["entry_pks"].append(spk)
        sid = str(sr["id_nut"])
        if sid not in b["seen_ep_ids"]:
            b["seen_ep_ids"].add(sid)
            b["entry_points"].append({
                "node_id": sid, "label": str(sr["nhan"]), "kind": "screen",
                "file": sfile, "line": int(sr["dong_bat_dau"] or 1),
            })
        b["screens"].append({
            "id": sid, "label": str(sr["nhan"]), "file": sfile, "line": int(sr["dong_bat_dau"] or 1),
        })

    for epk, enid, elabel, efile, eline, ekind in extra_entries:
        if epk in covered:
            continue
        covered.add(epk)
        stem = _slug_feature(_module_stem(efile, elabel))
        pkg = _monorepo_package_of(efile) if is_monorepo else None
        gid = f"{pkg}:{stem}" if pkg else stem
        gname = f"{pkg.split('/')[-1]} / {_humanize_feature(stem)}" if pkg else _humanize_feature(stem)
        rationale = (
            f"Inferred from {ekind} entry '{elabel}' in '{stem}'"
            if locale == "en"
            else f"Suy luận từ điểm vào {ekind} '{elabel}' tại mô-đun '{stem}'"
        )
        if gid not in buckets:
            buckets[gid] = _empty_feature_bucket(
                gid, gname, "flow_feature", rationale, "INFERRED", _monorepo_package_of(efile)
            )
        b = buckets[gid]
        if epk not in b["entry_pks"]:
            b["entry_pks"].append(epk)
        if enid not in b["seen_ep_ids"]:
            b["seen_ep_ids"].add(enid)
            b["entry_points"].append({
                "node_id": enid, "label": elabel, "kind": ekind, "file": efile, "line": eline,
            })


def _finalize_feature_groups(
    built: list[dict[str, Any]],
    node_sets: dict[str, set[str]],
    node_group_freq: Counter[str],
    *,
    is_monorepo: bool,
) -> list[dict[str, Any]]:
    if is_monorepo and len(built) > _MAX_FEATURE_GROUPS:
        pkg_buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for g in built:
            pkg_buckets[str(g.get("package") or "_root")].append(g)
        alloc = _allocate_proportional_budget({k: len(v) for k, v in pkg_buckets.items()}, _MAX_FEATURE_GROUPS)
        built = [g for pkg in sorted(pkg_buckets) for g in pkg_buckets[pkg][: alloc.get(pkg, 0)]]
        node_group_freq = Counter()
        for g in built:
            for nid in node_sets[g["id"]]:
                node_group_freq[nid] += 1
    else:
        built = built[:_MAX_FEATURE_GROUPS]

    shared_all = {nid for nid, cnt in node_group_freq.items() if cnt >= 2}
    for g in built:
        g_ids = node_sets[g["id"]]
        g["shared_node_ids"] = sorted(nid for nid in g_ids if nid in shared_all)
        g["cross_references"] = [
            {
                "group_id": other["id"],
                "group_name": other["name"],
                "shared_node_ids": sorted(g_ids & node_sets[other["id"]]),
            }
            for other in built
            if other is not g and (g_ids & node_sets[other["id"]])
        ]
    return built


def _build_feature_groups(
    store: GraphStore,
    root_path: Path,
    *,
    pattern_info: dict[str, Any],
    keep_file: Callable[[str], bool] | None,
    locale: str,
    is_monorepo: bool,
    raw_eps: list[Any] | None = None,
) -> list[dict[str, Any]]:
    conn = store.conn
    nodes_by_pk, adj, tables_by_src, tests_by_src = _load_group_graph_tables(conn, keep_file)
    if not nodes_by_pk:
        return []

    route_rows = [
        r for r in conn.execute(
            "SELECT nr.ma_nut AS route_pk, nr.id_nut AS route_id, nr.nhan AS route_label,"
            " nr.ten_day_du AS route_qname, nr.dong_bat_dau AS route_line,"
            " tr.duong_dan_tuong_doi AS route_file,"
            " nh.ma_nut AS handler_pk, nh.id_nut AS handler_id, nh.nhan AS handler_label,"
            " nh.dong_bat_dau AS handler_line, th.duong_dan_tuong_doi AS handler_file"
            " FROM canh c"
            " JOIN nut nh ON nh.ma_nut = c.ma_nut_nguon"
            " JOIN nut nr ON nr.ma_nut = c.ma_nut_dich"
            " LEFT JOIN tep th ON th.ma_tep = nh.ma_tep"
            " LEFT JOIN tep tr ON tr.ma_tep = nr.ma_tep"
            " WHERE c.loai_canh = 'HANDLES' AND nr.loai_nut = 'route' AND nh.la_kiem_thu = 0"
            " ORDER BY th.duong_dan_tuong_doi, nh.dong_bat_dau, nr.id_nut"
        ).fetchall()
        if int(r["route_pk"]) in nodes_by_pk and int(r["handler_pk"]) in nodes_by_pk
    ]
    screen_rows = [
        r for r in conn.execute(
            "SELECT n.ma_nut, n.id_nut, n.nhan, n.dong_bat_dau, t.duong_dan_tuong_doi AS file"
            " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut = ? AND n.la_kiem_thu = 0 ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut",
            (NodeKind.SCREEN.value,),
        ).fetchall()
        if int(r["ma_nut"]) in nodes_by_pk
        and (r["file"] is None or (not _is_test_file(str(r["file"]), 0) and posixpath.splitext(str(r["file"]))[1].lower() not in _NON_UI_SCREEN_EXTS))
    ]

    allowed_flows = _load_allowed_flows_for_groups(conn, keep_file)
    non_root_flows = [f for f in allowed_flows if f["kind"] in ("main", "route", "cli", "event")]
    flows_by_entry: dict[int, list[int]] = defaultdict(list)
    for f in allowed_flows:
        flows_by_entry[int(f["entry_pk"])].append(int(f["id"]))

    all_raw_eps = raw_eps if raw_eps is not None else detect_entry_points(conn, root_path)
    filtered_eps = [ep for ep in all_raw_eps if ep.pk in nodes_by_pk]
    slice_entries = [
        ep for ep in filtered_eps
        if nodes_by_pk[ep.pk]["file"] and _FEATURE_SLICE_RE.search(str(nodes_by_pk[ep.pk]["file"]))
    ]
    layering_failed = pattern_info["primary_id"] in ("script_or_library", "modular_flat")
    if not route_rows and not screen_rows and not slice_entries and (layering_failed or not non_root_flows):
        return []

    buckets: dict[str, dict[str, Any]] = {}
    covered = _populate_route_buckets(buckets, route_rows, is_monorepo=is_monorepo, locale=locale)
    extra_entries = [
        (f["entry_pk"], f["node_id"], f["name"], f["file"], f["line"], f["kind"])
        for f in non_root_flows
    ] + [
        (ep.pk, ep.node_id, ep.label, nodes_by_pk[ep.pk]["file"], nodes_by_pk[ep.pk]["line"], ep.kind)
        for ep in slice_entries
    ]
    _populate_screen_and_flow_buckets(
        buckets, screen_rows, extra_entries, covered, is_monorepo=is_monorepo, locale=locale
    )
    if not buckets:
        return []

    built: list[dict[str, Any]] = []
    node_sets: dict[str, set[str]] = {}
    node_group_freq: Counter[str] = Counter()
    for gid in sorted(buckets):
        b = buckets[gid]
        group_nodes, tables_out, tests_out, seen_ids = _trace_group_members(
            b["entry_pks"], b["seed_nodes"], nodes_by_pk, adj, tables_by_src, tests_by_src
        )
        flow_ids = sorted({fid for pk in b["entry_pks"] for fid in flows_by_entry.get(pk, ())})
        files_in_group = {str(n["file"]) for n in group_nodes if n.get("file")}
        built.append({
            "id": b["id"], "name": b["name"], "kind": b["kind"],
            "rationale": b["rationale"], "confidence": b["confidence"], "package": b["package"],
            "file_count": len(files_in_group), "entry_points": b["entry_points"],
            "routes": b["routes"], "screens": b["screens"], "tables": tables_out, "tests": tests_out,
            "nodes": group_nodes, "flow_ids": flow_ids, "shared_node_ids": [], "cross_references": [],
        })
        node_sets[b["id"]] = seen_ids
        for nid in seen_ids:
            node_group_freq[nid] += 1

    return _finalize_feature_groups(built, node_sets, node_group_freq, is_monorepo=is_monorepo)


def _build_ungrouped_overview(
    store: GraphStore,
    *,
    code_files: list[tuple[str, str]],
    allowed_set: set[str],
    loc_by_file: dict[str, int],
    symbols_per_file: Counter[str],
    degrees: Counter[str],
    locale: str,
) -> dict[str, Any]:
    edge_agg: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    for src_f, dst_f, etype, cnt in store.conn.execute(
        "SELECT ts.duong_dan_tuong_doi AS src_file, td.duong_dan_tuong_doi AS dst_file,"
        " c.loai_canh AS etype, count(*) AS cnt"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE ns.ma_tep <> nd.ma_tep"
        "   AND c.loai_canh IN ('IMPORTS', 'CALLS', 'REFERENCES', 'INHERITS', 'IMPLEMENTS', 'USES_TYPE')"
        " GROUP BY ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi, c.loai_canh"
    ):
        sf, df = str(src_f), str(dst_f)
        if sf in allowed_set and df in allowed_set and sf != EXTERNAL_FILE and df != EXTERNAL_FILE:
            edge_agg[(sf, df)][str(etype)] += int(cnt)

    files_out = [
        {
            "file": rel,
            "language": f_lang,
            "loc": loc_by_file.get(rel, 0),
            "symbols": symbols_per_file.get(rel, 0),
            "degree": degrees.get(rel, 0),
        }
        for rel, f_lang in sorted(
            code_files,
            key=lambda pair: (-degrees.get(pair[0], 0), -loc_by_file.get(pair[0], 0), pair[0]),
        )
    ]
    edges_out = [
        {
            "source": file_node_id(sf),
            "target": file_node_id(df),
            "source_file": sf,
            "target_file": df,
            "types": sorted(types_c),
            "count": sum(types_c.values()),
        }
        for (sf, df), types_c in sorted(
            edge_agg.items(),
            key=lambda item: (-sum(item[1].values()), item[0][0], item[0][1]),
        )
    ]
    reason = (
        "No recognized feature routes, screens, or architectural layers; showing scanned files and real inter-file edges."
        if locale == "en"
        else "Chưa nhận diện được nhóm chức năng, route hoặc phân tầng kiến trúc; hiển thị tệp đã quét và cạnh phụ thuộc thật giữa các tệp."
    )
    return {
        "reason": reason,
        "files": files_out,
        "edges": edges_out,
        "total_files": len(files_out),
        "total_edges": len(edges_out),
    }


def _build_reading_orders(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {}
    goals: tuple[TopoGoal, ...] = ("learn", "debug", "modify")
    for g in goals:
        res = topo_json(store, limit=12, scope="symbol", goal=g, keep_file=keep_file)
        if not res["items"]:
            res = topo_json(store, limit=12, scope="file", goal=g, keep_file=keep_file)
        out[g] = res["items"]
    return out


def build_overview(
    store: GraphStore,
    root: Path,
    *,
    project_id: str = "",
    keep_file: Callable[[str], bool] | None = None,
    source: Any | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Dựng hồ sơ tổng quan dự án: danh tính, ngôn ngữ/LOC, số liệu, nhóm chức năng, điểm bắt đầu, thẻ xem trước và bằng chứng."""
    locale = "en" if lang == "en" else "vi"
    root_path = Path(root)
    conn = store.conn
    if keep_file is None and source is not None:
        keep_file = source.allows

    (
        allowed_ids,
        allowed_files,
        code_files,
        test_file_count,
        infra_file_count,
        loc_by_file,
        languages_breakdown,
        lang_files,
        file_texts,
    ) = _collect_file_inventory(conn, root_path, keep_file)

    symbols_per_file, counts = _collect_node_counts(conn, allowed_ids)
    total_loc = sum(loc_by_file.values())
    doc_file_count = max(0, len(allowed_files) - len(code_files) - test_file_count)
    if len(code_files) == 0 and doc_file_count == 0 and root_path.is_dir():
        for scan_dir in (root_path, root_path / "docs", root_path / "doc"):
            if not scan_dir.is_dir() or scan_dir.is_symlink():
                continue
            try:
                for item in scan_dir.iterdir():
                    if item.is_file() and not item.is_symlink() and item.suffix.lower() in _DISK_DOC_EXTS:
                        rel_doc = item.relative_to(root_path).as_posix()
                        if keep_file is None or keep_file(rel_doc):
                            doc_file_count += 1
            except OSError:
                continue
    tables_count = _count_allowed_tables(store, keep_file)
    tests_count = counts["test_symbols"] or test_file_count

    effective_source = source
    if effective_source is None and keep_file is not None:
        owner = getattr(keep_file, "__self__", None)
        if owner is not None and callable(getattr(owner, "allows", None)):
            effective_source = owner

    pattern_info = detect_arch_pattern(store, root_path, lang=locale, keep_file=keep_file)
    health = compute_health(
        conn, root=root_path, source=effective_source, include_complexity=False, file_texts=file_texts,
    )

    monorepo_pkgs = {p for rel, _ in code_files if (p := _monorepo_package_of(rel)) is not None}
    is_monorepo_layout = "Monorepo" in pattern_info["secondary_tags"] or len(monorepo_pkgs) >= 2
    prioritize_public = counts["routes"] == 0 and counts["screens"] == 0

    # Chỉ gọi `detect_entry_points` MỘT lần và dùng lại cho cả `start_here` và `feature_groups`.
    raw_eps = detect_entry_points(conn, root_path)

    entry_points, package_budgets = _collect_entry_points(
        store,
        root_path,
        keep_file,
        code_files=code_files,
        prioritize_public_api=prioritize_public,
        is_monorepo=is_monorepo_layout,
        raw_eps=raw_eps,
    )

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
        doc_files=doc_file_count,
        frameworks=pattern_info["frameworks"],
        secondary_tags=pattern_info["secondary_tags"],
        routes=counts["routes"],
        screens=counts["screens"],
        widgets=counts["widgets"],
        entry_points=entry_points,
        langs=lang_files,
    )

    feature_groups = _build_feature_groups(
        store,
        root_path,
        pattern_info=pattern_info,
        keep_file=keep_file,
        locale=locale,
        is_monorepo=project_type == "monorepo" or is_monorepo_layout,
        raw_eps=raw_eps,
    )
    ungrouped_overview = (
        _build_ungrouped_overview(
            store,
            code_files=code_files,
            allowed_set=set(allowed_files),
            loc_by_file=loc_by_file,
            symbols_per_file=symbols_per_file,
            degrees=degrees,
            locale=locale,
        )
        if not feature_groups
        else None
    )
    reading_orders = _build_reading_orders(store, keep_file)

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

    start_here: dict[str, Any] = {
        "entry_points": entry_points,
        "central_files": central_files,
        "recommended_tour_available": recommended_tour_available,
    }
    if package_budgets is not None:
        start_here["package_budgets"] = package_budgets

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
        "start_here": start_here,
        "feature_groups": feature_groups,
        "ungrouped_overview": ungrouped_overview,
        "reading_orders": reading_orders,
        "preview_cards": preview_cards,
        "confidence": confidence,
        "evidence": evidence,
    }
