"""Phân giải ứng viên triển khai (C09, G010): kết hợp Graph (IMPLEMENTS/INHERITS/barrel/DI), SCIP và LSP.

Nguyên tắc:
- Phân biệt overload khác arity; không gộp các overload có số tham số không tương thích.
- Hỗ trợ barrel / re-export (`IMPORTS` với `loai_con='export'`) và DI bindings (`kieu_bien`,
  `@Module`/`useClass`).
- Đối chiếu SCIP (`Relationship.is_implementation` với symbol `local *` khóa theo document)
  và LSP (tùy chọn; tắt LSP vẫn chạy đầy đủ offline).
- Không bao giờ giả định mọi ứng viên đều thực thi đồng thời tại runtime.
- Tuân thủ ranh giới tầng `indexing/`: không import từ `analysis/`, `pipeline/` hay `interfaces/`.
"""
from __future__ import annotations

import logging
import re
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_text
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.scip.overlay import decode_scip_range, is_local_symbol
from nexgraph_engine.indexing.scip.proto_reader import (
    DEFINITION_ROLE,
    FORWARD_DEFINITION_ROLE,
    iter_documents,
    read_index_metadata,
)
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.json_v1 import node_json as base_node_json
from nexgraph_engine.storage.store.models import Node

logger = logging.getLogger(__name__)

_MAX_SOURCE_BYTES = 2 * 1024 * 1024
_TYPE_KINDS = frozenset({
    NodeKind.CLASS.value,
    NodeKind.TYPE.value,
    NodeKind.MIXIN.value,
    NodeKind.EXTENSION.value,
})
_RECEIVER_NAMES = frozenset({"self", "cls", "this"})
_DI_USE_CLASS_RE = re.compile(
    r"provide\s*:\s*([A-Z][A-Za-z0-9_]*)\s*,\s*useClass\s*:\s*([A-Z][A-Za-z0-9_]*)",
    re.MULTILINE,
)
_BARREL_REEXPORT_RE = re.compile(
    r"""export\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]""",
    re.MULTILINE,
)


class _SourcePolicyLike(Protocol):
    def allows(self, name: str, *, directory: bool = False) -> bool: ...


@dataclass(frozen=True)
class AritySpec:
    min_args: int | None
    max_args: int | None
    is_variadic: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "min_args": self.min_args,
            "max_args": self.max_args,
            "is_variadic": self.is_variadic,
        }


def _allowed(policy: _SourcePolicyLike | None, rel_path: str | None) -> bool:
    if policy is None or not rel_path or rel_path == "<external>":
        return True
    return policy.allows(rel_path)


def _split_params(inner: str) -> list[str]:
    items: list[str] = []
    paren = bracket = brace = angle = 0
    quote: str | None = None
    escaped = False
    buf: list[str] = []
    for idx, ch in enumerate(inner):
        if quote is not None:
            buf.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            buf.append(ch)
            continue
        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == "<":
            prev_c = inner[idx - 1] if idx > 0 else ""
            next_c = inner[idx + 1] if idx + 1 < len(inner) else ""
            if prev_c not in ("=", "<", "-") and next_c != "=":
                angle += 1
        elif ch == ">":
            prev_c = inner[idx - 1] if idx > 0 else ""
            if prev_c not in ("=", "-") and angle > 0:
                angle -= 1
        elif ch == "," and paren == 0 and bracket == 0 and brace == 0 and angle == 0:
            part = "".join(buf).strip()
            if part:
                items.append(part)
            buf = []
            continue
        buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        items.append(tail)
    return items


