"""Chuyến tham quan tất định (F7), bước tour theo chức năng/mục tiêu (H01) & neo lộ trình bền vững (H02)."""
from __future__ import annotations

import hashlib
import posixpath
import re
from collections import defaultdict, deque
from collections.abc import Callable
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.flows.query import flow_json, trace_from_json
from nexgraph_engine.analysis.query.contracts import node_json
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore

MAX_STEPS = 10
MAX_FLOW_STEPS = 3
MAX_COMMUNITIES = 3
MAX_HUBS = 2
MIN_COMMUNITY_FILES = 2

_MONOREPO_ROOT_DIRS = frozenset({"apps", "packages", "services", "crates", "libs"})
_FEATURE_SLICE_RE = re.compile(r"(?:^|/)(features|modules|domains|slices)/([^/]+)/", re.IGNORECASE)
_GENERIC_ROUTE_SEGS = frozenset({"api", "v1", "v2", "v3", "rest", "graphql", "public", "internal"})
_GENERIC_DIR_SEGS = frozenset({
    "src", "lib", "app", "source", "controllers", "controller", "routes", "route",
    "routers", "api", "handlers", "services", "service", "screens", "pages", "views",
})


def _flow_rows(store: GraphStore) -> list:
    return store.conn.execute(
        "SELECT l.*, n.id_nut, n.nhan, t.duong_dan_tuong_doi AS tep,"
        " (SELECT bn.nhan FROM buoc_luong b JOIN nut bn ON bn.ma_nut = b.ma_nut"
        "  WHERE b.ma_luong = l.ma_luong ORDER BY b.thu_tu DESC LIMIT 1) AS buoc_cuoi"
        " FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao JOIN tep t ON t.ma_tep = n.ma_tep"
        " ORDER BY l.diem DESC, l.ten, l.ma_luong").fetchall()


def _node(store: GraphStore, node_id: str) -> dict | None:
    n = store.get_node(node_id)
    return node_json(n) if n else None


def _step(kind: str, title: str, body: str, node: dict | None, flow_id: int | None = None, block_id: str | None = None) -> dict:
    return {"kind": kind, "title": title, "body": body, "node": node, "flow_id": flow_id, "block_id": block_id}


def _s(count: int) -> str:
    """Hậu tố số nhiều tiếng Anh: 1 file, 2 files (M4, review 23/11)."""
    return "" if count == 1 else "s"


def _reaches(count: int) -> str:
    return "reaches" if count == 1 else "reach"


def _community_label(name: str, en: bool) -> str:
    """Nhãn cụm lưu trong CSDL có thể là tiếng Việt hoặc `Community N`; chuẩn hoá ở lớp hiển thị."""
    if not en:
        if name.startswith("Community "):
            return "Cộng đồng " + name[len("Community "):]
        if name.startswith("Cluster around "):
            return "Cụm quanh " + name[len("Cluster around "):]
        if name == "Other":
            return "Khác"
        return name if name.startswith(("Cụm", "Cộng đồng")) or name == "Khác" else f"Cụm {name}"
    for vi, translated in (("Cụm quanh ", "Cluster around "), ("Cộng đồng ", "Community ")):
        if name.startswith(vi):
            return translated + name[len(vi):]
    return "Other" if name == "Khác" else name


def _flow_allowed(store: GraphStore, flow_id: int, entry_file: str | None, keep_file: Callable[[str], bool] | None) -> bool:
    if keep_file is None:
        return True
    if entry_file and not keep_file(entry_file):
        return False
    step_files = store.conn.execute(
        "SELECT DISTINCT t.duong_dan_tuong_doi FROM buoc_luong b"
        " JOIN nut n ON n.ma_nut = b.ma_nut JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE b.ma_luong = ?",
        (flow_id,),
    ).fetchall()
    return all(keep_file(str(r[0])) for r in step_files if r[0] and str(r[0]) != EXTERNAL_FILE)


def _entry_and_flows(store: GraphStore, en: bool, keep_file: Callable[[str], bool] | None = None) -> list[dict]:
    rows = [r for r in _flow_rows(store) if _flow_allowed(store, int(r["ma_luong"]), r["tep"], keep_file)]
    if not rows:
        return []
    first = next((r for r in rows if r["loai_vao"] == "main"), rows[0])
    if en:
        title, body = "Entry point", (
            f"{first['nhan']} in {first['tep']} is where the program starts. "
            f"From here {first['so_buoc']} call{_s(first['so_buoc'])} "
            f"continue{'s' if first['so_buoc'] == 1 else ''} through {first['so_tep']} file{_s(first['so_tep'])}.")
    else:
        title, body = "Điểm khởi động", (
            f"{first['nhan']} trong {first['tep']} là nơi chương trình bắt đầu. "
            f"Từ đây có {first['so_buoc']} bước gọi tiếp qua {first['so_tep']} tệp.")
    out = [_step("entry", title, body, _node(store, first["id_nut"]), flow_id=first["ma_luong"])]
    used_files: set[str] = set()  # các luồng ở bước 2–4 phải có điểm vào ở tệp khác nhau
    for r in rows:
        if len(out) > MAX_FLOW_STEPS:
            break
        if r["ma_luong"] == first["ma_luong"] or r["tep"] in used_files:
            continue
        used_files.add(r["tep"])
        if en:
            tail = (f"The flow goes through {r['so_buoc']} step{_s(r['so_buoc'])} across "
                    f"{r['so_tep']} file{_s(r['so_tep'])} and ends at {r['buoc_cuoi']}.")
            head = f"Entry point {r['mo_ta_vao']}. " if r["mo_ta_vao"] and r["loai_vao"] in ("route", "cli", "event") else ""
            title = f"Flow {r['ten']}"
        else:
            tail = f"Luồng đi qua {r['so_buoc']} bước trong {r['so_tep']} tệp, kết thúc ở {r['buoc_cuoi']}."
            head = f"Điểm vào {r['mo_ta_vao']}. " if r["mo_ta_vao"] and r["loai_vao"] in ("route", "cli", "event") else ""
            title = f"Luồng {r['ten']}"
        out.append(_step("flow", title, head + tail, _node(store, r["id_nut"]), flow_id=r["ma_luong"]))
    return out


