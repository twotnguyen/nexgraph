"""Tìm kiếm và khám phá dần công cụ MCP chỉ đọc (`G041` / `J09` — `+search_tools`).

Nguyên tắc an toàn & ranh giới:
- Chỉ đọc trên danh mục tool đã thực sự đăng ký trong `FastMCP` của phiên hiện hành.
- Không bao giờ cấp thêm quyền và không trả về tool ngoài chế độ hiện tại (vd. `list_repositories` khi `global_graph=False`).
- Khi lọc `read_only_only=True` hoặc `exclude_tools` / `allowed_tools`, mọi tool bị cấm VÀ toàn bộ bí danh (`aliases`)
  của nó bị loại bỏ tuyệt đối khỏi kết quả tìm kiếm.
- Ví dụ đầu vào (`redacted_example`) luôn tĩnh, không chứa bí mật hay đường dẫn máy cá nhân.
"""
from __future__ import annotations

import math
import re
from typing import Any

from nexgraph_engine.core.text.terms import fold

# Thẻ ngữ nghĩa song ngữ Việt/Anh + ví dụ an toàn đã lọc cho từng công cụ MCP.
_TOOL_METADATA: dict[str, dict[str, Any]] = {
    "nexgraph_explore": {
        "aliases": ["explore"],
        "tags": ["explore", "context", "anchor", "rwr", "study", "kham pha", "ngu canh", "hoc", "tim kiem", "tong hop"],
        "example": {"query": "AuthService login", "mode": "keyword", "budget": 4000},
    },
    "batch_query": {
        "aliases": ["batch"],
        "tags": ["batch", "multi step", "pipeline", "gop buoc", "truy van gop", "nhieu buoc", "chain"],
        "example": {"steps": [{"id": "s1", "tool": "search", "params": {"query": "AuthService", "limit": 5}}]},
    },
    "search": {
        "aliases": ["nexgraph_search"],
        "tags": ["search", "symbol", "keyword", "semantic", "hybrid", "tim", "ky hieu", "ham", "lop", "tep"],
        "example": {"query": "AuthService", "limit": 10},
    },
    "find": {
        "aliases": ["nexgraph_find"],
        "tags": ["find", "kind", "filter", "tim theo loai", "class", "function", "route", "document"],
        "example": {"query": "Order", "kind": "class", "limit": 10},
    },
    "get_node": {
        "aliases": ["node", "inspect_node"],
        "tags": ["node", "detail", "symbol", "scip", "twin", "profile", "chi tiet nut", "ho so"],
        "example": {"node_id": "src/auth/service.ts::AuthService.login#method"},
    },
    "get_callers": {
        "aliases": ["callers"],
        "tags": ["caller", "callers", "who calls", "ai goi", "noi goi", "cross check", "tham chieu nguoc"],
        "example": {"node_id": "src/auth/service.ts::AuthService.login#method", "cross_check": True},
    },
    "get_neighbors": {
        "aliases": ["neighbors", "implementations"],
        "tags": ["neighbor", "callees", "imports", "inherits", "implementations", "database", "lang gieng", "ke thua", "trien khai", "bang db"],
        "example": {"node_id": "src/auth/service.ts::AuthService#class", "direction": "both"},
    },
    "tests_for": {
        "aliases": ["related_tests"],
        "tags": ["test", "tests", "coverage", "kiem thu", "test nao kiem", "do phu"],
        "example": {"node_id": "src/auth/service.ts::AuthService.login#method", "include_paths": True},
    },
    "get_impact": {
        "aliases": ["impact", "blast_radius"],
        "tags": ["impact", "blast radius", "change", "cochange", "vung anh huong", "sua", "tac dong"],
        "example": {"node_id": "src/orders/service.ts::createOrder#method", "include_cochange": True},
    },
    "affected": {
        "aliases": ["reverse_impact"],
        "tags": ["affected", "upstream", "propagate", "anh huong nguoc", "lan truyen"],
        "example": {"seed": "src/db/repo.py::find_user#function", "relation_filter": "calls", "depth": 2},
    },
    "verify_changes": {
        "aliases": ["verify"],
        "tags": ["verify", "claims", "regression", "kiem chung", "sau khi sua", "nhan dinh"],
        "example": {"changed_files": ["src/auth/service.ts"]},
    },
    "get_diagnostics": {
        "aliases": ["diagnostics", "traceback"],
        "tags": ["diagnostics", "lsp", "sarif", "lint", "traceback", "stack trace", "chan doan", "loi"],
        "example": {"view": "summary"},
    },
    "dead_code": {
        "aliases": ["unused", "clones"],
        "tags": ["dead code", "unused", "clones", "duplicate", "ma it dung", "ma thua", "trung lap"],
        "example": {"include_clones": True},
    },
    "get_architecture": {
        "aliases": ["architecture", "atlas", "c4"],
        "tags": ["architecture", "blocks", "folder", "c4", "swimlane", "deployment", "features", "atlas", "kien truc", "khoi", "ban do"],
        "example": {"view": "blocks"},
    },
    "get_evidence": {
        "aliases": ["evidence"],
        "tags": ["evidence", "edge", "claim", "bang chung", "canh", "mui ten"],
        "example": {"from_block": "dir:src/api", "to_block": "dir:src/services"},
    },
    "get_arch_pattern": {
        "aliases": ["arch_pattern", "cycles"],
        "tags": ["pattern", "layers", "cycles", "scc", "mo hinh kien truc", "phan tang", "chu trinh", "vong phu thuoc"],
        "example": {"sections": ["cycles"], "scope": "file"},
    },
    "check_arch_rules": {
        "aliases": ["arch_rules"],
        "tags": ["rules", "forbidden", "allowed", "luat kien truc", "vi pham", "kiem tra luat"],
        "example": {"scope": "file"},
    },
    "get_architecture_delta": {
        "aliases": ["arch_delta"],
        "tags": ["delta", "diff", "drift", "chenh lech kien truc", "bien dong", "nguoc chieu"],
        "example": {"scope": "block"},
    },
    "read_code": {
        "aliases": ["code"],
        "tags": ["read code", "snippet", "source", "doc ma", "trich dan", "doan ma"],
        "example": {"file": "src/auth/service.ts", "start": 1, "end": 40},
    },
    "read_file": {
        "aliases": ["read", "outline"],
        "tags": ["read file", "outline", "directory", "list dir", "doc tep", "dan y", "thu muc"],
        "example": {"path": "src/app.ts", "start": 1, "end": 50},
    },
    "inspect_tabular_file": {
        "aliases": ["tabular", "csv", "sqlite"],
        "tags": ["csv", "tsv", "sqlite", "table", "tabular", "bang", "du lieu bang", "csdl ngoai"],
        "example": {"path": "data/sample.csv", "limit": 20},
    },
    "grep": {
        "aliases": ["text_search"],
        "tags": ["grep", "regex", "text", "string", "tim chuoi", "bieu thuc", "noi dung tep"],
        "example": {"pattern": "Authorization", "enclosing": True},
    },
    "glob": {
        "aliases": ["find_files"],
        "tags": ["glob", "files", "path pattern", "tim tep", "mau ten tep"],
        "example": {"pattern": "**/*.ts"},
    },
    "ast_search": {
        "aliases": ["ast", "cst", "rewrite_preview"],
        "tags": ["ast", "cst", "ast-grep", "pattern", "rules", "rewrite", "refactor", "cau truc cu phap", "tai cau truc"],
        "example": {"pattern": "console.log($MSG)", "lang": "ts"},
    },
    "get_section": {
        "aliases": ["section", "doc_section"],
        "tags": ["markdown", "heading", "docx", "pdf", "section", "tai lieu", "muc tai lieu"],
        "example": {"label": "Architecture"},
    },
    "query_graph": {
        "aliases": ["ask_graph"],
        "tags": ["query graph", "bfs", "dfs", "subgraph", "do thi con", "hoi do thi"],
        "example": {"question": "authentication flow", "mode": "bfs"},
    },
    "get_context": {
        "aliases": ["context", "excerpts", "chunks"],
        "tags": ["context", "excerpts", "budget", "chunks", "explain", "ngu canh", "ngan sach"],
        "example": {"question": "how checkout works", "budget": 4000},
    },
    "shortest_path": {
        "aliases": ["path", "paths"],
        "tags": ["path", "shortest path", "route between", "duong di", "ket noi giua hai nut"],
        "example": {"source": "src/a.ts::entry#function", "target": "src/b.ts::save#function"},
    },
    "god_nodes": {
        "aliases": ["hubs"],
        "tags": ["god nodes", "hub", "central", "nut trung tam", "nut lon"],
        "example": {"limit": 10},
    },
    "graph_stats": {
        "aliases": ["stats", "freshness", "health", "eval"],
        "tags": ["stats", "stale", "freshness", "health", "coverage", "preflight", "scip", "eval", "thong ke", "do tuoi", "phong do"],
        "example": {"sections": ["freshness", "stats"]},
    },
    "get_community": {
        "aliases": ["community", "cluster"],
        "tags": ["community", "cluster", "guide", "cong dong", "cum", "huong dan"],
        "example": {"community_id": 0, "sections": ["guide"]},
    },
    "get_reading_order": {
        "aliases": ["topo", "reading_order"],
        "tags": ["reading order", "topo", "topological", "learn", "debug", "modify", "thu tu doc", "hoc du an"],
        "example": {"goal": "learn", "scope": "file", "limit": 30},
    },
    "list_flows": {
        "aliases": ["flows"],
        "tags": ["flows", "execution", "entry points", "luong thuc thi", "danh sach luong", "tinh nang"],
        "example": {"limit": 20},
    },
    "trace_flow": {
        "aliases": ["trace"],
        "tags": ["trace", "flow", "code_order", "cross_service", "runtime_diff", "guards", "effects", "truy vet luong", "buoc chay"],
        "example": {"flow_id": 1, "view": "code_order"},
    },
    "trace_taint": {
        "aliases": ["taint", "slice"],
        "tags": ["taint", "security", "sanitize", "sql injection", "xss", "cfg", "slice", "truy vet taint", "bao mat", "cat lat"],
        "example": {"mode": "trace"},
    },
    "list_routes": {
        "aliases": ["routes", "endpoints", "http"],
        "tags": ["routes", "http", "api", "endpoint", "controller", "observed_diff", "har", "middleware", "duong dan api"],
        "example": {"limit": 20},
    },
    "route_sequence": {
        "aliases": ["sequence"],
        "tags": ["sequence", "diagram", "endpoint", "so do tuan tu", "trinh tu"],
        "example": {"route_id": "route:GET:/health"},
    },
    "list_screens": {
        "aliases": ["screens", "ui", "design_tokens"],
        "tags": ["screens", "ui", "navigation", "flutter", "react", "design tokens", "man hinh", "dieu huong"],
        "example": {"sections": ["screens"]},
    },
    "git_hotspots": {
        "aliases": ["hotspots", "git", "churn"],
        "tags": ["git", "hotspots", "churn", "bus factor", "coupling", "lich su commit", "diem nong"],
        "example": {"limit": 15},
    },
    "tech_stack": {
        "aliases": ["stack", "dependencies", "release_manifest"],
        "tags": ["tech stack", "dependencies", "manifest", "lockfile", "radar", "asar", "source map", "thu vien", "phu thuoc"],
        "example": {"sections": ["usage"]},
    },
    "recall": {
        "aliases": ["memory_recall"],
        "tags": ["recall", "memory", "lesson", "decision", "investigation", "annotations", "ky uc", "bai hoc", "quyet dinh", "dieu tra"],
        "example": {"scope": "lessons"},
    },
    "remember": {
        "aliases": ["memory_write"],
        "tags": ["remember", "save lesson", "record decision", "ghi nho", "luu bai hoc", "ghi ky uc"],
        "example": {"kind": "lesson", "text": "Kiểm tra token trước khi xử lý.", "node_ids": []},
    },
    "list_prs": {
        "aliases": ["prs"],
        "tags": ["pr", "pull request", "open prs", "danh sach pr"],
        "example": {"limit": 10},
    },
    "triage_prs": {
        "aliases": ["pr_triage"],
        "tags": ["triage", "pr priority", "review first", "phan loai pr", "uu tien review"],
        "example": {"limit": 10},
    },
    "get_pr_impact": {
        "aliases": ["pr_impact"],
        "tags": ["pr impact", "pull request impact", "anh huong pr", "review pr"],
        "example": {"pr_number": 1},
    },
    "review_status": {
        "aliases": ["pr_status"],
        "tags": ["review status", "pr check", "trang thai review"],
        "example": {"pr_number": 1},
    },
    "list_repositories": {
        "aliases": ["repos", "global_contracts"],
        "tags": ["repositories", "multi repo", "global", "contracts", "da kho", "lien kho"],
        "example": {},
    },
    "search_tools": {
        "aliases": ["find_tools", "discover_tools"],
        "tags": ["search tools", "tool catalog", "discover", "tim cong cu", "danh muc cong cu"],
        "example": {"query": "impact blast radius", "limit": 5},
    },
}