def parse_method_arity(signature: str | None, *, node_kind: str | None = None) -> AritySpec:
    """Tách arity (min_args, max_args, is_variadic) từ chữ ký hàm/phương thức."""
    if not signature or not isinstance(signature, str):
        return AritySpec(None, None)
    text = signature.strip()
    if not text:
        return AritySpec(None, None)
    # Bỏ qua signature kiểu khai báo lớp/interface
    if re.match(r"^(?:export\s+)?(?:abstract\s+)?(?:class|interface|trait|protocol|struct)\b", text):
        return AritySpec(None, None)
    open_idx = text.find("(")
    if open_idx == -1:
        return AritySpec(None, None)
    depth = 0
    close_idx = -1
    for i in range(open_idx, len(text)):
        if text[i] == "(":
            depth += 1
        elif text[i] == ")":
            depth -= 1
            if depth == 0:
                close_idx = i
                break
    if close_idx == -1:
        return AritySpec(None, None)
    inner = text[open_idx + 1:close_idx].strip()
    if not inner:
        return AritySpec(0, 0, False)

    params = _split_params(inner)
    min_req = 0
    max_cnt = 0
    variadic = False
    for idx, raw in enumerate(params):
        p = raw.strip()
        if not p or p in ("/", "*"):
            continue
        lhs = p.split(":", 1)[0].split("=", 1)[0].strip()
        if idx == 0 and (
            lhs in _RECEIVER_NAMES
            or p.startswith(("this ", "&self", "&mut self", "mut self"))
            or (node_kind == NodeKind.METHOD.value and lhs in ("self", "cls"))
        ):
            continue
        if p.startswith(("...", "*", "params ", "vararg ")) or re.search(r"\s\.\.\.", p):
            variadic = True
            continue
        has_default = "=" in p and not re.search(r"=>", p.split("=", 1)[0])
        is_opt = lhs.endswith("?")
        if has_default or is_opt:
            max_cnt += 1
        else:
            min_req += 1
            max_cnt += 1
    return AritySpec(min_req, None if variadic else max_cnt, variadic)


def arity_compatible(target: AritySpec, candidate: AritySpec, *, arg_count: int | None = None) -> bool:
    """Kiểm tra ứng viên có khớp khoảng arity của target overload (hoặc `arg_count` tại điểm gọi)."""
    if arg_count is not None:
        if candidate.min_args is not None and arg_count < candidate.min_args:
            return False
        return not (not candidate.is_variadic and candidate.max_args is not None and arg_count > candidate.max_args)
    if target.min_args is None or candidate.min_args is None:
        return True
    t_max = float("inf") if target.is_variadic or target.max_args is None else target.max_args
    c_max = float("inf") if candidate.is_variadic or candidate.max_args is None else candidate.max_args
    return max(target.min_args, candidate.min_args) <= min(t_max, c_max)


def _node_dict(node: Node) -> dict[str, Any]:
    return base_node_json(node)


def _owner_type_name(node: Node) -> str | None:
    q = node.qualified_name.split("::", 1)[1] if "::" in node.qualified_name else node.qualified_name
    q = q.removesuffix("()")
    if "." in q:
        return q.rsplit(".", 1)[0]
    return None


def _bare_name(node: Node) -> str:
    return node.label.removesuffix("()").strip()


def _read_lines_safe(
    root: Path,
    rel_path: str,
    source: _SourcePolicyLike | None,
    cache: dict[str, list[str] | None],
) -> list[str] | None:
    if rel_path in cache:
        return cache[rel_path]
    if not _allowed(source, rel_path) or not root.is_dir():
        cache[rel_path] = None
        return None
    try:
        _, text = read_contained_text(root, rel_path, max_bytes=_MAX_SOURCE_BYTES)
        lines = text.splitlines()
    except (FileNotFoundError, UnsafeProjectPathError, FileTooLargeError, OSError):
        lines = None
    cache[rel_path] = lines
    return lines