def _communities(store: GraphStore, en: bool, keep_file: Callable[[str], bool] | None = None) -> list[dict]:
    conn = store.conn
    out: list[dict] = []
    rows = conn.execute(
        "SELECT k.ma_khoi, k.ten, count(*) AS c FROM khoi_kien_truc k JOIN nut n ON n.ma_khoi = k.ma_khoi"
        " WHERE n.loai_nut = 'file' GROUP BY k.ma_khoi HAVING c >= ? ORDER BY c DESC, k.ma_khoi",
        (MIN_COMMUNITY_FILES,),
    ).fetchall()
    for k, ten, n_files in rows:
        if len(out) >= MAX_COMMUNITIES:
            break
        file_rows = conn.execute(
            "SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi AS file,"
            " (SELECT count(*) FROM canh c WHERE c.ma_nut_nguon = n.ma_nut OR c.ma_nut_dich = n.ma_nut) AS deg"
            " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.ma_khoi = ? AND n.loai_nut = 'file' ORDER BY deg DESC, n.id_nut",
            (k,),
        ).fetchall()
        if keep_file is not None:
            # Cộng đồng chứa tệp bị SourcePolicy chặn thì bỏ để không lộ nhãn/số tệp suy từ tệp bị chặn.
            if any(r["file"] and str(r["file"]) != EXTERNAL_FILE and not keep_file(str(r["file"])) for r in file_rows):
                continue
            allowed_files = [r for r in file_rows if r["file"] and keep_file(str(r["file"]))]
        else:
            allowed_files = list(file_rows)
        if len(allowed_files) < MIN_COMMUNITY_FILES:
            continue
        center = allowed_files[0]
        eff_files = len(allowed_files) if keep_file is not None else int(n_files)
        label = _community_label(ten, en)
        if en:
            out.append(_step("community", f"Community: {label}",
                             f"{eff_files} file{_s(eff_files)} {'is' if eff_files == 1 else 'are'} "
                             f"tightly coupled around {center['nhan']}.",
                             _node(store, center["id_nut"]), block_id=f"com:{k}"))
        else:
            out.append(_step("community", label, f"{eff_files} tệp gắn chặt với nhau quanh {center['nhan']}.",
                             _node(store, center["id_nut"]), block_id=f"com:{k}"))
    return out


def _hubs(store: GraphStore, en: bool, keep_file: Callable[[str], bool] | None = None) -> list[dict]:
    if keep_file is None:
        rows = store.conn.execute(
            "SELECT n.id_nut, n.nhan, n.ten_day_du, count(DISTINCT c.ma_nut_nguon) AS callers FROM canh c"
            " JOIN nut n ON n.ma_nut = c.ma_nut_dich JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
            " WHERE c.loai_canh = 'CALLS' AND n.loai_nut IN ('function', 'method', 'class') AND n.la_kiem_thu = 0"
            " AND s.ma_nut <> n.ma_nut GROUP BY n.ma_nut ORDER BY callers DESC, n.id_nut LIMIT ?",
            (MAX_HUBS,),
        ).fetchall()
    else:
        raw_edges = store.conn.execute(
            "SELECT n.id_nut, n.nhan, n.ten_day_du, tn.duong_dan_tuong_doi AS target_file,"
            " s.ma_nut AS caller_pk, ts.duong_dan_tuong_doi AS caller_file"
            " FROM canh c JOIN nut n ON n.ma_nut = c.ma_nut_dich JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
            " LEFT JOIN tep tn ON tn.ma_tep = n.ma_tep LEFT JOIN tep ts ON ts.ma_tep = s.ma_tep"
            " WHERE c.loai_canh = 'CALLS' AND n.loai_nut IN ('function', 'method', 'class') AND n.la_kiem_thu = 0"
            " AND s.ma_nut <> n.ma_nut"
        ).fetchall()
        callers_by_node: dict[str, set[int]] = defaultdict(set)
        meta_by_node: dict[str, tuple[str, str]] = {}
        for r in raw_edges:
            if not _allowed_tour_file(r["target_file"], keep_file):
                continue
            if r["caller_file"] and str(r["caller_file"]) != EXTERNAL_FILE and not keep_file(str(r["caller_file"])):
                continue
            nid = str(r["id_nut"])
            callers_by_node[nid].add(int(r["caller_pk"]))
            meta_by_node[nid] = (str(r["nhan"]), str(r["ten_day_du"]))
        rows = [
            {"id_nut": nid, "nhan": meta_by_node[nid][0], "ten_day_du": meta_by_node[nid][1], "callers": len(cpks)}
            for nid, cpks in sorted(callers_by_node.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:MAX_HUBS]
        ]
    out = []
    for r in rows:
        if en:
            out.append(_step("hub", f"Hotspot: {r['nhan']}",
                             f"{r['callers']} caller{_s(r['callers'])} {_reaches(r['callers'])} "
                             f"{r['ten_day_du']}. Changes here have wide impact.",
                             _node(store, r["id_nut"])))
        else:
            out.append(_step("hub", f"Điểm nóng: {r['nhan']}",
                             f"{r['callers']} nơi gọi tới {r['ten_day_du']}. Sửa ở đây ảnh hưởng rộng.",
                             _node(store, r["id_nut"])))
    return out


def _tests(store: GraphStore, en: bool, keep_file: Callable[[str], bool] | None = None) -> list[dict]:
    conn = store.conn
    if keep_file is None:
        totals = conn.execute(
            "SELECT count(DISTINCT c.ma_nut_dich), count(DISTINCT c.ma_nut_nguon) FROM canh c WHERE c.loai_canh = 'TESTED_BY'").fetchone()
        if not totals[0]:
            return []
        top_id = conn.execute(
            "SELECT n.id_nut FROM canh c JOIN nut n ON n.ma_nut = c.ma_nut_dich WHERE c.loai_canh = 'TESTED_BY'"
            " GROUP BY n.ma_nut ORDER BY count(*) DESC, n.id_nut LIMIT 1").fetchone()[0]
        test_count, sym_count = int(totals[0]), int(totals[1])
    else:
        rows = conn.execute(
            "SELECT c.ma_nut_nguon, c.ma_nut_dich, nd.id_nut AS test_id,"
            " ts.duong_dan_tuong_doi AS src_file, td.duong_dan_tuong_doi AS test_file"
            " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
            " WHERE c.loai_canh = 'TESTED_BY'"
        ).fetchall()
        counts_by_test: dict[str, int] = defaultdict(int)
        sym_pks: set[int] = set()
        for r in rows:
            if not _allowed_tour_file(r["test_file"], keep_file):
                continue
            if r["src_file"] and str(r["src_file"]) != EXTERNAL_FILE and not keep_file(str(r["src_file"])):
                continue
            counts_by_test[str(r["test_id"])] += 1
            sym_pks.add(int(r["ma_nut_nguon"]))
        if not counts_by_test:
            return []
        test_count, sym_count = len(counts_by_test), len(sym_pks)
        top_id = min(counts_by_test.items(), key=lambda kv: (-kv[1], kv[0]))[0]
    if en:
        files = f"{test_count} test file{_s(test_count)}"
        symbols = (f"{sym_count} function or class has tests pointing to it." if sym_count == 1
                   else f"{sym_count} functions and classes have tests pointing to them.")
        return [_step("tests", "Tests", f"{files}, {symbols}", _node(store, top_id))]
    return [_step("tests", "Kiểm thử", f"{test_count} tệp kiểm thử, {sym_count} hàm và lớp đã có test trỏ tới.",
                  _node(store, top_id))]


def _allowed_tour_file(rel: str | None, keep_file: Callable[[str], bool] | None) -> bool:
    if not rel or rel == EXTERNAL_FILE:
        return False
    return keep_file is None or keep_file(rel)


def _node_line_bounds(n_dict: dict[str, Any]) -> tuple[int, int]:
    start = max(1, int(n_dict.get("line_start") or 1))
    end = max(start, int(n_dict.get("line_end") or start))
    return start, end


