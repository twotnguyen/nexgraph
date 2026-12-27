"""Deterministic offline Architecture Health Score (0–100), McCabe complexity & anti-pattern report (W2.4 / G009 A08).

Computes 5 transparent dimensions directly from SQLite:
- Import cycles (`import_cycles`)
- Community cohesion (`khoi_kien_truc.do_gan_ket`)
- God nodes (high fan-in/fan-out symbols)
- Orphan modules (isolated non-entry source files)
- Dead code ratio (5-pass `detect_dead_code`)

G009 (A08) extensions:
- `formula_version` and `formula` weight/penalty metadata matching `score`
- Per-dimension deduction `files` and `items` (filtered by `SourcePolicy` when given)
- `trend` delta excluding cancelled/failed runs (`trang_thai IN ('huy', 'loi')`)
- Tree-sitter McCabe complexity (`1 + branch_nodes`) per supported grammar; unsupported/unmeasured stays `None` (never `0` or max score)
"""
from __future__ import annotations

import logging
import posixpath
import sqlite3
from collections import defaultdict
from collections.abc import Sequence
from functools import lru_cache
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.cycles import import_cycles
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.report.dead_code import detect_dead_code
from nexgraph_engine.core.ids import EXTERNAL_FILE

logger = logging.getLogger(__name__)

HEALTH_FORMULA_VERSION = "1.1.0"

_WEIGHTS = {
    "cycles": 0.25,
    "cohesion": 0.25,
    "god_nodes": 0.20,
    "orphan_modules": 0.15,
    "dead_code": 0.15,
}

_GOD_DEGREE_MIN = 20
_STRUCTURAL_EDGE_TYPES = (
    "CALLS", "IMPORTS", "INHERITS", "IMPLEMENTS", "REFERENCES",
    "USES_TYPE", "HANDLES", "HTTP_CALLS", "COMPOSES", "NAVIGATES_TO",
)
_ENTRY_BASENAMES = frozenset({
    "main.py", "__main__.py", "__init__.py", "app.py", "cli.py", "manage.py", "wsgi.py", "asgi.py",
    "index.ts", "index.tsx", "index.js", "index.jsx", "index.mjs", "index.cjs",
    "main.ts", "main.tsx", "main.js", "main.mjs", "main.cjs",
    "app.ts", "app.tsx", "app.js", "app.mjs", "app.cjs",
    "route.ts", "route.tsx", "route.js", "route.mjs",
    "layout.tsx", "layout.ts", "page.tsx", "page.ts", "loading.tsx", "error.tsx", "not-found.tsx",
    "middleware.ts", "middleware.js", "middleware.mjs",
    "next.config.mjs", "next.config.ts", "next.config.js",
    "vite.config.ts", "vite.config.mjs", "vitest.config.ts", "eslint.config.mjs", "eslint.config.js",
    "main.dart", "main.go", "main.rs", "lib.rs", "mod.rs", "Program.cs", "Main.java",
})
_NON_CODE_LANGS = frozenset({
    "markdown", "json", "yaml", "toml", "ini", "text", "pdf", "docx", "xlsx",
    "image", "media", "external", "sql", "config",
})
_DTS_SUFFIXES = (".d.ts", ".d.mts", ".d.cts")

MCCABE_SUPPORTED_LANGUAGES = frozenset({
    "python",
    "typescript",
    "tsx",
    "javascript",
    "jsx",
    "go",
    "rust",
    "java",
    "csharp",
    "c_sharp",
    "dart",
    "c",
    "cpp",
})

_FUNCTION_NODES_BY_FAMILY: dict[str, frozenset[str]] = {
    "python": frozenset({"function_definition"}),
    "typescript": frozenset({"function_declaration", "generator_function_declaration", "method_definition", "arrow_function", "function_expression", "generator_function"}),
    "tsx": frozenset({"function_declaration", "generator_function_declaration", "method_definition", "arrow_function", "function_expression", "generator_function"}),
    "javascript": frozenset({"function_declaration", "generator_function_declaration", "method_definition", "arrow_function", "function_expression", "generator_function"}),
    "go": frozenset({"function_declaration", "method_declaration", "func_literal"}),
    "rust": frozenset({"function_item", "closure_expression"}),
    "java": frozenset({"method_declaration", "constructor_declaration", "lambda_expression"}),
    "csharp": frozenset({"method_declaration", "constructor_declaration", "local_function_statement", "lambda_expression"}),
    "dart": frozenset({"function_body"}),
    "c": frozenset({"function_definition"}),
    "cpp": frozenset({"function_definition", "lambda_expression"}),
}

_NESTED_BOUNDARIES_BY_FAMILY: dict[str, frozenset[str]] = {
    "python": frozenset({"function_definition", "lambda"}),
    "typescript": _FUNCTION_NODES_BY_FAMILY["typescript"],
    "tsx": _FUNCTION_NODES_BY_FAMILY["tsx"],
    "javascript": _FUNCTION_NODES_BY_FAMILY["javascript"],
    "go": _FUNCTION_NODES_BY_FAMILY["go"],
    "rust": _FUNCTION_NODES_BY_FAMILY["rust"],
    "java": _FUNCTION_NODES_BY_FAMILY["java"],
    "csharp": _FUNCTION_NODES_BY_FAMILY["csharp"],
    "dart": frozenset({"function_body", "function_expression"}),
    "c": frozenset({"function_definition"}),
    "cpp": _FUNCTION_NODES_BY_FAMILY["cpp"],
}