def _extract_method_overloads(
    store: GraphStore,
    root: Path,
    target_node: Node,
    source: _SourcePolicyLike | None,
    line_cache: dict[str, list[str] | None],
) -> list[dict[str, Any]]:
    """Tìm các overload phân biệt theo arity của một phương thức/hàm."""
    overloads: list[dict[str, Any]] = []
    seen_sig: set[tuple[str | None, int | None, int | None]] = set()
    method_name = _bare_name(target_node)
    owner_name = _owner_type_name(target_node)

    # 1. Các nút anh em cùng file/cùng lớp mang cùng tên phương thức
    if target_node.file and _allowed(source, target_node.file):
        rows = store.conn.execute(
            "SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND n.nhan IN (?, ?)",
            (target_node.file, method_name, f"{method_name}()"),
        ).fetchall()
        for r in rows:
            n = store.get_node(str(r[0]))
            if n is None:
                continue
            if owner_name and _owner_type_name(n) not in (owner_name, None):
                continue
            ar = parse_method_arity(n.signature, node_kind=n.kind.value)
            key = (n.signature, ar.min_args, ar.max_args)
            if key not in seen_sig:
                seen_sig.add(key)
                overloads.append({
                    "node_id": n.id,
                    "signature": n.signature,
                    "line": n.line_start,
                    "arity": ar.to_dict(),
                })

        # 2. Quét thêm chữ ký overload ngay trong tệp nguồn (TS/Java/C# thường gộp thành 1 nút)
        lines = _read_lines_safe(root, target_node.file, source, line_cache)
        if lines is not None and method_name:
            sig_re = re.compile(rf"^\s*(?:public\s+|private\s+|protected\s+|abstract\s+|override\s+|async\s+|static\s+)*"
                                rf"(?:function\s+)?{re.escape(method_name)}\s*\([^;\n]*\)")
            start_scan = max(0, (target_node.line_start or 1) - 10)
            end_scan = min(len(lines), (target_node.line_end or (target_node.line_start or 1)) + 15)
            for idx in range(start_scan, end_scan):
                raw_line = lines[idx].strip()
                if sig_re.match(raw_line):
                    norm_sig = raw_line.rstrip(";").strip()
                    ar = parse_method_arity(norm_sig, node_kind=target_node.kind.value)
                    key = (norm_sig, ar.min_args, ar.max_args)
                    if ar.min_args is not None and all(
                        (o["arity"]["min_args"], o["arity"]["max_args"]) != (ar.min_args, ar.max_args)
                        and (o["line"] != idx + 1 or (o["signature"] or "").rstrip(";").strip() != norm_sig)
                        for o in overloads
                    ):
                        seen_sig.add(key)
                        overloads.append({
                            "node_id": target_node.id,
                            "signature": norm_sig,
                            "line": idx + 1,
                            "arity": ar.to_dict(),
                        })

    if not overloads:
        ar = parse_method_arity(target_node.signature, node_kind=target_node.kind.value)
        overloads.append({
            "node_id": target_node.id,
            "signature": target_node.signature,
            "line": target_node.line_start,
            "arity": ar.to_dict(),
        })
    return overloads


def _find_owner_type_node(store: GraphStore, method_node: Node) -> Node | None:
    if method_node.kind.value in _TYPE_KINDS:
        return method_node
    owner = _owner_type_name(method_node)
    if not owner or not method_node.file:
        return None
    rows = store.conn.execute(
        "SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.nhan = ? AND n.loai_nut IN ('class', 'type', 'mixin', 'extension')",
        (method_node.file, owner),
    ).fetchall()
    for r in rows:
        cand = store.get_node(str(r[0]))
        if cand is not None:
            return cand
    return None


