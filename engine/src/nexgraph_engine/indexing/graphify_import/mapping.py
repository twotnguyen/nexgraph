"""Ánh xạ `graph.json` của Graphify → schema `graph.db` (ADR 0023).

Một chỗ duy nhất cho bảng `relation` → loại cạnh, để bộ nạp đầy đủ (NG-IMP-1) và bộ nạp
tăng dần (NG-IMP-3) không lệch nhau. Bảng theo spike A1 §4.3; quan hệ lạ rơi vào
`REFERENCES` với `loai_con` = tên gốc để không mất thông tin.
"""
from __future__ import annotations

import posixpath
import re
from pathlib import Path

from nexgraph_engine.indexing.graphify_import.paths import (
    MAX_REL_PATH,
    has_nul,
    is_absolute_source,
    is_host_absolute,
    relative_posix_in_root,
    resolve_inside_root,
)
from nexgraph_engine.core.ids import (
    EXTERNAL_FILE as EXTERNAL_FILE,
    EXTERNAL_LABEL as EXTERNAL_LABEL,
)
from nexgraph_engine.core.schema.enums import EdgeType, Origin

RELATION: dict[str, tuple[EdgeType, str]] = {
    "contains": (EdgeType.CONTAINS, "graphify.contains"),
    "defines": (EdgeType.DEFINES, "graphify.defines"),
    "declares": (EdgeType.DEFINES, "graphify.declares"),
    "calls": (EdgeType.CALLS, "graphify.calls"),
    "indirect_call": (EdgeType.CALLS, "graphify.indirect_call"),
    "method": (EdgeType.CONTAINS, "graphify.method"),
    "imports": (EdgeType.IMPORTS, "graphify.imports"),
    "imports_from": (EdgeType.IMPORTS, "graphify.imports_from"),
    "re_exports": (EdgeType.IMPORTS, "graphify.re_exports"),
    "dynamic_import": (EdgeType.IMPORTS, "graphify.dynamic_import"),
    "exports": (EdgeType.IMPORTS, "graphify.exports"),
    "inherits": (EdgeType.INHERITS, "graphify.inherits"),
    "extends": (EdgeType.INHERITS, "graphify.extends"),
    "implements": (EdgeType.IMPLEMENTS, "graphify.implements"),
    "mixes_in": (EdgeType.IMPLEMENTS, "graphify.mixes_in"),
    "references": (EdgeType.REFERENCES, "graphify.references"),
    "references_constant": (EdgeType.REFERENCES, "graphify.references_constant"),
    "uses": (EdgeType.REFERENCES, "graphify.uses"),
    "uses_config": (EdgeType.REFERENCES, "graphify.uses_config"),
    "uses_static_prop": (EdgeType.REFERENCES, "graphify.uses_static_prop"),
    "instantiates": (EdgeType.REFERENCES, "graphify.instantiates"),
    "triggers": (EdgeType.REFERENCES, "graphify.triggers"),
    "indexes": (EdgeType.REFERENCES, "graphify.indexes"),
    "requires_env": (EdgeType.REFERENCES, "graphify.requires_env"),
    "reads_from": (EdgeType.REFERENCES, "graphify.reads_from"),
    "case_of": (EdgeType.REFERENCES, "graphify.case_of"),
    "embeds": (EdgeType.REFERENCES, "graphify.embeds"),
    "listened_by": (EdgeType.REFERENCES, "graphify.listened_by"),
    "bound_to": (EdgeType.REFERENCES, "graphify.bound_to"),
    "dispatches_to": (EdgeType.REFERENCES, "graphify.dispatches_to"),
    "specializes": (EdgeType.INHERITS, "graphify.specializes"),
    "rationale_for": (EdgeType.DOCUMENTS, "graphify.rationale_for"),
    "cites": (EdgeType.DOCUMENTS, "graphify.cites"),
    "depends_on": (EdgeType.DEPENDS_ON, "graphify.depends_on"),
    "semantically_similar_to": (EdgeType.SEMANTIC_RELATED, "graphify.semantically_similar_to"),
    "composes": (EdgeType.COMPOSES, "graphify.composes"),
    "navigates": (EdgeType.NAVIGATES_TO, "graphify.navigates"),
    "tested_by": (EdgeType.TESTED_BY, "graphify.tested_by"),
}

