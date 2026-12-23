"""Chuyến tham quan tất định (F7) & bước tour theo chức năng/mục tiêu (H01): sinh tại lúc gọi, không lưu, không AI."""
from __future__ import annotations

import posixpath
import re
from collections import deque
from collections.abc import Callable
from typing import Any

from nexgraph_engine.analysis.query.contracts import node_json
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import NodeKind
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


def _entry_and_flows(store: GraphStore, en: bool) -> list[dict]:
    rows = _flow_rows(store)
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


def _communities(store: GraphStore, en: bool) -> list[dict]:
    conn = store.conn
    out = []
    for k, ten, n_files in conn.execute(
            "SELECT k.ma_khoi, k.ten, count(*) AS c FROM khoi_kien_truc k JOIN nut n ON n.ma_khoi = k.ma_khoi"
            " WHERE n.loai_nut = 'file' GROUP BY k.ma_khoi HAVING c >= ? ORDER BY c DESC, k.ma_khoi LIMIT ?",
            (MIN_COMMUNITY_FILES, MAX_COMMUNITIES)).fetchall():
        center = conn.execute(
            "SELECT n.id_nut, n.nhan, (SELECT count(*) FROM canh c WHERE c.ma_nut_nguon = n.ma_nut OR c.ma_nut_dich = n.ma_nut) AS deg"
            " FROM nut n WHERE n.ma_khoi = ? AND n.loai_nut = 'file' ORDER BY deg DESC, n.id_nut LIMIT 1", (k,)).fetchone()
        label = _community_label(ten, en)
        if en:
            out.append(_step("community", f"Community: {label}",
                             f"{n_files} file{_s(n_files)} {'is' if n_files == 1 else 'are'} "
                             f"tightly coupled around {center['nhan']}.",
                             _node(store, center["id_nut"]), block_id=f"com:{k}"))
        else:
            out.append(_step("community", label, f"{n_files} tệp gắn chặt với nhau quanh {center['nhan']}.",
                             _node(store, center["id_nut"]), block_id=f"com:{k}"))
    return out


def _hubs(store: GraphStore, en: bool) -> list[dict]:
    rows = store.conn.execute(
        "SELECT n.id_nut, n.nhan, n.ten_day_du, count(DISTINCT c.ma_nut_nguon) AS callers FROM canh c"
        " JOIN nut n ON n.ma_nut = c.ma_nut_dich JOIN nut s ON s.ma_nut = c.ma_nut_nguon"
        " WHERE c.loai_canh = 'CALLS' AND n.loai_nut IN ('function', 'method', 'class') AND n.la_kiem_thu = 0"
        " AND s.ma_nut <> n.ma_nut GROUP BY n.ma_nut ORDER BY callers DESC, n.id_nut LIMIT ?", (MAX_HUBS,)).fetchall()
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


def _tests(store: GraphStore, en: bool) -> list[dict]:
    conn = store.conn
    totals = conn.execute(
        "SELECT count(DISTINCT c.ma_nut_dich), count(DISTINCT c.ma_nut_nguon) FROM canh c WHERE c.loai_canh = 'TESTED_BY'").fetchone()
    if not totals[0]:
        return []
    top = conn.execute(
        "SELECT n.id_nut FROM canh c JOIN nut n ON n.ma_nut = c.ma_nut_dich WHERE c.loai_canh = 'TESTED_BY'"
        " GROUP BY n.ma_nut ORDER BY count(*) DESC, n.id_nut LIMIT 1").fetchone()
    if en:
        files = f"{totals[0]} test file{_s(totals[0])}"
        symbols = (f"{totals[1]} function or class has tests pointing to it." if totals[1] == 1
                   else f"{totals[1]} functions and classes have tests pointing to them.")
        return [_step("tests", "Tests", f"{files}, {symbols}", _node(store, top[0]))]
    return [_step("tests", "Kiểm thử", f"{totals[0]} tệp kiểm thử, {totals[1]} hàm và lớp đã có test trỏ tới.",
                  _node(store, top[0]))]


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
        steps.append({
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
        })
        if len(steps) >= MAX_STEPS:
            break

    return {
        "steps": steps,
        "feature_id": resolved_fid,
        "flow_id": resolved_flow_id,
        "goal": goal,
    }


def build_tour(
    store: GraphStore,
    lang: str = "vi",
    *,
    feature_id: str | None = None,
    flow_id: int | None = None,
    goal: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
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
        )
    en = lang == "en"
    steps = [*_entry_and_flows(store, en), *_communities(store, en), *_hubs(store, en), *_tests(store, en)]
    if keep_file is not None:
        steps = [
            s for s in steps
            if not (isinstance(s.get("node"), dict) and s["node"].get("file") and not keep_file(str(s["node"]["file"])))
        ]
    steps = steps[:MAX_STEPS]
    return {"steps": [{"order": i, **s} for i, s in enumerate(steps, start=1)]}