def _load_flow_sequence_pks(
    store: GraphStore,
    flow_id: int,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[int], int | None]:
    rows = store.conn.execute(
        "SELECT b.ma_nut, tn.duong_dan_tuong_doi AS step_file, tg.duong_dan_tuong_doi AS caller_file"
        " FROM buoc_luong b JOIN nut bn ON bn.ma_nut = b.ma_nut"
        " LEFT JOIN tep tn ON tn.ma_tep = bn.ma_tep"
        " LEFT JOIN nut bg ON bg.ma_nut = b.ma_nut_goi"
        " LEFT JOIN tep tg ON tg.ma_tep = bg.ma_tep"
        " WHERE b.ma_luong = ? ORDER BY b.thu_tu ASC",
        (flow_id,),
    ).fetchall()
    if not rows:
        return [], None
    for r in rows:
        if not _allowed_tour_file(r["step_file"], keep_file):
            return [], None
        if r["caller_file"] is not None and not _allowed_tour_file(r["caller_file"], keep_file):
            return [], None
    return [int(r["ma_nut"]) for r in rows], flow_id


def _bfs_entry_pks(
    store: GraphStore,
    entry_pk: int,
    keep_file: Callable[[str], bool] | None,
    *,
    max_depth: int = 4,
    max_nodes: int = 12,
) -> list[int]:
    visited: list[int] = [entry_pk]
    seen: set[int] = {entry_pk}
    queue: deque[tuple[int, int]] = deque([(entry_pk, 0)])
    while queue and len(visited) < max_nodes:
        cur, depth = queue.popleft()
        if depth >= max_depth:
            continue
        rows = store.conn.execute(
            "SELECT c.ma_nut_dich, t.duong_dan_tuong_doi AS file, nd.la_kiem_thu"
            " FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " LEFT JOIN tep t ON t.ma_tep = nd.ma_tep"
            " WHERE c.ma_nut_nguon = ? AND c.loai_canh IN ('CALLS', 'HTTP_CALLS', 'HANDLES')"
            " ORDER BY COALESCE(c.thu_tu_goi, 2147483647) ASC, c.dong_bang_chung ASC, nd.id_nut ASC",
            (cur,),
        ).fetchall()
        for r in rows:
            nxt = int(r["ma_nut_dich"])
            if nxt in seen or bool(r["la_kiem_thu"]) or not _allowed_tour_file(r["file"], keep_file):
                continue
            seen.add(nxt)
            visited.append(nxt)
            queue.append((nxt, depth + 1))
            if len(visited) >= max_nodes:
                break
    return visited


def _collect_data_and_test_pks(
    store: GraphStore,
    code_pks: list[int],
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[int], list[int]]:
    if not code_pks:
        return [], []
    marks = ",".join("?" * len(code_pks))
    data_pks: list[int] = []
    seen_data: set[int] = set()
    for r in store.conn.execute(
        f"SELECT nd.ma_nut, nd.loai_nut, c.loai_con, t.duong_dan_tuong_doi AS file"
        f" FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        f" LEFT JOIN tep t ON t.ma_tep = nd.ma_tep"
        f" WHERE c.ma_nut_nguon IN ({marks}) AND c.loai_canh = 'REFERENCES'"
        f" ORDER BY c.dong_bang_chung ASC, nd.id_nut ASC",
        code_pks,
    ):
        sub = str(r["loai_con"] or "")
        if str(r["loai_nut"]) != NodeKind.TABLE.value and sub not in ("reads_table", "writes_table", "migrates_table"):
            continue
        dpk = int(r["ma_nut"])
        if dpk not in seen_data and _allowed_tour_file(r["file"], keep_file):
            seen_data.add(dpk)
            data_pks.append(dpk)

    test_pks: list[int] = []
    seen_tests: set[int] = set()
    for r in store.conn.execute(
        f"SELECT nd.ma_nut, t.duong_dan_tuong_doi AS file"
        f" FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        f" LEFT JOIN tep t ON t.ma_tep = nd.ma_tep"
        f" WHERE c.ma_nut_nguon IN ({marks}) AND c.loai_canh = 'TESTED_BY'"
        f" ORDER BY nd.id_nut ASC",
        code_pks,
    ):
        tpk = int(r["ma_nut"])
        if tpk not in seen_tests and _allowed_tour_file(r["file"], keep_file):
            seen_tests.add(tpk)
            test_pks.append(tpk)
    return data_pks, test_pks


def _purpose_text(phase: str, label: str, file_rel: str, en: bool) -> str:
    if en:
        return {
            "entry": f"Entry point `{label}` in `{file_rel}` initiates this feature.",
            "calls": f"Execution continues into `{label}` in `{file_rel}`.",
            "data": f"Data schema/table `{label}` in `{file_rel}` accessed by the feature.",
            "tests": f"Verification test `{label}` in `{file_rel}` covering this feature.",
        }.get(phase, f"Inspect `{label}` in `{file_rel}`.")
    return {
        "entry": f"Điểm vào `{label}` tại `{file_rel}` khởi chạy chức năng này.",
        "calls": f"Chuỗi gọi thực thi đi tiếp qua `{label}` tại `{file_rel}`.",
        "data": f"Bảng dữ liệu `{label}` tại `{file_rel}` được chức năng truy cập.",
        "tests": f"Ca kiểm thử `{label}` tại `{file_rel}` bao phủ chức năng này.",
    }.get(phase, f"Xem `{label}` tại `{file_rel}`.")


def _slug_feature(raw: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (raw or "").strip().lower()).strip("-")
    return slug or "core"


def _monorepo_package_of(file_rel: str | None) -> str | None:
    if not file_rel:
        return None
    parts = file_rel.split("/")
    if len(parts) >= 3 and parts[0].lower() in _MONOREPO_ROOT_DIRS:
        return f"{parts[0]}/{parts[1]}"
    return None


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


def _route_slug(route_path: str, handler_file: str | None, handler_label: str) -> str:
    segs = [s for s in route_path.split("/") if s and not s.startswith((":", "{"))]
    while segs and segs[0].lower() in _GENERIC_ROUTE_SEGS:
        segs.pop(0)
    if segs and segs[0].lower() not in ("health", "ping", "status"):
        return _slug_feature(segs[0])
    return _slug_feature(_module_stem(handler_file, handler_label))


def _group_id_variants(slug: str, file_rel: str | None) -> set[str]:
    variants = {slug, f"feature:{slug}"}
    pkg = _monorepo_package_of(file_rel)
    if pkg:
        variants.add(f"{pkg}:{slug}")
        variants.add(f"feature:{pkg}:{slug}")
    return variants


def _resolve_entry_node_pks(
    store: GraphStore,
    entry_node_id: str,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[int], int | None]:
    node = store.get_node(entry_node_id)
    if node is None or not _allowed_tour_file(node.file, keep_file):
        return [], None
    pk = store.pk_of(entry_node_id)
    row = store.conn.execute("SELECT ma_luong FROM luong WHERE ma_nut_vao = ?", (pk,)).fetchone()
    if row is not None:
        flow_pks, valid_fid = _load_flow_sequence_pks(store, int(row["ma_luong"]), keep_file)
        if flow_pks:
            return flow_pks, valid_fid
    return _bfs_entry_pks(store, pk, keep_file), None