def _tokenize_search(text: str) -> set[str]:
    out: set[str] = set()
    folded = fold(text or "")
    for raw in re.findall(r"[a-z0-9_]+", folded):
        if len(raw) >= 2:
            out.add(raw)
        for part in raw.split("_"):
            if len(part) >= 2:
                out.add(part)
    return out


def _summarize_parameters(input_schema: dict[str, Any]) -> str:
    props = input_schema.get("properties")
    if not isinstance(props, dict) or not props:
        return "(không có tham số)"
    required = set(input_schema.get("required") or [])
    parts: list[str] = []
    for pname, spec in list(props.items())[:10]:
        if not isinstance(spec, dict):
            continue
        ptype = spec.get("type")
        if not ptype and isinstance(spec.get("anyOf"), list):
            types = [str(s.get("type")) for s in spec["anyOf"] if isinstance(s, dict) and s.get("type") and s.get("type") != "null"]
            ptype = "|".join(types) if types else "any"
        if isinstance(spec.get("enum"), list) and spec["enum"]:
            ptype = "|".join(str(v) for v in spec["enum"][:5])
        opt = "" if pname in required else "?"
        parts.append(f"{pname}{opt}: {ptype or 'any'}")
    if len(props) > 10:
        parts.append(f"... (+{len(props) - 10})")
    return ", ".join(parts)