_BRANCH_NODES_BY_FAMILY: dict[str, frozenset[str]] = {
    "python": frozenset({
        "if_statement",
        "elif_clause",
        "for_statement",
        "while_statement",
        "except_clause",
        "case_clause",
        "conditional_expression",
        "boolean_operator",
        "if_clause",
    }),
    "typescript": frozenset({
        "if_statement",
        "for_statement",
        "for_in_statement",
        "while_statement",
        "do_statement",
        "catch_clause",
        "switch_case",
        "ternary_expression",
    }),
    "tsx": frozenset({
        "if_statement",
        "for_statement",
        "for_in_statement",
        "while_statement",
        "do_statement",
        "catch_clause",
        "switch_case",
        "ternary_expression",
    }),
    "javascript": frozenset({
        "if_statement",
        "for_statement",
        "for_in_statement",
        "while_statement",
        "do_statement",
        "catch_clause",
        "switch_case",
        "ternary_expression",
    }),
    "go": frozenset({
        "if_statement",
        "for_statement",
        "expression_case",
        "type_case",
        "communication_case",
    }),
    "rust": frozenset({
        "if_expression",
        "for_expression",
        "while_expression",
        "loop_expression",
        "match_arm",
    }),
    "java": frozenset({
        "if_statement",
        "for_statement",
        "enhanced_for_statement",
        "while_statement",
        "do_statement",
        "catch_clause",
        "switch_block_statement_group",
        "switch_rule",
        "ternary_expression",
    }),
    "csharp": frozenset({
        "if_statement",
        "for_statement",
        "foreach_statement",
        "while_statement",
        "do_statement",
        "catch_clause",
        "switch_section",
        "switch_expression_arm",
        "conditional_expression",
    }),
    "dart": frozenset({
        "if_statement",
        "for_statement",
        "while_statement",
        "do_statement",
        "catch_clause",
        "switch_statement_case",
        "switch_expression_case",
        "conditional_expression",
        "logical_and_expression",
        "logical_or_expression",
        "if_null_expression",
    }),
    "c": frozenset({
        "if_statement",
        "for_statement",
        "while_statement",
        "do_statement",
        "case_statement",
        "conditional_expression",
    }),
    "cpp": frozenset({
        "if_statement",
        "for_statement",
        "for_range_loop",
        "while_statement",
        "do_statement",
        "catch_clause",
        "case_statement",
        "conditional_expression",
    }),
}

_BOOLEAN_BINARY_OPS = frozenset({b"&&", b"||", b"??"})
_MAX_MCCABE_FILE_BYTES = 2 * 1024 * 1024
_COMPLETED_RUN_STATUSES = frozenset({"hoan_tat", "done", "completed"})
_CANCELLED_RUN_STATUSES = frozenset({"huy", "cancelled", "canceled"})


def _grammar_family(language: str | None, rel_path: str = "") -> str | None:
    suffix = Path(rel_path).suffix.lower() if rel_path else ""
    if suffix in (".cshtml", ".razor"):
        return None
    lang = (language or "").strip().lower()
    if lang == "python" or (not lang and suffix in (".py", ".pyi")):
        return "python"
    if lang == "tsx" or (lang == "typescript" and suffix == ".tsx") or (not lang and suffix == ".tsx"):
        return "tsx"
    if lang == "typescript" or (not lang and suffix in (".ts", ".mts", ".cts")):
        return "typescript"
    if lang in ("javascript", "jsx") or (not lang and suffix in (".js", ".jsx", ".mjs", ".cjs")):
        return "javascript"
    if lang == "go" or (not lang and suffix == ".go"):
        return "go"
    if lang == "rust" or (not lang and suffix == ".rs"):
        return "rust"
    if lang == "java" or (not lang and suffix == ".java"):
        return "java"
    if lang in ("csharp", "c_sharp") or (not lang and suffix == ".cs"):
        return "csharp"
    if lang == "dart" or (not lang and suffix == ".dart"):
        return "dart"
    if lang == "c" or (not lang and suffix == ".c"):
        return "c"
    if lang == "cpp" or (not lang and suffix in (".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx")):
        return "cpp"
    return None


@lru_cache(maxsize=16)
def _mccabe_parser(family: str) -> Any | None:
    try:
        from tree_sitter import Language, Parser

        if family == "python":
            import tree_sitter_python
            return Parser(Language(tree_sitter_python.language()))
        if family == "typescript":
            import tree_sitter_typescript
            return Parser(Language(tree_sitter_typescript.language_typescript()))
        if family == "tsx":
            import tree_sitter_typescript
            return Parser(Language(tree_sitter_typescript.language_tsx()))
        if family == "javascript":
            import tree_sitter_javascript
            return Parser(Language(tree_sitter_javascript.language()))
        if family == "go":
            import tree_sitter_go
            return Parser(Language(tree_sitter_go.language()))
        if family == "rust":
            import tree_sitter_rust
            return Parser(Language(tree_sitter_rust.language()))
        if family == "java":
            import tree_sitter_java
            return Parser(Language(tree_sitter_java.language()))
        if family == "csharp":
            import tree_sitter_c_sharp
            return Parser(Language(tree_sitter_c_sharp.language()))
        if family == "dart":
            import tree_sitter_dart
            return Parser(Language(tree_sitter_dart.language()))
        if family == "c":
            import tree_sitter_c
            return Parser(Language(tree_sitter_c.language()))
        if family == "cpp":
            import tree_sitter_cpp
            return Parser(Language(tree_sitter_cpp.language()))
    except Exception:
        logger.debug("Không nạp được Tree-sitter grammar cho %s", family, exc_info=True)
    return None