def _resolve_route_node_pks(
    store: GraphStore,
    route_pk: int,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[int], int | None]:
    rows = store.conn.execute(
        "SELECT nh.id_nut, th.duong_dan_tuong_doi AS file"
        " FROM canh c JOIN nut nh ON nh.ma_nut = c.ma_nut_nguon"
        " LEFT JOIN tep th ON th.ma_tep = nh.ma_tep"
        " WHERE c.ma_nut_dich = ? AND c.loai_canh = 'HANDLES' AND nh.la_kiem_thu = 0"
        " ORDER BY th.duong_dan_tuong_doi, nh.dong_bat_dau, nh.id_nut",
        (route_pk,),
    ).fetchall()
    for r in rows:
        if _allowed_tour_file(r["file"], keep_file):
            pks, fid = _resolve_entry_node_pks(store, str(r["id_nut"]), keep_file)
            if pks:
                return pks, fid
    return [], None


def _group_matched_entry_ids(
    store: GraphStore,
    candidates: set[str],
    keep_file: Callable[[str], bool] | None,
) -> list[str]:
    matched: list[str] = []
    seen: set[str] = set()
    route_rows = store.conn.execute(
        "SELECT nr.id_nut AS route_id, nr.nhan AS route_label, nr.ten_day_du AS route_qname,"
        " tr.duong_dan_tuong_doi AS route_file,"
        " nh.id_nut AS handler_id, nh.nhan AS handler_label, th.duong_dan_tuong_doi AS handler_file"
        " FROM canh c"
        " JOIN nut nh ON nh.ma_nut = c.ma_nut_nguon"
        " JOIN nut nr ON nr.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep th ON th.ma_tep = nh.ma_tep"
        " LEFT JOIN tep tr ON tr.ma_tep = nr.ma_tep"
        " WHERE c.loai_canh = 'HANDLES' AND nr.loai_nut = 'route' AND nh.la_kiem_thu = 0"
        " ORDER BY th.duong_dan_tuong_doi, nh.dong_bat_dau, nr.id_nut"
    ).fetchall()
    for r in route_rows:
        hfile = r["handler_file"]
        if not _allowed_tour_file(hfile, keep_file) or not _allowed_tour_file(r["route_file"], keep_file):
            continue
        _, rpath = _route_identity(str(r["route_label"]), str(r["route_qname"]))
        slug = _route_slug(rpath, hfile, str(r["handler_label"]))
        hid = str(r["handler_id"])
        keys = _group_id_variants(slug, hfile) | {str(r["route_id"]), hid, f"entry:{hid}"}
        if (candidates & keys) and hid not in seen:
            seen.add(hid)
            matched.append(hid)

    screen_rows = store.conn.execute(
        "SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi AS file"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut = ? ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut",
        (NodeKind.SCREEN.value,),
    ).fetchall()
    for r in screen_rows:
        sfile = r["file"]
        if not _allowed_tour_file(sfile, keep_file):
            continue
        sid = str(r["id_nut"])
        stem = _slug_feature(_module_stem(sfile, str(r["nhan"])))
        keys = _group_id_variants(stem, sfile) | {sid, f"entry:{sid}"}
        if (candidates & keys) and sid not in seen:
            seen.add(sid)
            matched.append(sid)
    return matched


def _match_feature_id_pks(
    store: GraphStore,
    feature_id: str,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[int], int | None]:
    raw = feature_id.strip()
    if not raw:
        return [], None
    if raw.startswith("flow:"):
        suffix = raw[len("flow:"):]
        return _load_flow_sequence_pks(store, int(suffix), keep_file) if suffix.isdigit() else ([], None)
    if raw.isdigit():
        return _load_flow_sequence_pks(store, int(raw), keep_file)
    if raw.startswith("entry:"):
        return _resolve_entry_node_pks(store, raw[len("entry:"):], keep_file)
    direct = store.get_node(raw)
    if direct is not None:
        if direct.kind == NodeKind.ROUTE:
            return _resolve_route_node_pks(store, store.pk_of(raw), keep_file)
        return _resolve_entry_node_pks(store, raw, keep_file)

    candidates = {raw, raw[len("feature:"):]} if raw.startswith("feature:") else {raw, f"feature:{raw}"}
    for eid in _group_matched_entry_ids(store, candidates, keep_file):
        pks, fid = _resolve_entry_node_pks(store, eid, keep_file)
        if pks and fid is not None:
            return pks, fid
    for eid in _group_matched_entry_ids(store, candidates, keep_file):
        pks, fid = _resolve_entry_node_pks(store, eid, keep_file)
        if pks:
            return pks, fid

    for r in _flow_rows(store):
        stem = _slug_feature(_module_stem(r["tep"], str(r["ten"])))
        t_slug = _slug_feature(str(r["ten"]))
        keys = _group_id_variants(stem, r["tep"]) | {
            str(r["ma_luong"]),
            f"flow:{r['ma_luong']}",
            str(r["id_nut"]),
            f"entry:{r['id_nut']}",
            str(r["ten"]),
            t_slug,
            f"feature:{t_slug}",
        }
        if r["mo_ta_vao"]:
            keys.add(str(r["mo_ta_vao"]))
        if candidates & keys:
            cand_pks, valid_fid = _load_flow_sequence_pks(store, int(r["ma_luong"]), keep_file)
            if cand_pks:
                return cand_pks, valid_fid
    return [], None


def _resolve_feature_code_pks(
    store: GraphStore,
    *,
    flow_id: int | None,
    entry_node_id: str | None,
    feature_id: str | None,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[int], int | None]:
    if flow_id is not None:
        return _load_flow_sequence_pks(store, flow_id, keep_file)
    if entry_node_id is not None:
        return _resolve_entry_node_pks(store, entry_node_id, keep_file)
    if feature_id is not None:
        return _match_feature_id_pks(store, feature_id, keep_file)
    for r in _flow_rows(store):
        cand_pks, valid_fid = _load_flow_sequence_pks(store, int(r["ma_luong"]), keep_file)
        if cand_pks:
            return cand_pks, valid_fid
    return [], None


def _order_phased_pks(
    code_pks: list[int],
    data_pks: list[int],
    test_pks: list[int],
    goal: str | None,
) -> list[tuple[str, int]]:
    if goal == "debug":
        phased: list[tuple[str, int]] = [("calls", pk) for pk in reversed(code_pks[1:])]
        phased.extend(("data", pk) for pk in data_pks)
        phased.append(("entry", code_pks[0]))
        phased.extend(("tests", pk) for pk in test_pks)
        return phased
    if goal == "modify":
        phased = [("tests", pk) for pk in test_pks]
        phased.append(("entry", code_pks[0]))
        phased.extend(("data", pk) for pk in data_pks)
        phased.extend(("calls", pk) for pk in reversed(code_pks[1:]))
        return phased
    phased = [("entry", code_pks[0])]
    phased.extend(("calls", pk) for pk in code_pks[1:])
    phased.extend(("data", pk) for pk in data_pks)
    phased.extend(("tests", pk) for pk in test_pks)
    return phased


