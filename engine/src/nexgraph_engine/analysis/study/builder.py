"""Xây dựng lộ trình học dự án 5 chặng từ Tour + Đồ thị + DB, quiz tất định và bảng thuật ngữ."""
from __future__ import annotations

import hashlib
import posixpath
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.tour.build import build_tour
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore

_MAX_STAGE_ITEMS = 8
_MAX_QUIZ_PER_STAGE = 3
_MAX_GLOSSARY = 80
_MAX_EVIDENCE = 12

_STAGE_META: dict[str, dict[str, dict[str, str]]] = {
    "vi": {
        "tong_quan": {
            "title": "Tổng quan dự án",
            "description": "Nắm cấu trúc thư mục, cụm chức năng chính và các tệp trung tâm của hệ thống.",
        },
        "diem_vao": {
            "title": "Điểm vào hệ thống",
            "description": "Xác định nơi chương trình khởi động, route API và màn hình đầu vào.",
        },
        "luong_chinh": {
            "title": "Luồng xử lý chính",
            "description": "Theo dõi chuỗi gọi hàm từ điểm vào qua các lớp xử lý nghiệp vụ.",
        },
        "du_lieu": {
            "title": "Dữ liệu & Lược đồ",
            "description": "Hiểu các bảng cơ sở dữ liệu, khóa ngoại và điểm truy cập dữ liệu.",
        },
        "nang_cao": {
            "title": "Kiến trúc nâng cao",
            "description": "Xem các điểm nóng nhiều nơi gọi, phân vùng cộng đồng và độ phủ kiểm thử.",
        },
    },
    "en": {
        "tong_quan": {
            "title": "Project Overview",
            "description": "Understand top-level structure, communities, and central files.",
        },
        "diem_vao": {
            "title": "System Entry Points",
            "description": "Locate startup functions, HTTP routes, and primary screen entry points.",
        },
        "luong_chinh": {
            "title": "Main Execution Flows",
            "description": "Follow call chains from entry points through business logic layers.",
        },
        "du_lieu": {
            "title": "Data & Schema",
            "description": "Inspect database tables, foreign keys, and data access points.",
        },
        "nang_cao": {
            "title": "Advanced Architecture",
            "description": "Review high-degree hubs, module boundaries, and test coverage.",
        },
    },
}

_FALLBACK_FILES = (
    "src/bootstrap.py",
    "src/legacy_helper.py",
    "config/settings.py",
    "lib/middleware.ts",
    "app/workers.py",
)
_FALLBACK_SYMBOLS = (
    "bootstrap_context",
    "parse_legacy_config",
    "serialize_metrics",
    "validate_checksum",
    "resolve_fallback_route",
)
_FALLBACK_TABLES = (
    "audit_logs",
    "session_tokens",
    "job_queue",
    "feature_flags",
    "system_events",
)


@dataclass(frozen=True)
class _AllowedNode:
    pk: int
    id: str
    kind: str
    label: str
    qualified_name: str
    file: str
    line: int
    doc: str | None
    is_test: bool


def _is_allowed_file(
    rel: str | None,
    keep_file: Callable[[str], bool] | None,
) -> bool:
    if not rel or rel == EXTERNAL_FILE:
        return False
    return keep_file is None or keep_file(rel)