def _is_boolean_binary(node: Any, source: bytes) -> bool:
    if node.type != "binary_expression":
        return False
    for child in getattr(node, "children", ()):
        if not child.is_named:
            op = source[child.start_byte:child.end_byte].strip()
            if op in _BOOLEAN_BINARY_OPS:
                return True
    return False


def _node_name(node: Any, source: bytes, family: str) -> str | None:
    if family == "dart" and node.type == "function_body":
        prev = getattr(node, "prev_named_sibling", None)
        if prev is not None:
            sig = prev.child_by_field_name("name") if prev.type == "function_signature" else None
            if sig is None and prev.type == "method_signature":
                for child in prev.children:
                    if child.type == "function_signature":
                        sig = child.child_by_field_name("name")
                        break
            if sig is None:
                for child in prev.children:
                    if child.type == "identifier":
                        sig = child
                        break
            if sig is not None:
                return source[sig.start_byte:sig.end_byte].decode("utf-8", errors="replace").strip() or None
        return None
    name_node = node.child_by_field_name("name")
    if name_node is not None:
        return source[name_node.start_byte:name_node.end_byte].decode("utf-8", errors="replace").strip() or None
    if family in ("c", "cpp") and node.type == "function_definition":
        decl = node.child_by_field_name("declarator")
        while decl is not None:
            if decl.type in ("identifier", "field_identifier"):
                return source[decl.start_byte:decl.end_byte].decode("utf-8", errors="replace").strip() or None
            decl = decl.child_by_field_name("declarator")
    return None


def _count_branch_nodes(fn_node: Any, source: bytes, family: str) -> int:
    branches = _BRANCH_NODES_BY_FAMILY[family]
    nested_boundaries = _NESTED_BOUNDARIES_BY_FAMILY[family]
    count = 0
    stack = list(getattr(fn_node, "children", ()))
    while stack:
        cur = stack.pop()
        if cur.type in nested_boundaries:
            continue
        if cur.type in branches or _is_boolean_binary(cur, source):
            count += 1
        children = getattr(cur, "children", ())
        if children:
            stack.extend(children)
    return count


def compute_function_mccabe(
    source: bytes | str,
    language: str | None,
    rel_path: str = "",
) -> list[dict[str, Any]] | None:
    """Tính độ phức tạp McCabe (`1 + branch_nodes`) cho mọi hàm/phương thức trong `source`.

    Trả về `None` nếu ngôn ngữ chưa hỗ trợ hoặc không parse được (không bao giờ gán `0` hay điểm tối đa).
    """
    family = _grammar_family(language, rel_path)
    if family is None:
        return None
    parser = _mccabe_parser(family)
    if parser is None:
        return None
    raw = source.encode("utf-8", errors="replace") if isinstance(source, str) else source
    try:
        tree = parser.parse(raw)
    except Exception:
        logger.debug("Lỗi Tree-sitter khi đo McCabe cho %s (%s)", rel_path, family, exc_info=True)
        return None

    fn_types = _FUNCTION_NODES_BY_FAMILY[family]
    results: list[dict[str, Any]] = []
    stack = [tree.root_node]
    while stack:
        cur = stack.pop()
        if cur.type in fn_types:
            start_line = int(cur.start_point[0]) + 1
            if family == "dart" and cur.type == "function_body":
                prev = getattr(cur, "prev_named_sibling", None)
                if prev is not None:
                    start_line = int(prev.start_point[0]) + 1
            end_line = int(cur.end_point[0]) + 1
            branches = _count_branch_nodes(cur, raw, family)
            results.append({
                "name": _node_name(cur, raw, family),
                "line_start": start_line,
                "line_end": end_line,
                "branch_nodes": branches,
                "complexity": 1 + branches,
                "language": family,
            })
        children = getattr(cur, "children", ())
        if children:
            stack.extend(reversed(children))
    results.sort(key=lambda item: (item["line_start"], item["line_end"]))
    return results


def _match_symbol_mccabe(
    measured_fns: list[dict[str, Any]],
    label: str,
    line_start: int | None,
    line_end: int | None,
) -> int | None:
    if not measured_fns or line_start is None:
        return None
    clean_label = label.removesuffix("()").strip()
    exact = [
        fn for fn in measured_fns
        if fn["line_start"] == line_start
        or (abs(fn["line_start"] - line_start) <= 2 and (fn["name"] is None or fn["name"] == clean_label))
    ]
    if exact:
        return int(exact[0]["complexity"])
    containing = [
        fn for fn in measured_fns
        if fn["name"] == clean_label and line_end is not None and fn["line_start"] <= line_start <= fn["line_end"] + 2
    ]
    if containing:
        return int(containing[0]["complexity"])
    return None