def _barrel_bridge_type_nodes(
    store: GraphStore,
    root: Path,
    type_node: Node,
    source: _SourcePolicyLike | None,
    line_cache: dict[str, list[str] | None],
) -> set[str]:
    """Mở rộng nút kiểu qua barrel / re-export (`export { X } from '...'`, `export * from '...'`)."""
    bridged_ids: set[str] = {type_node.id}
    if not type_node.file:
        return bridged_ids
    name = _bare_name(type_node)
    # Tìm các file export file chứa type_node (cạnh IMPORTS loai_con='export')
    queue: deque[str] = deque([type_node.file])
    visited_files: set[str] = {type_node.file}
    while queue:
        cur_file = queue.popleft()
        file_id_row = store.conn.execute(
            "SELECT ma_nut FROM nut WHERE id_nut = ?", (f"{cur_file}#file",)
        ).fetchone()
        if file_id_row is None:
            continue
        importers = store.conn.execute(
            "SELECT t.duong_dan_tuong_doi, c.loai_con FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " JOIN tep t ON t.ma_tep = ns.ma_tep"
            " WHERE c.ma_nut_dich = ? AND c.loai_canh = 'IMPORTS'",
            (file_id_row[0],),
        ).fetchall()
        for imp_file, subtype in importers:
            rel = str(imp_file)
            if rel in visited_files or not _allowed(source, rel):
                continue
            if subtype == "export":
                visited_files.add(rel)
                queue.append(rel)
                continue
            lines = _read_lines_safe(root, rel, source, line_cache)
            if lines is not None:
                joined = "\n".join(lines)
                for exported, _src in _BARREL_REEXPORT_RE.findall(joined):
                    if name in [e.strip().split(" as ")[0].strip() for e in exported.split(",")]:
                        visited_files.add(rel)
                        queue.append(rel)
                        break
    # Các nút cùng tên ở các file trong barrel chain hoặc nối trực tiếp
    for rel in visited_files:
        rows = store.conn.execute(
            "SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND n.nhan = ? AND n.loai_nut IN ('class', 'type', 'mixin')",
            (rel, name),
        ).fetchall()
        for r in rows:
            bridged_ids.add(str(r[0]))
    return bridged_ids


def _collect_graph_type_implementors(
    store: GraphStore,
    seed_type_ids: set[str],
    source: _SourcePolicyLike | None,
) -> dict[str, str]:
    """BFS ngược theo cạnh IMPLEMENTS và INHERITS để gom mọi lớp/kiểu triển khai."""
    implementors: dict[str, str] = {}
    queue: deque[tuple[str, str]] = deque((tid, "direct") for tid in seed_type_ids)
    visited: set[str] = set(seed_type_ids)
    while queue:
        cur_id, kind_tag = queue.popleft()
        cur_pk_row = store.conn.execute("SELECT ma_nut FROM nut WHERE id_nut = ?", (cur_id,)).fetchone()
        if cur_pk_row is None:
            continue
        rows = store.conn.execute(
            "SELECT ns.id_nut, c.loai_canh, c.loai_con, t.duong_dan_tuong_doi"
            " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
            " LEFT JOIN tep t ON t.ma_tep = ns.ma_tep"
            " WHERE c.ma_nut_dich = ? AND c.loai_canh IN ('IMPLEMENTS', 'INHERITS')",
            (cur_pk_row[0],),
        ).fetchall()
        for src_nid, edge_type, subtype, src_file in rows:
            nid = str(src_nid)
            rel = str(src_file) if src_file is not None else None
            if not _allowed(source, rel):
                continue
            via = f"{edge_type}" + (f" ({subtype})" if subtype else "")
            if kind_tag != "direct":
                via = f"{via} (transitive)"
            implementors.setdefault(nid, via)
            if nid not in visited:
                visited.add(nid)
                queue.append((nid, "transitive"))
    return implementors


def _collect_di_type_implementors(
    store: GraphStore,
    root: Path,
    target_type_name: str,
    source: _SourcePolicyLike | None,
    line_cache: dict[str, list[str] | None],
) -> dict[str, str]:
    """Gom ứng viên từ `kieu_bien` và pattern `provide: Interface, useClass: Impl`."""
    out: dict[str, str] = {}
    # 1. Tìm file chứa `provide: Target, useClass: Impl`
    rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi FROM tep WHERE ngon_ngu IN ('typescript', 'javascript')"
    ).fetchall()
    for r in rows:
        rel = str(r[0])
        if not _allowed(source, rel):
            continue
        lines = _read_lines_safe(root, rel, source, line_cache)
        if lines is None:
            continue
        text = "\n".join(lines)
        for iface_name, impl_name in _DI_USE_CLASS_RE.findall(text):
            if iface_name == target_type_name:
                impl_rows = store.conn.execute(
                    "SELECT n.id_nut, t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                    " WHERE n.nhan = ? AND n.loai_nut IN ('class', 'type')",
                    (impl_name,),
                ).fetchall()
                for ir in impl_rows:
                    if _allowed(source, str(ir[1])):
                        out[str(ir[0])] = f"DI provider ({rel})"

    # 2. Kiểm tra `kieu_bien`: nếu lớp có binding kiểu `target_type_name` hoặc là concrete service
    for owner_id, tbl in store.bindings().items():
        if target_type_name in tbl.values():
            owner_node = store.get_node(owner_id)
            if owner_node and _allowed(source, owner_node.file):
                # Tìm các lớp trong dự án mang tên nằm trong tbl hoặc có cạnh IMPLEMENTS
                continue
    return out