def _tool_effect(tool: Any) -> str:
    ann = getattr(tool, "annotations", None)
    read_only = getattr(ann, "readOnlyHint", True) if ann is not None else True
    return "read_only" if read_only else "writes_memory"


def _score_tool_candidate(
    tname: str,
    meta: dict[str, Any],
    safe_aliases: list[str],
    tokens_tuple: tuple[set[str], set[str], set[str]],
    *,
    q_folded: str,
    q_tokens: set[str],
    idf: dict[str, float],
    total_idf: float,
) -> float:
    if not q_tokens:
        return 1.0
    name_toks, tag_toks, all_toks = tokens_tuple
    exact_name = 4.0 if (q_folded == fold(tname) or any(q_folded == fold(a) for a in safe_aliases)) else 0.0
    phrase_in_tags = 0.0
    for tg in meta.get("tags", ()):
        ftg = fold(str(tg))
        if ftg and (ftg in q_folded or (len(q_folded) >= 3 and q_folded in ftg)):
            phrase_in_tags = max(phrase_in_tags, 1.8 if " " in ftg else 1.0)
    name_cov = sum(idf[t] for t in q_tokens if t in name_toks) / total_idf
    tag_cov = sum(idf[t] for t in q_tokens if t in tag_toks) / total_idf
    all_cov = sum(idf[t] for t in q_tokens if t in all_toks) / total_idf
    prefix_hits = sum(
        idf[qt] / total_idf
        for qt in q_tokens
        if qt not in all_toks
        and len(qt) >= 3
        and any(dt.startswith(qt) or qt.startswith(dt) for dt in all_toks if len(dt) >= 3)
    )
    score = exact_name + phrase_in_tags + 3.0 * name_cov + 2.4 * tag_cov + 1.5 * all_cov + 1.2 * prefix_hits
    if tname == "search_tools" and "tool" not in q_tokens and "cong" not in q_tokens:
        score *= 0.25
    return score