def _load_allowed_data(
    store: GraphStore,
    keep_file: Callable[[str], bool] | None,
) -> tuple[list[str], list[_AllowedNode], list[dict[str, Any]], list[dict[str, Any]]]:
    conn = store.conn
    files: list[str] = []
    allowed_file_ids: dict[int, str] = {}
    for row in conn.execute(
        "SELECT ma_tep, duong_dan_tuong_doi FROM tep ORDER BY duong_dan_tuong_doi"
    ):
        file_rel = str(row["duong_dan_tuong_doi"])
        if _is_allowed_file(file_rel, keep_file):
            files.append(file_rel)
            allowed_file_ids[int(row["ma_tep"])] = file_rel

    nodes: list[_AllowedNode] = []
    for row in conn.execute(
        "SELECT n.ma_nut, n.id_nut, n.loai_nut, n.nhan, n.ten_day_du,"
        " n.dong_bat_dau, n.tai_lieu, n.la_kiem_thu, n.ma_tep"
        " FROM nut n ORDER BY n.ma_tep, n.dong_bat_dau, n.id_nut"
    ):
        ma_tep = row["ma_tep"]
        if ma_tep is None:
            continue
        rel = allowed_file_ids.get(int(ma_tep))
        if rel is None:
            continue
        nodes.append(
            _AllowedNode(
                pk=int(row["ma_nut"]),
                id=str(row["id_nut"]),
                kind=str(row["loai_nut"]),
                label=str(row["nhan"]),
                qualified_name=str(row["ten_day_du"]),
                file=rel,
                line=max(1, int(row["dong_bat_dau"] or 1)),
                doc=str(row["tai_lieu"]).strip() if row["tai_lieu"] else None,
                is_test=bool(row["la_kiem_thu"]),
            )
        )

    disallowed_flow_ids: set[int] = set()
    if keep_file is not None:
        for srow in conn.execute(
            "SELECT b.ma_luong, tn.duong_dan_tuong_doi AS step_file, tg.duong_dan_tuong_doi AS caller_file"
            " FROM buoc_luong b"
            " JOIN nut bn ON bn.ma_nut = b.ma_nut"
            " LEFT JOIN tep tn ON tn.ma_tep = bn.ma_tep"
            " LEFT JOIN nut bg ON bg.ma_nut = b.ma_nut_goi"
            " LEFT JOIN tep tg ON tg.ma_tep = bg.ma_tep"
        ):
            fid = int(srow["ma_luong"])
            if fid in disallowed_flow_ids:
                continue
            step_file = str(srow["step_file"]) if srow["step_file"] is not None else None
            if not _is_allowed_file(step_file, keep_file):
                disallowed_flow_ids.add(fid)
                continue
            if srow["caller_file"] is not None and not _is_allowed_file(str(srow["caller_file"]), keep_file):
                disallowed_flow_ids.add(fid)

    flows: list[dict[str, Any]] = []
    for row in conn.execute(
        "SELECT l.ma_luong, l.ten, l.loai_vao, l.mo_ta_vao, l.so_buoc, l.so_tep,"
        " n.id_nut, n.nhan, n.dong_bat_dau, t.duong_dan_tuong_doi AS file,"
        " (SELECT bn.nhan FROM buoc_luong b JOIN nut bn ON bn.ma_nut = b.ma_nut"
        "  WHERE b.ma_luong = l.ma_luong ORDER BY b.thu_tu DESC LIMIT 1) AS end_label"
        " FROM luong l JOIN nut n ON n.ma_nut = l.ma_nut_vao JOIN tep t ON t.ma_tep = n.ma_tep"
        " ORDER BY l.diem DESC, l.ten, l.ma_luong"
    ):
        flow_id = int(row["ma_luong"])
        if flow_id in disallowed_flow_ids:
            continue
        rel = str(row["file"])
        if not _is_allowed_file(rel, keep_file):
            continue
        flows.append(
            {
                "id": flow_id,
                "name": str(row["ten"]),
                "entry_kind": str(row["loai_vao"]),
                "entry_detail": str(row["mo_ta_vao"] or ""),
                "steps": int(row["so_buoc"]),
                "files": int(row["so_tep"]),
                "node_id": str(row["id_nut"]),
                "label": str(row["nhan"]),
                "file": rel,
                "line": max(1, int(row["dong_bat_dau"] or 1)),
                "end_label": str(row["end_label"] or row["nhan"]),
            }
        )

    tables: list[dict[str, Any]] = []
    for row in conn.execute(
        "SELECT b.ma_bang, b.ten_day_du, b.ten_bang, b.loai, b.dong_bat_dau, b.mo_ta,"
        " t.duong_dan_tuong_doi AS file,"
        " nt.id_nut AS nut_id, tt.duong_dan_tuong_doi AS nut_file,"
        " (SELECT count(*) FROM db_cot c WHERE c.ma_bang = b.ma_bang) AS col_count"
        " FROM db_bang b LEFT JOIN tep t ON t.ma_tep = b.ma_tep"
        " LEFT JOIN nut nt ON nt.ma_nut = b.ma_nut"
        " LEFT JOIN tep tt ON tt.ma_tep = nt.ma_tep"
        " ORDER BY b.ten_day_du"
    ):
        tbl_rel = str(row["file"]) if row["file"] is not None else None
        if tbl_rel is not None and not _is_allowed_file(tbl_rel, keep_file):
            continue
        nut_id: str | None = str(row["nut_id"]) if row["nut_id"] is not None else None
        if nut_id is not None and row["nut_file"] is not None and not _is_allowed_file(str(row["nut_file"]), keep_file):
            nut_id = None
        tables.append(
            {
                "id": int(row["ma_bang"]),
                "node_id": nut_id,
                "full_name": str(row["ten_day_du"]),
                "name": str(row["ten_bang"]),
                "kind": str(row["loai"]),
                "file": tbl_rel or (files[0] if files else "schema.sql"),
                "line": max(1, int(row["dong_bat_dau"] or 1)),
                "description": str(row["mo_ta"]).strip() if row["mo_ta"] else None,
                "col_count": int(row["col_count"]),
            }
        )

    return files, nodes, flows, tables