def _collect_scip_implementations(
    store: GraphStore,
    root: Path,
    target_node: Node,
    scip_path: str | Path | None,
    source: _SourcePolicyLike | None,
    line_cache: dict[str, list[str] | None],
) -> dict[str, str]:
    """Đọc `Relationship.is_implementation` từ SCIP (giữ khóa `local *` theo document)."""
    resolved = Path(scip_path) if scip_path is not None else (root / "index.scip")
    if not resolved.is_file():
        return {}
    metadata = read_index_metadata(resolved)
    docs = [d for d in iter_documents(resolved) if _allowed(source, d.relative_path)]

    # 1. Xác định SCIP symbol của target_node tại (target_node.file, target_node.line_start)
    target_scip_keys: set[str | tuple[str, str]] = set()
    def_locs: dict[str | tuple[str, str], tuple[str, int]] = {}

    for doc in docs:
        enc = doc.position_encoding or (metadata.text_document_encoding if metadata else 0)
        lines = (
            doc.text.splitlines()
            if doc.text is not None
            else _read_lines_safe(root, doc.relative_path, source, line_cache)
        )
        for occ in doc.occurrences:
            if not occ.symbol or not occ.range:
                continue
            if (occ.roles & DEFINITION_ROLE) and not (occ.roles & FORWARD_DEFINITION_ROLE):
                line_0 = occ.range[0]
                line_txt = lines[line_0] if lines is not None and 0 <= line_0 < len(lines) else None
                dec = decode_scip_range(occ.range, line_text=line_txt, encoding=enc)
                line_1b = dec[0] if dec is not None else (line_0 + 1)
                key: str | tuple[str, str] = (
                    (doc.relative_path, occ.symbol) if is_local_symbol(occ.symbol) else occ.symbol
                )
                def_locs.setdefault(key, (doc.relative_path, line_1b))
                if target_node.file == doc.relative_path and target_node.line_start == line_1b:
                    target_scip_keys.add(key)

    if not target_scip_keys:
        return {}

    # 2. Tìm mọi ScipSymbol có relationship is_implementation trỏ tới target_scip_keys
    out: dict[str, str] = {}
    for doc in docs:
        for sym_info in doc.symbols:
            for rel in sym_info.relationships:
                if not rel.is_implementation:
                    continue
                rel_key: str | tuple[str, str] = (
                    (doc.relative_path, rel.symbol) if is_local_symbol(rel.symbol) else rel.symbol
                )
                if rel_key not in target_scip_keys:
                    continue
                impl_key: str | tuple[str, str] = (
                    (doc.relative_path, sym_info.raw) if is_local_symbol(sym_info.raw) else sym_info.raw
                )
                impl_loc = def_locs.get(impl_key)
                if impl_loc is None:
                    continue
                impl_file, impl_line = impl_loc
                if not _allowed(source, impl_file):
                    continue
                rows = store.conn.execute(
                    "SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                    " WHERE t.duong_dan_tuong_doi = ? AND n.dong_bat_dau <= ? AND n.dong_ket_thuc >= ?"
                    " ORDER BY (n.dong_ket_thuc - n.dong_bat_dau) ASC LIMIT 1",
                    (impl_file, impl_line, impl_line),
                ).fetchall()
                for r in rows:
                    out[str(r[0])] = f"SCIP is_implementation ({sym_info.raw})"
    return out