def search_registered_tools(
    registered_tools: list[Any],
    *,
    query: str = "",
    limit: int = 8,
    read_only_only: bool = False,
    include_schema: bool = False,
    allowed_tools: list[str] | None = None,
    exclude_tools: list[str] | None = None,
) -> dict[str, Any]:
    """Tìm kiếm trên đúng tập công cụ đã đăng ký trong MCP server hiện hành (không cấp thêm quyền, không rò alias)."""
    clamped_limit = max(1, min(int(limit), 30))
    allowed_set = {t.strip() for t in allowed_tools if isinstance(t, str) and t.strip()} if allowed_tools is not None else None
    excluded_set = {t.strip() for t in (exclude_tools or []) if isinstance(t, str) and t.strip()}

    eligible: list[tuple[Any, str, dict[str, Any]]] = []
    forbidden_names: set[str] = set(excluded_set)
    for tool in registered_tools:
        tname = str(getattr(tool, "name", "") or "")
        if not tname:
            continue
        effect = _tool_effect(tool)
        if (read_only_only and effect != "read_only") or (allowed_set is not None and tname not in allowed_set) or tname in excluded_set:
            forbidden_names.add(tname)
            continue
        eligible.append((tool, effect, _TOOL_METADATA.get(tname, {})))

    eligible_names = {str(getattr(t, "name", "")) for t, _, _ in eligible}
    forbidden_aliases: set[str] = set(forbidden_names)
    for name, meta in _TOOL_METADATA.items():
        if name not in eligible_names:
            forbidden_aliases.add(name)
            forbidden_aliases.update(str(al) for al in meta.get("aliases", ()))

    q_clean = (query or "").strip()
    q_folded = fold(q_clean)
    q_tokens = _tokenize_search(q_clean)

    doc_tokens: dict[str, tuple[set[str], set[str], set[str]]] = {}
    df: dict[str, int] = {tok: 0 for tok in q_tokens}
    for tool, _effect, meta in eligible:
        tname = str(tool.name)
        desc = str(getattr(tool, "description", "") or "")
        safe_aliases = [str(a) for a in meta.get("aliases", ()) if str(a) not in forbidden_aliases]
        name_toks = _tokenize_search(f"{tname} {' '.join(safe_aliases)}")
        tag_toks = _tokenize_search(" ".join(str(x) for x in meta.get("tags", ())))
        schema = getattr(tool, "parameters", None) or getattr(tool, "inputSchema", None) or {}
        param_names = " ".join(schema.get("properties", {}).keys()) if isinstance(schema, dict) else ""
        all_toks = name_toks | tag_toks | _tokenize_search(f"{desc} {param_names}")
        doc_tokens[tname] = (name_toks, tag_toks, all_toks)
        for tok in q_tokens:
            if tok in all_toks:
                df[tok] += 1

    n_docs = max(1, len(eligible))
    idf = {tok: math.log((n_docs + 1.0) / (df[tok] + 1.0)) + 1.0 for tok in q_tokens}
    total_idf = sum(idf.values()) or 1.0

    ranked: list[tuple[float, str, dict[str, Any]]] = []
    for tool, effect, meta in eligible:
        tname = str(tool.name)
        desc = str(getattr(tool, "description", "") or "").strip()
        first_line = desc.splitlines()[0].strip() if desc else tname
        schema = getattr(tool, "parameters", None) or getattr(tool, "inputSchema", None) or {}
        safe_aliases = [str(a) for a in meta.get("aliases", ()) if str(a) not in forbidden_aliases]
        score = _score_tool_candidate(
            tname,
            meta,
            safe_aliases,
            doc_tokens[tname],
            q_folded=q_folded,
            q_tokens=q_tokens,
            idf=idf,
            total_idf=total_idf,
        )
        if q_tokens and score <= 0.0:
            continue
        entry: dict[str, Any] = {
            "name": tname,
            "purpose": first_line,
            "effect": effect,
            "parameters_summary": _summarize_parameters(schema if isinstance(schema, dict) else {}),
            "aliases": safe_aliases,
            "redacted_example": meta.get("example", {}),
            "score": round(score, 4),
        }
        if include_schema and isinstance(schema, dict):
            entry["inputSchema"] = schema
        ranked.append((score, tname, entry))

    ranked.sort(key=lambda item: (-item[0], item[1]))
    results = [item[2] for item in ranked[:clamped_limit]]
    return {
        "query": q_clean,
        "total_eligible": len(eligible),
        "returned": len(results),
        "read_only_only": read_only_only,
        "tools": results,
    }