def build_feature_tour(
    store: GraphStore,
    *,
    flow_id: int | None = None,
    entry_node_id: str | None = None,
    feature_id: str | None = None,
    goal: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
    root: Path | None = None,
    _flow_signals_cache: dict[tuple[int | None, str | None], tuple[dict[str, dict[str, Any]], dict[str, list[dict[str, Any]]], list[dict[str, Any]], list[dict[str, Any]]]] | None = None,
) -> dict[str, Any]:
    """Dựng các bước tour tạm thời theo chức năng (`entry -> calls -> data -> tests`) kèm neo dòng chính xác."""
    if lang not in ("vi", "en"):
        raise ValueError(f"lang phải là 'vi' hoặc 'en', nhận {lang!r}")
    if goal is not None and goal not in ("learn", "debug", "modify"):
        raise ValueError(f"goal phải là 'learn', 'debug' hoặc 'modify', nhận {goal!r}")
    en = lang == "en"

    code_pks, resolved_flow_id = _resolve_feature_code_pks(
        store,
        flow_id=flow_id,
        entry_node_id=entry_node_id,
        feature_id=feature_id,
        keep_file=keep_file,
    )
    if not code_pks:
        return {"steps": [], "feature_id": feature_id, "flow_id": resolved_flow_id, "goal": goal}

    data_pks, test_pks = _collect_data_and_test_pks(store, code_pks, keep_file)
    phased_pks = _order_phased_pks(code_pks, data_pks, test_pks, goal)
    unique_pks = sorted({pk for _, pk in phased_pks})
    pk_to_node = dict(zip(unique_pks, store.nodes_by_pk(unique_pks), strict=True))

    resolved_fid = feature_id or (
        f"flow:{resolved_flow_id}" if resolved_flow_id is not None else f"entry:{pk_to_node[code_pks[0]].id}"
    )
    entry_id_for_signals = pk_to_node[code_pks[0]].id if resolved_flow_id is None else None
    cache_key = (resolved_flow_id, entry_id_for_signals)
    if _flow_signals_cache is not None and cache_key in _flow_signals_cache:
        step_signals, bound_signals, _, _ = _flow_signals_cache[cache_key]
    else:
        sig_tuple = _collect_tour_flow_signals(
            store,
            flow_id=resolved_flow_id,
            entry_node_id=entry_id_for_signals,
            root=root,
        )
        if _flow_signals_cache is not None:
            _flow_signals_cache[cache_key] = sig_tuple
        step_signals, bound_signals, _, _ = sig_tuple
    steps: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for phase, pk in phased_pks:
        n_obj = pk_to_node.get(pk)
        if n_obj is None or not _allowed_tour_file(n_obj.file, keep_file) or n_obj.id in seen_ids:
            continue
        seen_ids.add(n_obj.id)
        n_dict = node_json(n_obj)
        line_start, line_end = _node_line_bounds(n_dict)
        step_num = len(steps) + 1
        file_rel = str(n_obj.file)
        purpose = _purpose_text(phase, n_obj.label, file_rel, en)
        branch_cond = _step_branch_condition(store, pk, flow_step=step_signals.get(n_obj.id))
        stop_bound = _step_stop_boundary(store, pk, flow_boundaries=bound_signals.get(n_obj.id))
        step_dict: dict[str, Any] = {
            "order": step_num,
            "step": step_num,
            "kind": phase,
            "title": f"{n_obj.label} ({file_rel}:{line_start})",
            "body": purpose,
            "purpose": purpose,
            "node": n_dict,
            "node_id": n_obj.id,
            "label": n_obj.label,
            "file": file_rel,
            "line_start": line_start,
            "line_end": line_end,
            "flow_id": resolved_flow_id,
            "block_id": None,
            "goal": goal,
            "return_anchor": {
                "feature_id": resolved_fid,
                "flow_id": resolved_flow_id,
                "step": step_num,
                "node_id": n_obj.id,
                "file": file_rel,
                "line": line_start,
                "line_start": line_start,
                "line_end": line_end,
            },
        }
        if branch_cond is not None:
            step_dict["branch_condition"] = branch_cond
        if stop_bound is not None:
            step_dict["stop_boundary"] = stop_bound
        steps.append(step_dict)
        if len(steps) >= MAX_STEPS:
            break

    return {
        "steps": steps,
        "feature_id": resolved_fid,
        "flow_id": resolved_flow_id,
        "goal": goal,
    }