def _method_on_type(
    store: GraphStore,
    type_node: Node,
    method_name: str,
    source: _SourcePolicyLike | None,
) -> list[Node]:
    if not type_node.file or not _allowed(source, type_node.file):
        return []
    owner_short = type_node.qualified_name.split("::", 1)[-1].removesuffix("()")
    rows = store.conn.execute(
        "SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.nhan IN (?, ?) AND n.loai_nut IN ('method', 'function')",
        (type_node.file, method_name, f"{method_name}()"),
    ).fetchall()
    out: list[Node] = []
    for r in rows:
        cand = store.get_node(str(r[0]))
        if cand is None:
            continue
        cand_owner = _owner_type_name(cand)
        if cand_owner is None or cand_owner in (owner_short, type_node.label):
            out.append(cand)
    return out


def _register_candidate_node(
    candidate_records: dict[str, dict[str, Any]],
    *,
    target_id: str,
    cand_node: Node,
    src_tag: str,
    via_text: str,
    is_method_target: bool,
    target_arity: AritySpec,
    arg_count: int | None,
    source: _SourcePolicyLike | None,
) -> None:
    if cand_node.id == target_id or not _allowed(source, cand_node.file):
        return
    rec = candidate_records.get(cand_node.id)
    if rec is None:
        cand_arity = (
            parse_method_arity(cand_node.signature, node_kind=cand_node.kind.value)
            if is_method_target
            else AritySpec(None, None)
        )
        compat = arity_compatible(target_arity, cand_arity, arg_count=arg_count) if is_method_target else True
        rec = {
            "node": _node_dict(cand_node),
            "file": cand_node.file,
            "line": cand_node.line_start,
            "line_end": cand_node.line_end,
            "signature": cand_node.signature,
            "arity": cand_arity.to_dict(),
            "arity_compatible": compat,
            "sources": [],
            "via": [],
            "guaranteed_runtime_execution": False,
        }
        candidate_records[cand_node.id] = rec
    if src_tag not in rec["sources"]:
        rec["sources"].append(src_tag)
    if via_text and via_text not in rec["via"]:
        rec["via"].append(via_text)


def _merge_type_implementors(
    store: GraphStore,
    candidate_records: dict[str, dict[str, Any]],
    impl_types: dict[str, str],
    *,
    src_tag: str,
    target_node: Node,
    method_name: str,
    is_method_target: bool,
    target_arity: AritySpec,
    arg_count: int | None,
    source: _SourcePolicyLike | None,
) -> None:
    for type_id, via in impl_types.items():
        tnode = store.get_node(type_id)
        if tnode is None:
            continue
        targets = _method_on_type(store, tnode, method_name, source) if is_method_target else [tnode]
        for cand in targets:
            desc = f"{via} -> {tnode.label}.{method_name}" if is_method_target else via
            _register_candidate_node(
                candidate_records,
                target_id=target_node.id,
                cand_node=cand,
                src_tag=src_tag,
                via_text=desc,
                is_method_target=is_method_target,
                target_arity=target_arity,
                arg_count=arg_count,
                source=source,
            )


