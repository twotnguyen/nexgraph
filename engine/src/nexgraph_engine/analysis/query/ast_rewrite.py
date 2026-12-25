"""Xem trước tái cấu trúc AST/CST hoàn toàn trong RAM (`G039 G08`).

Thiết kế cho `analysis.query`:
- Tuyệt đối 0 ghi đĩa (`in_memory_only=True`, `files_written=0`).
- Hỗ trợ `action = 'rewrite' | 'rename' | 'move'`, bảo toàn nguyên vẹn EOL (`\\r\\n` / `\\n`) và UTF-8 BOM.
- Truy định nghĩa + tham chiếu từ `graph.db` + Tree-sitter/AST, gom các hunk phụ thuộc vào
  `required_groups` (không gộp nhầm tệp độc lập `C` vào nhóm bắt buộc `A+B`).
- Kiểm tra lỗi cú pháp sau rewrite trong RAM (`parse_issues`), dự phóng đồ thị vào SQLite `:memory:`
  để kiểm tra vi phạm luật kiến trúc `G035` (`arch_violations`) và vòng phụ thuộc mới (`new_cycles`).
- Fail-closed (`blocked=True`, `stopped=True`) khi phát hiện trùng tên đích (`name_collision`),
  khớp/tham chiếu mơ hồ (`ambiguous_match`/`ambiguous_reference`), lệch phiên bản (`stale_revision`),
  lỗi cú pháp sau sửa, hoặc đường dẫn bị `SourcePolicy`/protected chặn (`protected_path`).
"""
from __future__ import annotations

import ast
import difflib
import hashlib
import posixpath
import re
import sqlite3
import stat
from collections import defaultdict, deque
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Literal

import tree_sitter
import tree_sitter_language_pack as _tlp

from nexgraph_engine.analysis.arch.arch_rules import check_arch_rules, validate_arch_rule_set
from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.policy import (
    MAX_MODEL_SOURCE_BYTES,
    SourcePolicy,
    safe_project_path,
)
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.core.ids import EXTERNAL_FILE, file_node_id
from nexgraph_engine.core.paths import FileTooLargeError, UnsafeProjectPathError, read_contained_bytes
from nexgraph_engine.core.schema.db import connect_sqlite, load_sql
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.indexing.ts_runtime import get_parser as _core_ts_parser
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore
from nexgraph_engine.storage.store.graph_store import GraphStore

_SgRoot: Any = None
try:
    from ast_grep_py import SgRoot as _SgRootImported

    _SgRoot = _SgRootImported
except Exception:  # pragma: no cover
    _SgRoot = None

AstRewriteAction = Literal["rewrite", "rename", "move"]
SUPPORTED_REWRITE_ACTIONS = ("rewrite", "rename", "move")

_SUPPORTED_AST_LANGS = frozenset({
    "python", "typescript", "tsx", "javascript", "jsx", "java", "go", "rust", "php",
    "csharp", "dart", "c", "cpp", "ruby", "html", "json", "yaml", "kotlin", "swift",
    "scala", "lua", "css", "bash",
})
_LANG_ALIASES = {
    "py": "python", "ts": "typescript", "js": "javascript", "rs": "rust", "golang": "go",
    "c_sharp": "csharp", "c#": "csharp", "cs": "csharp", "cxx": "cpp", "c++": "cpp",
    "yml": "yaml", "htm": "html", "sh": "bash", "shell": "bash",
}
_EXT_TO_LANG = {
    ".py": "python", ".pyi": "python",
    ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx",
    ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "jsx",
    ".java": "java", ".go": "go", ".rs": "rust", ".php": "php", ".cs": "csharp",
    ".dart": "dart", ".c": "c", ".h": "c",
    ".cpp": "cpp", ".cc": "cpp", ".cxx": "cpp", ".hpp": "cpp", ".hh": "cpp", ".hxx": "cpp",
    ".rb": "ruby", ".html": "html", ".htm": "html", ".json": "json",
    ".yaml": "yaml", ".yml": "yaml", ".kt": "kotlin", ".kts": "kotlin",
    ".swift": "swift", ".scala": "scala", ".sc": "scala", ".lua": "lua",
    ".css": "css", ".sh": "bash", ".bash": "bash",
}
_CORE_TS_LANGS = frozenset({
    "python", "typescript", "tsx", "javascript", "jsx", "go", "rust", "java", "c", "cpp", "csharp", "json",
})
_TLP_LANG_MAP = {"csharp": "c_sharp"}

_IDENT_TYPES = frozenset({
    "identifier", "type_identifier", "field_identifier", "property_identifier",
    "simple_identifier", "shorthand_property_identifier", "shorthand_property_identifier_pattern",
})
_SKIP_LITERAL_TYPES = frozenset({
    "comment", "line_comment", "block_comment",
    "string", "string_literal", "string_content", "string_fragment",
    "interpreted_string_literal", "raw_string_literal", "char_literal",
})
_DECL_SCOPE_TYPES = frozenset({
    "function_definition", "async_function_definition", "class_definition",
    "function_declaration", "generator_function_declaration", "method_definition",
    "class_declaration", "interface_declaration", "type_alias_declaration",
    "lexical_declaration", "variable_declaration", "method_declaration",
    "struct_item", "function_item", "enum_item",
})
_PY_KEYWORDS = frozenset({
    "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class",
    "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global",
    "if", "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise",
    "return", "try", "while", "with", "yield",
})
_JS_KEYWORDS = frozenset({
    "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
    "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if",
    "import", "in", "instanceof", "let", "new", "null", "return", "super", "switch", "this",
    "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
})

