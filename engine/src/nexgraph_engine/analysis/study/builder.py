"""Xây dựng lộ trình học dự án 5 chặng, quiz tất định, thuật ngữ, wiki cục bộ (H03) và thử thách săn hành vi (H04)."""
from __future__ import annotations

import hashlib
import json
import posixpath
import re
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.map import build_community_guide
from nexgraph_engine.analysis.overview.profile import build_overview
from nexgraph_engine.analysis.tour.build import build_feature_tour, build_tour, compute_graph_revision
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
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


def _lesson_step_from_tour_step(
    raw_step: dict[str, Any],
    *,
    feature_id: str,
    flow_id: int | None,
    step_num: int,
) -> dict[str, Any]:
    raw_node = raw_step.get("node")
    node: dict[str, Any] = raw_node if isinstance(raw_node, dict) else {}
    node_id = str(raw_step.get("node_id") or node.get("id") or "")
    label = str(raw_step.get("label") or node.get("label") or raw_step.get("title") or node_id)
    file_rel = str(raw_step.get("file") or node.get("file") or "")
    line_start = max(1, int(raw_step.get("line_start") or node.get("line_start") or 1))
    line_end = max(line_start, int(raw_step.get("line_end") or node.get("line_end") or line_start))
    phase = str(raw_step.get("kind") or "calls")
    node_kind = str(node.get("kind") or phase)
    purpose = str(raw_step.get("purpose") or raw_step.get("body") or label)
    return {
        "step": step_num,
        "node_id": node_id,
        "label": label,
        "phase": phase,
        "kind": node_kind,
        "file": file_rel,
        "line_start": line_start,
        "line_end": line_end,
        "purpose": purpose,
        "return_anchor": {
            "feature_id": feature_id,
            "flow_id": flow_id,
            "step": step_num,
            "node_id": node_id,
            "file": file_rel,
            "line": line_start,
            "line_start": line_start,
            "line_end": line_end,
        },
    }


def _resequence_lesson_steps(
    steps: list[dict[str, Any]],
    *,
    feature_id: str,
    flow_id: int | None,
    goal: str | None,
) -> list[dict[str, Any]]:
    if goal == "debug":
        phase_rank = {"calls": 0, "data": 1, "entry": 2, "tests": 3}
        ordered = sorted(steps, key=lambda s: phase_rank.get(str(s["phase"]), 9))
    elif goal == "modify":
        phase_rank = {"tests": 0, "entry": 1, "data": 2, "calls": 3}
        ordered = sorted(steps, key=lambda s: phase_rank.get(str(s["phase"]), 9))
    else:
        phase_rank = {"entry": 0, "calls": 1, "data": 2, "tests": 3}
        ordered = sorted(steps, key=lambda s: phase_rank.get(str(s["phase"]), 9))

    out: list[dict[str, Any]] = []
    for idx, st in enumerate(ordered, start=1):
        out.append({
            **st,
            "step": idx,
            "return_anchor": {
                "feature_id": feature_id,
                "flow_id": flow_id,
                "step": idx,
                "node_id": st["node_id"],
                "file": st["file"],
                "line": st["line_start"],
                "line_start": st["line_start"],
                "line_end": st["line_end"],
            },
        })
    return out


def _strip_dot_slash(raw: str) -> str:
    cleaned = raw.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def _collect_goal_lesson_steps(
    store: GraphStore,
    *,
    fid: str,
    resolved_flow_id: int | None,
    entry_node_id: str | None,
    extra_nodes: list[dict[str, Any]],
    goal: str,
    keep_file: Callable[[str], bool] | None,
    locale: str,
    root: Path | None = None,
    _flow_signals_cache: dict[tuple[int | None, str | None], Any] | None = None,
) -> tuple[list[dict[str, Any]], int | None]:
    tour_res = build_feature_tour(
        store,
        flow_id=resolved_flow_id,
        entry_node_id=entry_node_id if resolved_flow_id is None else None,
        feature_id=fid,
        goal=goal,
        keep_file=keep_file,
        lang=locale,
        root=root,
        _flow_signals_cache=_flow_signals_cache,
    )
    raw_steps = list(tour_res.get("steps") or [])
    final_flow_id = tour_res.get("flow_id")
    steps: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for rs in raw_steps:
        ls = _lesson_step_from_tour_step(
            rs,
            feature_id=fid,
            flow_id=final_flow_id,
            step_num=len(steps) + 1,
        )
        if ls["node_id"] and ls["file"] and ls["node_id"] not in seen_ids and _is_allowed_file(ls["file"], keep_file):
            seen_ids.add(ls["node_id"])
            steps.append(ls)

    extra_steps: list[dict[str, Any]] = []
    for extra in extra_nodes:
        if len(steps) + len(extra_steps) >= 10:
            break
        nid = str(extra.get("node_id") or "")
        frel = extra.get("file")
        if not nid or nid in seen_ids or not _is_allowed_file(str(frel) if frel else None, keep_file):
            continue
        n_obj = store.get_node(nid)
        if n_obj is None or not _is_allowed_file(n_obj.file, keep_file):
            continue
        l_start = max(1, int(n_obj.line_start or 1))
        l_end = max(l_start, int(n_obj.line_end or l_start))
        raw_role = str(extra.get("role") or "calls")
        phase = {"callee": "calls", "test": "tests"}.get(raw_role, raw_role)
        if phase not in ("entry", "calls", "data", "tests"):
            phase = "data" if n_obj.kind == NodeKind.TABLE else ("tests" if n_obj.is_test else "calls")
        purpose = (
            f"Inspect `{n_obj.label}` in `{n_obj.file}` ({phase})."
            if locale == "en"
            else f"Xem `{n_obj.label}` tại `{n_obj.file}` ({phase})."
        )
        seen_ids.add(nid)
        extra_steps.append({
            "step": len(steps) + len(extra_steps) + 1,
            "node_id": nid,
            "label": n_obj.label,
            "phase": phase,
            "kind": n_obj.kind.value,
            "file": str(n_obj.file),
            "line_start": l_start,
            "line_end": l_end,
            "purpose": purpose,
            "return_anchor": {
                "feature_id": fid,
                "flow_id": final_flow_id,
                "step": len(steps) + len(extra_steps) + 1,
                "node_id": nid,
                "file": str(n_obj.file),
                "line": l_start,
                "line_start": l_start,
                "line_end": l_end,
            },
        })

    if goal in ("debug", "modify") and extra_steps:
        extra_steps.reverse()
    steps.extend(extra_steps)

    if not steps:
        return [], final_flow_id
    return _resequence_lesson_steps(steps, feature_id=fid, flow_id=final_flow_id, goal=goal), final_flow_id