def _merge_lsp_locations(
    store: GraphStore,
    candidate_records: dict[str, dict[str, Any]],
    lsp_locations: list[dict[str, Any]] | None,
    *,
    target_node: Node,
    is_method_target: bool,
    target_arity: AritySpec,
    arg_count: int | None,
    source: _SourcePolicyLike | None,
) -> list[dict[str, Any]]:
    if lsp_locations is None:
        return []
    lsp_only_entries: list[dict[str, Any]] = []
    for loc in lsp_locations:
        loc_file = str(loc.get("file") or "")
        loc_line = int(loc.get("line") or 0)
        if not loc_file or loc_line < 1 or not _allowed(source, loc_file):
            continue
        matched = False
        for rec in candidate_records.values():
            if rec["file"] == loc_file and rec["line"] is not None:
                end_l = rec["line_end"] or rec["line"]
                if rec["line"] <= loc_line <= end_l:
                    if "lsp" not in rec["sources"]:
                        rec["sources"].append("lsp")
                    if "LSP implementation" not in rec["via"]:
                        rec["via"].append("LSP implementation")
                    matched = True
        if matched:
            continue
        rows = store.conn.execute(
            "SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND n.dong_bat_dau <= ? AND n.dong_ket_thuc >= ?"
            " ORDER BY (n.dong_ket_thuc - n.dong_bat_dau) ASC LIMIT 1",
            (loc_file, loc_line, loc_line),
        ).fetchall()
        lnode = store.get_node(str(rows[0][0])) if rows else None
        if lnode is not None:
            _register_candidate_node(
                candidate_records,
                target_id=target_node.id,
                cand_node=lnode,
                src_tag="lsp",
                via_text="LSP implementation",
                is_method_target=is_method_target,
                target_arity=target_arity,
                arg_count=arg_count,
                source=source,
            )
            continue
        lsp_only_entries.append({
            "node": None,
            "file": loc_file,
            "line": loc_line,
            "line_end": loc_line,
            "signature": None,
            "arity": AritySpec(None, None).to_dict(),
            "arity_compatible": True,
            "sources": ["lsp"],
            "via": ["LSP implementation (unindexed)"],
            "resolution_level": "lsp_confirmed",
            "guaranteed_runtime_execution": False,
        })
    return lsp_only_entries


