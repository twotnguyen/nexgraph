"""Xuất Sequence (luồng truy cập dữ liệu) và DFD ra Mermaid để dán vào báo cáo, README hay mermaid.live.

- `render_sequence_mermaid`: `sequenceDiagram` cho **một** luồng (đúng những gì giao diện đang vẽ, kể cả khi đã thu gọn).
- `render_dfd_mermaid`: `flowchart LR` với tác nhân (hộp), tiến trình (viên thuốc), kho dữ liệu (hình trụ). Giống giao diện, chỉ lấy
  `MAX_PROCESSES` tiến trình đông luồng nhất và `MAX_STORES` kho; phần còn lại nói rõ trong dòng chú thích đầu tệp.

Nhãn lấy từ tên hàm, lớp, tệp và bảng trong mã nguồn nên là **dữ liệu không tin cậy**: `_esc` bỏ xuống dòng và đổi các ký tự mà
Mermaid hiểu là cú pháp (`;` kết thúc câu lệnh, `#` mở thực thể, `<` `>` là HTML, `"` đóng chuỗi, `%` mở chú thích) sang thực thể số
`#<mã>;`, để một tên đặc biệt không chèn thêm được câu lệnh vào sơ đồ.
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.analysis.export.db_html import _slugify

MAX_PROCESSES = 12
MAX_STORES = 24

_OP_WORD = {
    "vi": {"C": "tạo", "R": "đọc", "U": "sửa", "D": "xoá", "W": "ghi", "migrate": "di trú"},
    "en": {"C": "create", "R": "read", "U": "update", "D": "delete", "W": "write", "migrate": "migrate"},
}
_EXTERNAL = {
    "vi": {"route": "Máy khách HTTP", "cli": "Người dùng dòng lệnh", "event": "Nguồn sự kiện", "main": "Người dùng", "root": "Người dùng"},
    "en": {"route": "HTTP client", "cli": "Command-line user", "event": "Event source", "main": "User", "root": "User"},
}
_TEXT = {
    "vi": {
        "db": "CSDL",
        "root": "Gốc dự án",
        "steps": "bước ẩn",
        "head_seq": "NexGraph: luồng truy cập dữ liệu (suy ra từ mã nguồn, không phải đặc tả)",
        "head_dfd": "NexGraph: sơ đồ luồng dữ liệu. Tác nhân suy ra từ loại điểm vào, tiến trình theo module tính năng (suy ra)",
        "head_dfd0": "NexGraph: sơ đồ luồng dữ liệu mức 0 (ngữ cảnh): toàn hệ thống và cơ sở dữ liệu. Tác nhân suy ra từ loại điểm vào",
        "head_dfd2": "NexGraph: sơ đồ luồng dữ liệu mức 2 của «{name}»: mỗi tiến trình là một điểm vào (suy ra từ mã nguồn)",
        "system": "Hệ thống",
        "database": "Cơ sở dữ liệu ({n} bảng)",
        "cut": "đang hiện {a}/{b} tiến trình và {c}/{d} kho dữ liệu",
        "hidden": "còn ẩn {n} thông điệp",
    },
    "en": {
        "db": "DB",
        "root": "Project root",
        "steps": "hidden steps",
        "head_seq": "NexGraph: data access flow (inferred from source code, not a specification)",
        "head_dfd": "NexGraph: data flow diagram. Actors inferred from entry kind, processes grouped by feature module (inferred)",
        "head_dfd0": "NexGraph: level 0 (context) data flow diagram: the whole system and its database. Actors inferred from entry kind",
        "head_dfd2": "NexGraph: level 2 data flow diagram of \"{name}\": each process is one entry point (inferred from source code)",
        "system": "System",
        "database": "Database ({n} tables)",
        "cut": "showing {a}/{b} processes and {c}/{d} data stores",
        "hidden": "{n} more messages hidden",
    },
}


def _esc(text: str | None) -> str:
    """Làm sạch một nhãn từ mã nguồn để chèn vào Mermaid (xem docstring module)."""
    flat = re.sub(r"\s+", " ", text or "").strip()
    # Một lượt duy nhất (không thay lần lượt) để thực thể vừa sinh ra không bị thay tiếp; `#<mã>;` là thực thể số của Mermaid.
    return re.sub(r'[#;<>"%]', lambda m: f"#{ord(m.group())};", flat)


def _verbs(ops: list[str], lang: str) -> str:
    words = _OP_WORD[lang]
    return f"{' + '.join(words[o] for o in ops)} ({' '.join(ops)})" if ops else ""


def _db_label(msg: dict[str, Any], lang: str, *, merged: bool) -> str:
    base = _OP_WORD[lang]["migrate"] if msg["kind"] == "migrate" else _verbs(msg["ops"], lang)
    if msg.get("weak"):
        base += " ~"
    return f"{base} {msg['table_label']}" if merged else base


def render_sequence_mermaid(detail: dict[str, Any], *, lang: Literal["vi", "en"] = "vi") -> str:
    """`DbAccessFlow` → `sequenceDiagram`. Lifeline và thông điệp giữ đúng thứ tự giao diện."""
    text = _TEXT[lang]
    alias: dict[str, str] = {}
    lines = ["sequenceDiagram", f"    %% {_esc(text['head_seq'])}", f"    %% {_esc(detail['flow']['name'])}"]
    for i, life in enumerate(detail["lifelines"]):
        alias[life["id"]] = f"P{i}"
        if life["kind"] == "db":
            name = text["db"] if not life["label"] else f"{text['db']}: {life['label']}"
        else:
            name = life["label"]
        lines.append(f"    participant P{i} as {_esc(name)}")
    merged = any(life["id"] == "D" for life in detail["lifelines"])
    for msg in detail["messages"]:
        if msg["kind"] == "call":
            label = msg["label"]
            if msg["collapsed"]:
                label += f" (+{msg['collapsed']} {text['steps']})"
        else:
            label = _db_label(msg, lang, merged=merged)
        lines.append(f"    {alias[msg['from']]}->>{alias[msg['to']]}: {_esc(label)}")
    if detail["stats"]["messages_hidden"]:
        lines.append(f"    %% {_esc(text['hidden'].format(n=detail['stats']['messages_hidden']))}")
    return "\n".join(lines) + "\n"


def cap_dfd(dfd: dict[str, Any]) -> dict[str, Any]:
    """Lấy `MAX_PROCESSES` tiến trình đông luồng nhất và `MAX_STORES` kho chúng chạm nhiều nhất; cạnh ngoài tập đó bị bỏ."""
    procs = dfd["processes"][:MAX_PROCESSES]
    proc_ids = {p["id"] for p in procs}
    edges = [f for f in dfd["flows"] if f["process"] in proc_ids]
    weight: dict[str, int] = {}
    for f in edges:
        weight[f["store"]] = weight.get(f["store"], 0) + f["flows"]
    order = {s["id"]: i for i, s in enumerate(dfd["stores"])}
    top = sorted(weight, key=lambda t: (-weight[t], order[t]))[:MAX_STORES]
    keep = set(top)
    stores = [s for s in dfd["stores"] if s["id"] in keep]
    return {
        **dfd,
        "processes": procs,
        "stores": stores,
        "flows": [f for f in edges if f["store"] in keep],
        "entries": [e for e in dfd["entries"] if e["to"] in proc_ids],
    }


def render_dfd_mermaid(dfd: dict[str, Any], *, lang: Literal["vi", "en"] = "vi") -> str:
    """`DbDfd` (mức 0, 1 hoặc 2) → `flowchart LR` (đã áp `cap_dfd`)."""
    text = _TEXT[lang]
    view = cap_dfd(dfd)
    level = dfd.get("level", 1)
    if level == 0:
        head = text["head_dfd0"]
    elif level == 2:
        head = text["head_dfd2"].format(name=(dfd.get("parent") or {}).get("label") or text["root"])
    else:
        head = text["head_dfd"]
    lines = ["flowchart LR", f"    %% {_esc(head)}"]
    if len(view["processes"]) < len(dfd["processes"]) or len(view["stores"]) < len(dfd["stores"]):
        cut = text["cut"].format(a=len(view["processes"]), b=len(dfd["processes"]), c=len(view["stores"]), d=len(dfd["stores"]))
        lines.append(f"    %% {_esc(cut)}")
    used_ext = {e["from"] for e in view["entries"]}
    ids: dict[str, str] = {}
    for i, ext in enumerate(e for e in dfd["externals"] if e["id"] in used_ext):
        ids[ext["id"]] = f"E{i}"
        lines.append(f'    E{i}["{_esc(ext.get("name") or _EXTERNAL[lang][ext["kind"]])}"]')
    for i, proc in enumerate(view["processes"]):
        ids[proc["id"]] = f"P{i}"
        fallback = text["system"] if proc["source"] == "system" else text["root"]
        name = proc["label"] or fallback
        if proc.get("number"):
            name = f"{proc['number']} {name}"
        lines.append(f'    P{i}(["{_esc(name)}"])')
    for i, store in enumerate(view["stores"]):
        ids[store["id"]] = f"S{i}"
        name = text["database"].format(n=dfd["stats"]["stores"]) if store["kind"] == "database" else store.get("display") or store["full_name"]
        lines.append(f'    S{i}[("{_esc(name)}")]')
    for entry in view["entries"]:
        lines.append(f"    {ids[entry['from']]} --> {ids[entry['to']]}")
    for flow in view["flows"]:
        words = _OP_WORD[lang]["migrate"] if flow["direction"] == "migrate" else _verbs(flow["ops"], lang)
        label = _esc(words + (" ~" if flow["weak"] else ""))
        proc, store = ids[flow["process"]], ids[flow["store"]]
        lines.append(f'    {store} -->|"{label}"| {proc}' if flow["direction"] == "read" else f'    {proc} -->|"{label}"| {store}')
    return "\n".join(lines) + "\n"


def export_flow_mermaid(
    content: str,
    project_name: str,
    *,
    kind: Literal["mermaid-seq", "mermaid-dfd"],
    tables: int,
    flow_id: int | None = None,
    out_dir: Path | None = None,
    variant: str = "",
) -> dict[str, Any]:
    """Cùng hình dạng kết quả với `export_db_schema` để giao diện dùng chung một luồng thông báo.

    `variant` chỉ dành cho DFD ngoài mức 1 (`level0`, `level2-<tiến trình>`) để tệp mức khác nhau không đè lên nhau."""
    written: list[str] = []
    if out_dir is not None:
        dfd_stem = f"{_slugify(project_name)}-dfd" + (f"-{_slugify(variant)}" if variant else "")
        stem = f"{_slugify(project_name)}-flow-{flow_id}" if kind == "mermaid-seq" else dfd_stem
        out_path = Path(out_dir) / f"{stem}.mmd"
        with out_path.open("w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        written.append(str(out_path))
    return {
        "path": written[0] if written else "",
        "format": kind,
        "theme": "light",
        "bytes": len(content.encode("utf-8")),
        "tables": tables,
        "files": written,
        "content": content,
    }