def _branch_from_flow_step(flow_step: dict[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(flow_step, dict):
        return None
    guard_expr = flow_step.get("guard_expression")
    guards = list(flow_step.get("guards") or [])
    early_exits = list(flow_step.get("early_exits") or [])
    ctrl = flow_step.get("control_label")
    if not (guards or guard_expr or early_exits or ctrl):
        return None
    first_guard = (guards or early_exits or [None])[0]
    line = (first_guard.get("line") if isinstance(first_guard, dict) else None) or flow_step.get("line")
    control_label = str(ctrl) if ctrl else (f"if ({guard_expr})" if guard_expr else "branch")
    out: dict[str, Any] = {
        "control_label": control_label,
        "edge_type": str(flow_step.get("edge_type") or "CALLS"),
        "line": int(line) if line is not None else None,
    }
    if guard_expr:
        out["guard_expression"] = str(guard_expr)
    if guards:
        out["guards"] = guards
    if early_exits:
        out["early_exits"] = early_exits
    return out


def _boundary_from_flow_entry(b: dict[str, Any]) -> dict[str, Any]:
    return {
        "reason": str(b["reason"]),
        "ref_name": b.get("target_label") or b.get("ref_name"),
        "ref_type": b.get("ref_type") or "CALLS",
        "line": int(b["line"]) if b.get("line") is not None else None,
    }


def _collect_tour_flow_signals(
    store: GraphStore,
    *,
    flow_id: int | None = None,
    entry_node_id: str | None = None,
    root: Path | None = None,
) -> tuple[dict[str, dict[str, Any]], dict[str, list[dict[str, Any]]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Lấy thông tin guard (G011) và stop boundary (G006) từ `flow_json` / `trace_from_json`."""
    try:
        if flow_id is not None:
            data = flow_json(store, flow_id, root=root, include_guards=True, include_boundaries=True)
        elif entry_node_id is not None:
            data = trace_from_json(store, entry_node_id, root=root, include_guards=True, include_boundaries=True)
        else:
            return {}, {}, [], []
    except ApiError:
        return {}, {}, [], []

    flow_steps = list(data.get("steps") or [])
    step_by_nid: dict[str, dict[str, Any]] = {}
    for fs in flow_steps:
        nid = (fs.get("node") or {}).get("id")
        if not isinstance(nid, str) or not nid:
            continue
        prev = step_by_nid.get(nid)
        has_guards = bool(fs.get("guards") or fs.get("guard_expression") or fs.get("early_exits"))
        prev_has_guards = bool(prev and (prev.get("guards") or prev.get("guard_expression") or prev.get("early_exits")))
        if prev is None or (has_guards and not prev_has_guards):
            step_by_nid[nid] = fs

    raw_bounds = list(data.get("boundaries") or [])
    non_terminal = [b for b in raw_bounds if b.get("reason") != "terminal_return"]
    bounds_by_nid: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for b in non_terminal:
        nid = b.get("node_id")
        if isinstance(nid, str) and nid:
            bounds_by_nid[nid].append(b)

    return step_by_nid, bounds_by_nid, flow_steps, non_terminal


def _step_branch_condition(
    store: GraphStore,
    node_pk: int,
    *,
    flow_step: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Đọc nhãn điều kiện (G011) từ flow/call_sites hoặc cột `nhan_dieu_khien` trên cạnh."""
    from_flow = _branch_from_flow_step(flow_step)
    if from_flow is not None:
        return from_flow
    row = store.conn.execute(
        "SELECT nhan_dieu_khien, loai_canh, dong_bang_chung FROM canh"
        " WHERE (ma_nut_dich = ? OR ma_nut_nguon = ?) AND nhan_dieu_khien IS NOT NULL"
        " ORDER BY ma_nut_dich = ? DESC, dong_bang_chung ASC LIMIT 1",
        (node_pk, node_pk, node_pk),
    ).fetchone()
    if row is None:
        return None
    return {
        "control_label": str(row[0]),
        "edge_type": str(row[1]),
        "line": int(row[2]) if row[2] is not None else None,
    }


def _step_stop_boundary(
    store: GraphStore,
    node_pk: int,
    *,
    flow_boundaries: list[dict[str, Any]] | None = None,
) -> dict[str, Any] | None:
    """Đọc điểm dừng biên (G006) từ tham chiếu chưa phân giải, biên luồng hoặc cạnh ngoài/động."""
    row = store.conn.execute(
        "SELECT ten_tham_chieu, loai_tham_chieu, dong FROM tham_chieu_chua_phan_giai"
        " WHERE ma_nut_nguon = ? AND trang_thai = 'that_bai' ORDER BY dong ASC, ma_tc ASC LIMIT 1",
        (node_pk,),
    ).fetchone()
    if row is not None:
        return {
            "reason": "unresolved_reference",
            "ref_name": str(row[0]),
            "ref_type": str(row[1]),
            "line": int(row[2]),
        }
    non_terminal = [b for b in (flow_boundaries or []) if b.get("reason") != "terminal_return"]
    if non_terminal:
        return _boundary_from_flow_entry(non_terminal[0])
    ext_row = store.conn.execute(
        "SELECT c.loai_canh, c.loai_con, c.dong_bang_chung, nd.nhan, nd.id_nut, td.duong_dan_tuong_doi"
        " FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.ma_nut_nguon = ?"
        " AND (c.loai_con IN ('graphify.indirect_call', 'indirect_call', 'dispatches_to')"
        "      OR td.duong_dan_tuong_doi = ? OR nd.id_nut LIKE '__ext__::%')"
        " ORDER BY c.dong_bang_chung ASC, c.ma_canh ASC LIMIT 1",
        (node_pk, EXTERNAL_FILE),
    ).fetchone()
    if ext_row is not None:
        is_ext = ext_row[5] == EXTERNAL_FILE or str(ext_row[4]).startswith("__ext__::")
        return {
            "reason": "external_library" if is_ext else "dynamic_call",
            "ref_name": str(ext_row[3]),
            "ref_type": str(ext_row[0]),
            "line": int(ext_row[2]) if ext_row[2] is not None else None,
        }
    return None


def compute_graph_revision(store: GraphStore) -> str:
    """Tính mã phiên bản tất định cho trạng thái hiện tại của `graph.db` (thay đổi mỗi lần rebuild)."""
    run = store.last_completed_run()
    run_id = int(run[0]) if run else 0
    commit_sha = str(run[1] or "") if run else ""
    files = store.conn.execute(
        "SELECT duong_dan_tuong_doi, ma_bam FROM tep ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    h = hashlib.sha256()
    h.update(f"{run_id}:{commit_sha}\n".encode())
    for rel, sha in files:
        h.update(f"{rel}:{sha}\n".encode())
    return f"rev:{run_id}:{h.hexdigest()[:16]}"


def _read_span_digest(
    root: Path | None,
    rel_file: str | None,
    line_start: int | None,
    line_end: int | None,
    *,
    kind: str,
    name: str,
    signature: str | None,
) -> str:
    if root is not None and rel_file and rel_file != EXTERNAL_FILE and line_start and line_start >= 1:
        try:
            _, raw_bytes = read_contained_bytes(Path(root), rel_file, max_bytes=1_048_576)
            lines = raw_bytes.decode("utf-8", errors="replace").splitlines()
            start_i = max(0, int(line_start) - 1)
            end_i = min(len(lines), int(line_end or line_start))
            if start_i < len(lines) and end_i > start_i:
                normalized = "\n".join(ln.strip() for ln in lines[start_i:end_i] if ln.strip())
                if normalized:
                    return hashlib.sha256(f"{kind}:{name}\n{normalized}".encode()).hexdigest()[:24]
        except (OSError, UnsafeProjectPathError, FileTooLargeError):
            pass
    fallback = f"{kind}:{name}:{(signature or '').strip()}"
    return hashlib.sha256(fallback.encode("utf-8")).hexdigest()[:24]


def _classify_node_scope(
    store: GraphStore,
    node_pk: int,
    kind: str,
    qualified_name: str,
    rel_file: str | None,
    *,
    files_with_parse_errors: set[str],
) -> tuple[str, str | None]:
    """Phân loại phạm vi (`module` | `class_member` | `local` | `unknown`) và nút bao chứa."""
    if not rel_file or rel_file == EXTERNAL_FILE or rel_file in files_with_parse_errors:
        return "unknown", None
    if kind == NodeKind.VARIABLE.value:
        parent_row = store.conn.execute(
            "SELECT p.id_nut, p.loai_nut FROM canh c JOIN nut p ON p.ma_nut = c.ma_nut_nguon"
            " WHERE c.ma_nut_dich = ? AND c.loai_canh IN ('DEFINES', 'CONTAINS')"
            " ORDER BY c.ma_canh ASC LIMIT 1",
            (node_pk,),
        ).fetchone()
        return "local", (str(parent_row[0]) if parent_row else None)

    parent_row = store.conn.execute(
        "SELECT p.id_nut, p.loai_nut FROM canh c JOIN nut p ON p.ma_nut = c.ma_nut_nguon"
        " WHERE c.ma_nut_dich = ? AND c.loai_canh IN ('DEFINES', 'CONTAINS')"
        " ORDER BY p.loai_nut IN ('function', 'method') DESC, c.ma_canh ASC LIMIT 1",
        (node_pk,),
    ).fetchone()
    if parent_row is not None:
        parent_id, parent_kind = str(parent_row[0]), str(parent_row[1])
        if parent_kind in (NodeKind.FUNCTION.value, NodeKind.METHOD.value, NodeKind.TEST.value):
            return "local", parent_id
        if parent_kind in (NodeKind.CLASS.value, NodeKind.MIXIN.value, NodeKind.EXTENSION.value, NodeKind.WIDGET.value, NodeKind.SCREEN.value):
            return "class_member", parent_id
        return "module", parent_id

    tail = (qualified_name or "").split("::", 1)[-1]
    if "<locals>" in tail:
        return "local", None
    return "module", None


def _files_with_parse_errors(store: GraphStore) -> set[str]:
    rows = store.conn.execute(
        "SELECT DISTINCT t.duong_dan_tuong_doi FROM loi_phan_tich l JOIN tep t ON t.ma_tep = l.ma_tep"
        " WHERE l.loai IN ('parse_partial', 'parse_unusable', 'read', 'extract')"
    ).fetchall()
    return {str(r[0]) for r in rows if r[0]}


def build_trail_anchor(
    store: GraphStore,
    node_id: str,
    *,
    root: Path | None = None,
    _revision: str | None = None,
    _err_files: set[str] | None = None,
) -> dict[str, Any] | None:
    """Tạo neo ổn định `(file, kind, name, content_digest, scope)` độc lập với PK số của DB."""
    node = store.get_node(node_id)
    if node is None:
        return None
    pk = store.pk_of(node_id)
    err_files = _err_files if _err_files is not None else _files_with_parse_errors(store)
    scope, enclosing = _classify_node_scope(
        store, pk, node.kind.value, node.qualified_name, node.file, files_with_parse_errors=err_files
    )
    digest = _read_span_digest(
        root,
        node.file,
        node.line_start,
        node.line_end,
        kind=node.kind.value,
        name=node.label,
        signature=node.signature,
    )
    return {
        "node_id": node.id,
        "file": None if node.file == EXTERNAL_FILE else node.file,
        "kind": node.kind.value,
        "name": node.label,
        "content_digest": digest,
        "scope": scope,
        "enclosing": enclosing,
        "line_start": node.line_start,
        "line_end": node.line_end,
        "revision": _revision if _revision is not None else compute_graph_revision(store),
    }


def _step_anchor(step: dict[str, Any]) -> dict[str, Any]:
    raw_anchor = step.get("anchor")
    anchor = dict(raw_anchor) if isinstance(raw_anchor, dict) else {}
    for key in ("node_id", "file", "kind", "name", "content_digest", "scope", "enclosing", "line_start", "line_end", "revision"):
        if key not in anchor and key in step:
            anchor[key] = step[key]
    return anchor


def _rebind_single_step(
    store: GraphStore,
    raw_step: dict[str, Any],
    *,
    current_rev: str,
    err_files: set[str],
    root: Path | None,
    keep_file: Callable[[str], bool] | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    step = dict(raw_step)
    anchor = _step_anchor(step)
    node_id = anchor.get("node_id")
    file_rel = anchor.get("file")
    kind = str(anchor.get("kind") or "")
    name = str(anchor.get("name") or "")
    digest = str(anchor.get("content_digest") or "")
    anchor_scope = str(anchor.get("scope") or "module")
    anchor_enclosing = anchor.get("enclosing")
    anchor_rev = anchor.get("revision")

    if file_rel and not _allowed_tour_file(str(file_rel), keep_file):
        step.update({"node_id": None, "rebind_status": "missing", "candidates": [], "rebind_reason": "source_policy"})
        return step, anchor

    if anchor_rev and anchor_rev == current_rev and isinstance(node_id, str) and node_id:
        existing = store.get_node(node_id)
        if (
            existing is not None
            and _allowed_tour_file(existing.file, keep_file)
            and existing.file not in err_files
            and anchor_scope != "unknown"
        ):
            new_anchor = {
                **anchor,
                "node_id": existing.id,
                "file": existing.file,
                "line_start": existing.line_start,
                "line_end": existing.line_end,
                "revision": current_rev,
            }
            step.update({
                "node_id": existing.id,
                "file": existing.file,
                "line_start": existing.line_start,
                "line_end": existing.line_end,
                "rebind_status": "bound",
                "candidates": [],
                "rebind_reason": None,
                "anchor": new_anchor,
            })
            return step, new_anchor

    if anchor_scope == "unknown" or (file_rel and str(file_rel) in err_files):
        step.update({
            "node_id": None,
            "rebind_status": "missing",
            "candidates": [],
            "rebind_reason": "unknown_syntax_coverage",
        })
        return step, anchor

    sql = (
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, n.dong_bat_dau, n.dong_ket_thuc,"
        " n.chu_ky, t.duong_dan_tuong_doi AS file"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE (n.nhan = ? OR n.nhan = ?)"
    )
    params: list[Any] = [name, f"{name}()"]
    if kind:
        sql += " AND n.loai_nut = ?"
        params.append(kind)
    sql += " ORDER BY t.duong_dan_tuong_doi ASC, n.dong_bat_dau ASC, n.id_nut ASC"
    rows = store.conn.execute(sql, params).fetchall()

    all_candidates: list[dict[str, Any]] = []
    for r in rows:
        c_file = str(r["file"])
        if not _allowed_tour_file(c_file, keep_file):
            continue
        c_pk = int(r["ma_nut"])
        c_kind = str(r["loai_nut"])
        c_name = str(r["nhan"])
        c_scope, c_enclosing = _classify_node_scope(
            store, c_pk, c_kind, str(r["ten_day_du"]), c_file, files_with_parse_errors=err_files
        )
        if c_scope == "unknown":
            continue
        if anchor_scope == "local":
            if c_scope != "local" or (file_rel and c_file != file_rel):
                continue
            if anchor_enclosing and c_enclosing and c_enclosing != anchor_enclosing:
                continue
            if not anchor_enclosing:
                continue
        elif c_scope == "local":
            continue

        c_digest = _read_span_digest(
            root,
            c_file,
            r["dong_bat_dau"],
            r["dong_ket_thuc"],
            kind=c_kind,
            name=c_name,
            signature=r["chu_ky"],
        )
        all_candidates.append({
            "node_id": str(r["id_nut"]),
            "label": c_name,
            "file": c_file,
            "kind": c_kind,
            "line_start": r["dong_bat_dau"],
            "line_end": r["dong_ket_thuc"],
            "scope": c_scope,
            "enclosing": c_enclosing,
            "content_digest": c_digest,
        })

    same_file_matches = [
        c for c in all_candidates
        if (not file_rel or c["file"] == file_rel)
        and (not digest or c["content_digest"] == digest)
    ]

    if same_file_matches:
        matched = same_file_matches
    elif anchor_scope != "local":
        digest_matches = [c for c in all_candidates if digest and c["content_digest"] == digest]
        if digest_matches:
            matched = digest_matches
        elif len(all_candidates) >= 2 and not any(file_rel and c["file"] == file_rel for c in all_candidates):
            matched = all_candidates
        else:
            matched = []
    else:
        matched = []

    if len(matched) == 1:
        winner = matched[0]
        new_anchor = {
            **anchor,
            "node_id": winner["node_id"],
            "file": winner["file"],
            "kind": winner["kind"],
            "name": winner["label"],
            "content_digest": winner["content_digest"],
            "scope": winner["scope"],
            "enclosing": winner["enclosing"],
            "line_start": winner["line_start"],
            "line_end": winner["line_end"],
            "revision": current_rev,
        }
        step.update({
            "node_id": winner["node_id"],
            "file": winner["file"],
            "line_start": winner["line_start"],
            "line_end": winner["line_end"],
            "rebind_status": "rebound",
            "candidates": [],
            "rebind_reason": None,
            "anchor": new_anchor,
        })
        return step, new_anchor
    if len(matched) >= 2:
        step.update({
            "node_id": None,
            "rebind_status": "ambiguous",
            "candidates": matched,
            "rebind_reason": "multiple_candidates",
        })
        return step, anchor

    fail_reason = "fail_closed_local_scope" if anchor_scope == "local" else "not_found"
    step.update({
        "node_id": None,
        "rebind_status": "missing",
        "candidates": [],
        "rebind_reason": fail_reason,
    })
    return step, anchor


def rebind_trail(
    store: GraphStore,
    trail: dict[str, Any],
    *,
    root: Path | None = None,
    keep_file: Callable[[str], bool] | None = None,
    app_prefs: AppPrefsStore | None = None,
    project_id: str | None = None,
    save: bool = False,
) -> dict[str, Any]:
    """Gắn lại các bước của lộ trình đã lưu sau khi `graph.db` được rebuild.

    - Ưu tiên `node_id` khớp ở cùng `revision`.
    - Khi revision đổi: so `(file, kind, name, content_digest)`; hỗ trợ đổi tên tệp khi `content_digest` duy nhất.
    - Chỉ gắn lại khi duy nhất (`unique`); >= 2 ứng viên giữ trạng thái `ambiguous` để người dùng chọn.
    - Fail-closed cho phạm vi `local` và `unknown` (không đoán nối sang ký hiệu cục bộ trùng tên khi thiếu độ phủ).
    - Không bao giờ ghi đè `title` / `notes` do người dùng vừa chỉnh sửa (`is_user_edit=False`).
    """
    current_rev = compute_graph_revision(store)
    err_files = _files_with_parse_errors(store)

    rebound_steps: list[dict[str, Any]] = []
    rebound_anchors: list[dict[str, Any]] = []

    for raw_step in trail.get("steps") or []:
        step, anchor = _rebind_single_step(
            store,
            raw_step,
            current_rev=current_rev,
            err_files=err_files,
            root=root,
            keep_file=keep_file,
        )
        rebound_steps.append(step)
        rebound_anchors.append(anchor)

    ambiguous_count = sum(1 for s in rebound_steps if s.get("rebind_status") == "ambiguous")
    missing_count = sum(1 for s in rebound_steps if s.get("rebind_status") == "missing")
    result_trail = {
        **trail,
        "steps": rebound_steps,
        "anchors": rebound_anchors,
        "needs_resolution": (ambiguous_count + missing_count) > 0,
        "ambiguous_count": ambiguous_count,
        "missing_count": missing_count,
        "graph_revision": current_rev,
    }
    if save and app_prefs is not None and project_id:
        saved = app_prefs.save_trail(
            project_id,
            result_trail,
            base_user_edited_at=trail.get("user_edited_at"),
            is_user_edit=False,
        )
        result_trail = {
            **saved,
            "needs_resolution": (ambiguous_count + missing_count) > 0,
            "ambiguous_count": ambiguous_count,
            "missing_count": missing_count,
            "graph_revision": current_rev,
        }
    return result_trail


def resolve_trail_ambiguous_step(
    store: GraphStore,
    trail: dict[str, Any],
    step_index: int,
    chosen_node_id: str,
    *,
    root: Path | None = None,
    keep_file: Callable[[str], bool] | None = None,
    app_prefs: AppPrefsStore | None = None,
    project_id: str | None = None,
) -> dict[str, Any]:
    """Người dùng chọn đích cho bước `ambiguous`, cập nhật neo và lưu `lo_trinh_hoc`."""
    steps = [dict(s) for s in (trail.get("steps") or [])]
    if not 0 <= step_index < len(steps):
        raise ValueError(f"step_index không hợp lệ: {step_index}")
    node = store.get_node(chosen_node_id)
    if node is None or not _allowed_tour_file(node.file, keep_file):
        raise ValueError(f"Nút được chọn không tồn tại hoặc bị chặn bởi SourcePolicy: {chosen_node_id}")
    new_anchor = build_trail_anchor(store, chosen_node_id, root=root)
    assert new_anchor is not None
    steps[step_index].update({
        "node_id": node.id,
        "file": node.file,
        "line_start": node.line_start,
        "line_end": node.line_end,
        "rebind_status": "bound",
        "candidates": [],
        "rebind_reason": None,
        "anchor": new_anchor,
    })
    anchors = [_step_anchor(s) for s in steps]
    updated = {
        **trail,
        "steps": steps,
        "anchors": anchors,
        "current_step": step_index,
    }
    if app_prefs is not None and project_id:
        return app_prefs.save_trail(project_id, updated, is_user_edit=True)
    return updated


def _enrich_tour_step_signals(
    store: GraphStore,
    step: dict[str, Any],
    *,
    root: Path | None,
    flow_cache: dict[int, tuple[dict[str, dict[str, Any]], dict[str, list[dict[str, Any]]], list[dict[str, Any]], list[dict[str, Any]]]],
) -> dict[str, Any]:
    node = step.get("node")
    nid = str(node["id"]) if isinstance(node, dict) and node.get("id") else None
    pk: int | None = None
    if nid is not None:
        try:
            pk = store.pk_of(nid)
        except KeyError:
            pk = None

    flow_id = step.get("flow_id")
    branch_cond: dict[str, Any] | None = None
    stop_bound: dict[str, Any] | None = None

    if isinstance(flow_id, int):
        if flow_id not in flow_cache:
            flow_cache[flow_id] = _collect_tour_flow_signals(store, flow_id=flow_id, root=root)
        step_by_nid, bounds_by_nid, flow_steps, non_terminal = flow_cache[flow_id]
        if pk is not None:
            branch_cond = _step_branch_condition(store, pk, flow_step=step_by_nid.get(nid or ""))
            stop_bound = _step_stop_boundary(store, pk, flow_boundaries=bounds_by_nid.get(nid or ""))
        if branch_cond is None:
            for fs in flow_steps:
                cand = _branch_from_flow_step(fs)
                if cand is not None and (cand.get("guards") or cand.get("guard_expression")):
                    branch_cond = cand
                    break
            if branch_cond is None:
                for fs in flow_steps:
                    cand = _branch_from_flow_step(fs)
                    if cand is not None:
                        branch_cond = cand
                        break
        if stop_bound is None and non_terminal:
            stop_bound = _boundary_from_flow_entry(non_terminal[0])
    elif pk is not None:
        branch_cond = _step_branch_condition(store, pk)
        stop_bound = _step_stop_boundary(store, pk)

    enriched = dict(step)
    if branch_cond is not None:
        enriched["branch_condition"] = branch_cond
    if stop_bound is not None:
        enriched["stop_boundary"] = stop_bound
    return enriched


def build_tour(
    store: GraphStore,
    lang: str = "vi",
    *,
    feature_id: str | None = None,
    flow_id: int | None = None,
    goal: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
    root: Path | None = None,
) -> dict:
    """`lang="vi"` (mặc định, hành vi cũ) hoặc `"en"` cho toàn bộ title/body của tour."""
    if lang not in ("vi", "en"):
        raise ValueError(f"lang phải là 'vi' hoặc 'en', nhận {lang!r}")
    if feature_id is not None or flow_id is not None or goal is not None:
        return build_feature_tour(
            store,
            flow_id=flow_id,
            feature_id=feature_id,
            goal=goal,
            keep_file=keep_file,
            lang=lang,
            root=root,
        )
    en = lang == "en"
    steps = [
        *_entry_and_flows(store, en, keep_file=keep_file),
        *_communities(store, en, keep_file=keep_file),
        *_hubs(store, en, keep_file=keep_file),
        *_tests(store, en, keep_file=keep_file),
    ]
    if keep_file is not None:
        steps = [
            s for s in steps
            if not (isinstance(s.get("node"), dict) and s["node"].get("file") and not keep_file(str(s["node"]["file"])))
        ]
    steps = steps[:MAX_STEPS]
    flow_cache: dict[int, tuple[dict[str, dict[str, Any]], dict[str, list[dict[str, Any]]], list[dict[str, Any]], list[dict[str, Any]]]] = {}
    return {
        "steps": [
            {"order": i, **_enrich_tour_step_signals(store, s, root=root, flow_cache=flow_cache)}
            for i, s in enumerate(steps, start=1)
        ]
    }