def measure_project_mccabe(
    conn: sqlite3.Connection,
    root: Path | None = None,
    *,
    source: SourcePolicy | None = None,
    max_hotspots: int = 15,
) -> dict[str, Any]:
    """Đo độ phức tạp McCabe trên các hàm/phương thức trong đồ thị; mục thiếu giữ `None` (`null`)."""
    rows = conn.execute(
        "SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi, t.ngon_ngu, n.dong_bat_dau, n.dong_ket_thuc"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut IN ('function', 'method') AND n.la_kiem_thu = 0"
        " AND t.duong_dan_tuong_doi <> ? AND t.duong_dan_tuong_doi NOT LIKE '%://%'"
        " ORDER BY t.duong_dan_tuong_doi, n.dong_bat_dau, n.id_nut",
        (EXTERNAL_FILE,),
    ).fetchall()

    by_file: dict[str, tuple[str, list[tuple[str, str, int | None, int | None]]]] = {}
    for nid, label, rel, lang, ls, le in rows:
        if source is not None and not source.allows(str(rel)):
            continue
        rel_s = str(rel)
        lang_s = str(lang)
        if rel_s not in by_file:
            by_file[rel_s] = (lang_s, [])
        by_file[rel_s][1].append((str(nid), str(label), ls, le))

    per_lang_values: dict[str, list[int]] = defaultdict(list)
    per_lang_unmeasured: dict[str, int] = defaultdict(int)
    per_lang_supported: dict[str, bool] = {}
    hotspots: list[dict[str, Any]] = []
    unmeasured_reasons: dict[str, int] = defaultdict(int)

    resolved_root = Path(root).resolve() if root is not None else None

    for rel, (lang, symbols) in by_file.items():
        family = _grammar_family(lang, rel)
        supported = family is not None and _mccabe_parser(family) is not None
        per_lang_supported[lang] = supported
        if not supported:
            per_lang_unmeasured[lang] += len(symbols)
            unmeasured_reasons["unsupported_language"] += len(symbols)
            continue
        if resolved_root is None:
            per_lang_unmeasured[lang] += len(symbols)
            unmeasured_reasons["source_unavailable"] += len(symbols)
            continue
        path = resolved_root / rel
        try:
            if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(resolved_root):
                per_lang_unmeasured[lang] += len(symbols)
                unmeasured_reasons["source_unavailable"] += len(symbols)
                continue
            if path.stat().st_size > _MAX_MCCABE_FILE_BYTES:
                per_lang_unmeasured[lang] += len(symbols)
                unmeasured_reasons["file_too_large"] += len(symbols)
                continue
            raw = path.read_bytes()
        except OSError:
            per_lang_unmeasured[lang] += len(symbols)
            unmeasured_reasons["source_unavailable"] += len(symbols)
            continue

        measured_fns = compute_function_mccabe(raw, lang, rel)
        if measured_fns is None:
            per_lang_unmeasured[lang] += len(symbols)
            unmeasured_reasons["parse_failed"] += len(symbols)
            continue

        for nid, label, ls, le in symbols:
            score = _match_symbol_mccabe(measured_fns, label, ls, le)
            if score is None:
                per_lang_unmeasured[lang] += 1
                unmeasured_reasons["span_unmatched"] += 1
                continue
            per_lang_values[lang].append(score)
            hotspots.append({
                "node_id": nid,
                "label": label,
                "file": rel,
                "line_start": ls,
                "line_end": le,
                "language": lang,
                "complexity": score,
            })

    all_values = [v for vals in per_lang_values.values() for v in vals]
    measured_count = len(all_values)
    unmeasured_count = sum(per_lang_unmeasured.values())
    average = round(sum(all_values) / measured_count, 2) if measured_count > 0 else None
    maximum = max(all_values) if measured_count > 0 else None

    per_language: dict[str, dict[str, Any]] = {}
    for lang in sorted({*per_lang_supported, *per_lang_values, *per_lang_unmeasured}):
        vals = per_lang_values.get(lang, [])
        sup = per_lang_supported.get(lang, _grammar_family(lang) is not None)
        per_language[lang] = {
            "supported": sup,
            "measured": len(vals),
            "unmeasured": per_lang_unmeasured.get(lang, 0),
            "average": round(sum(vals) / len(vals), 2) if vals else None,
            "max": max(vals) if vals else None,
        }

    hotspots.sort(key=lambda h: (-int(h["complexity"]), str(h["file"]), int(h["line_start"] or 0)))
    unsupported_langs = sorted(lang for lang, sup in per_lang_supported.items() if not sup)

    return {
        "status": "measured" if measured_count > 0 else "unmeasured",
        "average": average,
        "max": maximum,
        "measured_symbols": measured_count,
        "unmeasured_symbols": unmeasured_count,
        "unmeasured_reasons": {k: int(v) for k, v in sorted(unmeasured_reasons.items())},
        "supported_languages": sorted(MCCABE_SUPPORTED_LANGUAGES),
        "unsupported_languages": unsupported_langs,
        "per_language": per_language,
        "hotspots": hotspots[:max_hotspots],
    }