def _make_quiz_item(
    qid: str,
    question: str,
    correct: str,
    distractors: list[str],
    fallback_pool: tuple[str, ...],
    explanation: str,
    file: str,
    line: int,
) -> dict[str, Any]:
    choices: list[str] = []
    seen = {correct}
    for cand in [*distractors, *fallback_pool]:
        text = str(cand).strip()
        if text and text not in seen:
            seen.add(text)
            choices.append(text)
            if len(choices) == 3:
                break
    idx_pad = 1
    while len(choices) < 3:
        cand = f"option_{idx_pad}"
        idx_pad += 1
        if cand not in seen:
            seen.add(cand)
            choices.append(cand)

    slot = hashlib.sha256(f"{qid}:{correct}".encode()).digest()[0] % 4
    options = list(choices)
    options.insert(slot, correct)
    return {
        "id": qid,
        "question": question,
        "options": options,
        "correct_index": slot,
        "explanation": explanation,
        "evidence": {"file": file, "line": max(1, int(line))},
    }


def _tour_steps_allowed(
    store: GraphStore,
    locale: str,
    keep_file: Callable[[str], bool] | None,
    allowed_flow_ids: set[int],
) -> list[dict[str, Any]]:
    raw_steps = build_tour(store, lang=locale).get("steps") or []
    allowed: list[dict[str, Any]] = []
    for step in raw_steps:
        raw_flow_id = step.get("flow_id")
        if raw_flow_id is not None and int(raw_flow_id) not in allowed_flow_ids:
            continue
        node = step.get("node")
        if isinstance(node, dict):
            rel = node.get("file")
            if rel and not _is_allowed_file(str(rel), keep_file):
                continue
        allowed.append(step)
    return allowed


def _item_from_tour_step(step: dict[str, Any]) -> dict[str, Any] | None:
    node = step.get("node")
    if not isinstance(node, dict) or not node.get("file"):
        return None
    return {
        "node_id": str(node.get("id") or ""),
        "label": str(node.get("label") or step.get("title") or ""),
        "kind": str(step.get("kind") or node.get("kind") or "step"),
        "summary": str(step.get("body") or step.get("title") or ""),
        "file": str(node["file"]),
        "line": max(1, int(node.get("line_start") or 1)),
    }