def _single_feature_lesson(
    store: GraphStore,
    *,
    fid: str,
    title: str,
    rationale: str,
    resolved_flow_id: int | None,
    entry_node_id: str | None,
    extra_nodes: list[dict[str, Any]],
    goal: str | None,
    keep_file: Callable[[str], bool] | None,
    locale: str,
    root: Path | None = None,
    _flow_signals_cache: dict[tuple[int | None, str | None], Any] | None = None,
) -> dict[str, Any] | None:
    by_goal: dict[str, list[dict[str, Any]]] = {}
    final_flow_id: int | None = resolved_flow_id
    cache = _flow_signals_cache if _flow_signals_cache is not None else {}
    for g in ("learn", "debug", "modify"):
        g_steps, g_flow_id = _collect_goal_lesson_steps(
            store,
            fid=fid,
            resolved_flow_id=resolved_flow_id,
            entry_node_id=entry_node_id,
            extra_nodes=extra_nodes,
            goal=g,
            keep_file=keep_file,
            locale=locale,
            root=root,
            _flow_signals_cache=cache,
        )
        if g_flow_id is not None:
            final_flow_id = g_flow_id
        if g_steps:
            by_goal[g] = g_steps

    if not by_goal:
        return None
    active_goal = goal if goal in by_goal else ("learn" if "learn" in by_goal else next(iter(by_goal)))
    return {
        "id": f"lesson:{fid}" if goal is None else f"lesson:{fid}:{goal}",
        "feature_id": fid,
        "flow_id": final_flow_id,
        "title": title,
        "goal": goal,
        "rationale": rationale,
        "ephemeral": True,
        "steps": by_goal[active_goal],
        "by_goal": by_goal,
    }