# RB12: các loại cạnh bắt buộc có dòng bằng chứng.
NEEDS_EVIDENCE = frozenset({
    "CALLS", "IMPORTS", "INHERITS", "IMPLEMENTS", "REFERENCES",
    "USES_TYPE", "COMPOSES", "NAVIGATES_TO", "HTTP_CALLS", "HANDLES",
})

_LOCATION = re.compile(r"^L?(\d+)(?:[-:]L?\d+)?$")


def parse_location(value: object) -> int | None:
    """`"L12"`/`"L12-15"`/`"L12-L15"`/`"L12:5"`/`"12"` → 12 (>= 1); `L0` hoặc giá trị khác → None."""
    if not isinstance(value, str):
        return None
    match = _LOCATION.match(value.strip())
    if not match:
        return None
    num = int(match.group(1))
    return num if num >= 1 else None


def relation_to_edge(relation: str) -> tuple[EdgeType, str]:
    mapped = RELATION.get(relation)
    if mapped is not None:
        return mapped
    cleaned = relation.strip()
    rule_id = f"graphify.{cleaned}"[:50] if cleaned else "graphify.references"
    return EdgeType.REFERENCES, rule_id


def origin_of(raw: object) -> Origin:
    """`_origin` của Graphify (`ast`/`llm`) → `nguon_goc`; thiếu thì là suy đoán (`resolver`)."""
    if raw == "ast":
        return Origin.AST
    if raw == "llm":
        return Origin.LLM
    return Origin.RESOLVER


def normalise_rel_path(raw: object, root, *, cache: dict[str, str] | None = None) -> str:
    """Đưa `source_file` về đường dẫn tương đối kiểu POSIX (RB3: không mở đầu `/`, không `\\`).

    Đường tuyệt đối (POSIX, Windows có ổ đĩa, UNC) được resolve rồi mới đổi thành tương đối;
    chỉ nhận khi đích thật nằm trong `root`. Trả `""` khi đường dẫn thoát gốc dự án: tuyệt đối
    ở ngoài, có `..`, hoặc symlink có đích thật ra ngoài (QA #67.2, QA vòng 2.1).

    `cache` (tuỳ chọn) chỉ sống trong **một lần parse/nạp** — không dùng cache toàn cục, để
    quyết định từ chối của lần nạp trước không ảnh hưởng lần sau trong cùng tiến trình
    (QA vòng 2.3). `root` phải là đường dẫn thật (đã resolve).
    """
    if not isinstance(raw, str) or not raw.strip():
        return ""
    text = raw.strip()
    if cache is not None and text in cache:
        return cache[text]
    result = _normalise(text, root)
    if len(result) > MAX_REL_PATH:
        result = ""  # vượt giới hạn cột `tep`: từ chối thay vì để IntegrityError làm hỏng cả lần nạp
    if cache is not None:
        cache[text] = result
    return result


def _normalise(text: str, root) -> str:
    if has_nul(text):
        return ""  # QA #67 vòng 4: NUL làm `resolve()` ném ValueError, hỏng cả lần nạp
    if is_absolute_source(text):
        if not is_host_absolute(text):
            return ""  # cú pháp của nền tảng khác (Windows trên POSIX, `/…` trên Windows): không xác thực được
        try:
            candidate = Path(text).resolve()
        except (OSError, RuntimeError, ValueError):
            return ""
        return relative_posix_in_root(Path(root), candidate) or ""
    text = text.replace("\\", "/")
    while text.startswith("./"):
        text = text[2:]
    if any(part == ".." for part in text.split("/")):
        return ""
    text = posixpath.normpath(text)
    if text in (".", "..") or text.startswith(("/", "../")):
        return ""
    if resolve_inside_root(Path(root), text) is None:
        return ""
    return text