_MULTI_CAP_RE = re.compile(r"\$\$\$([A-Z_][A-Z0-9_]*)")
_SINGLE_CAP_RE = re.compile(r"(?<!\$)\$([A-Z_][A-Z0-9_]*)")
_PLACEHOLDER_LEFTOVER_RE = re.compile(r"\$\$\$[A-Z_][A-Z0-9_]*|(?<!\$)\$[A-Z_][A-Z0-9_]*(?![A-Za-z0-9_])")
_SAFE_IDENT_RE = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")
_DEP_EDGE_EXCLUDE = ("CONTAINS", "DEFINES")
_JS_IMPORT_RE = re.compile(
    r"""(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)"""
)
_CALL_RE = re.compile(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*\(")


@dataclass
class _RamFile:
    rel: str
    raw_bytes: bytes
    has_bom: bool
    text: str
    eol: Literal["CRLF", "LF", "MIXED"]
    line_sep: str
    sha256: str
    lang: str | None


@dataclass
class _SymbolDef:
    node_id: str
    kind: str
    label: str
    qualified_name: str
    file: str
    line_start: int | None
    line_end: int | None


@dataclass
class _RefEdge:
    caller_file: str
    caller_id: str
    edge_type: str
    confidence: str
    line: int | None
    col: int | None


def _normalize_lang_opt(lang: str | None) -> str | None:
    if not lang:
        return None
    key = _LANG_ALIASES.get(lang.strip().lower(), lang.strip().lower())
    if key not in _SUPPORTED_AST_LANGS:
        raise ValueError(f"Ngôn ngữ ast-grep không hỗ trợ: {lang!r}")
    return key


def _lang_for_file(rel: str, graph_lang: str | None = None, explicit: str | None = None) -> str | None:
    if explicit:
        return _normalize_lang_opt(explicit)
    ext = PurePosixPath(rel).suffix.lower()
    if ext in _EXT_TO_LANG:
        return _EXT_TO_LANG[ext]
    if graph_lang:
        low = graph_lang.strip().lower()
        return low if low in _SUPPORTED_AST_LANGS else None
    return None


def _normalize_rel_input(raw: str) -> str:
    if not isinstance(raw, str) or not raw.strip() or "\0" in raw:
        raise ValueError(f"Đường dẫn tương đối không hợp lệ: {raw!r}")
    if "\\" in raw or PureWindowsPath(raw).drive:
        raise ValueError(f"Đường dẫn tương đối không hợp lệ: {raw!r}")
    cleaned = raw.strip()
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    pure = PurePosixPath(cleaned)
    if not pure.parts or pure.is_absolute() or ".." in pure.parts:
        raise ValueError(f"Đường dẫn thoát biên dự án: {raw!r}")
    return pure.as_posix()


def _detect_eol(text: str) -> tuple[Literal["CRLF", "LF", "MIXED"], str]:
    crlf = text.count("\r\n")
    lf_total = text.count("\n")
    lf_only = lf_total - crlf
    if crlf > 0 and lf_only == 0:
        return "CRLF", "\r\n"
    if crlf > 0 and lf_only > 0:
        return "MIXED", "\r\n" if crlf >= lf_only else "\n"
    return "LF", "\n"


def _is_protected_lexical(rel: str) -> bool:
    parts = tuple(p.lower() for p in PurePosixPath(rel).parts)
    for part in parts:
        if part in {".git", ".nexgraph", ".npmrc", ".netrc", ".kube"}:
            return True
        if part.startswith((".env", "credentials", "id_rsa", "id_ed25519")):
            return True
        if part.endswith((".pem", ".key")):
            return True
    return False


def _is_path_allowed(root: Path, rel: str, source: SourcePolicy | None) -> tuple[bool, str | None]:
    if _is_protected_lexical(rel):
        return False, f"Đường dẫn bị chặn bảo vệ: {rel}"
    try:
        safe_project_path(root, rel)
    except ApiError as exc:
        return False, exc.message
    if source is not None and not source.allows(rel):
        return False, f"Đường dẫn bị từ chối bởi SourcePolicy: {rel}"
    # Kiểm tra symlink trên các thành phần hiện hữu.
    cur = Path(root).resolve()
    for part in PurePosixPath(rel).parts:
        cur = cur / part
        try:
            st = cur.lstat()
        except FileNotFoundError:
            break
        except OSError as exc:
            return False, f"Không truy cập được {rel} ({type(exc).__name__})"
        if stat.S_ISLNK(st.st_mode):
            return False, f"Từ chối symlink: {rel}"
    return True, None


def _read_ram_file_status(
    root: Path,
    rel: str,
    *,
    source: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
    graph_lang: str | None = None,
    explicit_lang: str | None = None,
) -> tuple[_RamFile | None, str | None, str | None]:
    """Đọc tệp vào RAM và phân biệt rõ `not_found` với lỗi quyền/kích thước/đọc/nhị phân."""
    if text_overrides and rel in text_overrides:
        raw_bytes = text_overrides[rel].encode("utf-8")
    else:
        try:
            if source is not None:
                resolved = source.resolve(rel)
                raw_bytes = source.read(rel, resolved)
            else:
                _, raw_bytes = read_contained_bytes(root, rel, max_bytes=MAX_MODEL_SOURCE_BYTES)
        except FileNotFoundError:
            return None, "not_found", f"Không tìm thấy tệp: {rel}"
        except ApiError as exc:
            kind = "protected_path" if exc.code == "protected_source" else "read_error"
            return None, kind, exc.message
        except UnsafeProjectPathError:
            return None, "protected_path", f"Đường dẫn không hợp lệ hoặc ngoài biên dự án: {rel}"
        except FileTooLargeError:
            return None, "read_error", f"Tệp '{rel}' vượt quá giới hạn kích thước cho phép ({MAX_MODEL_SOURCE_BYTES} byte)"
        except OSError as exc:
            return None, "read_error", f"Không đọc được tệp '{rel}' ({type(exc).__name__})"

    has_bom = raw_bytes.startswith(b"\xef\xbb\xbf")
    body = raw_bytes[3:] if has_bom else raw_bytes
    if b"\x00" in body[:8192]:
        return None, "binary_file", f"Tệp nhị phân không hỗ trợ rewrite văn bản: {rel}"
    text = body.decode("utf-8", errors="replace")
    eol, line_sep = _detect_eol(text)
    return (
        _RamFile(
            rel=rel,
            raw_bytes=raw_bytes,
            has_bom=has_bom,
            text=text,
            eol=eol,
            line_sep=line_sep,
            sha256=hashlib.sha256(raw_bytes).hexdigest(),
            lang=_lang_for_file(rel, graph_lang, explicit_lang),
        ),
        None,
        None,
    )


def _read_ram_file(
    root: Path,
    rel: str,
    *,
    source: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
    graph_lang: str | None = None,
    explicit_lang: str | None = None,
) -> _RamFile | None:
    rf, _, _ = _read_ram_file_status(
        root,
        rel,
        source=source,
        text_overrides=text_overrides,
        graph_lang=graph_lang,
        explicit_lang=explicit_lang,
    )
    return rf


def _encode_ram_bytes(text: str, *, has_bom: bool) -> bytes:
    payload = text.encode("utf-8")
    return (b"\xef\xbb\xbf" + payload) if has_bom else payload


def _parse_tree_bytes(body_bytes: bytes, lang: str) -> tree_sitter.Tree | None:
    try:
        if lang in _CORE_TS_LANGS:
            return _core_ts_parser(lang).parse(body_bytes)
        tlp_name = _TLP_LANG_MAP.get(lang, lang)
        ts_lang = _tlp.get_language(tlp_name)
        return tree_sitter.Parser(ts_lang).parse(body_bytes)
    except Exception:
        return None


def _node_text(body_bytes: bytes, node: tree_sitter.Node) -> str:
    return body_bytes[node.start_byte:node.end_byte].decode("utf-8", errors="replace")


def _compute_base_revision(store: GraphStore, file_map: dict[str, _RamFile]) -> str:
    last_run = store.last_completed_run()
    commit_part = last_run[1] if last_run and last_run[1] else "no_commit"
    digest_items = sorted((rel, rf.sha256) for rel, rf in file_map.items())
    payload = "|".join([commit_part, *(f"{r}:{h}" for r, h in digest_items)])
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _apply_byte_edits(body_bytes: bytes, edits: list[tuple[int, int, str]]) -> str:
    """Áp dụng danh sách `(start_byte, end_byte, replacement_str)` không chồng lấn trong RAM."""
    ordered = sorted(edits, key=lambda e: (e[0], e[1]), reverse=True)
    buf = bytearray(body_bytes)
    prev_start = len(buf) + 1
    for s_b, e_b, rep in ordered:
        if e_b > prev_start:
            raise ValueError("Phát hiện các chỉnh sửa chồng lấn nhau")
        buf[s_b:e_b] = rep.encode("utf-8")
        prev_start = s_b
    return bytes(buf).decode("utf-8", errors="replace")


def _build_hunks_for_file(
    rel: str,
    before: _RamFile,
    after_text: str,
    group_id: str,
) -> tuple[list[dict[str, Any]], bytes]:
    after_bytes = _encode_ram_bytes(after_text, has_bom=before.has_bom)
    if after_bytes == before.raw_bytes:
        return [], after_bytes
    after_sha256 = hashlib.sha256(after_bytes).hexdigest()

    old_raw = before.text.splitlines(keepends=True)
    new_raw = after_text.splitlines(keepends=True)
    sm = difflib.SequenceMatcher(None, old_raw, new_raw)
    groups = [g for g in sm.get_grouped_opcodes(0) if any(op[0] != "equal" for op in g)]

    full_diff = "".join(
        difflib.unified_diff(
            old_raw,
            new_raw,
            fromfile=f"a/{rel}",
            tofile=f"b/{rel}",
            n=3,
        )
    )

    hunks: list[dict[str, Any]] = []
    for idx, ops in enumerate(groups):
        i1 = ops[0][1]
        i2 = ops[-1][2]
        j1 = ops[0][3]
        j2 = ops[-1][4]
        old_slice = [ln.rstrip("\r\n") for ln in old_raw[i1:i2]]
        new_slice = [ln.rstrip("\r\n") for ln in new_raw[j1:j2]]
        start_line = i1 + 1 if i2 > i1 else max(1, i1)
        end_line = i2 if i2 > i1 else start_line
        hunk_payload = f"{rel}|{start_line}|{end_line}|" + "\n".join(old_slice) + "->" + "\n".join(new_slice)
        hunk_digest = hashlib.sha256(hunk_payload.encode("utf-8")).hexdigest()
        hunk_id = f"hunk:{hunk_digest[:12]}:{idx}"

        local_diff = "".join(
            difflib.unified_diff(
                old_raw[max(0, i1 - 2):min(len(old_raw), i2 + 2)],
                new_raw[max(0, j1 - 2):min(len(new_raw), j2 + 2)],
                fromfile=f"a/{rel}",
                tofile=f"b/{rel}",
                n=2,
            )
        )
        hunks.append({
            "hunk_id": hunk_id,
            "file": rel,
            "start_line": start_line,
            "end_line": end_line,
            "old_lines": old_slice,
            "new_lines": new_slice,
            "hunk_digest": hunk_digest,
            "eol": before.eol,
            "has_bom": before.has_bom,
            "group_id": group_id,
            "before_sha256": before.sha256,
            "after_sha256": after_sha256,
            "diff_text": local_diff or full_diff,
            "ambiguity_reason": None,
        })
    return hunks, after_bytes


def _blocked_result(
    *,
    action: AstRewriteAction,
    base_revision: str | None,
    target: str,
    replacement: str | None,
    new_name: str | None,
    move_to: str | None,
    block_reason: str,
    conflicts: list[dict[str, Any]],
    warnings: list[dict[str, Any]],
    file_hashes_before: dict[str, dict[str, str]],
    parse_issues: list[dict[str, Any]] | None = None,
    truncated: bool = False,
) -> dict[str, Any]:
    all_warnings = list(warnings)
    existing_keys = {(w.get("kind"), w.get("file"), w.get("detail")) for w in all_warnings}
    for c in conflicts:
        key = (c.get("kind"), c.get("file"), c.get("detail"))
        if key not in existing_keys:
            all_warnings.append(c)
            existing_keys.add(key)
    p_issues = parse_issues or []
    return {
        "in_memory_only": True,
        "files_written": 0,
        "action": action,
        "base_revision": base_revision,
        "target": target,
        "replacement": replacement,
        "new_name": new_name,
        "move_to": move_to,
        "blocked": True,
        "stopped": True,
        "truncated": truncated,
        "block_reason": block_reason,
        "hunks": [],
        "required_groups": [],
        "file_hashes_before": file_hashes_before,
        "parse_issues": p_issues,
        "arch_violations": [],
        "new_cycles": [],
        "warnings": all_warnings,
        "conflicts": conflicts,
        "summary": {
            "files_touched": 0,
            "hunks_count": 0,
            "groups_count": 0,
            "blocking_issues": len(conflicts) + len(p_issues),
        },
    }


# -------------------------------------------------------------------------------------------------
# Truy vấn định nghĩa & tham chiếu trong graph.db + kiểm tra trùng tên / AST
# -------------------------------------------------------------------------------------------------


def _query_symbol_candidates(store: GraphStore, target: str) -> list[_SymbolDef]:
    t_str = target.strip()
    if not t_str:
        return []
    base_sql = (
        "SELECT n.id_nut, n.loai_nut, n.nhan, n.ten_day_du, t.duong_dan_tuong_doi AS file,"
        " n.dong_bat_dau, n.dong_ket_thuc"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut NOT IN ('file', 'directory', 'repository')"
        " AND t.duong_dan_tuong_doi <> ?"
    )
    rows = store.conn.execute(base_sql + " AND n.id_nut = ?", (EXTERNAL_FILE, t_str)).fetchall()
    if not rows and "::" in t_str:
        file_part, sym_part = t_str.split("::", 1)
        sym_clean = sym_part.split("#", 1)[0].removesuffix("()")
        rows = store.conn.execute(
            base_sql
            + " AND t.duong_dan_tuong_doi = ?"
            + " AND (n.nhan = ? OR n.nhan = ? OR n.ten_day_du = ? OR n.ten_day_du LIKE ?)",
            (EXTERNAL_FILE, file_part, sym_clean, f"{sym_clean}()", sym_clean, f"%.{sym_clean}"),
        ).fetchall()
    if not rows:
        rows = store.conn.execute(
            base_sql + " AND n.ten_day_du = ?",
            (EXTERNAL_FILE, t_str),
        ).fetchall()
    if not rows:
        bare = t_str.removesuffix("()")
        rows = store.conn.execute(
            base_sql + " AND (n.nhan = ? OR n.nhan = ?)",
            (EXTERNAL_FILE, bare, f"{bare}()"),
        ).fetchall()

    return [
        _SymbolDef(
            node_id=str(r["id_nut"]),
            kind=str(r["loai_nut"]),
            label=str(r["nhan"]).removesuffix("()"),
            qualified_name=str(r["ten_day_du"]),
            file=str(r["file"]),
            line_start=int(r["dong_bat_dau"]) if r["dong_bat_dau"] is not None else None,
            line_end=int(r["dong_ket_thuc"]) if r["dong_ket_thuc"] is not None else None,
        )
        for r in rows
    ]


def _query_incoming_refs(store: GraphStore, def_sym: _SymbolDef) -> list[_RefEdge]:
    rows = store.conn.execute(
        "SELECT ts.duong_dan_tuong_doi AS caller_file, ns.id_nut AS caller_id,"
        " c.loai_canh, c.muc_tin_cay, c.dong_bang_chung, c.cot_bang_chung"
        " FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " WHERE nd.id_nut = ? AND c.loai_canh NOT IN ('CONTAINS', 'DEFINES')"
        " AND ts.duong_dan_tuong_doi <> ?"
        " ORDER BY ts.duong_dan_tuong_doi, c.dong_bang_chung, c.ma_canh",
        (def_sym.node_id, EXTERNAL_FILE),
    ).fetchall()
    out: list[_RefEdge] = [
        _RefEdge(
            caller_file=str(r["caller_file"]),
            caller_id=str(r["caller_id"]),
            edge_type=str(r["loai_canh"]),
            confidence=str(r["muc_tin_cay"]),
            line=int(r["dong_bang_chung"]) if r["dong_bang_chung"] is not None else None,
            col=int(r["cot_bang_chung"]) if r["cot_bang_chung"] is not None else None,
        )
        for r in rows
    ]
    # Bổ sung tệp import trực tiếp tệp chứa định nghĩa (để bắt `from A import old_name`).
    imp_rows = store.conn.execute(
        "SELECT ts.duong_dan_tuong_doi AS caller_file, ns.id_nut AS caller_id,"
        " c.loai_canh, c.muc_tin_cay, c.dong_bang_chung, c.cot_bang_chung"
        " FROM canh c"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep td ON td.ma_tep = nd.ma_tep"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " WHERE td.duong_dan_tuong_doi = ? AND c.loai_canh = 'IMPORTS'"
        " AND ts.duong_dan_tuong_doi <> td.duong_dan_tuong_doi"
        " AND ts.duong_dan_tuong_doi <> ?",
        (def_sym.file, EXTERNAL_FILE),
    ).fetchall()
    seen = {(e.caller_file, e.edge_type, e.line) for e in out}
    for r in imp_rows:
        key = (str(r["caller_file"]), str(r["loai_canh"]), r["dong_bang_chung"])
        if key not in seen:
            seen.add(key)
            out.append(
                _RefEdge(
                    caller_file=str(r["caller_file"]),
                    caller_id=str(r["caller_id"]),
                    edge_type=str(r["loai_canh"]),
                    confidence=str(r["muc_tin_cay"]),
                    line=int(r["dong_bang_chung"]) if r["dong_bang_chung"] is not None else None,
                    col=int(r["cot_bang_chung"]) if r["cot_bang_chung"] is not None else None,
                )
            )
    return out


def _query_unresolved_warnings(store: GraphStore, old_name: str) -> list[dict[str, Any]]:
    rows = store.conn.execute(
        "SELECT t.duong_dan_tuong_doi AS file, u.dong AS line, u.ten_tham_chieu AS ref_name"
        " FROM tham_chieu_chua_phan_giai u"
        " JOIN nut n ON n.ma_nut = u.ma_nut_nguon"
        " JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE (u.ten_tham_chieu = ? OR u.ten_tham_chieu LIKE ?)"
        " AND t.duong_dan_tuong_doi <> ?"
        " LIMIT 20",
        (old_name, f"%.{old_name}", EXTERNAL_FILE),
    ).fetchall()
    return [
        {
            "kind": "unverified_reference",
            "file": str(r["file"]),
            "line": int(r["line"]) if r["line"] is not None else None,
            "symbol": str(r["ref_name"]),
            "detail": f"Tham chiếu chưa phân giải '{r['ref_name']}' tại {r['file']} cần rà tay.",
            "blocking": False,
        }
        for r in rows
    ]


def _check_name_collision_in_db(
    store: GraphStore,
    def_sym: _SymbolDef,
    new_name: str,
) -> dict[str, Any] | None:
    parent_prefix = def_sym.qualified_name.rsplit(".", 1)[0] if "." in def_sym.qualified_name else None
    rows = store.conn.execute(
        "SELECT n.id_nut, n.nhan, n.ten_day_du, n.dong_bat_dau"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND n.id_nut <> ?"
        " AND n.loai_nut NOT IN ('file', 'directory', 'repository')",
        (def_sym.file, def_sym.node_id),
    ).fetchall()
    for r in rows:
        label = str(r["nhan"]).removesuffix("()")
        qname = str(r["ten_day_du"])
        if label != new_name and qname != new_name:
            continue
        if parent_prefix and "." in qname and qname.rsplit(".", 1)[0] != parent_prefix:
            continue
        return {
            "kind": "name_collision",
            "file": def_sym.file,
            "line": int(r["dong_bat_dau"]) if r["dong_bat_dau"] is not None else None,
            "symbol": new_name,
            "detail": f"Tên đích '{new_name}' đã tồn tại trong phạm vi {def_sym.file}",
            "blocking": True,
        }
    return None


def _tree_declared_names(body_bytes: bytes, lang: str) -> list[tuple[str, int, int, int]]:
    """Trả `(name, line_1based, start_byte, end_byte)` của các khai báo cấp tệp/lớp/hàm/biến."""
    tree = _parse_tree_bytes(body_bytes, lang)
    if tree is None:
        return []
    found: list[tuple[str, int, int, int]] = []
    stack: list[tree_sitter.Node] = [tree.root_node]
    while stack:
        node = stack.pop()
        if node.type in _DECL_SCOPE_TYPES:
            name_node = node.child_by_field_name("name")
            if name_node is None and node.type in ("lexical_declaration", "variable_declaration"):
                for ch in node.named_children:
                    if ch.type == "variable_declarator":
                        name_node = ch.child_by_field_name("name")
                        if name_node is not None:
                            found.append((
                                _node_text(body_bytes, name_node).strip(),
                                name_node.start_point.row + 1,
                                node.start_byte,
                                node.end_byte,
                            ))
                continue
            if name_node is not None:
                found.append((
                    _node_text(body_bytes, name_node).strip(),
                    name_node.start_point.row + 1,
                    node.start_byte,
                    node.end_byte,
                ))
        elif lang == "python" and node.type == "assignment":
            left = node.child_by_field_name("left")
            if left is not None and left.type == "identifier":
                found.append((
                    _node_text(body_bytes, left).strip(),
                    left.start_point.row + 1,
                    node.start_byte,
                    node.end_byte,
                ))
        stack.extend(reversed(node.children))
    return found


def _check_name_collision_ast(
    ram_file: _RamFile,
    new_name: str,
    *,
    is_def_file: bool,
) -> dict[str, Any] | None:
    if not ram_file.lang:
        return None
    body_bytes = ram_file.raw_bytes[3:] if ram_file.has_bom else ram_file.raw_bytes
    decls = _tree_declared_names(body_bytes, ram_file.lang)
    for name, line, _, _ in decls:
        if name == new_name:
            kind_msg = "tại tệp định nghĩa" if is_def_file else "tại tệp tham chiếu"
            return {
                "kind": "name_collision",
                "file": ram_file.rel,
                "line": line,
                "symbol": new_name,
                "detail": f"Tên đích '{new_name}' xung đột với khai báo sẵn có {kind_msg} {ram_file.rel}:{line}",
                "blocking": True,
            }
    return None


def _is_valid_new_identifier(new_name: str, lang: str | None) -> bool:
    if not new_name or any(ch.isspace() for ch in new_name):
        return False
    if lang == "python":
        return new_name.isidentifier() and new_name not in _PY_KEYWORDS
    if lang in ("typescript", "tsx", "javascript", "jsx"):
        return bool(_SAFE_IDENT_RE.fullmatch(new_name)) and new_name not in _JS_KEYWORDS
    return bool(_SAFE_IDENT_RE.fullmatch(new_name)) or new_name.isidentifier()


def _is_shadowed_in_inner_scope(
    node: tree_sitter.Node,
    body_bytes: bytes,
    lang: str,
    target_name: str,
    *,
    def_line_range: tuple[int, int] | None = None,
) -> bool:
    """True nếu `node` nằm trong một hàm/block con có tham số hoặc biến cục bộ che khuất `target_name`."""
    cur = node.parent
    while cur is not None:
        if def_line_range is not None:
            s_ln = cur.start_point.row + 1
            e_ln = cur.end_point.row + 1
            if s_ln == def_line_range[0] and e_ln == def_line_range[1]:
                return False
        if cur.type in ("function_definition", "async_function_definition", "function_declaration", "method_definition", "arrow_function"):
            params = cur.child_by_field_name("parameters") or cur.child_by_field_name("formal_parameters")
            if params is not None and _subtree_declares_param(params, body_bytes, target_name):
                # Nếu chính `node` là tên của hàm đang khai báo thì KHÔNG bị che khuất.
                fn_name = cur.child_by_field_name("name")
                return not (fn_name is not None and fn_name.start_byte == node.start_byte)
        cur = cur.parent
    return False


def _subtree_declares_param(params_node: tree_sitter.Node, body_bytes: bytes, name: str) -> bool:
    stack = [params_node]
    while stack:
        cur = stack.pop()
        if cur.type == "identifier" and _node_text(body_bytes, cur).strip() == name:
            return True
        stack.extend(cur.named_children)
    return False


def _is_aliased_import_target(node: tree_sitter.Node, lang: str) -> bool:
    parent = node.parent
    if parent is None:
        return False
    if lang == "python" and parent.type == "aliased_import":
        alias_node = parent.child_by_field_name("alias")
        return alias_node is not None and alias_node.start_byte == node.start_byte
    if lang in ("typescript", "tsx", "javascript", "jsx") and parent.type == "import_specifier":
        alias_node = parent.child_by_field_name("alias")
        return alias_node is not None and alias_node.start_byte == node.start_byte
    return False


def _collect_identifier_edits_ts(
    ram_file: _RamFile,
    old_name: str,
    new_name: str,
    *,
    is_def_file: bool,
    def_line_range: tuple[int, int] | None = None,
    required_lines: list[int] | None = None,
) -> tuple[list[tuple[int, int, str]], list[int], str | None]:
    """Thu thập `(start_byte, end_byte, new_name)`, dòng khớp, và mã lỗi nếu thiếu parser."""
    if not ram_file.lang:
        return [], [], "parser_unavailable:unknown"
    body_bytes = ram_file.raw_bytes[3:] if ram_file.has_bom else ram_file.raw_bytes
    tree = _parse_tree_bytes(body_bytes, ram_file.lang)
    if tree is None:
        return [], [], f"parser_unavailable:{ram_file.lang}"

    edits: list[tuple[int, int, str]] = []
    matched_lines: list[int] = []
    stack: list[tree_sitter.Node] = [tree.root_node]
    while stack:
        node = stack.pop()
        if node.type in _SKIP_LITERAL_TYPES:
            continue
        if node.type in _IDENT_TYPES:
            txt = _node_text(body_bytes, node)
            if txt == old_name:
                if _is_aliased_import_target(node, ram_file.lang):
                    continue
                if _is_shadowed_in_inner_scope(
                    node,
                    body_bytes,
                    ram_file.lang,
                    old_name,
                    def_line_range=def_line_range if is_def_file else None,
                ):
                    continue
                edits.append((node.start_byte, node.end_byte, new_name))
                matched_lines.append(node.start_point.row + 1)
            continue
        stack.extend(reversed(node.children))

    # Kiểm tra các dòng bằng chứng từ graph.db nếu có
    if required_lines:
        matched_set = set(matched_lines)
        for req_ln in required_lines:
            if not any(abs(req_ln - ml) <= 1 for ml in matched_set):
                return [], matched_lines, None
    return edits, matched_lines, None


# -------------------------------------------------------------------------------------------------
# Kiểm tra cú pháp sau rewrite & dự phóng đồ thị `:memory:` cho G035 + Cycle
# -------------------------------------------------------------------------------------------------


def _check_post_rewrite_syntax(
    modified_bodies: dict[str, tuple[_RamFile, str]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    issues: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    for rel, (before, after_text) in sorted(modified_bodies.items()):
        lang = before.lang
        if not lang:
            kind = "parser_unavailable:unknown"
            msg = f"Không xác định được ngôn ngữ Tree-sitter để kiểm cú pháp cho '{rel}'."
            warnings.append({"kind": kind, "file": rel, "line": 1, "symbol": None, "detail": msg, "blocking": True})
            issues.append({"file": rel, "line": 1, "column": 1, "message": msg, "kind": kind})
            continue
        body_bytes = after_text.encode("utf-8")
        tree = _parse_tree_bytes(body_bytes, lang)
        if tree is None:
            kind = f"parser_unavailable:{lang}"
            msg = f"Không tải được parser Tree-sitter cho '{lang}' để kiểm cú pháp '{rel}'."
            warnings.append({"kind": kind, "file": rel, "line": 1, "symbol": None, "detail": msg, "blocking": True})
            issues.append({"file": rel, "line": 1, "column": 1, "message": msg, "kind": kind})
            continue
        root = tree.root_node
        if not (getattr(root, "has_error", False) or getattr(root, "is_missing", False)):
            continue
        stack = [root]
        while stack:
            cur = stack.pop()
            is_missing = bool(getattr(cur, "is_missing", False))
            if cur.type == "ERROR" or is_missing:
                issues.append({
                    "file": rel,
                    "line": cur.start_point.row + 1,
                    "column": cur.start_point.column + 1,
                    "message": (
                        f"Thiếu thành phần cú pháp ({cur.type})" if is_missing else "Lỗi cú pháp sau tái cấu trúc"
                    ),
                    "kind": "syntax_error",
                })
                if cur.type == "ERROR":
                    continue
            if getattr(cur, "has_error", False) or is_missing:
                stack.extend(reversed(cur.children))
    return issues, warnings


def _check_placeholder_leftovers(
    modified_bodies: dict[str, tuple[_RamFile, str]],
) -> list[dict[str, Any]]:
    issues: list[dict[str, Any]] = []
    for rel, (before, after_text) in sorted(modified_bodies.items()):
        before_tokens = set(_PLACEHOLDER_LEFTOVER_RE.findall(before.text))
        for ln_no, line in enumerate(after_text.splitlines(), start=1):
            for match in _PLACEHOLDER_LEFTOVER_RE.finditer(line):
                tok = match.group(0)
                if tok not in before_tokens:
                    issues.append({
                        "file": rel,
                        "line": ln_no,
                        "column": match.start() + 1,
                        "message": f"Còn sót placeholder chưa thay thế '{tok}'",
                        "kind": "placeholder_leftover",
                    })
    return issues


def _extract_projected_refs_from_code(
    text: str,
    lang: str | None,
) -> tuple[list[tuple[str, int]], list[tuple[str, int]]]:
    """Trích `(module_or_path, line)` imports và `(symbol_name, line)` calls từ nội dung sau rewrite."""
    imports: list[tuple[str, int]] = []
    calls: list[tuple[str, int]] = []
    if lang == "python":
        try:
            mod = ast.parse(text)
            for node in ast.walk(mod):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        imports.append((alias.name, int(getattr(node, "lineno", 1))))
                elif isinstance(node, ast.ImportFrom):
                    if node.module:
                        imports.append((node.module, int(getattr(node, "lineno", 1))))
                        for alias in node.names:
                            calls.append((alias.name, int(getattr(node, "lineno", 1))))
                elif isinstance(node, ast.Call):
                    ln = int(getattr(node, "lineno", 1))
                    if isinstance(node.func, ast.Name):
                        calls.append((node.func.id, ln))
                    elif isinstance(node.func, ast.Attribute):
                        calls.append((node.func.attr, ln))
            return imports, calls
        except SyntaxError:
            pass

    for ln_no, line in enumerate(text.splitlines(), start=1):
        for m in _JS_IMPORT_RE.finditer(line):
            spec = m.group(1) or m.group(2)
            if spec:
                imports.append((spec, ln_no))
        for m in _CALL_RE.finditer(line):
            calls.append((m.group(1), ln_no))
    return imports, calls


def _resolve_module_to_file(
    src_file: str,
    spec: str,
    all_files: set[str],
) -> str | None:
    norm = spec.strip().replace("\\", "/")
    if not norm:
        return None
    if norm.startswith("."):
        base_dir = posixpath.dirname(src_file)
        joined = posixpath.normpath(posixpath.join(base_dir, norm))
        for ext in ("", ".py", ".ts", ".tsx", ".js", ".jsx", ".dart", "/index.ts", "/index.js", "/__init__.py"):
            cand = joined + ext
            if cand in all_files and cand != src_file:
                return cand
    dotted = norm.replace(".", "/")
    for ext in (".py", ".ts", ".tsx", ".js", ".dart", "/__init__.py"):
        cand = dotted + ext
        if cand in all_files and cand != src_file:
            return cand
    # Khớp hậu tố theo tên module cuối
    tail = dotted.rsplit("/", 1)[-1]
    matches = [f for f in sorted(all_files) if f != src_file and PurePosixPath(f).stem == tail]
    if len(matches) == 1:
        return matches[0]
    return None


def _copy_graph_tables_to_memory(store: GraphStore, proj: sqlite3.Connection) -> None:
    for tbl in ("du_an", "lan_lap_chi_muc", "tep", "khoi_kien_truc", "nut", "canh"):
        rows = store.conn.execute(f"SELECT * FROM {tbl}").fetchall()
        if not rows:
            continue
        cols = rows[0].keys()
        col_list = ", ".join(cols)
        marks = ", ".join("?" * len(cols))
        proj.executemany(
            f"INSERT INTO {tbl} ({col_list}) VALUES ({marks})",
            [tuple(r[c] for c in cols) for r in rows],
        )


def _register_projected_new_files(
    proj: sqlite3.Connection,
    modified_bodies: dict[str, tuple[_RamFile, str]],
) -> set[str]:
    run_row = proj.execute("SELECT ma_lan FROM lan_lap_chi_muc ORDER BY ma_lan DESC LIMIT 1").fetchone()
    run_id = int(run_row["ma_lan"]) if run_row else None
    existing_files = {
        str(r["duong_dan_tuong_doi"])
        for r in proj.execute("SELECT duong_dan_tuong_doi FROM tep WHERE duong_dan_tuong_doi <> ?", (EXTERNAL_FILE,))
    }
    if run_id is None:
        return existing_files
    for rel, (before, after_text) in modified_bodies.items():
        if rel in existing_files:
            continue
        sha = hashlib.sha256(after_text.encode("utf-8")).hexdigest()
        cur = proj.execute(
            "INSERT INTO tep (duong_dan_tuong_doi, ngon_ngu, kich_thuoc, mtime, ma_bam, la_kiem_thu, ma_lan)"
            " VALUES (?, ?, ?, 1, ?, 0, ?)",
            (rel, before.lang or "text", len(after_text.encode("utf-8")), sha, run_id),
        )
        tep_pk = int(cur.lastrowid or 0)
        proj.execute(
            "INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, la_kiem_thu, nguon_goc, ma_tep)"
            " VALUES (?, 'file', ?, ?, 0, 'ast', ?)",
            (file_node_id(rel), PurePosixPath(rel).name, rel, tep_pk),
        )
        existing_files.add(rel)
    return existing_files


def _update_projected_edges(
    proj: sqlite3.Connection,
    modified_bodies: dict[str, tuple[_RamFile, str]],
    existing_files: set[str],
    *,
    action: AstRewriteAction,
) -> None:
    if action not in ("rewrite", "move"):
        return
    file_node_pks: dict[str, int] = {
        str(r["f"]): int(r["ma_nut"])
        for r in proj.execute(
            "SELECT n.ma_nut, t.duong_dan_tuong_doi AS f FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut = 'file' AND t.duong_dan_tuong_doi <> ?",
            (EXTERNAL_FILE,),
        )
    }
    sym_by_name: dict[str, list[tuple[int, str]]] = defaultdict(list)
    for r in proj.execute(
        "SELECT n.ma_nut, n.nhan, t.duong_dan_tuong_doi AS f"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut NOT IN ('file', 'directory', 'repository') AND t.duong_dan_tuong_doi <> ?",
        (EXTERNAL_FILE,),
    ):
        sym_by_name[str(r["nhan"]).removesuffix("()")].append((int(r["ma_nut"]), str(r["f"])))

    for rel, (before, after_text) in modified_bodies.items():
        src_pk = file_node_pks.get(rel)
        if src_pk is None:
            continue
        imports, calls = _extract_projected_refs_from_code(after_text, before.lang)
        if action == "rewrite":
            proj.execute(
                "DELETE FROM canh WHERE ma_nut_nguon IN ("
                " SELECT n.ma_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep WHERE t.duong_dan_tuong_doi = ?"
                ") AND loai_canh IN ('IMPORTS', 'CALLS')",
                (rel,),
            )
        for mod_spec, ln in imports:
            dst_file = _resolve_module_to_file(rel, mod_spec, existing_files)
            dst_pk = file_node_pks.get(dst_file) if dst_file else None
            if dst_pk is not None and dst_pk != src_pk:
                proj.execute(
                    "INSERT OR IGNORE INTO canh (ma_nut_nguon, ma_nut_dich, loai_canh, muc_tin_cay,"
                    " diem_tin_cay, nguon_goc, dong_bang_chung)"
                    " VALUES (?, ?, 'IMPORTS', 'EXTRACTED', 1.0, 'ast', ?)",
                    (src_pk, dst_pk, max(1, ln)),
                )
        for callee, ln in calls:
            external_cands = [(pk, f) for pk, f in sym_by_name.get(callee, []) if f != rel]
            if len(external_cands) == 1:
                proj.execute(
                    "INSERT OR IGNORE INTO canh (ma_nut_nguon, ma_nut_dich, loai_canh, muc_tin_cay,"
                    " diem_tin_cay, nguon_goc, dong_bang_chung)"
                    " VALUES (?, ?, 'CALLS', 'INFERRED', 0.8, 'ast', ?)",
                    (src_pk, external_cands[0][0], max(1, ln)),
                )


def _open_projected_memory_graph(
    store: GraphStore,
    modified_bodies: dict[str, tuple[_RamFile, str]],
    *,
    action: AstRewriteAction,
    moved_symbol_target: tuple[str, str, str] | None = None,
) -> sqlite3.Connection:
    """Tạo bản sao đồ thị trong SQLite `:memory:` (0 ghi đĩa) và áp thay đổi dự kiến."""
    proj = connect_sqlite(":memory:")
    proj.row_factory = sqlite3.Row
    proj.execute("PRAGMA foreign_keys = ON")
    buf = ""
    for line in load_sql("graph").splitlines(keepends=True):
        if line.lstrip().startswith("--"):
            continue
        buf += line
        if sqlite3.complete_statement(buf):
            stmt = buf.strip()
            buf = ""
            if stmt:
                proj.execute(stmt)

    _copy_graph_tables_to_memory(store, proj)
    existing_files = _register_projected_new_files(proj, modified_bodies)

    if moved_symbol_target is not None:
        old_file, sym_label, new_file = moved_symbol_target
        new_tep_row = proj.execute("SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi = ?", (new_file,)).fetchone()
        if new_tep_row is not None:
            proj.execute(
                "UPDATE nut SET ma_tep = ? WHERE id_nut IN ("
                " SELECT n.id_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE t.duong_dan_tuong_doi = ? AND (n.nhan = ? OR n.nhan = ?)"
                ")",
                (int(new_tep_row["ma_tep"]), old_file, sym_label, f"{sym_label}()"),
            )

    _update_projected_edges(proj, modified_bodies, existing_files, action=action)
    proj.commit()
    return proj


def _evaluate_projected_arch_and_cycles(
    store: GraphStore,
    proj_conn: sqlite3.Connection,
    *,
    rule_set: dict[str, Any] | list[dict[str, Any]] | None,
    source: SourcePolicy | None,
    app_conn: sqlite3.Connection | None,
    project_id: str | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    warnings: list[dict[str, Any]] = []
    # 1. Vòng phụ thuộc mới (`new_cycles`: xét cả IMPORTS/CALLS/INHERITS/IMPLEMENTS/DEPENDS_ON)
    cycle_rels = ("IMPORTS", "CALLS", "INHERITS", "IMPLEMENTS", "DEPENDS_ON")
    before_cycles: list[dict[str, Any]] = list(
        import_cycles(store.conn, limit=50, relations=cycle_rels).get("cycles") or []
    )
    after_cycles: list[dict[str, Any]] = list(
        import_cycles(proj_conn, limit=50, relations=cycle_rels).get("cycles") or []
    )
    before_sets = {frozenset(str(f) for f in (c.get("files") or [])) for c in before_cycles}
    new_cycles: list[dict[str, Any]] = []
    for c in after_cycles:
        cyc_files = [str(f) for f in (c.get("files") or [])]
        if frozenset(cyc_files) not in before_sets:
            new_cycles.append({"files": cyc_files, "size": int(c.get("size") or 0)})
    for cyc in new_cycles:
        cyc_list: list[str] = cyc["files"]
        warnings.append({
            "kind": "cycle_introduced",
            "file": cyc_list[0] if cyc_list else None,
            "line": None,
            "symbol": None,
            "detail": f"Thay đổi dự kiến tạo vòng phụ thuộc mới ({' → '.join(cyc_list)})",
            "blocking": True,
        })

    # 2. Luật kiến trúc G035 (`arch_violations`)
    effective_rules = rule_set
    if effective_rules is None and app_conn is not None:
        pid = project_id or store.project_id()
        if pid:
            stored = AppPrefsStore(app_conn).get_arch_rules(pid)
            if stored is not None:
                effective_rules = stored.get("payload")

    arch_violations: list[dict[str, Any]] = []
    if effective_rules is not None:
        regex_errs = validate_arch_rule_set(effective_rules)
        if regex_errs:
            for err in regex_errs:
                warnings.append({
                    "kind": "arch_rule_error",
                    "file": None,
                    "line": None,
                    "symbol": err.get("rule_id"),
                    "detail": f"Luật '{err.get('rule_id')}' lỗi regex: {err.get('reason')}",
                    "blocking": True,
                })
        else:
            before_res = check_arch_rules(store.conn, effective_rules, source=source)
            after_res = check_arch_rules(proj_conn, effective_rules, source=source)
            before_ids = {str(v["stable_id"]) for v in before_res.get("violations") or []}
            for v in after_res.get("violations") or []:
                if str(v["stable_id"]) not in before_ids:
                    item = {
                        "stable_id": v["stable_id"],
                        "rule_id": v["rule_id"],
                        "rule_kind": v["rule_kind"],
                        "severity": v["severity"],
                        "granularity": v["granularity"],
                        "message": v["message"],
                        "reason": v.get("reason"),
                        "from_id": v.get("from_id"),
                        "to_id": v.get("to_id"),
                        "from_file": v.get("from_file"),
                        "to_file": v.get("to_file"),
                        "from_folder": v.get("from_folder"),
                        "to_folder": v.get("to_folder"),
                        "from_block": v.get("from_block"),
                        "to_block": v.get("to_block"),
                        "edge_id": v.get("edge_id"),
                        "line": v.get("line"),
                    }
                    arch_violations.append(item)
                    warnings.append({
                        "kind": "arch_violation",
                        "file": item["from_file"],
                        "line": item["line"],
                        "symbol": item["rule_id"],
                        "detail": item["message"],
                        "blocking": True,
                    })
    return arch_violations, new_cycles, warnings


# -------------------------------------------------------------------------------------------------
# Thực thi từng hành động: `rename`, `rewrite`, `move`
# -------------------------------------------------------------------------------------------------


def _load_files_into_cache(
    store: GraphStore,
    root: Path,
    files: list[str],
    *,
    lang: str | None,
    source: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
    file_cache: dict[str, _RamFile],
    file_hashes_before: dict[str, dict[str, str]],
    symbol_hint: str,
) -> dict[str, Any] | None:
    for rel in files:
        ok, err_msg = _is_path_allowed(root, rel, source)
        if not ok:
            return {
                "kind": "protected_path",
                "file": rel,
                "line": None,
                "symbol": symbol_hint,
                "detail": err_msg or f"Tệp bị chặn bởi chính sách nguồn: {rel}",
                "blocking": True,
            }
        if rel not in file_cache:
            graph_lang_row = store.file_record(rel)
            g_lang = graph_lang_row.language if graph_lang_row else None
            rf, err_kind, err_detail = _read_ram_file_status(
                root, rel, source=source, text_overrides=text_overrides, graph_lang=g_lang, explicit_lang=lang,
            )
            if rf is None:
                return {
                    "kind": err_kind if err_kind in ("protected_path", "read_error", "binary_file") else "stale_revision",
                    "file": rel,
                    "line": None,
                    "symbol": symbol_hint,
                    "detail": err_detail or f"Không đọc được nội dung tệp '{rel}' trong RAM.",
                    "blocking": True,
                }
            file_cache[rel] = rf
            file_hashes_before[rel] = {"sha256": rf.sha256, "eol": rf.eol}
    return None


def _resolve_rename_definition(
    store: GraphStore,
    target: str,
    new_name: str,
    scope_filter: set[str] | None,
) -> tuple[_SymbolDef | None, dict[str, Any] | None]:
    candidates = _query_symbol_candidates(store, target)
    if scope_filter is not None:
        scoped_cands = [c for c in candidates if c.file in scope_filter]
        if scoped_cands:
            candidates = scoped_cands
    if not candidates:
        return None, {
            "kind": "ambiguous_match", "file": None, "line": None, "symbol": target,
            "detail": f"Không tìm thấy định nghĩa duy nhất cho '{target}' trong đồ thị.", "blocking": True,
        }
    if len(candidates) > 1:
        files_hint = ", ".join(sorted({f"{c.file}:{c.line_start or '?'}" for c in candidates[:5]}))
        return None, {
            "kind": "ambiguous_match", "file": candidates[0].file, "line": candidates[0].line_start, "symbol": target,
            "detail": f"Định nghĩa '{target}' mơ hồ (khớp {len(candidates)} vị trí: {files_hint}); hãy chỉ rõ `tệp::tên`.",
            "blocking": True,
        }
    def_sym = candidates[0]
    if def_sym.label == new_name:
        return None, {
            "kind": "name_collision", "file": def_sym.file, "line": def_sym.line_start, "symbol": new_name,
            "detail": f"Tên mới '{new_name}' trùng với tên hiện tại.", "blocking": True,
        }
    return def_sym, None


def _preview_rename(
    store: GraphStore,
    root: Path,
    *,
    target: str,
    new_name: str,
    lang: str | None,
    scope_filter: set[str] | None,
    source: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
    file_cache: dict[str, _RamFile],
    file_hashes_before: dict[str, dict[str, str]],
) -> tuple[
    dict[str, tuple[_RamFile, str]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    dict[str, str],
    str | None,
]:
    """Trả `(modified_bodies, conflicts, warnings, groups_spec, hunk_group_by_file, block_reason)`."""
    conflicts: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    def_sym, res_err = _resolve_rename_definition(store, target, new_name, scope_filter)
    if res_err is not None or def_sym is None:
        assert res_err is not None
        conflicts.append(res_err)
        return {}, conflicts, warnings, [], {}, res_err["detail"]

    old_name = def_sym.label
    ref_edges = _query_incoming_refs(store, def_sym)
    involved_files = [def_sym.file] + sorted({r.caller_file for r in ref_edges if r.caller_file != def_sym.file})

    load_err = _load_files_into_cache(
        store, root, involved_files, lang=lang, source=source, text_overrides=text_overrides,
        file_cache=file_cache, file_hashes_before=file_hashes_before, symbol_hint=old_name,
    )
    if load_err is not None:
        conflicts.append(load_err)
        return {}, conflicts, warnings, [], {}, load_err["detail"]

    def_rf = file_cache[def_sym.file]
    if not _is_valid_new_identifier(new_name, def_rf.lang):
        msg = f"Tên đích '{new_name}' không phải định danh hợp lệ cho {def_rf.lang or 'ngôn ngữ hiện tại'}."
        conflicts.append({"kind": "name_collision", "file": def_sym.file, "line": def_sym.line_start, "symbol": new_name, "detail": msg, "blocking": True})
        return {}, conflicts, warnings, [], {}, msg

    db_collision = _check_name_collision_in_db(store, def_sym, new_name)
    if db_collision is not None:
        conflicts.append(db_collision)
        return {}, conflicts, warnings, [], {}, db_collision["detail"]

    for rel in involved_files:
        ast_col = _check_name_collision_ast(file_cache[rel], new_name, is_def_file=(rel == def_sym.file))
        if ast_col is not None:
            conflicts.append(ast_col)
            return {}, conflicts, warnings, [], {}, ast_col["detail"]

    warnings.extend(_query_unresolved_warnings(store, old_name))
    ref_lines_by_file: dict[str, list[int]] = defaultdict(list)
    for re_item in ref_edges:
        if re_item.line is not None and re_item.edge_type != "IMPORTS":
            ref_lines_by_file[re_item.caller_file].append(re_item.line)

    modified_bodies: dict[str, tuple[_RamFile, str]] = {}
    for rel in involved_files:
        rf = file_cache[rel]
        is_def = rel == def_sym.file
        def_rng = (def_sym.line_start, def_sym.line_end) if (is_def and def_sym.line_start and def_sym.line_end) else None
        req_lines = [def_sym.line_start] if (is_def and def_sym.line_start) else ref_lines_by_file.get(rel, [])
        body_bytes = rf.raw_bytes[3:] if rf.has_bom else rf.raw_bytes
        edits, _, parser_err = _collect_identifier_edits_ts(
            rf, old_name, new_name, is_def_file=is_def, def_line_range=def_rng, required_lines=req_lines,
        )
        if parser_err is not None:
            msg = f"Không tải được parser Tree-sitter để đổi tên trong {rel} ({parser_err})."
            conflicts.append({"kind": parser_err, "file": rel, "line": None, "symbol": old_name, "detail": msg, "blocking": True})
            return {}, conflicts, warnings, [], {}, msg
        if req_lines and not edits:
            msg = f"Vị trí tham chiếu '{old_name}' tại {rel}:{req_lines[0]} không khớp AST hiện tại (lệch bản ghi hoặc mơ hồ)."
            conflicts.append({"kind": "ambiguous_reference", "file": rel, "line": req_lines[0], "symbol": old_name, "detail": msg, "blocking": True})
            return {}, conflicts, warnings, [], {}, msg
        if edits:
            modified_bodies[rel] = (rf, _apply_byte_edits(body_bytes, edits))

    if not modified_bodies:
        msg = f"Không tìm thấy vị trí AST hợp lệ để đổi tên '{old_name}'."
        conflicts.append({"kind": "ambiguous_match", "file": def_sym.file, "line": def_sym.line_start, "symbol": old_name, "detail": msg, "blocking": True})
        return {}, conflicts, warnings, [], {}, msg

    group_id = "group-1"
    return (
        modified_bodies,
        conflicts,
        warnings,
        [{
            "group_id": group_id,
            "reason": f"Đổi tên '{old_name}' → '{new_name}' bắt buộc áp dụng đồng bộ định nghĩa ({def_sym.file}) và các tham chiếu phụ thuộc.",
            "files": sorted(modified_bodies),
            "must_apply_together": True,
        }],
        {rel: group_id for rel in modified_bodies},
        None,
    )


def _expand_ast_replacement(node: Any, code: str, replacement: str, valid_single: set[str], valid_multi: set[str], line_sep: str) -> str:
    out = replacement.replace("\r\n", "\n").replace("\n", line_sep)
    # Thay `$$$NAME` trước `$NAME` để tránh thay nhầm tiền tố.
    for m_name in sorted(valid_multi, key=len, reverse=True):
        token = f"$$${m_name}"
        if token not in out:
            continue
        try:
            subs = list(node.get_multiple_matches(m_name))
        except Exception:
            subs = []
        if subs:
            s_idx = subs[0].range().start.index
            e_idx = subs[-1].range().end.index
            captured = code[s_idx:e_idx]
        else:
            captured = ""
        out = out.replace(token, captured)

    for s_name in sorted(valid_single, key=len, reverse=True):
        token = f"${s_name}"
        if token not in out:
            continue
        try:
            sub = node.get_match(s_name)
        except Exception:
            sub = None
        captured = sub.text() if sub is not None else ""
        out = out.replace(token, captured)
    return out


def _group_files_by_graph_deps(store: GraphStore, touched_files: list[str]) -> list[list[str]]:
    """Gom các tệp có cạnh phụ thuộc lẫn nhau trong graph.db; tệp độc lập giữ riêng nhóm."""
    if not touched_files:
        return []
    touched_set = set(touched_files)
    adj: dict[str, set[str]] = {f: set() for f in touched_files}
    for r in store.conn.execute(
        "SELECT ts.duong_dan_tuong_doi AS sf, td.duong_dan_tuong_doi AS df"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh NOT IN ('CONTAINS', 'DEFINES')"
        " AND ts.duong_dan_tuong_doi <> td.duong_dan_tuong_doi"
    ):
        sf, df = str(r["sf"]), str(r["df"])
        if sf in touched_set and df in touched_set:
            adj[sf].add(df)
            adj[df].add(sf)

    seen: set[str] = set()
    comps: list[list[str]] = []
    for f in sorted(touched_files):
        if f in seen:
            continue
        comp: list[str] = []
        q: deque[str] = deque([f])
        seen.add(f)
        while q:
            cur = q.popleft()
            comp.append(cur)
            for nxt in sorted(adj[cur]):
                if nxt not in seen:
                    seen.add(nxt)
                    q.append(nxt)
        comps.append(sorted(comp))
    return comps


def _collect_rewrite_targets(
    store: GraphStore,
    root: Path,
    target: str,
    scope_files: list[str] | None,
    source: SourcePolicy | None,
) -> tuple[list[tuple[str, str | None]], dict[str, Any] | None]:
    target_files: list[tuple[str, str | None]] = []
    if scope_files is not None:
        for rel in sorted(set(scope_files)):
            ok, err_msg = _is_path_allowed(root, rel, source)
            if not ok:
                return [], {
                    "kind": "protected_path", "file": rel, "line": None, "symbol": target,
                    "detail": err_msg or f"Đường dẫn bị chặn: {rel}", "blocking": True,
                }
            frec = store.file_record(rel)
            target_files.append((rel, frec.language if frec else None))
    else:
        for node in store.all_nodes({NodeKind.FILE}):
            if not node.file or node.file == EXTERNAL_FILE:
                continue
            ok, _ = _is_path_allowed(root, node.file, source)
            if ok:
                target_files.append((node.file, getattr(node, "language", None)))
    return target_files, None


def _rewrite_single_file(
    rf: _RamFile,
    target: str,
    replacement: str,
    single_in_pat: set[str],
    multi_in_pat: set[str],
    remaining_limit: int,
) -> tuple[str | None, int, bool, dict[str, Any] | None]:
    assert rf.lang is not None
    try:
        sg_root = _SgRoot(rf.text, rf.lang).root()
        nodes = list(sg_root.find_all({"rule": {"pattern": target}}))
    except RuntimeError as exc:
        msg = f"Pattern ast-grep không hợp lệ cho {rf.lang}: {exc}"
        return None, 0, False, {"kind": "ambiguous_match", "file": rf.rel, "line": None, "symbol": target, "detail": msg, "blocking": True}

    if not nodes:
        return None, 0, False, None

    file_truncated = len(nodes) > remaining_limit
    spans: list[tuple[int, int, str]] = []
    for nd in nodes[:remaining_limit]:
        rng = nd.range()
        rep_txt = _expand_ast_replacement(nd, rf.text, replacement, single_in_pat, multi_in_pat, rf.line_sep)
        spans.append((rng.start.index, rng.end.index, rep_txt))

    spans.sort(key=lambda sp: (sp[0], sp[1]))
    for idx in range(len(spans) - 1):
        if spans[idx][1] > spans[idx + 1][0]:
            msg = f"Pattern '{target}' khớp nhiều vị trí chồng lấn nhau tại {rf.rel} (patch mơ hồ)."
            return None, 0, file_truncated, {"kind": "ambiguous_match", "file": rf.rel, "line": None, "symbol": target, "detail": msg, "blocking": True}

    new_text = rf.text
    for s_i, e_i, rep_txt in reversed(spans):
        new_text = new_text[:s_i] + rep_txt + new_text[e_i:]
    return (new_text if new_text != rf.text else None), len(spans), file_truncated, None


def _read_rewrite_file(
    root: Path,
    rel: str,
    *,
    scope_explicit: bool,
    target: str,
    lang: str | None,
    graph_lang: str | None,
    source: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
    file_cache: dict[str, _RamFile],
    file_hashes_before: dict[str, dict[str, str]],
) -> tuple[_RamFile | None, dict[str, Any] | None, dict[str, Any] | None]:
    """Trả `(rf, blocking_conflict, non_blocking_warning)` khi nạp tệp cho `_preview_rewrite`."""
    cached = file_cache.get(rel)
    if cached is not None:
        return cached, None, None
    rf, err_kind, err_detail = _read_ram_file_status(
        root, rel, source=source, text_overrides=text_overrides, graph_lang=graph_lang, explicit_lang=lang,
    )
    if rf is None:
        if scope_explicit:
            c_kind = err_kind if err_kind in ("protected_path", "read_error", "binary_file") else "stale_revision"
            return None, {
                "kind": c_kind, "file": rel, "line": None, "symbol": target,
                "detail": err_detail or f"Không đọc được tệp '{rel}'.", "blocking": True,
            }, None
        if err_kind in ("protected_path", "read_error", "binary_file"):
            return None, None, {
                "kind": err_kind, "file": rel, "line": None, "symbol": target,
                "detail": err_detail or f"Bỏ qua tệp không đọc được '{rel}'.", "blocking": False,
            }
        return None, None, None
    file_cache[rel] = rf
    file_hashes_before[rel] = {"sha256": rf.sha256, "eol": rf.eol}
    return rf, None, None


def _preview_rewrite(
    store: GraphStore,
    root: Path,
    *,
    target: str,
    replacement: str,
    lang: str | None,
    scope_files: list[str] | None,
    source: SourcePolicy | None,
    limit: int,
    text_overrides: dict[str, str] | None,
    file_cache: dict[str, _RamFile],
    file_hashes_before: dict[str, dict[str, str]],
) -> tuple[
    dict[str, tuple[_RamFile, str]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    dict[str, str],
    str | None,
    bool,
]:
    if _SgRoot is None:
        raise RuntimeError("ast-grep (ast_grep_py) chưa được cài trong engine")

    single_in_pat = set(_SINGLE_CAP_RE.findall(target)) - {"_"}
    multi_in_pat = set(_MULTI_CAP_RE.findall(target))
    single_in_pat -= multi_in_pat
    single_in_rep = set(_SINGLE_CAP_RE.findall(replacement)) - {"_"}
    multi_in_rep = set(_MULTI_CAP_RE.findall(replacement))
    single_in_rep -= multi_in_rep
    unbound = (single_in_rep - single_in_pat) | (multi_in_rep - multi_in_pat)
    if unbound:
        msg = f"Mẫu thay thế dùng biến chưa bắt trong pattern: {', '.join(sorted(unbound))}"
        return {}, [{
            "kind": "ambiguous_match", "file": None, "line": None, "symbol": target, "detail": msg, "blocking": True,
        }], [], [], {}, msg, False

    explicit_lang = _normalize_lang_opt(lang)
    target_files, scope_err = _collect_rewrite_targets(store, root, target, scope_files, source)
    if scope_err is not None:
        return {}, [scope_err], [], [], {}, scope_err["detail"], False

    modified_bodies: dict[str, tuple[_RamFile, str]] = {}
    warnings: list[dict[str, Any]] = []
    total_matches = 0
    truncated = False
    scope_explicit = scope_files is not None

    for rel, g_lang in target_files:
        if total_matches >= limit:
            truncated = True
            break
        rf, blocking_err, warn_item = _read_rewrite_file(
            root, rel, scope_explicit=scope_explicit, target=target, lang=explicit_lang,
            graph_lang=g_lang, source=source, text_overrides=text_overrides,
            file_cache=file_cache, file_hashes_before=file_hashes_before,
        )
        if warn_item is not None:
            warnings.append(warn_item)
        if blocking_err is not None:
            return {}, [blocking_err], warnings, [], {}, blocking_err["detail"], truncated
        if rf is None or not rf.lang:
            continue
        new_text, matched_cnt, file_truncated, file_err = _rewrite_single_file(
            rf, target, replacement, single_in_pat, multi_in_pat, limit - total_matches,
        )
        if file_err is not None:
            return {}, [file_err], warnings, [], {}, file_err["detail"], truncated
        total_matches += matched_cnt
        if file_truncated:
            truncated = True
        if new_text is not None:
            modified_bodies[rel] = (rf, new_text)

    if truncated:
        warnings.append({
            "kind": "matches_truncated",
            "file": None,
            "line": None,
            "symbol": target,
            "detail": f"Số vị trí khớp vượt giới hạn {limit}; kết quả xem trước đã bị cắt bớt (truncated=True).",
            "blocking": False,
        })

    comps = _group_files_by_graph_deps(store, sorted(modified_bodies))
    groups_spec: list[dict[str, Any]] = []
    hunk_group_by_file: dict[str, str] = {}
    for idx, comp in enumerate(comps, start=1):
        gid = f"group-{idx}"
        for rel in comp:
            hunk_group_by_file[rel] = gid
        groups_spec.append({
            "group_id": gid,
            "reason": (
                f"Nhóm phụ thuộc gồm {len(comp)} tệp liên kết trong đồ thị."
                if len(comp) > 1
                else f"Thay đổi độc lập tại {comp[0]}."
            ),
            "files": comp,
            "must_apply_together": True,
        })
    return modified_bodies, [], warnings, groups_spec, hunk_group_by_file, None, truncated


def _python_module_name(rel_file: str) -> str:
    stem = rel_file[:-3] if rel_file.endswith(".py") else rel_file
    if stem.endswith("/__init__"):
        stem = stem[: -len("/__init__")]
    return stem.replace("/", ".")


def _js_relative_specifier(from_file: str, target_file: str) -> str:
    from_dir = posixpath.dirname(from_file) or "."
    rel = posixpath.relpath(target_file, from_dir)
    for ext in (".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"):
        if rel.endswith(ext):
            rel = rel[: -len(ext)]
            break
    if rel.endswith("/index"):
        rel = rel[: -len("/index")]
    if not rel.startswith("."):
        rel = "./" + rel
    return rel


def _update_caller_import_for_move(
    rf: _RamFile,
    old_file: str,
    new_file: str,
    sym_name: str,
) -> tuple[str, str | None]:
    """Cập nhật import tĩnh ở caller khi `move` symbol; trả `(text, manual_review_kind | None)`."""
    if rf.lang == "python":
        old_mod = _python_module_name(old_file)
        new_mod = _python_module_name(new_file)
        lines = rf.text.splitlines(keepends=True)
        changed = False
        out_lines: list[str] = []
        for ln in lines:
            if f"from {old_mod} import " in ln and sym_name in ln:
                out_lines.append(ln.replace(f"from {old_mod} import ", f"from {new_mod} import ", 1))
                changed = True
            else:
                out_lines.append(ln)
        if changed:
            return "".join(out_lines), None
        return rf.text, f"caller_import_manual_review_required:{rf.rel}"

    if rf.lang in ("typescript", "tsx", "javascript", "jsx"):
        old_spec = _js_relative_specifier(rf.rel, old_file)
        new_spec = _js_relative_specifier(rf.rel, new_file)
        pattern = re.compile(
            r"(import\s+(?:type\s+)?\{[^}]*\b"
            + re.escape(sym_name)
            + r"\b[^}]*\}\s+from\s+['\"])"
            + re.escape(old_spec)
            + r"(['\"])"
        )
        updated, count = pattern.subn(rf"\g<1>{new_spec}\g<2>", rf.text)
        if count > 0:
            return updated, None
        return rf.text, f"caller_import_manual_review_required:{rf.rel}"

    return rf.text, f"caller_import_manual_review_required:{rf.rel}"


def _resolve_move_endpoints(
    store: GraphStore,
    root: Path,
    *,
    target: str,
    move_to: str,
    source: SourcePolicy | None,
) -> tuple[str | None, _SymbolDef | None, dict[str, Any] | None]:
    try:
        dst_rel = _normalize_rel_input(move_to)
    except ValueError as exc:
        msg = str(exc)
        return None, None, {"kind": "protected_path", "file": move_to, "line": None, "symbol": target, "detail": msg, "blocking": True}

    ok_dst, err_dst = _is_path_allowed(root, dst_rel, source)
    if not ok_dst:
        msg = err_dst or f"Đích di chuyển bị chặn bởi chính sách nguồn: {dst_rel}"
        return None, None, {"kind": "protected_path", "file": dst_rel, "line": None, "symbol": target, "detail": msg, "blocking": True}

    cands = _query_symbol_candidates(store, target)
    if len(cands) > 1:
        msg = f"Định nghĩa '{target}' mơ hồ ({len(cands)} vị trí); không thể di chuyển."
        return None, None, {"kind": "ambiguous_match", "file": cands[0].file, "line": cands[0].line_start, "symbol": target, "detail": msg, "blocking": True}
    if not cands:
        msg = f"Không tìm thấy ký hiệu '{target}' trong đồ thị để di chuyển."
        return None, None, {"kind": "ambiguous_match", "file": None, "line": None, "symbol": target, "detail": msg, "blocking": True}

    def_sym = cands[0]
    ok_src, err_src = _is_path_allowed(root, def_sym.file, source)
    if not ok_src:
        msg = err_src or f"Tệp nguồn bị chặn: {def_sym.file}"
        return None, None, {"kind": "protected_path", "file": def_sym.file, "line": None, "symbol": def_sym.label, "detail": msg, "blocking": True}
    if def_sym.file == dst_rel:
        msg = f"Đích di chuyển '{dst_rel}' trùng với tệp hiện tại."
        return None, None, {"kind": "name_collision", "file": dst_rel, "line": def_sym.line_start, "symbol": def_sym.label, "detail": msg, "blocking": True}
    if def_sym.line_start is None or def_sym.line_end is None:
        msg = f"Thiếu khoảng dòng cho ký hiệu '{def_sym.label}' tại {def_sym.file}."
        return None, None, {"kind": "ambiguous_match", "file": def_sym.file, "line": None, "symbol": def_sym.label, "detail": msg, "blocking": True}
    return dst_rel, def_sym, None


def _load_move_dst_file(
    root: Path,
    dst_rel: str,
    src_rf: _RamFile,
    *,
    lang: str | None,
    source: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
    file_cache: dict[str, _RamFile],
    file_hashes_before: dict[str, dict[str, str]],
) -> tuple[_RamFile | None, dict[str, Any] | None]:
    if dst_rel in file_cache:
        return file_cache[dst_rel], None
    dst_rf, err_kind, err_detail = _read_ram_file_status(
        root, dst_rel, source=source, text_overrides=text_overrides, explicit_lang=lang,
    )
    if dst_rf is not None:
        file_cache[dst_rel] = dst_rf
        file_hashes_before[dst_rel] = {"sha256": dst_rf.sha256, "eol": dst_rf.eol}
        return dst_rf, None
    if err_kind == "not_found":
        # Chỉ coi là tệp đích mới khi thực sự chưa tồn tại trên đĩa (không che lỗi đọc/thư mục/symlink).
        dst_abs = Path(root).resolve() / dst_rel
        if dst_abs.exists() or dst_abs.is_symlink():
            return None, {
                "kind": "protected_path" if dst_abs.is_symlink() else "read_error",
                "file": dst_rel, "line": None, "symbol": None,
                "detail": f"Đích di chuyển '{dst_rel}' đã tồn tại nhưng không phải tệp thường đọc được.",
                "blocking": True,
            }
        return _RamFile(
            rel=dst_rel, raw_bytes=b"", has_bom=False, text="", eol=src_rf.eol,
            line_sep=src_rf.line_sep, sha256=hashlib.sha256(b"").hexdigest(),
            lang=_lang_for_file(dst_rel, None, lang) or src_rf.lang,
        ), None
    c_kind = err_kind if err_kind in ("protected_path", "read_error", "binary_file") else "read_error"
    return None, {
        "kind": c_kind, "file": dst_rel, "line": None, "symbol": None,
        "detail": err_detail or f"Không đọc được tệp đích '{dst_rel}'.", "blocking": True,
    }


def _update_move_callers(
    store: GraphStore,
    root: Path,
    def_sym: _SymbolDef,
    dst_rel: str,
    *,
    lang: str | None,
    source: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
    file_cache: dict[str, _RamFile],
    file_hashes_before: dict[str, dict[str, str]],
    modified_bodies: dict[str, tuple[_RamFile, str]],
    warnings: list[dict[str, Any]],
) -> dict[str, Any] | None:
    seen_callers: set[str] = set()
    for ref_item in _query_incoming_refs(store, def_sym):
        cf = ref_item.caller_file
        if cf in (def_sym.file, dst_rel) or cf in seen_callers:
            continue
        seen_callers.add(cf)
        ok_c, err_c = _is_path_allowed(root, cf, source)
        if not ok_c:
            return {
                "kind": "protected_path", "file": cf, "line": None, "symbol": def_sym.label,
                "detail": err_c or f"Tệp tham chiếu bị chặn: {cf}", "blocking": True,
            }
        crf = file_cache.get(cf)
        if crf is None:
            crf, err_kind, err_detail = _read_ram_file_status(
                root, cf, source=source, text_overrides=text_overrides, explicit_lang=lang,
            )
            if crf is None:
                c_kind = err_kind if err_kind in ("protected_path", "read_error", "binary_file") else "stale_revision"
                return {
                    "kind": c_kind, "file": cf, "line": None, "symbol": def_sym.label,
                    "detail": err_detail or f"Không đọc được tệp tham chiếu '{cf}' khi move.", "blocking": True,
                }
            file_cache[cf] = crf
            file_hashes_before[cf] = {"sha256": crf.sha256, "eol": crf.eol}
        updated_cf, manual_kind = _update_caller_import_for_move(crf, def_sym.file, dst_rel, def_sym.label)
        if updated_cf != crf.text:
            modified_bodies[cf] = (crf, updated_cf)
        elif manual_kind is not None:
            warnings.append({
                "kind": manual_kind,
                "file": cf,
                "line": ref_item.line,
                "symbol": def_sym.label,
                "detail": f"Không thể tự động cập nhật import cho '{def_sym.label}' tại {cf}; cần rà tay.",
                "blocking": False,
            })
    return None


def _preview_move(
    store: GraphStore,
    root: Path,
    *,
    target: str,
    move_to: str,
    lang: str | None,
    source: SourcePolicy | None,
    text_overrides: dict[str, str] | None,
    file_cache: dict[str, _RamFile],
    file_hashes_before: dict[str, dict[str, str]],
) -> tuple[
    dict[str, tuple[_RamFile, str]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    list[dict[str, Any]],
    dict[str, str],
    str | None,
    tuple[str, str, str] | None,
]:
    conflicts: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    dst_rel, def_sym, ep_err = _resolve_move_endpoints(
        store, root, target=target, move_to=move_to, source=source,
    )
    if ep_err is not None or dst_rel is None or def_sym is None:
        assert ep_err is not None
        conflicts.append(ep_err)
        return {}, conflicts, warnings, [], {}, ep_err["detail"], None

    assert def_sym.line_start is not None and def_sym.line_end is not None
    src_rec = store.file_record(def_sym.file)
    src_rf = file_cache.get(def_sym.file)
    if src_rf is None:
        src_rf, src_err_kind, src_err_detail = _read_ram_file_status(
            root, def_sym.file, source=source, text_overrides=text_overrides,
            graph_lang=src_rec.language if src_rec else None, explicit_lang=lang,
        )
        if src_rf is None:
            c_kind = src_err_kind if src_err_kind in ("protected_path", "read_error", "binary_file") else "stale_revision"
            msg = src_err_detail or f"Không đọc được tệp nguồn {def_sym.file}."
            conflicts.append({"kind": c_kind, "file": def_sym.file, "line": None, "symbol": def_sym.label, "detail": msg, "blocking": True})
            return {}, conflicts, warnings, [], {}, msg, None
        file_cache[def_sym.file] = src_rf
        file_hashes_before[def_sym.file] = {"sha256": src_rf.sha256, "eol": src_rf.eol}

    dst_rf, dst_err = _load_move_dst_file(
        root, dst_rel, src_rf, lang=lang, source=source, text_overrides=text_overrides,
        file_cache=file_cache, file_hashes_before=file_hashes_before,
    )
    if dst_err is not None or dst_rf is None:
        assert dst_err is not None
        conflicts.append(dst_err)
        return {}, conflicts, warnings, [], {}, dst_err["detail"], None

    if dst_rel in file_cache:
        ast_col = _check_name_collision_ast(dst_rf, def_sym.label, is_def_file=True)
        if ast_col is not None:
            conflicts.append(ast_col)
            return {}, conflicts, warnings, [], {}, ast_col["detail"], None

    dst_db_dup = store.conn.execute(
        "SELECT n.dong_bat_dau FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi = ? AND (n.nhan = ? OR n.nhan = ?)",
        (dst_rel, def_sym.label, f"{def_sym.label}()"),
    ).fetchone()
    if dst_db_dup is not None:
        msg = f"Tên đích '{def_sym.label}' đã tồn tại trong {dst_rel}."
        conflicts.append({"kind": "name_collision", "file": dst_rel, "line": dst_db_dup["dong_bat_dau"], "symbol": def_sym.label, "detail": msg, "blocking": True})
        return {}, conflicts, warnings, [], {}, msg, None

    src_lines = src_rf.text.splitlines(keepends=True)
    s_idx, e_idx = max(0, def_sym.line_start - 1), min(len(src_lines), def_sym.line_end)
    extracted_block = "".join(src_lines[s_idx:e_idx]) if s_idx < e_idx else ""
    if not extracted_block or def_sym.label not in extracted_block:
        msg = f"Nội dung {def_sym.file}:{def_sym.line_start} không còn khớp ký hiệu '{def_sym.label}'."
        conflicts.append({"kind": "stale_revision", "file": def_sym.file, "line": def_sym.line_start, "symbol": def_sym.label, "detail": msg, "blocking": True})
        return {}, conflicts, warnings, [], {}, msg, None

    remaining_src = "".join(src_lines[:s_idx] + src_lines[e_idx:])
    if def_sym.label in remaining_src and src_rf.lang == "python":
        remaining_src = f"from {_python_module_name(dst_rel)} import {def_sym.label}{src_rf.line_sep}" + remaining_src

    sep = dst_rf.line_sep or src_rf.line_sep
    norm_block = extracted_block.replace("\r\n", "\n").replace("\n", sep)
    if not norm_block.endswith(sep):
        norm_block += sep
    after_dst = (dst_rf.text + sep + norm_block) if (dst_rf.text and not dst_rf.text.endswith(("\n", "\r\n"))) else (dst_rf.text + norm_block)

    modified_bodies: dict[str, tuple[_RamFile, str]] = {
        def_sym.file: (src_rf, remaining_src),
        dst_rel: (dst_rf, after_dst),
    }
    caller_err = _update_move_callers(
        store, root, def_sym, dst_rel, lang=lang, source=source, text_overrides=text_overrides,
        file_cache=file_cache, file_hashes_before=file_hashes_before,
        modified_bodies=modified_bodies, warnings=warnings,
    )
    if caller_err is not None:
        conflicts.append(caller_err)
        return {}, conflicts, warnings, [], {}, caller_err["detail"], None

    group_id = "group-1"
    return (
        modified_bodies,
        conflicts,
        warnings,
        [{"group_id": group_id, "reason": f"Di chuyển '{def_sym.label}' từ {def_sym.file} sang {dst_rel} cùng cập nhật import phụ thuộc.", "files": sorted(modified_bodies), "must_apply_together": True}],
        {rel: group_id for rel in modified_bodies},
        None,
        (def_sym.file, def_sym.label, dst_rel),
    )


def _projected_block_reason(
    arch_violations: list[dict[str, Any]],
    new_cycles: list[dict[str, Any]],
    proj_warnings: list[dict[str, Any]],
) -> str | None:
    rule_errs = [w for w in proj_warnings if w.get("kind") == "arch_rule_error"]
    if rule_errs:
        return str(rule_errs[0].get("detail") or "Lỗi cấu hình luật kiến trúc G035.")
    if arch_violations and new_cycles:
        return (
            f"Phát hiện {len(arch_violations)} vi phạm luật kiến trúc G035 "
            f"và {len(new_cycles)} vòng phụ thuộc mới sau tái cấu trúc dự kiến."
        )
    if arch_violations:
        rule_ids = ", ".join(sorted({str(v["rule_id"]) for v in arch_violations}))
        return f"Phát hiện {len(arch_violations)} vi phạm luật kiến trúc G035 dự kiến ({rule_ids})."
    if new_cycles:
        return f"Phát hiện {len(new_cycles)} vòng phụ thuộc mới sau tái cấu trúc dự kiến."
    return None


# -------------------------------------------------------------------------------------------------
# Điểm vào công khai `ast_rewrite_preview`
# -------------------------------------------------------------------------------------------------


def ast_rewrite_preview(
    store: GraphStore,
    root: Path,
    *,
    action: AstRewriteAction = "rename",
    target: str = "",
    replacement: str | None = None,
    new_name: str | None = None,
    move_to: str | None = None,
    lang: str | None = None,
    rule_set: dict[str, Any] | list[dict[str, Any]] | None = None,
    scope_files: list[str] | None = None,
    expected_revision: str | None = None,
    source: SourcePolicy | None = None,
    limit: int = 200,
    text_overrides: dict[str, str] | None = None,
    app_conn: sqlite3.Connection | None = None,
    project_id: str | None = None,
) -> dict[str, Any]:
    """Xem trước tái cấu trúc (`rewrite` / `rename` / `move`) hoàn toàn trong RAM (`files_written=0`)."""
    if action not in SUPPORTED_REWRITE_ACTIONS:
        raise ValueError(f"Hành động rewrite không hợp lệ: {action!r} (hỗ trợ: {', '.join(SUPPORTED_REWRITE_ACTIONS)})")
    target_clean = (target or "").strip()
    if not target_clean:
        raise ValueError("`target` không được rỗng")
    if action == "rewrite" and replacement is None:
        raise ValueError("`replacement` là bắt buộc khi action='rewrite'")
    if action == "rename" and (not new_name or not new_name.strip()):
        raise ValueError("`new_name` là bắt buộc khi action='rename'")
    if action == "move" and (not move_to or not move_to.strip()):
        raise ValueError("`move_to` là bắt buộc khi action='move'")

    root_path = Path(root)
    safe_limit = max(1, min(int(limit), 1000))
    file_cache: dict[str, _RamFile] = {}
    file_hashes_before: dict[str, dict[str, str]] = {}

    norm_scope: list[str] | None = None
    if scope_files is not None:
        norm_scope = []
        for raw_rel in scope_files:
            try:
                rel = _normalize_rel_input(raw_rel)
            except ValueError as exc:
                return _blocked_result(
                    action=action, base_revision=None, target=target_clean, replacement=replacement,
                    new_name=new_name, move_to=move_to, block_reason=str(exc),
                    conflicts=[{"kind": "protected_path", "file": str(raw_rel), "line": None, "symbol": target_clean, "detail": str(exc), "blocking": True}],
                    warnings=[], file_hashes_before={},
                )
            ok, err_msg = _is_path_allowed(root_path, rel, source)
            if not ok:
                msg = err_msg or f"Đường dẫn bị chặn: {rel}"
                return _blocked_result(
                    action=action, base_revision=None, target=target_clean, replacement=replacement,
                    new_name=new_name, move_to=move_to, block_reason=msg,
                    conflicts=[{"kind": "protected_path", "file": rel, "line": None, "symbol": target_clean, "detail": msg, "blocking": True}],
                    warnings=[], file_hashes_before={},
                )
            norm_scope.append(rel)

    moved_target: tuple[str, str, str] | None = None
    truncated = False
    if action == "rename":
        assert new_name is not None
        modified_bodies, conflicts, warnings, groups_spec, hunk_group_by_file, block_reason = _preview_rename(
            store, root_path, target=target_clean, new_name=new_name.strip(), lang=lang,
            scope_filter=set(norm_scope) if norm_scope is not None else None,
            source=source, text_overrides=text_overrides,
            file_cache=file_cache, file_hashes_before=file_hashes_before,
        )
    elif action == "rewrite":
        assert replacement is not None
        modified_bodies, conflicts, warnings, groups_spec, hunk_group_by_file, block_reason, truncated = _preview_rewrite(
            store, root_path, target=target_clean, replacement=replacement, lang=lang,
            scope_files=norm_scope, source=source, limit=safe_limit, text_overrides=text_overrides,
            file_cache=file_cache, file_hashes_before=file_hashes_before,
        )
    else:
        assert move_to is not None
        modified_bodies, conflicts, warnings, groups_spec, hunk_group_by_file, block_reason, moved_target = _preview_move(
            store, root_path, target=target_clean, move_to=move_to.strip(), lang=lang,
            source=source, text_overrides=text_overrides,
            file_cache=file_cache, file_hashes_before=file_hashes_before,
        )

    base_revision = _compute_base_revision(store, file_cache)
    if expected_revision is not None:
        last_run = store.last_completed_run()
        commit_sha = last_run[1] if last_run else None
        if expected_revision not in (base_revision, commit_sha):
            msg = f"Mã nguồn đã thay đổi sau lần xem trước (expected={expected_revision}, actual={base_revision})."
            conflicts.append({"kind": "stale_revision", "file": None, "line": None, "symbol": target_clean, "detail": msg, "blocking": True})
            block_reason = block_reason or msg

    if block_reason or any(c.get("blocking") for c in conflicts):
        return _blocked_result(
            action=action, base_revision=base_revision, target=target_clean, replacement=replacement,
            new_name=new_name, move_to=move_to,
            block_reason=block_reason or conflicts[0]["detail"],
            conflicts=conflicts, warnings=warnings, file_hashes_before=file_hashes_before,
            truncated=truncated,
        )

    # Kiểm tra lỗi cú pháp, thiếu parser & placeholder sót trong RAM
    syntax_issues, syntax_warnings = _check_post_rewrite_syntax(modified_bodies)
    warnings.extend(syntax_warnings)
    parse_issues = syntax_issues + _check_placeholder_leftovers(modified_bodies)
    if parse_issues:
        msg = f"Phát hiện {len(parse_issues)} lỗi cú pháp/parser/placeholder sau tái cấu trúc trong RAM."
        return _blocked_result(
            action=action, base_revision=base_revision, target=target_clean, replacement=replacement,
            new_name=new_name, move_to=move_to, block_reason=msg,
            conflicts=conflicts, warnings=warnings, file_hashes_before=file_hashes_before,
            parse_issues=parse_issues, truncated=truncated,
        )

    # Sinh hunk & gom nhóm bắt buộc
    hunks: list[dict[str, Any]] = []
    hunk_ids_by_group: dict[str, list[str]] = defaultdict(list)
    for rel in sorted(modified_bodies):
        before_rf, after_text = modified_bodies[rel]
        gid = hunk_group_by_file[rel]
        file_hunks, _ = _build_hunks_for_file(rel, before_rf, after_text, gid)
        for h in file_hunks:
            hunks.append(h)
            hunk_ids_by_group[gid].append(h["hunk_id"])

    required_groups: list[dict[str, Any]] = []
    for g in groups_spec:
        gid = g["group_id"]
        h_ids = hunk_ids_by_group.get(gid, [])
        if not h_ids:
            continue
        required_groups.append({
            "group_id": gid,
            "reason": g["reason"],
            "hunk_ids": h_ids,
            "files": g["files"],
            "must_apply_together": True,
        })

    # Dự phóng đồ thị trong `:memory:` (0 ghi đĩa) để kiểm luật kiến trúc G035 + vòng phụ thuộc
    proj_conn = _open_projected_memory_graph(
        store, modified_bodies, action=action, moved_symbol_target=moved_target,
    )
    try:
        arch_violations, new_cycles, proj_warnings = _evaluate_projected_arch_and_cycles(
            store, proj_conn, rule_set=rule_set, source=source, app_conn=app_conn, project_id=project_id,
        )
    finally:
        proj_conn.close()

    warnings.extend(proj_warnings)
    proj_conflicts = [w for w in proj_warnings if w.get("blocking")]
    proj_block_reason = _projected_block_reason(arch_violations, new_cycles, proj_warnings)
    is_blocked = bool(proj_block_reason or proj_conflicts)
    blocking_count = sum(1 for w in warnings if w.get("blocking"))

    return {
        "in_memory_only": True,
        "files_written": 0,
        "action": action,
        "base_revision": base_revision,
        "target": target_clean,
        "replacement": replacement,
        "new_name": new_name,
        "move_to": move_to,
        "blocked": is_blocked,
        "stopped": is_blocked,
        "truncated": truncated,
        "block_reason": proj_block_reason,
        "hunks": hunks,
        "required_groups": required_groups,
        "file_hashes_before": file_hashes_before,
        "parse_issues": [],
        "arch_violations": arch_violations,
        "new_cycles": new_cycles,
        "warnings": warnings,
        "conflicts": proj_conflicts,
        "summary": {
            "files_touched": len({h["file"] for h in hunks}),
            "hunks_count": len(hunks),
            "groups_count": len(required_groups),
            "blocking_issues": blocking_count,
        },
    }