def compute_health_trend(
    current_score: int,
    current_breakdown: dict[str, dict[str, Any]],
    *,
    conn: sqlite3.Connection | None = None,
    previous_health: dict[str, Any] | None = None,
    history: Sequence[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Tính chênh lệch xu hướng điểm sức khỏe, luôn loại trừ các lượt bị huỷ (`huy`/`cancelled`) và lỗi."""
    completed_runs = 0
    excluded_cancelled_runs = 0
    excluded_failed_runs = 0
    history_unavailable = False

    if conn is not None:
        try:
            for status, cnt in conn.execute("SELECT trang_thai, count(*) FROM lan_lap_chi_muc GROUP BY trang_thai"):
                st = str(status)
                if st in _COMPLETED_RUN_STATUSES:
                    completed_runs += int(cnt)
                elif st in _CANCELLED_RUN_STATUSES:
                    excluded_cancelled_runs += int(cnt)
                elif st in ("loi", "failed", "error"):
                    excluded_failed_runs += int(cnt)
        except sqlite3.Error as exc:
            history_unavailable = True
            logger.warning("Không đọc được lịch sử lan_lap_chi_muc để tính xu hướng sức khỏe: %s", exc)

    baseline: dict[str, Any] | None = None
    if history is not None:
        valid_entries: list[dict[str, Any]] = []
        for entry in history:
            st = str(entry.get("status") or entry.get("trang_thai") or "").lower()
            if st in _CANCELLED_RUN_STATUSES:
                excluded_cancelled_runs += 1
                continue
            if st not in _COMPLETED_RUN_STATUSES:
                if st in ("loi", "failed", "error"):
                    excluded_failed_runs += 1
                continue
            if isinstance(entry.get("score"), (int, float)):
                valid_entries.append(dict(entry))
        if valid_entries:
            baseline = valid_entries[-1]
    elif previous_health is not None:
        st = str(previous_health.get("status") or previous_health.get("trang_thai") or "hoan_tat").lower()
        if st in _CANCELLED_RUN_STATUSES:
            excluded_cancelled_runs += 1
        elif st in _COMPLETED_RUN_STATUSES and isinstance(previous_health.get("score"), (int, float)):
            baseline = dict(previous_health)

    if baseline is None:
        return {
            "available": False,
            "delta": None,
            "previous_score": None,
            "axis_deltas": None,
            "completed_runs": completed_runs,
            "excluded_cancelled_runs": excluded_cancelled_runs,
            "excluded_failed_runs": excluded_failed_runs,
            "reason": "history_unavailable" if history_unavailable else "no_prior_completed_snapshot",
        }

    prev_score = int(round(float(baseline["score"])))
    raw_breakdown = baseline.get("breakdown")
    prev_breakdown: dict[str, Any] = raw_breakdown if isinstance(raw_breakdown, dict) else {}
    axis_deltas: dict[str, int | None] = {}
    for axis, data in current_breakdown.items():
        prev_axis = prev_breakdown.get(axis)
        if isinstance(prev_axis, dict) and isinstance(prev_axis.get("score"), (int, float)):
            axis_deltas[axis] = int(data["score"]) - int(round(float(prev_axis["score"])))
        else:
            axis_deltas[axis] = None

    return {
        "available": True,
        "delta": int(current_score) - prev_score,
        "previous_score": prev_score,
        "axis_deltas": axis_deltas,
        "completed_runs": completed_runs,
        "excluded_cancelled_runs": excluded_cancelled_runs,
        "excluded_failed_runs": excluded_failed_runs,
        "reason": None,
    }


def _grade(score: int) -> str:
    if score >= 90:
        return "A"
    if score >= 80:
        return "B"
    if score >= 70:
        return "C"
    if score >= 60:
        return "D"
    return "F"


def _clamp_score(val: float) -> int:
    return max(0, min(100, round(val)))


def _compute_cycles_axis(
    conn: sqlite3.Connection,
    total_files: int,
    allow_fn: Any,
    anti_patterns: list[dict[str, Any]],
) -> tuple[dict[str, Any], int, float]:
    cyc_data = import_cycles(conn, limit=50)
    cycles = cyc_data["cycles"]
    cycle_count = int(cyc_data["total"])
    cycle_files = {f for c in cycles for f in c["files"]}
    cycle_file_ratio = len(cycle_files) / max(total_files, 1)
    cycle_penalty = min(100.0, cycle_file_ratio * 180.0 + cycle_count * 6.0)
    cycle_score = _clamp_score(100.0 - cycle_penalty)
    cycle_items: list[dict[str, Any]] = []
    for cyc in cycles[:10]:
        fs = cyc["files"]
        visible_fs = [f for f in fs if allow_fn(f)]
        if visible_fs:
            cycle_items.append({
                "file": visible_fs[0],
                "line": 1,
                "node_id": f"{visible_fs[0]}#file",
                "label": " → ".join(visible_fs[:4]),
                "detail": f"Vòng phụ thuộc {cyc['size']} tệp",
            })
            if len(visible_fs) == len(fs):
                anti_patterns.append({
                    "kind": "import_cycle",
                    "severity": "high" if cyc["size"] >= 4 else "medium",
                    "title": f"Vòng phụ thuộc ({cyc['size']} tệp)",
                    "message": " → ".join(visible_fs[:5]) + (" → ..." if len(visible_fs) > 5 else f" → {visible_fs[0]}"),
                    "file": visible_fs[0],
                    "line": 1,
                    "node_id": f"{visible_fs[0]}#file",
                    "files": visible_fs,
                })
    axis = {
        "score": cycle_score,
        "penalty": 100 - cycle_score,
        "weight": _WEIGHTS["cycles"],
        "weighted_penalty": round((100 - cycle_score) * _WEIGHTS["cycles"], 2),
        "files": sorted(f for f in cycle_files if allow_fn(f)),
        "items": cycle_items,
    }
    return axis, cycle_count, cycle_file_ratio


def _compute_cohesion_axis(
    conn: sqlite3.Connection,
    allow_fn: Any,
    anti_patterns: list[dict[str, Any]],
) -> tuple[dict[str, Any], float]:
    comm_rows = conn.execute(
        "SELECT ma_khoi, ten, do_gan_ket FROM khoi_kien_truc ORDER BY do_gan_ket ASC, ma_khoi ASC"
    ).fetchall()
    cohesion_files: set[str] = set()
    cohesion_items: list[dict[str, Any]] = []
    if comm_rows:
        avg_cohesion = sum(float(r[2]) for r in comm_rows) / len(comm_rows)
        cohesion_score = _clamp_score(avg_cohesion * 100.0)
        for cid, cname, coh in comm_rows:
            if float(coh) >= 0.35:
                continue
            comm_files = [
                str(r[0])
                for r in conn.execute(
                    "SELECT DISTINCT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                    " WHERE n.ma_khoi = ? AND n.loai_nut = 'file'"
                    " AND t.duong_dan_tuong_doi <> ? AND t.duong_dan_tuong_doi NOT LIKE '%://%'"
                    " ORDER BY t.duong_dan_tuong_doi",
                    (cid, EXTERNAL_FILE),
                )
            ]
            visible_comm_files = [cf for cf in comm_files if allow_fn(cf)]
            for cf in visible_comm_files:
                cohesion_files.add(cf)
            if comm_files and not visible_comm_files:
                continue
            sample_file = visible_comm_files[0] if visible_comm_files else None
            if sample_file:
                cohesion_items.append({
                    "file": sample_file,
                    "line": 1,
                    "node_id": f"{sample_file}#file",
                    "label": str(cname),
                    "detail": f"Độ gắn kết {round(float(coh), 2)} (< 0.35)",
                })
            anti_patterns.append({
                "kind": "low_cohesion",
                "severity": "medium",
                "title": f"Cụm gắn kết thấp: {cname}",
                "message": f"Độ gắn kết {round(float(coh), 2)} (< 0.35) — nên tách ranh giới module rõ hơn.",
                "file": sample_file,
                "line": 1 if sample_file else None,
                "node_id": f"{sample_file}#file" if sample_file else None,
            })
    else:
        avg_cohesion = 0.75
        cohesion_score = 75
    axis = {
        "score": cohesion_score,
        "penalty": 100 - cohesion_score,
        "weight": _WEIGHTS["cohesion"],
        "weighted_penalty": round((100 - cohesion_score) * _WEIGHTS["cohesion"], 2),
        "files": sorted(cohesion_files),
        "items": cohesion_items,
    }
    return axis, avg_cohesion


def _god_degree_threshold(total_symbols: int) -> int:
    """Ngưỡng bậc God-node co giãn theo quy mô kho để kho lớn không tự động bị 0/100."""
    if total_symbols <= 500:
        return _GOD_DEGREE_MIN
    return min(80, _GOD_DEGREE_MIN + int((total_symbols - 500) ** 0.5))


def _compute_god_nodes_axis(
    conn: sqlite3.Connection,
    total_symbols: int,
    allow_fn: Any,
    anti_patterns: list[dict[str, Any]],
) -> tuple[dict[str, Any], int, float]:
    placeholders = ",".join("?" for _ in _STRUCTURAL_EDGE_TYPES)
    deg_rows = conn.execute(
        "SELECT n.id_nut, n.nhan, t.duong_dan_tuong_doi, n.dong_bat_dau,"
        " (SELECT count(DISTINCT CASE WHEN c.ma_nut_nguon = n.ma_nut THEN c.ma_nut_dich ELSE c.ma_nut_nguon END)"
        "  FROM canh c"
        "  JOIN nut nb ON nb.ma_nut = CASE WHEN c.ma_nut_nguon = n.ma_nut THEN c.ma_nut_dich ELSE c.ma_nut_nguon END"
        "  WHERE (c.ma_nut_nguon = n.ma_nut OR c.ma_nut_dich = n.ma_nut)"
        f"  AND nb.la_kiem_thu = 0 AND c.loai_canh IN ({placeholders})) AS deg"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.loai_nut NOT IN ('file', 'directory', 'repository') AND n.la_kiem_thu = 0"
        " AND t.duong_dan_tuong_doi <> ? AND t.duong_dan_tuong_doi NOT LIKE '%://%'"
        " ORDER BY deg DESC, n.id_nut ASC",
        (*_STRUCTURAL_EDGE_TYPES, EXTERNAL_FILE),
    ).fetchall()
    threshold = _god_degree_threshold(total_symbols)
    god_rows = [r for r in deg_rows if int(r[4]) >= threshold]
    god_node_count = len(god_rows)
    god_node_ratio = god_node_count / max(total_symbols, 1)
    god_penalty = min(100.0, god_node_ratio * 500.0 + min(25.0, god_node_count * 2.5))
    god_score = _clamp_score(100.0 - god_penalty)
    god_files = sorted({str(r[2]) for r in god_rows if allow_fn(str(r[2]))})
    god_items: list[dict[str, Any]] = []
    for nid, label, rel, line_start, deg in god_rows[:10]:
        if allow_fn(str(rel)):
            god_items.append({
                "file": str(rel),
                "line": line_start or 1,
                "node_id": str(nid),
                "label": str(label),
                "detail": f"{deg} cạnh phụ thuộc",
            })
            anti_patterns.append({
                "kind": "god_node",
                "severity": "high" if int(deg) >= max(40, threshold * 2) else "medium",
                "title": f"Nút quá tải (God node): {label}",
                "message": f"Tham gia {deg} cạnh phụ thuộc — điểm nghẽn có nguy cơ lan truyền rộng.",
                "file": rel,
                "line": line_start or 1,
                "node_id": nid,
            })
    axis = {
        "score": god_score,
        "penalty": 100 - god_score,
        "weight": _WEIGHTS["god_nodes"],
        "weighted_penalty": round((100 - god_score) * _WEIGHTS["god_nodes"], 2),
        "files": god_files,
        "items": god_items,
    }
    return axis, god_node_count, god_node_ratio


def _compute_orphan_axis(
    conn: sqlite3.Connection,
    total_files: int,
    allow_fn: Any,
    anti_patterns: list[dict[str, Any]],
) -> tuple[dict[str, Any], int, float]:
    orphan_rows: list[tuple[str, str]] = []
    if total_files >= 4:
        connected_files = {
            r[0]
            for r in conn.execute(
                "SELECT DISTINCT ts.duong_dan_tuong_doi FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
                " WHERE ns.ma_tep <> nd.ma_tep"
                " AND c.loai_canh IN ('IMPORTS', 'CALLS', 'INHERITS', 'IMPLEMENTS', 'REFERENCES', 'HTTP_CALLS', 'HANDLES')"
                " UNION"
                " SELECT DISTINCT td.duong_dan_tuong_doi FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " JOIN tep td ON td.ma_tep = nd.ma_tep"
                " WHERE ns.ma_tep <> nd.ma_tep"
                " AND c.loai_canh IN ('IMPORTS', 'CALLS', 'INHERITS', 'IMPLEMENTS', 'REFERENCES', 'HTTP_CALLS', 'HANDLES')"
            )
        }
        for rel, lang, is_test in conn.execute(
            "SELECT duong_dan_tuong_doi, ngon_ngu, la_kiem_thu FROM tep"
            " WHERE duong_dan_tuong_doi <> ? AND duong_dan_tuong_doi NOT LIKE '%://%'"
            " ORDER BY duong_dan_tuong_doi",
            (EXTERNAL_FILE,),
        ):
            if (
                is_test
                or lang in _NON_CODE_LANGS
                or posixpath.basename(rel) in _ENTRY_BASENAMES
                or str(rel).lower().endswith(_DTS_SUFFIXES)
            ):
                continue
            if rel not in connected_files:
                orphan_rows.append((rel, lang))

    orphan_module_count = len(orphan_rows)
    orphan_module_ratio = orphan_module_count / max(total_files, 1)
    orphan_penalty = min(100.0, orphan_module_ratio * 150.0)
    orphan_score = _clamp_score(100.0 - orphan_penalty)
    orphan_items: list[dict[str, Any]] = []
    for rel, _lang in orphan_rows[:10]:
        if allow_fn(rel):
            orphan_items.append({
                "file": rel,
                "line": 1,
                "node_id": f"{rel}#file",
                "label": posixpath.basename(rel),
                "detail": "Không có liên kết liên tệp",
            })
            anti_patterns.append({
                "kind": "orphan_module",
                "severity": "low",
                "title": f"Module mồ côi: {posixpath.basename(rel)}",
                "message": f"Tệp `{rel}` không có liên kết nhập/gọi với bất kỳ tệp nào khác.",
                "file": rel,
                "line": 1,
                "node_id": f"{rel}#file",
            })
    axis = {
        "score": orphan_score,
        "penalty": 100 - orphan_score,
        "weight": _WEIGHTS["orphan_modules"],
        "weighted_penalty": round((100 - orphan_score) * _WEIGHTS["orphan_modules"], 2),
        "files": sorted(rel for rel, _lang in orphan_rows if allow_fn(rel)),
        "items": orphan_items,
    }
    return axis, orphan_module_count, orphan_module_ratio


def _compute_dead_code_axis(
    conn: sqlite3.Connection,
    allow_fn: Any,
    anti_patterns: list[dict[str, Any]],
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    file_texts: dict[str, str] | None = None,
) -> tuple[dict[str, Any], int, float]:
    dead = detect_dead_code(
        conn, limit=50, root=root, source=source, include_clones=False, file_texts=file_texts,
    )
    dead_code_count = int(dead["total"])
    scanned_symbols = int(dead["scanned_symbols"])
    dead_code_ratio = dead_code_count / max(scanned_symbols, 1)
    dead_penalty = min(100.0, dead_code_ratio * 160.0)
    dead_score = _clamp_score(100.0 - dead_penalty)
    dead_items: list[dict[str, Any]] = []
    for item in dead["items"][:10]:
        if allow_fn(item.get("file")):
            dead_items.append({
                "file": item["file"],
                "line": item["line_start"] or 1,
                "node_id": item["node_id"],
                "label": item["label"],
                "detail": item["reason"],
            })
            anti_patterns.append({
                "kind": "dead_code",
                "severity": "low",
                "title": f"Hàm chưa thấy nơi gọi: {item['label']}",
                "message": f"`{item['qualified_name']}` vượt qua 5 lượt lọc mà không có người gọi trong đồ thị.",
                "file": item["file"],
                "line": item["line_start"] or 1,
                "node_id": item["node_id"],
            })
    axis = {
        "score": dead_score,
        "penalty": 100 - dead_score,
        "weight": _WEIGHTS["dead_code"],
        "weighted_penalty": round((100 - dead_score) * _WEIGHTS["dead_code"], 2),
        "files": sorted({str(it["file"]) for it in dead["items"] if allow_fn(it.get("file"))}),
        "items": dead_items,
    }
    return axis, dead_code_count, dead_code_ratio


def compute_health(
    conn: sqlite3.Connection,
    *,
    root: Path | None = None,
    source: SourcePolicy | None = None,
    previous_health: dict[str, Any] | None = None,
    history: Sequence[dict[str, Any]] | None = None,
    include_complexity: bool = True,
    file_texts: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Compute deterministic 0–100 Architecture Health Score, deduction attribution, trend, and McCabe complexity."""
    total_files = int(
        conn.execute(
            "SELECT count(*) FROM tep"
            " WHERE duong_dan_tuong_doi <> ? AND duong_dan_tuong_doi NOT LIKE '%://%'",
            (EXTERNAL_FILE,),
        ).fetchone()[0]
    )
    total_symbols = int(
        conn.execute(
            "SELECT count(*) FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE n.loai_nut NOT IN ('file', 'directory', 'repository')"
            " AND ifnull(t.duong_dan_tuong_doi, '') <> ? AND ifnull(t.duong_dan_tuong_doi, '') NOT LIKE '%://%'",
            (EXTERNAL_FILE,),
        ).fetchone()[0]
    )

    def _allowed_file(rel_path: str | None) -> bool:
        if not rel_path or rel_path == EXTERNAL_FILE or "://" in rel_path:
            return False
        return source is None or source.allows(rel_path)

    anti_patterns: list[dict[str, Any]] = []
    breakdown: dict[str, dict[str, Any]]
    if total_files == 0 and total_symbols == 0:
        breakdown = {
            name: {
                "score": 0,
                "penalty": 100,
                "weight": weight,
                "weighted_penalty": round(100.0 * weight, 2),
                "files": [],
                "items": [],
            }
            for name, weight in _WEIGHTS.items()
        }
        cycle_count = god_node_count = orphan_module_count = dead_code_count = 0
        cycle_file_ratio = avg_cohesion = god_node_ratio = orphan_module_ratio = dead_code_ratio = 0.0
    else:
        cycles_ax, cycle_count, cycle_file_ratio = _compute_cycles_axis(conn, total_files, _allowed_file, anti_patterns)
        cohesion_ax, avg_cohesion = _compute_cohesion_axis(conn, _allowed_file, anti_patterns)
        god_ax, god_node_count, god_node_ratio = _compute_god_nodes_axis(conn, total_symbols, _allowed_file, anti_patterns)
        orphan_ax, orphan_module_count, orphan_module_ratio = _compute_orphan_axis(conn, total_files, _allowed_file, anti_patterns)
        dead_ax, dead_code_count, dead_code_ratio = _compute_dead_code_axis(
            conn, _allowed_file, anti_patterns, root=root, source=source, file_texts=file_texts,
        )
        breakdown = {
            "cycles": cycles_ax,
            "cohesion": cohesion_ax,
            "god_nodes": god_ax,
            "orphan_modules": orphan_ax,
            "dead_code": dead_ax,
        }
    weighted_sum = sum(d["score"] * d["weight"] for d in breakdown.values())
    overall = _clamp_score(weighted_sum)

    sev_rank = {"high": 0, "medium": 1, "low": 2}
    anti_patterns.sort(key=lambda a: (sev_rank.get(str(a["severity"]), 3), str(a["kind"]), str(a.get("file") or ""), int(a.get("line") or 0)))

    trend = compute_health_trend(
        overall,
        breakdown,
        conn=conn,
        previous_health=previous_health,
        history=history,
    )
    complexity = measure_project_mccabe(conn, root, source=source) if include_complexity else None

    return {
        "score": overall,
        "grade": _grade(overall),
        "formula_version": HEALTH_FORMULA_VERSION,
        "formula": {
            "version": HEALTH_FORMULA_VERSION,
            "weights": dict(_WEIGHTS),
            "weighted_sum": round(weighted_sum, 2),
            "total_penalty": round(sum(d["weighted_penalty"] for d in breakdown.values()), 2),
        },
        "metrics": {
            "total_files": total_files,
            "total_symbols": total_symbols,
            "cycle_count": cycle_count,
            "cycle_file_ratio": round(cycle_file_ratio, 4),
            "avg_cohesion": round(avg_cohesion, 4),
            "god_node_count": god_node_count,
            "god_node_ratio": round(god_node_ratio, 4),
            "orphan_module_count": orphan_module_count,
            "orphan_module_ratio": round(orphan_module_ratio, 4),
            "dead_code_count": dead_code_count,
            "dead_code_ratio": round(dead_code_ratio, 4),
        },
        "breakdown": breakdown,
        "trend": trend,
        "complexity": complexity,
        "anti_patterns": anti_patterns,
    }