def _build_tong_quan(
    files: list[str],
    nodes: list[_AllowedNode],
    tour_steps: list[dict[str, Any]],
    locale: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    en = locale == "en"
    items: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for step in tour_steps:
        if step.get("kind") == "community":
            it = _item_from_tour_step(step)
            if it and it["node_id"] not in seen_ids:
                seen_ids.add(it["node_id"])
                items.append(it)
    for n in nodes:
        if len(items) >= _MAX_STAGE_ITEMS:
            break
        if n.kind == NodeKind.FILE.value and not n.is_test and n.id not in seen_ids:
            seen_ids.add(n.id)
            items.append(
                {
                    "node_id": n.id,
                    "label": posixpath.basename(n.file),
                    "kind": "file",
                    "summary": n.file,
                    "file": n.file,
                    "line": 1,
                }
            )

    quiz: list[dict[str, Any]] = []
    non_test_files = [f for f in files if not any(n.file == f and n.is_test for n in nodes)]
    target_file = non_test_files[0] if non_test_files else (files[0] if files else None)
    if target_file:
        q_text = (
            "Which module file is part of the core structure of this repository?"
            if en
            else "Tệp mã nguồn nào thuộc cấu trúc chính của dự án này?"
        )
        expl = (
            f"`{target_file}` is indexed as a project file in the knowledge graph."
            if en
            else f"`{target_file}` là tệp được lập chỉ mục trong đồ thị mã nguồn của dự án."
        )
        quiz.append(
            _make_quiz_item(
                "tong_quan:q1",
                q_text,
                target_file,
                [f for f in files if f != target_file][:3],
                _FALLBACK_FILES,
                expl,
                target_file,
                1,
            )
        )
    return items[:_MAX_STAGE_ITEMS], quiz[:_MAX_QUIZ_PER_STAGE]


def _build_diem_vao(
    nodes: list[_AllowedNode],
    flows: list[dict[str, Any]],
    tour_steps: list[dict[str, Any]],
    files: list[str],
    locale: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    en = locale == "en"
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for step in tour_steps:
        if step.get("kind") == "entry":
            it = _item_from_tour_step(step)
            if it and it["node_id"] not in seen:
                seen.add(it["node_id"])
                items.append(it)
    for f in flows:
        if len(items) >= _MAX_STAGE_ITEMS:
            break
        if f["node_id"] not in seen:
            seen.add(f["node_id"])
            items.append(
                {
                    "node_id": f["node_id"],
                    "label": f["label"],
                    "kind": f["entry_kind"],
                    "summary": f["entry_detail"] or f["name"],
                    "file": f["file"],
                    "line": f["line"],
                }
            )
    for n in nodes:
        if len(items) >= _MAX_STAGE_ITEMS:
            break
        if n.kind in (NodeKind.ROUTE.value, NodeKind.SCREEN.value) and n.id not in seen:
            seen.add(n.id)
            items.append(
                {
                    "node_id": n.id,
                    "label": n.label,
                    "kind": n.kind,
                    "summary": n.qualified_name,
                    "file": n.file,
                    "line": n.line,
                }
            )

    quiz: list[dict[str, Any]] = []
    if items:
        first = items[0]
        other_files = [f for f in files if f != first["file"]]
        q_text = (
            f"Which file defines the entry point `{first['label']}`?"
            if en
            else f"Tệp nào chứa điểm vào `{first['label']}`?"
        )
        expl = (
            f"`{first['label']}` is located in `{first['file']}` at line {first['line']}."
            if en
            else f"`{first['label']}` nằm tại `{first['file']}` dòng {first['line']}."
        )
        quiz.append(
            _make_quiz_item(
                "diem_vao:q1",
                q_text,
                first["file"],
                other_files[:3],
                _FALLBACK_FILES,
                expl,
                first["file"],
                first["line"],
            )
        )
    return items[:_MAX_STAGE_ITEMS], quiz[:_MAX_QUIZ_PER_STAGE]


def _build_luong_chinh(
    nodes: list[_AllowedNode],
    flows: list[dict[str, Any]],
    tour_steps: list[dict[str, Any]],
    locale: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    en = locale == "en"
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for step in tour_steps:
        if step.get("kind") == "flow":
            it = _item_from_tour_step(step)
            if it and it["node_id"] not in seen:
                seen.add(it["node_id"])
                items.append(it)
    for f in flows:
        if len(items) >= _MAX_STAGE_ITEMS:
            break
        if f["node_id"] not in seen:
            seen.add(f["node_id"])
            desc = (
                f"Flow {f['name']} ({f['steps']} steps across {f['files']} files → {f['end_label']})"
                if en
                else f"Luồng {f['name']} ({f['steps']} bước qua {f['files']} tệp → {f['end_label']})"
            )
            items.append(
                {
                    "node_id": f["node_id"],
                    "label": f["name"],
                    "kind": "flow",
                    "summary": desc,
                    "file": f["file"],
                    "line": f["line"],
                }
            )

    quiz: list[dict[str, Any]] = []
    if flows:
        primary = flows[0]
        other_syms = [
            n.label
            for n in nodes
            if n.kind in (NodeKind.FUNCTION.value, NodeKind.METHOD.value)
            and n.label != primary["end_label"]
        ]
        q_text = (
            f"At which symbol does the execution flow `{primary['name']}` terminate?"
            if en
            else f"Luồng thực thi `{primary['name']}` kết thúc ở ký hiệu nào?"
        )
        expl = (
            f"Flow `{primary['name']}` starts at `{primary['label']}` and finishes at `{primary['end_label']}`."
            if en
            else f"Luồng `{primary['name']}` bắt đầu từ `{primary['label']}` và đi tới `{primary['end_label']}`."
        )
        quiz.append(
            _make_quiz_item(
                "luong_chinh:q1",
                q_text,
                primary["end_label"],
                other_syms[:3],
                _FALLBACK_SYMBOLS,
                expl,
                primary["file"],
                primary["line"],
            )
        )
    return items[:_MAX_STAGE_ITEMS], quiz[:_MAX_QUIZ_PER_STAGE]


def _build_du_lieu(
    tables: list[dict[str, Any]],
    nodes: list[_AllowedNode],
    locale: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    en = locale == "en"
    items: list[dict[str, Any]] = []
    for tbl in tables[:_MAX_STAGE_ITEMS]:
        summary = tbl["description"] or (
            f"{tbl['kind']} ({tbl['col_count']} columns)"
            if en
            else f"{tbl['kind']} ({tbl['col_count']} cột)"
        )
        items.append(
            {
                "node_id": tbl["node_id"],
                "label": tbl["full_name"],
                "kind": tbl["kind"],
                "summary": summary,
                "file": tbl["file"],
                "line": tbl["line"],
            }
        )
    if not items:
        for n in nodes:
            if n.kind == NodeKind.TABLE.value and len(items) < _MAX_STAGE_ITEMS:
                items.append(
                    {
                        "node_id": n.id,
                        "label": n.label,
                        "kind": "table",
                        "summary": n.doc or n.qualified_name,
                        "file": n.file,
                        "line": n.line,
                    }
                )

    quiz: list[dict[str, Any]] = []
    if tables:
        top_tbl = tables[0]
        other_tables = [t["name"] for t in tables[1:]]
        q_text = (
            f"Which database table is defined in `{top_tbl['file']}`?"
            if en
            else f"Bảng cơ sở dữ liệu nào được định nghĩa trong `{top_tbl['file']}`?"
        )
        expl = (
            f"Table `{top_tbl['full_name']}` ({top_tbl['col_count']} columns) is extracted from `{top_tbl['file']}`."
            if en
            else f"Bảng `{top_tbl['full_name']}` ({top_tbl['col_count']} cột) được trích xuất từ `{top_tbl['file']}`."
        )
        quiz.append(
            _make_quiz_item(
                "du_lieu:q1",
                q_text,
                top_tbl["name"],
                other_tables[:3],
                _FALLBACK_TABLES,
                expl,
                top_tbl["file"],
                top_tbl["line"],
            )
        )
    return items[:_MAX_STAGE_ITEMS], quiz[:_MAX_QUIZ_PER_STAGE]


def _build_nang_cao(
    nodes: list[_AllowedNode],
    tour_steps: list[dict[str, Any]],
    files: list[str],
    locale: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    en = locale == "en"
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for step in tour_steps:
        if step.get("kind") in ("hub", "tests"):
            it = _item_from_tour_step(step)
            if it and it["node_id"] not in seen:
                seen.add(it["node_id"])
                items.append(it)
    for n in nodes:
        if len(items) >= _MAX_STAGE_ITEMS:
            break
        if n.kind == NodeKind.CLASS.value and n.id not in seen:
            seen.add(n.id)
            items.append(
                {
                    "node_id": n.id,
                    "label": n.label,
                    "kind": n.kind,
                    "summary": n.doc or n.qualified_name,
                    "file": n.file,
                    "line": n.line,
                }
            )

    quiz: list[dict[str, Any]] = []
    hub_step = next((s for s in tour_steps if s.get("kind") == "hub" and isinstance(s.get("node"), dict)), None)
    if hub_step is not None:
        node = hub_step["node"]
        hub_label = str(node["label"])
        hub_file = str(node["file"])
        hub_line = max(1, int(node.get("line_start") or 1))
        other_syms = [
            n.label
            for n in nodes
            if n.kind in (NodeKind.FUNCTION.value, NodeKind.METHOD.value, NodeKind.CLASS.value)
            and n.label != hub_label
        ]
        q_text = (
            f"Which symbol is identified as a high-impact architectural hotspot in `{hub_file}`?"
            if en
            else f"Ký hiệu nào là điểm nóng có mức ảnh hưởng rộng tại `{hub_file}`?"
        )
        expl = (
            f"`{hub_label}` in `{hub_file}` has high caller fan-in across the codebase."
            if en
            else f"`{hub_label}` trong `{hub_file}` có nhiều lời gọi từ các thành phần khác."
        )
        quiz.append(
            _make_quiz_item(
                "nang_cao:q1",
                q_text,
                hub_label,
                other_syms[:3],
                _FALLBACK_SYMBOLS,
                expl,
                hub_file,
                hub_line,
            )
        )
    elif items:
        first = items[0]
        q_text = (
            f"Where is `{first['label']}` defined?"
            if en
            else f"Thành phần `{first['label']}` được định nghĩa ở tệp nào?"
        )
        expl = (
            f"`{first['label']}` resides in `{first['file']}` (line {first['line']})."
            if en
            else f"`{first['label']}` nằm tại `{first['file']}` (dòng {first['line']})."
        )
        quiz.append(
            _make_quiz_item(
                "nang_cao:q1",
                q_text,
                first["file"],
                [f for f in files if f != first["file"]][:3],
                _FALLBACK_FILES,
                expl,
                first["file"],
                first["line"],
            )
        )
    return items[:_MAX_STAGE_ITEMS], quiz[:_MAX_QUIZ_PER_STAGE]


def _build_glossary(
    nodes: list[_AllowedNode],
    tables: list[dict[str, Any]],
    locale: str,
) -> list[dict[str, Any]]:
    en = locale == "en"
    entries: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()
    glossary_kinds = {
        NodeKind.CLASS.value,
        NodeKind.SCREEN.value,
        NodeKind.ROUTE.value,
        NodeKind.TABLE.value,
    }

    for n in nodes:
        if n.kind not in glossary_kinds or n.is_test:
            continue
        key = (n.label.lower(), n.kind, n.file)
        if key in seen:
            continue
        seen.add(key)
        default_def = (
            f"{n.kind} in {n.file}" if en else f"Thành phần {n.kind} trong {n.file}"
        )
        definition = n.doc.splitlines()[0].strip()[:240] if n.doc else default_def
        entries.append(
            {
                "term": n.label,
                "kind": n.kind,
                "definition": definition,
                "file": n.file,
                "line": n.line,
            }
        )

    for tbl in tables:
        key = (tbl["name"].lower(), "table", tbl["file"])
        if key in seen:
            continue
        seen.add(key)
        default_def = (
            f"Database {tbl['kind']} with {tbl['col_count']} columns"
            if en
            else f"Bảng dữ liệu ({tbl['col_count']} cột)"
        )
        definition = tbl["description"][:240] if tbl["description"] else default_def
        entries.append(
            {
                "term": tbl["name"],
                "kind": "table",
                "definition": definition,
                "file": tbl["file"],
                "line": tbl["line"],
            }
        )

    entries.sort(key=lambda item: (str(item["term"]).lower(), str(item["kind"]), str(item["file"])))
    return entries[:_MAX_GLOSSARY]


def _load_progress_map(
    app_conn: sqlite3.Connection | None,
    project_id: str,
) -> dict[str, dict[str, Any]]:
    if app_conn is None or not project_id or len(project_id) != 36:
        return {}
    rows = AppPrefsStore(app_conn).get_study_progress(project_id)
    return {r["stage_id"]: r for r in rows}


def build_study_plan(
    store: GraphStore,
    root: Path,
    *,
    app_conn: sqlite3.Connection | None = None,
    project_id: str = "",
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Tạo lộ trình học 5 chặng, quiz tất định, thuật ngữ và hợp nhất tiến độ `tien_do_hoc`."""
    locale = "en" if lang == "en" else "vi"
    resolved_pid = project_id or store.project_id() or ""
    files, nodes, flows, tables = _load_allowed_data(store, keep_file)
    allowed_flow_ids = {int(f["id"]) for f in flows}
    tour_steps = _tour_steps_allowed(store, locale, keep_file, allowed_flow_ids)
    progress_map = _load_progress_map(app_conn, resolved_pid)

    stage_builders: list[tuple[str, tuple[list[dict[str, Any]], list[dict[str, Any]]]]] = [
        ("tong_quan", _build_tong_quan(files, nodes, tour_steps, locale)),
        ("diem_vao", _build_diem_vao(nodes, flows, tour_steps, files, locale)),
        ("luong_chinh", _build_luong_chinh(nodes, flows, tour_steps, locale)),
        ("du_lieu", _build_du_lieu(tables, nodes, locale)),
        ("nang_cao", _build_nang_cao(nodes, tour_steps, files, locale)),
    ]

    meta_by_id = _STAGE_META[locale]
    stages: list[dict[str, Any]] = []
    evidence: list[dict[str, Any]] = []
    seen_ev: set[tuple[str, int]] = set()

    for order, (stage_id, (items, quiz)) in enumerate(stage_builders, start=1):
        saved = progress_map.get(stage_id)
        status = saved["status"] if saved else "chua_hoc"
        quiz_score = saved["quiz_score"] if saved else None
        updated_at = saved["updated_at"] if saved else None
        meta = meta_by_id[stage_id]
        stages.append(
            {
                "id": stage_id,
                "order": order,
                "title": meta["title"],
                "description": meta["description"],
                "items": items,
                "quiz": quiz,
                "status": status,
                "quiz_score": quiz_score,
                "updated_at": updated_at,
            }
        )
        for item in items:
            key = (item["file"], int(item["line"]))
            if key not in seen_ev and len(evidence) < _MAX_EVIDENCE:
                seen_ev.add(key)
                evidence.append(
                    {"file": item["file"], "line": int(item["line"]), "label": item["label"]}
                )

    total_stages = len(stages)
    completed_stages = sum(1 for s in stages if s["status"] == "da_hieu")
    in_progress_stages = sum(1 for s in stages if s["status"] == "dang_hoc")
    understood_pct = round(completed_stages * 100.0 / total_stages, 1) if total_stages else 0.0

    glossary = _build_glossary(nodes, tables, locale)
    return {
        "project_id": resolved_pid,
        "project_name": Path(root).name,
        "lang": locale,
        "stages": stages,
        "glossary": glossary,
        "progress": {
            "total_stages": total_stages,
            "completed_stages": completed_stages,
            "in_progress_stages": in_progress_stages,
            "understood_pct": understood_pct,
        },
        "evidence": evidence,
    }