def build_feature_lessons(
    store: GraphStore,
    root: Path,
    *,
    feature_id: str | None = None,
    flow_id: int | None = None,
    goal: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> list[dict[str, Any]]:
    """Sinh bài học theo từng chức năng dạng dải mã nguồn (`entry -> calls -> data -> tests`), tạm thời & offline (H01).

    Không lưu lộ trình học, không sinh wiki, không mở rộng quiz (giữ ranh giới với G017).
    """
    if lang not in ("vi", "en"):
        raise ValueError(f"lang phải là 'vi' hoặc 'en', nhận {lang!r}")
    if goal is not None and goal not in ("learn", "debug", "modify"):
        raise ValueError(f"goal phải là 'learn', 'debug' hoặc 'modify', nhận {goal!r}")
    locale = lang

    if flow_id is not None:
        fid = feature_id or f"flow:{flow_id}"
        flow_row = store.conn.execute("SELECT ten, mo_ta_vao FROM luong WHERE ma_luong = ?", (flow_id,)).fetchone()
        title = str(flow_row["ten"]) if flow_row is not None else fid
        rationale = (
            f"Traced from execution flow #{flow_id}"
            if locale == "en"
            else f"Truy vết từ luồng thực thi #{flow_id}"
        )
        lesson = _single_feature_lesson(
            store,
            fid=fid,
            title=title,
            rationale=rationale,
            resolved_flow_id=flow_id,
            entry_node_id=None,
            extra_nodes=[],
            goal=goal,
            keep_file=keep_file,
            locale=locale,
            root=root,
        )
        return [lesson] if lesson is not None else []

    overview = build_overview(store, root, keep_file=keep_file, lang=locale)
    feature_groups = list(overview.get("feature_groups") or [])
    lessons: list[dict[str, Any]] = []
    flow_signals_cache: dict[tuple[int | None, str | None], Any] = {}

    if feature_groups:
        selected_groups = [
            fg for fg in feature_groups
            if feature_id is None or str(fg["id"]) in (feature_id, f"feature:{feature_id}")
        ]
        # Sắp nhóm ưu tiên có luồng/nút thực trước và dừng ngay khi đủ top 8 bài học (tránh chạy 24+ × 3 flow_json).
        max_lessons = 8 if feature_id is None else len(selected_groups)
        for fg in selected_groups:
            if len(lessons) >= max_lessons:
                break
            fid = str(fg["id"])
            fg_flows = list(fg.get("flow_ids") or [])
            fg_entries = list(fg.get("entry_points") or [])
            lesson = _single_feature_lesson(
                store,
                fid=fid,
                title=str(fg["name"]),
                rationale=str(fg.get("rationale") or ""),
                resolved_flow_id=int(fg_flows[0]) if fg_flows else None,
                entry_node_id=str(fg_entries[0]["node_id"]) if fg_entries else None,
                extra_nodes=list(fg.get("nodes") or []),
                goal=goal,
                keep_file=keep_file,
                locale=locale,
                root=root,
                _flow_signals_cache=flow_signals_cache,
            )
            if lesson is not None:
                lessons.append(lesson)
        return lessons[:8]

    # Fallback cho thư viện / dự án không có feature_groups: dùng luồng hoặc điểm vào hợp lệ
    _, _, flows, _ = _load_allowed_data(store, keep_file)
    for f in flows[:5]:
        fid = f"flow:{f['id']}"
        if feature_id is not None and fid != feature_id:
            continue
        lesson = _single_feature_lesson(
            store,
            fid=fid,
            title=str(f["name"]),
            rationale=(
                f"Traced from entry `{f['label']}`"
                if locale == "en"
                else f"Truy vết từ điểm vào `{f['label']}`"
            ),
            resolved_flow_id=int(f["id"]),
            entry_node_id=str(f["node_id"]),
            extra_nodes=[],
            goal=goal,
            keep_file=keep_file,
            locale=locale,
            root=root,
            _flow_signals_cache=flow_signals_cache,
        )
        if lesson is not None:
            lessons.append(lesson)

    if not lessons:
        for ep in (overview.get("start_here", {}).get("entry_points") or [])[:3]:
            nid = str(ep.get("node_id") or "")
            fid = f"entry:{nid}"
            if feature_id is not None and fid != feature_id:
                continue
            lesson = _single_feature_lesson(
                store,
                fid=fid,
                title=str(ep.get("label") or nid),
                rationale=(
                    f"Entry symbol `{ep.get('label')}`"
                    if locale == "en"
                    else f"Ký hiệu điểm vào `{ep.get('label')}`"
                ),
                resolved_flow_id=None,
                entry_node_id=nid,
                extra_nodes=[],
                goal=goal,
                keep_file=keep_file,
                locale=locale,
                root=root,
                _flow_signals_cache=flow_signals_cache,
            )
            if lesson is not None:
                lessons.append(lesson)

    return lessons


def build_study_plan(
    store: GraphStore,
    root: Path,
    *,
    app_conn: sqlite3.Connection | None = None,
    project_id: str = "",
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Tạo lộ trình học 5 chặng, quiz tất định, thuật ngữ, bài học theo chức năng (H01) và hợp nhất tiến độ `tien_do_hoc`."""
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
    feature_lessons = build_feature_lessons(store, root, keep_file=keep_file, lang=locale)
    challenges = build_behavior_challenges(store, root, keep_file=keep_file, lang=locale)
    source_revision = compute_graph_revision(store)
    return {
        "project_id": resolved_pid,
        "project_name": Path(root).name,
        "lang": locale,
        "source_revision": source_revision,
        "stages": stages,
        "glossary": glossary,
        "feature_lessons": feature_lessons,
        "challenges": challenges,
        "progress": {
            "total_stages": total_stages,
            "completed_stages": completed_stages,
            "in_progress_stages": in_progress_stages,
            "understood_pct": understood_pct,
        },
        "evidence": evidence,
    }


# ---------------------------------------------------------------------------
# H03: Wiki cục bộ ngoại tuyến theo cụm & đánh dấu lỗi thời theo phụ thuộc
# ---------------------------------------------------------------------------

def build_local_wiki(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    changed_files: set[str] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """Dựng toàn bộ mục wiki cục bộ theo cụm (offline, không LLM, lọc `SourcePolicy`)."""
    locale = "en" if lang == "en" else "vi"
    comm_ids = [
        int(r[0])
        for r in store.conn.execute("SELECT ma_khoi FROM khoi_kien_truc ORDER BY ma_khoi").fetchall()
    ]
    pages: list[dict[str, Any]] = []
    for cid in comm_ids:
        guide = build_community_guide(
            store.conn,
            cid,
            root=root,
            keep_file=keep_file,
            changed_files=changed_files,
            lang=locale,
        )
        if not guide["files"] and not guide["nodes"]:
            continue
        pages.append(guide)

    _, nodes, _, tables = _load_allowed_data(store, keep_file)
    glossary = _build_glossary(nodes, tables, locale)
    return {
        "offline": True,
        "project_name": Path(root).name,
        "lang": locale,
        "pages": pages,
        "stale_pages": [p["community"]["id"] for p in pages if p["stale"]],
        "glossary": glossary,
    }


def mark_stale_wiki_pages(
    wiki_payload: dict[str, Any],
    changed_files: set[str] | list[str],
) -> dict[str, Any]:
    """Khi tệp `A` thay đổi, chỉ đánh dấu `stale=True` các trang wiki có `A` trong `depends_on_files`."""
    normalized = {
        _strip_dot_slash(str(p))
        for p in changed_files
        if str(p).strip()
    }
    updated_pages: list[dict[str, Any]] = []
    for page in wiki_payload.get("pages") or []:
        deps = [str(f) for f in (page.get("depends_on_files") or [])]
        stale_hits = sorted(f for f in deps if f in normalized)
        updated_pages.append({
            **page,
            "stale": len(stale_hits) > 0,
            "stale_files": stale_hits,
        })
    return {
        **wiki_payload,
        "pages": updated_pages,
        "stale_pages": [p["community"]["id"] for p in updated_pages if p["stale"]],
    }


# ---------------------------------------------------------------------------
# H04: Thử thách săn hành vi (che tên đáp án, 7 nguồn bằng chứng, tạm ngừng khi nguồn đổi)
# ---------------------------------------------------------------------------

EVIDENCE_SOURCES = ("route", "event", "string", "test", "data", "history", "relation")
_STRING_LITERAL_RE = re.compile(r"""(['"])([^'"\n\r]{6,80})\1""")
_EVENT_HINT_RE = re.compile(r"\b(on_|emit|publish|dispatch|subscribe|handle_?event|listener|webhook)\b", re.IGNORECASE)


def _forbidden_identifier_tokens(node: _AllowedNode) -> list[str]:
    tokens: set[str] = set()
    for raw in (node.label, node.qualified_name):
        if not raw:
            continue
        cleaned = str(raw).removesuffix("()").strip()
        if len(cleaned) >= 2:
            tokens.add(cleaned)
        for part in re.split(r"[.:/\\#\s]+", cleaned):
            p = part.strip()
            if len(p) >= 2 and not p.startswith("__"):
                tokens.add(p)
    # Sắp dài trước để tránh thay thế một phần chuỗi con trước chuỗi dài.
    return sorted(tokens, key=lambda s: (-len(s), s.lower()))


def _blind_text(text: str, forbidden: list[str], *, replacement: str) -> str:
    if not text:
        return ""
    out = text
    for tok in forbidden:
        if len(tok) < 2:
            continue
        escaped = re.escape(tok)
        if len(tok) >= 4:
            # Cho phép khớp cả bên trong tên ghép dấu gạch dưới (vd. test_place_order) mà không cắt giữa chữ cái/số.
            pattern = rf"(?<![A-Za-z0-9]){escaped}(?:\(\))?(?![A-Za-z0-9])"
        else:
            pattern = rf"(?<![A-Za-z0-9_]){escaped}(?:\(\))?(?![A-Za-z0-9_])"
        out = re.sub(pattern, replacement, out, flags=re.IGNORECASE)
    return out


def _file_hashes_map(store: GraphStore) -> dict[str, str]:
    return {
        str(r[0]): str(r[1])
        for r in store.conn.execute("SELECT duong_dan_tuong_doi, ma_bam FROM tep").fetchall()
    }


def _read_node_snippet(root: Path, rel: str, line_start: int, line_end: int) -> str:
    try:
        _, raw = read_contained_bytes(Path(root), rel, max_bytes=1_048_576)
        lines = raw.decode("utf-8", errors="replace").splitlines()
        s = max(0, line_start - 1)
        e = min(len(lines), max(line_start, line_end))
        return "\n".join(lines[s:e])
    except (OSError, UnsafeProjectPathError, FileTooLargeError):
        return ""


def _challenge_distractors(
    target: _AllowedNode,
    nodes: list[_AllowedNode],
    *,
    en: bool,
) -> list[dict[str, Any]]:
    pool: list[_AllowedNode] = [target]
    seen_ids = {target.id}
    for cand in nodes:
        if cand.id in seen_ids or cand.is_test:
            continue
        if cand.kind in (NodeKind.FUNCTION.value, NodeKind.METHOD.value, NodeKind.CLASS.value):
            seen_ids.add(cand.id)
            pool.append(cand)
            if len(pool) >= 4:
                break

    # Xáo trộn tất định theo hash để đáp án không luôn ở vị trí 0
    ordered = sorted(
        pool,
        key=lambda n: hashlib.sha256(f"{target.id}:{n.id}".encode()).hexdigest(),
    )
    out: list[dict[str, Any]] = []
    for idx, cand in enumerate(ordered):
        tag = chr(ord("A") + idx)
        # Chỉ giữ clue hành vi/loại và tệp thư mục (tuyệt đối không lộ tên symbol đáp án trước khi mở)
        dir_hint = posixpath.dirname(cand.file) or "."
        clue = (
            f"Candidate {tag} · {cand.kind} in `{dir_hint}/` ({cand.line})"
            if en
            else f"Ứng viên {tag} · {cand.kind} tại `{dir_hint}/` (dòng {cand.line})"
        )
        out.append({
            "node_id": cand.id,
            "blind_label": f"Ứng viên {tag}" if not en else f"Candidate {tag}",
            "clue": clue,
            "kind": cand.kind,
        })
    return out


def _make_behavior_challenge(
    *,
    evidence_kind: str,
    target: _AllowedNode,
    raw_prompt: str,
    raw_clue: str,
    raw_hint2: str,
    explanation: str,
    all_nodes: list[_AllowedNode],
    file_hashes: dict[str, str],
    source_revision: str,
    en: bool,
) -> dict[str, Any]:
    replacement = "[hidden symbol]" if en else "[ẩn định danh]"
    forbidden = _forbidden_identifier_tokens(target)
    blind_prompt = _blind_text(raw_prompt, forbidden, replacement=replacement)
    blind_clue = _blind_text(raw_clue, forbidden, replacement=replacement)
    blind_hint2 = _blind_text(raw_hint2, forbidden, replacement=replacement)

    kind_titles = {
        "vi": {
            "route": "Săn hành vi từ Route / Endpoint",
            "event": "Săn hành vi từ Sự kiện / Listener",
            "string": "Săn hành vi từ Chuỗi / Thông điệp",
            "test": "Săn hành vi từ Ca kiểm thử",
            "data": "Săn hành vi từ Tương tác Dữ liệu",
            "history": "Săn hành vi từ Lịch sử / Quyết định",
            "relation": "Săn hành vi từ Quan hệ Đồ thị",
        },
        "en": {
            "route": "Hunt behavior from Route / Endpoint",
            "event": "Hunt behavior from Event / Listener",
            "string": "Hunt behavior from String / Message",
            "test": "Hunt behavior from Test Case",
            "data": "Hunt behavior from Data Access",
            "history": "Hunt behavior from History / Decision",
            "relation": "Hunt behavior from Graph Relation",
        },
    }[("en" if en else "vi")]
    title = kind_titles[evidence_kind]
    hint1 = (
        f"Behavior clue ({evidence_kind}): {blind_clue}"
        if en
        else f"Gợi ý hành vi ({evidence_kind}): {blind_clue}"
    )
    hint3 = (
        f"Open `{target.file}` around line {target.line} to confirm the implementation."
        if en
        else f"Mở `{target.file}` quanh dòng {target.line} để đối chiếu cài đặt thực tế."
    )
    cid_hash = hashlib.sha256(f"{evidence_kind}:{target.id}".encode()).hexdigest()[:10]
    tooltip = (
        f"Behavior challenge ({evidence_kind}) — identify the responsible symbol by behavior"
        if en
        else f"Thử thách hành vi ({evidence_kind}) — xác định thành phần xử lý qua bằng chứng"
    )
    aria_label = _blind_text(f"{title}: {blind_clue}", forbidden, replacement=replacement)

    return {
        "id": f"challenge:{evidence_kind}:{cid_hash}",
        "evidence_kind": evidence_kind,
        "title": title,
        "prompt": blind_prompt,
        "tooltip": tooltip,
        "aria_label": aria_label,
        "evidence_clue": blind_clue,
        "hints": [
            {"level": 1, "text": hint1},
            {"level": 2, "text": blind_hint2},
            {"level": 3, "text": hint3},
        ],
        "choices": _challenge_distractors(target, all_nodes, en=en),
        "answer_node_id": target.id,
        "answer_label": target.label,
        "answer_file": target.file,
        "answer_line": target.line,
        "explanation": explanation,
        "source_revision": source_revision,
        "file_hash": file_hashes.get(target.file, ""),
        "has_sufficient_evidence": True,
        "grading_suspended": False,
    }


def _route_challenge_candidate(
    store: GraphStore,
    nodes: list[_AllowedNode],
    flows: list[dict[str, Any]],
    by_pk: dict[int, _AllowedNode],
    by_id: dict[str, _AllowedNode],
    *,
    en: bool,
) -> tuple[_AllowedNode, str, str, str, str] | None:
    route_target: _AllowedNode | None = None
    route_desc = ""
    for f in flows:
        if f["entry_kind"] == "route" and f["node_id"] in by_id:
            route_target = by_id[f["node_id"]]
            route_desc = f["entry_detail"] or f["name"]
            break
    if route_target is None:
        for src_pk, rlabel, rqname in store.conn.execute(
            "SELECT c.ma_nut_nguon, nr.nhan, nr.ten_day_du FROM canh c"
            " JOIN nut nr ON nr.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh = 'HANDLES' AND nr.loai_nut = 'route' ORDER BY c.ma_canh ASC"
        ).fetchall():
            cand = by_pk.get(int(src_pk))
            if cand is not None and not cand.is_test:
                route_target = cand
                route_desc = str(rlabel or rqname)
                break
    if route_target is None:
        route_target = next((n for n in nodes if n.kind == NodeKind.ROUTE.value), None)
        if route_target is not None:
            route_desc = route_target.label
    if route_target is None:
        return None
    prompt = (
        f"Which handler implements the HTTP route behavior `{route_desc}`?"
        if en else f"Thành phần nào xử lý trực tiếp route HTTP `{route_desc}`?"
    )
    expl = (
        f"`{route_target.label}` in `{route_target.file}:{route_target.line}` handles `{route_desc}`."
        if en else f"`{route_target.label}` tại `{route_target.file}:{route_target.line}` xử lý `{route_desc}`."
    )
    return (
        route_target,
        prompt,
        f"Route `{route_desc}`",
        f"Located in `{posixpath.dirname(route_target.file) or '.'}/` ({route_target.kind}).",
        expl,
    )


def _event_challenge_candidate(
    nodes: list[_AllowedNode],
    flows: list[dict[str, Any]],
    by_id: dict[str, _AllowedNode],
    *,
    en: bool,
) -> tuple[_AllowedNode, str, str, str, str] | None:
    event_target: _AllowedNode | None = None
    event_desc = ""
    for f in flows:
        if f["entry_kind"] == "event" and f["node_id"] in by_id:
            event_target = by_id[f["node_id"]]
            event_desc = f["entry_detail"] or f["name"]
            break
    if event_target is None:
        for n in nodes:
            if not n.is_test and n.kind in ("function", "method") and _EVENT_HINT_RE.search(n.label):
                event_target = n
                event_desc = "event / hook / listener handler"
                break
    if event_target is None:
        return None
    prompt = (
        f"Which component reacts to event behavior ({event_desc})?"
        if en else f"Thành phần nào phản hồi sự kiện / listener ({event_desc})?"
    )
    expl = (
        f"`{event_target.label}` in `{event_target.file}:{event_target.line}` handles event `{event_desc}`."
        if en else f"`{event_target.label}` tại `{event_target.file}:{event_target.line}` xử lý sự kiện `{event_desc}`."
    )
    return (
        event_target,
        prompt,
        f"Event trigger: {event_desc}",
        f"Defined as a {event_target.kind} in `{posixpath.dirname(event_target.file) or '.'}/`.",
        expl,
    )


def _string_challenge_candidate(
    root: Path,
    nodes: list[_AllowedNode],
    *,
    en: bool,
) -> tuple[_AllowedNode, str, str, str, str] | None:
    string_target: _AllowedNode | None = None
    string_literal = ""
    for n in nodes:
        if n.is_test or n.kind not in ("function", "method", "class"):
            continue
        snippet = _read_node_snippet(root, n.file, n.line, n.line + 40)
        for m in _STRING_LITERAL_RE.finditer(snippet):
            lit = m.group(2).strip()
            if lit and n.label.lower() not in lit.lower() and not lit.startswith(("SELECT ", "INSERT ", "UPDATE ", "DELETE ")):
                string_target = n
                string_literal = lit
                break
        if string_target is not None:
            break
    if string_target is None:
        for n in nodes:
            if not n.is_test and n.doc:
                string_target = n
                string_literal = n.doc.splitlines()[0][:80]
                break
    if string_target is None:
        return None
    prompt = (
        f"Which behavior emits or documents the literal `{string_literal}`?"
        if en else f"Thành phần nào chứa chuỗi / mô tả hành vi `{string_literal}`?"
    )
    expl = (
        f"`{string_target.label}` in `{string_target.file}:{string_target.line}` contains `{string_literal}`."
        if en else f"`{string_target.label}` tại `{string_target.file}:{string_target.line}` chứa `{string_literal}`."
    )
    return (
        string_target,
        prompt,
        f"String/Doc: `{string_literal}`",
        f"Look inside a {string_target.kind} under `{posixpath.dirname(string_target.file) or '.'}/`.",
        expl,
    )


def _test_challenge_candidate(
    store: GraphStore,
    by_pk: dict[int, _AllowedNode],
    keep_file: Callable[[str], bool] | None,
    *,
    en: bool,
) -> tuple[_AllowedNode, str, str, str, str] | None:
    for src_pk, test_label, test_file in store.conn.execute(
        "SELECT c.ma_nut_nguon, nt.nhan, tt.duong_dan_tuong_doi"
        " FROM canh c JOIN nut nt ON nt.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep tt ON tt.ma_tep = nt.ma_tep"
        " WHERE c.loai_canh = 'TESTED_BY' ORDER BY c.ma_canh ASC"
    ).fetchall():
        cand = by_pk.get(int(src_pk))
        if cand is None or cand.is_test:
            continue
        if test_file and not _is_allowed_file(str(test_file), keep_file):
            continue
        tname = _blind_text(str(test_label), _forbidden_identifier_tokens(cand), replacement="target")
        prompt = (
            f"Which production symbol is verified by test `{tname}`?"
            if en else f"Thành phần nghiệp vụ nào được kiểm chứng bởi test `{tname}`?"
        )
        expl = (
            f"Test `{test_label}` verifies `{cand.label}` at `{cand.file}:{cand.line}`."
            if en else f"Ca kiểm thử `{test_label}` kiểm tra `{cand.label}` tại `{cand.file}:{cand.line}`."
        )
        return (
            cand,
            prompt,
            f"Verified by test `{tname}`",
            f"Check callers/targets of `{test_file or 'tests/'}` in `{posixpath.dirname(cand.file) or '.'}/`.",
            expl,
        )
    return None


def _data_challenge_candidate(
    store: GraphStore,
    tables: list[dict[str, Any]],
    by_pk: dict[int, _AllowedNode],
    by_id: dict[str, _AllowedNode],
    *,
    en: bool,
) -> tuple[_AllowedNode, str, str, str, str] | None:
    for src_pk, tbl_label, sub in store.conn.execute(
        "SELECT c.ma_nut_nguon, nd.nhan, c.loai_con"
        " FROM canh c JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE c.loai_canh = 'REFERENCES' AND (nd.loai_nut = 'table' OR c.loai_con IN ('reads_table', 'writes_table', 'migrates_table'))"
        " ORDER BY c.ma_canh ASC"
    ).fetchall():
        cand = by_pk.get(int(src_pk))
        if cand is None or cand.is_test:
            continue
        op = str(sub or "accesses")
        prompt = (
            f"Which symbol performs `{op}` on table `{tbl_label}`?"
            if en else f"Thành phần nào thực hiện thao tác dữ liệu (`{op}`) lên bảng `{tbl_label}`?"
        )
        expl = (
            f"`{cand.label}` in `{cand.file}:{cand.line}` references table `{tbl_label}`."
            if en else f"`{cand.label}` tại `{cand.file}:{cand.line}` thao tác với bảng `{tbl_label}`."
        )
        return (cand, prompt, f"Table `{tbl_label}` ({op})", f"Data access {cand.kind} in `{posixpath.dirname(cand.file) or '.'}/`.", expl)

    if tables:
        top_tbl = tables[0]
        tbl_node = by_id.get(str(top_tbl["node_id"])) if top_tbl.get("node_id") else None
        if tbl_node is not None:
            prompt = (
                f"Which schema entity stores {top_tbl['col_count']} columns in `{top_tbl['file']}`?"
                if en else f"Thực thể dữ liệu nào lưu {top_tbl['col_count']} cột trong `{top_tbl['file']}`?"
            )
            expl = (
                f"Table `{top_tbl['full_name']}` is defined at `{top_tbl['file']}:{top_tbl['line']}`."
                if en else f"Bảng `{top_tbl['full_name']}` được định nghĩa tại `{top_tbl['file']}:{top_tbl['line']}`."
            )
            return (tbl_node, prompt, f"Schema entity with {top_tbl['col_count']} columns", f"Defined in `{top_tbl['file']}`.", expl)
    return None


def _history_challenge_candidate(
    store: GraphStore,
    flows: list[dict[str, Any]],
    by_id: dict[str, _AllowedNode],
    keep_file: Callable[[str], bool] | None,
    *,
    en: bool,
) -> tuple[_AllowedNode, str, str, str, str] | None:
    hist_target: _AllowedNode | None = None
    hist_note = ""
    try:
        ky_rows = store.conn.execute(
            "SELECT loai, noi_dung, node_ids_json FROM ky_uc"
            " WHERE loai IN ('decision', 'incident', 'lesson') AND trang_thai <> 'het_hieu_luc'"
            " ORDER BY tao_luc DESC, id DESC LIMIT 20"
        ).fetchall()
    except sqlite3.OperationalError:
        ky_rows = []
    for kloai, ktext, kjson in ky_rows:
        try:
            nids = [str(x) for x in json.loads(kjson or "[]")]
        except ValueError:
            nids = []
        matched_n = next((by_id[nid] for nid in nids if nid in by_id), None)
        if matched_n is not None and (keep_file is None or all(
            (n := store.get_node(nid)) is None or n.file is None or _is_allowed_file(n.file, keep_file)
            for nid in nids
        )):
            hist_target = matched_n
            hist_note = f"{kloai}: {str(ktext).splitlines()[0][:90]}"
            break
    if hist_target is None and flows and flows[0]["node_id"] in by_id:
        f0 = flows[0]
        hist_target = by_id[f0["node_id"]]
        hist_note = (
            f"Primary entry flow ({f0['steps']} steps across {f0['files']} files)"
            if en else f"Điểm vào chính lịch sử luồng ({f0['steps']} bước qua {f0['files']} tệp)"
        )
    if hist_target is None:
        return None
    prompt = (
        f"Which symbol is tied to historical record `{hist_note}`?"
        if en else f"Thành phần nào gắn với dấu vết lịch sử / quyết định `{hist_note}`?"
    )
    expl = (
        f"`{hist_target.label}` in `{hist_target.file}:{hist_target.line}` is linked to `{hist_note}`."
        if en else f"`{hist_target.label}` tại `{hist_target.file}:{hist_target.line}` gắn với `{hist_note}`."
    )
    return (hist_target, prompt, hist_note, f"Check {hist_target.kind} history in `{posixpath.dirname(hist_target.file) or '.'}/`.", expl)


def _relation_challenge_candidate(
    store: GraphStore,
    by_pk: dict[int, _AllowedNode],
    *,
    en: bool,
) -> tuple[_AllowedNode, str, str, str, str] | None:
    for src_pk, dst_pk, rel_type, rel_line in store.conn.execute(
        "SELECT c.ma_nut_nguon, c.ma_nut_dich, c.loai_canh, c.dong_bang_chung"
        " FROM canh c WHERE c.loai_canh IN ('CALLS', 'INHERITS', 'IMPLEMENTS', 'HTTP_CALLS', 'NAVIGATES_TO')"
        " ORDER BY c.muc_tin_cay = 'EXTRACTED' DESC, c.ma_canh ASC"
    ).fetchall():
        src_n = by_pk.get(int(src_pk))
        dst_n = by_pk.get(int(dst_pk))
        if src_n is None or dst_n is None or src_n.is_test or dst_n.is_test or src_n.id == dst_n.id:
            continue
        prompt = (
            f"Which target symbol is invoked/referenced by `{src_n.label}` via `{rel_type}`?"
            if en else f"Thành phần đích nào được `{src_n.label}` nối tới qua quan hệ `{rel_type}`?"
        )
        expl = (
            f"`{src_n.label}` connects to `{dst_n.label}` ({dst_n.file}:{dst_n.line}) via `{rel_type}`."
            if en else f"`{src_n.label}` nối tới `{dst_n.label}` ({dst_n.file}:{dst_n.line}) qua `{rel_type}`."
        )
        return (
            dst_n,
            prompt,
            f"`{src_n.label}` --{rel_type}--> target",
            f"Follow `{rel_type}` from `{src_n.file}:{rel_line or src_n.line}`.",
            expl,
        )
    return None


def build_behavior_challenges(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> list[dict[str, Any]]:
    """Sinh bộ thử thách săn hành vi theo từng loại bằng chứng (`route`, `event`, `string`, `test`, `data`, `history`, `relation`).

    Đáp án lưu theo `answer_node_id`, che tên symbol đáp án khỏi text, tooltip, aria-label và gợi ý mức 1.
    """
    en = lang == "en"
    _, nodes, flows, tables = _load_allowed_data(store, keep_file)
    if not nodes:
        return []

    by_pk = {n.pk: n for n in nodes}
    by_id = {n.id: n for n in nodes}
    file_hashes = _file_hashes_map(store)
    source_rev = compute_graph_revision(store)

    specs: list[tuple[str, tuple[_AllowedNode, str, str, str, str] | None]] = [
        ("route", _route_challenge_candidate(store, nodes, flows, by_pk, by_id, en=en)),
        ("event", _event_challenge_candidate(nodes, flows, by_id, en=en)),
        ("string", _string_challenge_candidate(root, nodes, en=en)),
        ("test", _test_challenge_candidate(store, by_pk, keep_file, en=en)),
        ("data", _data_challenge_candidate(store, tables, by_pk, by_id, en=en)),
        ("history", _history_challenge_candidate(store, flows, by_id, keep_file, en=en)),
        ("relation", _relation_challenge_candidate(store, by_pk, en=en)),
    ]

    challenges: list[dict[str, Any]] = []
    for evidence_kind, item in specs:
        if item is None:
            continue
        target, raw_prompt, raw_clue, raw_hint2, explanation = item
        challenges.append(_make_behavior_challenge(
            evidence_kind=evidence_kind,
            target=target,
            raw_prompt=raw_prompt,
            raw_clue=raw_clue,
            raw_hint2=raw_hint2,
            explanation=explanation,
            all_nodes=nodes,
            file_hashes=file_hashes,
            source_revision=source_rev,
            en=en,
        ))
    return challenges


def grade_behavior_challenge(
    store: GraphStore,
    root: Path,
    challenge: dict[str, Any],
    submitted_node_id: str,
    *,
    current_revision: str | None = None,
    keep_file: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    """Chấm thử thách săn hành vi theo ID nút; tự động tạm ngừng chấm khi revision/tệp đổi hoặc thiếu bằng chứng."""
    if not challenge.get("has_sufficient_evidence", True):
        return {
            "challenge_id": challenge.get("id"),
            "status": "grading_suspended",
            "graded": False,
            "correct": None,
            "reason": "insufficient_evidence",
        }

    actual_rev = current_revision or compute_graph_revision(store)
    expected_rev = challenge.get("source_revision")
    if expected_rev and actual_rev != expected_rev:
        return {
            "challenge_id": challenge.get("id"),
            "status": "grading_suspended",
            "graded": False,
            "correct": None,
            "reason": "source_revision_changed",
        }

    answer_id = str(challenge.get("answer_node_id") or "")
    answer_node = store.get_node(answer_id) if answer_id else None
    if answer_node is None or not _is_allowed_file(answer_node.file, keep_file):
        return {
            "challenge_id": challenge.get("id"),
            "status": "grading_suspended",
            "graded": False,
            "correct": None,
            "reason": "insufficient_evidence",
        }

    expected_hash = str(challenge.get("file_hash") or "")
    candidate_files: list[str] = []
    for raw_rel in (challenge.get("source_file"), challenge.get("answer_file"), answer_node.file):
        if isinstance(raw_rel, str):
            clean_rel = _strip_dot_slash(raw_rel)
            if clean_rel and clean_rel != EXTERNAL_FILE and clean_rel not in candidate_files:
                if not _is_allowed_file(clean_rel, keep_file):
                    return {
                        "challenge_id": challenge.get("id"),
                        "status": "grading_suspended",
                        "graded": False,
                        "correct": None,
                        "reason": "insufficient_evidence",
                    }
                candidate_files.append(clean_rel)

    for rel_file in candidate_files:
        db_row = store.conn.execute(
            "SELECT ma_bam FROM tep WHERE duong_dan_tuong_doi = ?",
            (rel_file,),
        ).fetchone()
        db_hash = str(db_row[0]) if db_row and db_row[0] else ""
        if expected_hash and db_hash and expected_hash != db_hash:
            return {
                "challenge_id": challenge.get("id"),
                "status": "grading_suspended",
                "graded": False,
                "correct": None,
                "reason": "source_revision_changed",
            }
        if expected_hash or db_hash:
            try:
                _, disk_bytes = read_contained_bytes(Path(root), rel_file, max_bytes=2 * 1024 * 1024)
                disk_hash = hashlib.sha256(disk_bytes).hexdigest()
                if (expected_hash and disk_hash != expected_hash) or (db_hash and disk_hash != db_hash):
                    return {
                        "challenge_id": challenge.get("id"),
                        "status": "grading_suspended",
                        "graded": False,
                        "correct": None,
                        "reason": "source_revision_changed",
                    }
            except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
                return {
                    "challenge_id": challenge.get("id"),
                    "status": "grading_suspended",
                    "graded": False,
                    "correct": None,
                    "reason": "source_revision_changed",
                }

    is_correct = str(submitted_node_id or "").strip() == answer_id
    return {
        "challenge_id": challenge.get("id"),
        "status": "graded",
        "graded": True,
        "correct": is_correct,
        "reason": None,
        "answer": {
            "node_id": answer_node.id,
            "label": answer_node.label,
            "file": answer_node.file,
            "line_start": answer_node.line_start,
            "line_end": answer_node.line_end,
        },
        "explanation": challenge.get("explanation") or "",
    }