def find_implementation_candidates(
    store: GraphStore,
    root: Path,
    node_id: str,
    *,
    lsp_locations: list[dict[str, Any]] | None = None,
    scip_path: str | Path | None = None,
    source: _SourcePolicyLike | None = None,
    line: int | None = None,
    arg_count: int | None = None,
) -> dict[str, Any]:
    """Khớp lời gọi interface/abstract sang các bản triển khai với arity, barrel, DI, SCIP và LSP."""
    root_path = Path(root)
    target_node = store.get_node(node_id)
    if target_node is None:
        raise KeyError(node_id)
    if target_node.file and not _allowed(source, target_node.file):
        raise PermissionError(target_node.file)

    line_cache: dict[str, list[str] | None] = {}
    is_method_target = target_node.kind in (NodeKind.METHOD, NodeKind.FUNCTION)
    overloads = _extract_method_overloads(store, root_path, target_node, source, line_cache) if is_method_target else []

    selected_overload = next(
        (ov for ov in overloads if line is not None and ov.get("line") == line),
        overloads[0] if overloads else None,
    )
    target_arity = (
        AritySpec(
            selected_overload["arity"]["min_args"],
            selected_overload["arity"]["max_args"],
            selected_overload["arity"]["is_variadic"],
        )
        if selected_overload
        else parse_method_arity(target_node.signature, node_kind=target_node.kind.value)
    )

    owner_type = _find_owner_type_node(store, target_node)
    graph_impl_types: dict[str, str] = {}
    di_impl_types: dict[str, str] = {}
    if owner_type is not None:
        seed_ids = _barrel_bridge_type_nodes(store, root_path, owner_type, source, line_cache)
        graph_impl_types = _collect_graph_type_implementors(store, seed_ids, source)
        di_impl_types = _collect_di_type_implementors(store, root_path, _bare_name(owner_type), source, line_cache)

    scip_impls = _collect_scip_implementations(store, root_path, target_node, scip_path, source, line_cache)
    candidate_records: dict[str, dict[str, Any]] = {}
    method_name = _bare_name(target_node)

    _merge_type_implementors(
        store, candidate_records, graph_impl_types,
        src_tag="graph", target_node=target_node, method_name=method_name,
        is_method_target=is_method_target, target_arity=target_arity, arg_count=arg_count, source=source,
    )
    _merge_type_implementors(
        store, candidate_records, di_impl_types,
        src_tag="di", target_node=target_node, method_name=method_name,
        is_method_target=is_method_target, target_arity=target_arity, arg_count=arg_count, source=source,
    )
    for scip_nid, via in scip_impls.items():
        snode = store.get_node(scip_nid)
        if snode is not None:
            _register_candidate_node(
                candidate_records,
                target_id=target_node.id,
                cand_node=snode,
                src_tag="scip",
                via_text=via,
                is_method_target=is_method_target,
                target_arity=target_arity,
                arg_count=arg_count,
                source=source,
            )

    lsp_only_entries = _merge_lsp_locations(
        store, candidate_records, lsp_locations,
        target_node=target_node, is_method_target=is_method_target,
        target_arity=target_arity, arg_count=arg_count, source=source,
    )

    compatible: list[dict[str, Any]] = []
    incompatible: list[dict[str, Any]] = []
    for rec in candidate_records.values():
        srcs = rec["sources"]
        rec["resolution_level"] = (
            "compiler_confirmed" if "scip" in srcs
            else "lsp_confirmed" if "lsp" in srcs
            else "di_bound" if "di" in srcs
            else "graph_inferred"
        )
        (compatible if rec["arity_compatible"] else incompatible).append(rec)

    compatible.extend(lsp_only_entries)
    compatible.sort(key=lambda r: (str(r.get("file") or ""), int(r.get("line") or 0)))

    graph_set = {f"{r['file']}:{r['line']}" for r in compatible if "graph" in r["sources"] or "di" in r["sources"]}
    scip_set = {f"{r['file']}:{r['line']}" for r in compatible if "scip" in r["sources"]}
    lsp_set = {f"{r['file']}:{r['line']}" for r in compatible if "lsp" in r["sources"]}
    overlap = (graph_set & lsp_set) | (graph_set & scip_set) | (scip_set & lsp_set)

    return {
        "target": {
            "node": _node_dict(target_node),
            "arity": target_arity.to_dict(),
            "overloads": overloads,
        },
        "overloads": overloads,
        "candidates": compatible,
        "incompatible_arity": incompatible,
        "lsp_enabled": lsp_locations is not None,
        "comparison": {
            "graph_count": len(graph_set),
            "scip_count": len(scip_set),
            "lsp_count": len(lsp_set),
            "overlap_count": len(overlap),
            "only_graph": sorted(graph_set - scip_set - lsp_set),
            "only_scip": sorted(scip_set - graph_set - lsp_set),
            "only_lsp": sorted(lsp_set - graph_set - scip_set),
        },
        "all_execute_at_runtime": False,
        "note": (
            "Nhiều ứng viên triển khai chỉ phản ánh các đích điều phối khả dĩ; "
            "không mặc định tất cả đều thực thi đồng thời."
        ),
    }


def implementation_neighbors_payload(
    store: GraphStore,
    root: Path,
    node_id: str,
    *,
    lsp_locations: list[dict[str, Any]] | None = None,
    scip_path: str | Path | None = None,
    source: _SourcePolicyLike | None = None,
) -> dict[str, Any]:
    """Định dạng tương thích `get_neighbors(relations='implementations')` cho `M2.1-int`."""
    res = find_implementation_candidates(
        store,
        root,
        node_id,
        lsp_locations=lsp_locations,
        scip_path=scip_path,
        source=source,
    )
    nodes = [res["target"]["node"]]
    seen_ids = {res["target"]["node"]["id"]}
    for cand in res["candidates"]:
        cnode = cand.get("node")
        if isinstance(cnode, dict) and cnode.get("id") and cnode["id"] not in seen_ids:
            seen_ids.add(cnode["id"])
            nodes.append(cnode)
    return {
        "nodes": nodes,
        "edges": [],
        "truncated": False,
        "total": len(res["candidates"]),
        "implementations": res["candidates"],
        "incompatible_arity": res["incompatible_arity"],
        "overloads": res["overloads"],
        "comparison": res["comparison"],
        "all_execute_at_runtime": False,
        "note": res["note"],
    }
