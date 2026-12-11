"""Tính Health Score 4 trục (0–100) và sinh Baseline Suggestions tất định 3 cấp độ (vi/en)."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

GOD_NODE_DEGREE_MIN = 8
GOD_NODE_CRITICAL_DEGREE = 20
DEEP_FLOW_DEPTH_MIN = 5
DEEP_FLOW_STEPS_MIN = 10


@dataclass(frozen=True)
class AdvisorSignalBundle:
    """Tập hợp tín hiệu đã lọc theo `scope` và `keep_file` để chấm điểm và sinh gợi ý."""

    prod_files_count: int
    test_files_count: int
    prod_symbols_count: int
    prod_callables_count: int
    tested_callables_count: int
    key_candidates_count: int
    arch_pattern: dict[str, Any]
    communities: list[dict[str, Any]]
    db_tables: list[dict[str, Any]]
    db_diagnostics: list[dict[str, Any]]
    top_god_nodes: list[dict[str, Any]]
    flagged_god_nodes: list[dict[str, Any]]
    surprising: list[dict[str, Any]]
    cycles_total: int
    cycles_items: list[dict[str, Any]]
    isolated_total: int
    isolated_items: list[dict[str, Any]]
    ambiguous_total: int
    parse_errors_total: int
    parse_errors_items: list[dict[str, Any]]
    test_gaps: list[dict[str, Any]]
    oversized_hotspots: list[dict[str, Any]]
    deep_flows: list[dict[str, Any]]


def _clamp_score(value: float) -> int:
    return max(0, min(100, round(value)))


def _score_architecture(b: AdvisorSignalBundle) -> int:
    score = 100.0
    violations = int(b.arch_pattern.get("violations_count", 0))
    score -= min(45, violations * 8)
    score -= min(30, b.cycles_total * 10)
    primary_id = str(b.arch_pattern.get("primary_id", "modular_flat"))
    confidence = str(b.arch_pattern.get("confidence", "low"))
    if primary_id in ("modular_flat", "script_or_library") and b.prod_files_count >= 10:
        score -= 12
    elif confidence == "low" and b.prod_files_count >= 6:
        score -= 8
    cohesions = [float(c["cohesion"]) for c in b.communities if isinstance(c.get("cohesion"), (int, float))]
    if len(cohesions) >= 2:
        mean_coh = sum(cohesions) / len(cohesions)
        if mean_coh < 0.35:
            score -= min(10, round((0.35 - mean_coh) * 30))
    if b.ambiguous_total > 0:
        score -= min(8, b.ambiguous_total // 3)
    return _clamp_score(score)


def _score_modularity(b: AdvisorSignalBundle) -> int:
    score = 100.0
    score -= min(35, len(b.flagged_god_nodes) * 10)
    if b.flagged_god_nodes and max(int(g["degree"]) for g in b.flagged_god_nodes) >= GOD_NODE_CRITICAL_DEGREE:
        score -= 5
    score -= min(30, b.cycles_total * 12)
    if b.isolated_total > 0:
        ratio_pen = round((b.isolated_total / max(b.prod_symbols_count, 1)) * 40)
        count_pen = b.isolated_total * 2
        score -= min(25, max(count_pen, ratio_pen))
    score -= min(15, len(b.oversized_hotspots) * 4)
    score -= min(15, b.parse_errors_total * 5)
    return _clamp_score(score)


def _score_database(b: AdvisorSignalBundle) -> int | None:
    if not b.db_tables:
        return None
    score = 100.0
    penalties = {
        "fk_cycle": 0,
        "deep_cascade_chain": 0,
        "schema_conflict": 0,
        "missing_primary_key": 0,
        "missing_fk_index": 0,
        "unused_table": 0,
    }
    caps = {
        "fk_cycle": 36,
        "deep_cascade_chain": 30,
        "schema_conflict": 20,
        "missing_primary_key": 25,
        "missing_fk_index": 24,
        "unused_table": 12,
    }
    for diag in b.db_diagnostics:
        rule = str(diag.get("rule", ""))
        sev = str(diag.get("severity", "info"))
        if rule == "fk_cycle":
            penalties[rule] += 18
        elif rule == "deep_cascade_chain":
            penalties[rule] += 14 if sev == "error" else 8
        elif rule in ("schema_conflict", "missing_primary_key"):
            penalties[rule] += 10
        elif rule == "missing_fk_index":
            penalties[rule] += 6
        elif rule == "unused_table":
            penalties[rule] += 3
    for rule, raw in penalties.items():
        score -= min(caps[rule], raw)
    return _clamp_score(score)


def _score_testing(b: AdvisorSignalBundle) -> int:
    if b.prod_symbols_count == 0 and b.key_candidates_count == 0:
        return 100
    symbol_cov = (
        b.tested_callables_count / b.prod_callables_count
        if b.prod_callables_count > 0
        else (1.0 if b.test_files_count > 0 else 0.0)
    )
    if b.key_candidates_count > 0:
        key_cov = max(0.0, 1.0 - (len(b.test_gaps) / b.key_candidates_count))
    else:
        key_cov = symbol_cov
    score = 65.0 * key_cov + 35.0 * symbol_cov
    if b.test_files_count > 0:
        score = min(100.0, score + 10.0)
    return _clamp_score(score)


def compute_health(b: AdvisorSignalBundle) -> dict[str, Any]:
    """Tính `AdvisorHealth` 4 trục + tổng hợp + bộ chỉ số định lượng."""
    arch = _score_architecture(b)
    mod = _score_modularity(b)
    db = _score_database(b)
    testing = _score_testing(b)
    if db is not None:
        overall = _clamp_score(0.30 * arch + 0.30 * mod + 0.20 * db + 0.20 * testing)
    else:
        overall = _clamp_score(0.38 * arch + 0.37 * mod + 0.25 * testing)
    return {
        "overall_score": overall,
        "axes": {
            "architecture": arch,
            "modularity": mod,
            "database": db,
            "testing": testing,
        },
        "metrics": {
            "god_nodes": len(b.flagged_god_nodes),
            "cycles": b.cycles_total,
            "isolated_nodes": b.isolated_total,
            "layer_violations": int(b.arch_pattern.get("violations_count", 0)),
            "test_gaps": len(b.test_gaps),
            "db_issues": len(b.db_diagnostics),
        },
    }


def _ev(
    label: str,
    *,
    node_id: str | None = None,
    file: str | None = None,
    line: int | None = None,
) -> dict[str, Any]:
    return {
        "label": label,
        "node_id": node_id,
        "file": file,
        "line": line,
        "verified": True,
    }


def _suggestion(
    *,
    sid: str,
    tier: int,
    category: str,
    priority: str,
    effort: str,
    title: str,
    problem: str,
    recommendation: str,
    steps: list[str],
    expected_impact: str,
    evidence: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "id": sid,
        "tier": tier,
        "source": "graph_rule",
        "category": category,
        "priority": priority,
        "effort": effort,
        "title": title,
        "problem": problem,
        "recommendation": recommendation,
        "steps": steps,
        "expected_impact": expected_impact,
        "evidence": evidence,
        "status": "open",
    }


def _db_table_node_map(b: AdvisorSignalBundle) -> dict[str, str | None]:
    return {str(t["id"]): t.get("node_id") for t in b.db_tables}


def _db_diag_evidence(
    diags: list[dict[str, Any]],
    table_nodes: dict[str, str | None],
    limit: int = 5,
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for d in diags[:limit]:
        tid = str(d["table_id"])
        col = d.get("column_name")
        short_name = tid.removeprefix("db:")
        label = f"{short_name}.{col}" if col else short_name
        out.append(_ev(label, node_id=table_nodes.get(tid), file=d.get("file"), line=d.get("line")))
    return out


def _tier1_suggestions(b: AdvisorSignalBundle, lang: str, table_nodes: dict[str, str | None]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    en = lang == "en"

    if b.parse_errors_total > 0:
        severe = any(e["kind"] in ("parse_unusable", "read") for e in b.parse_errors_items)
        ev = [_ev(f"{e['file']} ({e['kind']})", file=e["file"], line=1) for e in b.parse_errors_items[:5]]
        out.append(_suggestion(
            sid="rule:t1:parse_errors",
            tier=1,
            category="modularity",
            priority="P0" if severe else "P1",
            effort="S",
            title=(
                f"Fix {b.parse_errors_total} source parse/index error(s)"
                if en else f"Khắc phục {b.parse_errors_total} lỗi phân tích mã nguồn"
            ),
            problem=(
                f"{b.parse_errors_total} file(s) failed full AST parsing or extraction, causing blind spots in dependency and impact analysis."
                if en else
                f"Có {b.parse_errors_total} tệp gặp lỗi phân tích cú pháp hoặc trích xuất, khiến đồ thị phụ thuộc và vùng ảnh hưởng bị thiếu hụt."
            ),
            recommendation=(
                "Repair syntax errors, encoding issues, or split oversized generated files so every source file parses cleanly."
                if en else
                "Sửa lỗi cú pháp/mã hóa hoặc loại trừ tệp sinh tự động quá lớn để bộ phân tích đọc đầy đủ cấu trúc mã nguồn."
            ),
            steps=[
                "Inspect each failing file reported in evidence." if en else "Kiểm tra từng tệp bị lỗi trong danh sách bằng chứng.",
                "Fix syntax/encoding issues or add generated artifacts to ignore rules." if en else "Sửa lỗi cú pháp/mã hóa hoặc đưa tệp sinh tự động vào danh sách bỏ qua.",
                "Re-index the project and verify parse errors drop to zero." if en else "Lập chỉ mục lại dự án và xác nhận số lỗi phân tích về 0.",
            ],
            expected_impact=(
                "Restores complete call/import graph accuracy for downstream refactoring and AI context."
                if en else
                "Khôi phục độ chính xác đầy đủ cho đồ thị gọi hàm/import và ngữ cảnh phân tích AI."
            ),
            evidence=ev,
        ))

    if b.test_gaps:
        n = len(b.test_gaps)
        ev = [_ev(g["label"], node_id=g["node_id"], file=g["file"], line=g["line"]) for g in b.test_gaps[:5]]
        prio = "P0" if (n >= 5 or b.test_files_count == 0) else "P1"
        out.append(_suggestion(
            sid="rule:t1:test_gaps",
            tier=1,
            category="testing",
            priority=prio,
            effort="S",
            title=(
                f"Add tests for {n} uncovered key entrypoint(s) & hub symbol(s)"
                if en else f"Bổ sung kiểm thử cho {n} điểm vào và ký hiệu trung tâm chưa có test"
            ),
            problem=(
                f"{n} high-impact entrypoint or central symbol(s) have no linked TESTED_BY coverage, increasing regression risk."
                if en else
                f"Phát hiện {n} điểm vào luồng thực thi hoặc ký hiệu trung tâm chưa có liên kết kiểm thử (TESTED_BY), làm tăng rủi ro hồi quy khi sửa mã."
            ),
            recommendation=(
                "Start with fast unit or integration tests covering the happy path and primary error branches of these symbols."
                if en else
                "Ưu tiên viết unit test hoặc integration test nhanh bao phủ luồng chính và các nhánh lỗi quan trọng của những ký hiệu này."
            ),
            steps=[
                "Create or extend test suites targeting the listed entrypoints/symbols." if en else "Tạo hoặc mở rộng bộ test cho các điểm vào/ký hiệu được liệt kê.",
                "Cover primary business logic, invalid inputs, and boundary conditions." if en else "Bao phủ luồng nghiệp vụ chính, dữ liệu đầu vào sai và điều kiện biên.",
                "Run the test suite and re-index to confirm TESTED_BY edges are linked." if en else "Chạy bộ test và cập nhật đồ thị để xác nhận cạnh TESTED_BY đã nối.",
            ],
            expected_impact=(
                "Reduces regression risk before structural refactors and raises testing health score."
                if en else
                "Giảm rủi ro hồi quy trước khi tái cấu trúc lớn và nâng rõ rệt điểm kiểm thử."
            ),
            evidence=ev,
        ))

    missing_fk_idx = [d for d in b.db_diagnostics if d["rule"] == "missing_fk_index"]
    if missing_fk_idx:
        n = len(missing_fk_idx)
        out.append(_suggestion(
            sid="rule:t1:db_missing_fk_index",
            tier=1,
            category="database",
            priority="P1",
            effort="S",
            title=(
                f"Add indexes on {n} unindexed foreign key column(s)"
                if en else f"Bổ sung chỉ mục (index) cho {n} cột khóa ngoại chưa được đánh chỉ mục"
            ),
            problem=(
                f"{n} foreign key column(s) lack a leading index, which can trigger full table scans during JOINs and parent DELETE checks."
                if en else
                f"Có {n} cột khóa ngoại chưa có chỉ mục dẫn đầu, dễ gây quét toàn bảng khi JOIN hoặc khi kiểm tra ràng buộc lúc DELETE bảng cha."
            ),
            recommendation=(
                "Create non-unique (or composite) indexes starting with each foreign key column via a forward migration."
                if en else
                "Tạo chỉ mục đơn hoặc chỉ mục ghép bắt đầu bằng cột khóa ngoại thông qua migration mới."
            ),
            steps=[
                "Review the unindexed FK columns in the evidence list." if en else "Rà soát các cột khóa ngoại thiếu chỉ mục trong danh sách bằng chứng.",
                "Add CREATE INDEX / ORM @@index declarations for each FK column." if en else "Bổ sung khai báo CREATE INDEX hoặc @@index của ORM cho từng cột khóa ngoại.",
                "Verify query plans on JOIN and DELETE operations." if en else "Kiểm tra lại kế hoạch thực thi truy vấn JOIN và DELETE.",
            ],
            expected_impact=(
                "Improves JOIN and cascading delete performance with minimal risk."
                if en else
                "Cải thiện hiệu năng JOIN và thao tác xóa dữ liệu với rủi ro triển khai rất thấp."
            ),
            evidence=_db_diag_evidence(missing_fk_idx, table_nodes),
        ))

    missing_pk = [d for d in b.db_diagnostics if d["rule"] == "missing_primary_key"]
    if missing_pk:
        n = len(missing_pk)
        out.append(_suggestion(
            sid="rule:t1:db_missing_pk",
            tier=1,
            category="database",
            priority="P1",
            effort="S",
            title=(
                f"Define primary keys for {n} table(s) missing a PRIMARY KEY"
                if en else f"Bổ sung khóa chính (PRIMARY KEY) cho {n} bảng dữ liệu"
            ),
            problem=(
                f"{n} table(s) have no explicit primary key, complicating ORM mapping, replication, and deterministic updates."
                if en else
                f"Có {n} bảng chưa khai báo khóa chính rõ ràng, gây khó cho đồng bộ ORM, nhân bản dữ liệu và định danh bản ghi an toàn."
            ),
            recommendation=(
                "Add a surrogate primary key (e.g., UUID/BIGINT) or a composite natural primary key on junction tables."
                if en else
                "Thêm cột khóa chính thay thế (UUID/BIGINT) hoặc khóa chính ghép cho bảng trung gian."
            ),
            steps=[
                "Audit each table without a primary key for duplicate rows." if en else "Kiểm tra dữ liệu trùng lặp trên từng bảng chưa có khóa chính.",
                "Define a PRIMARY KEY constraint in SQL/Prisma/ORM schema and generate a migration." if en else "Khai báo PRIMARY KEY trong SQL/Prisma/ORM và tạo tệp migration.",
            ],
            expected_impact=(
                "Ensures row identity integrity and avoids ORM/replication edge cases."
                if en else
                "Đảm bảo tính toàn vẹn định danh bản ghi và tránh lỗi đồng bộ ORM/CSDL."
            ),
            evidence=_db_diag_evidence(missing_pk, table_nodes),
        ))

    if b.isolated_total > 0:
        n = b.isolated_total
        ev = [_ev(x["label"], node_id=x["node_id"], file=x["file"], line=x["line"]) for x in b.isolated_items[:5]]
        out.append(_suggestion(
            sid="rule:t1:isolated_nodes",
            tier=1,
            category="modularity",
            priority="P2",
            effort="S",
            title=(
                f"Clean up or wire {n} isolated symbol(s)"
                if en else f"Dọn dẹp hoặc kết nối lại {n} ký hiệu bị cô lập"
            ),
            problem=(
                f"{n} production symbol(s) have no structural links to the rest of the codebase, indicating dead code or missing wiring."
                if en else
                f"Phát hiện {n} ký hiệu mã nguồn không có liên kết cấu trúc với phần còn lại của hệ thống, có thể là mã thừa hoặc bị bỏ quên."
            ),
            recommendation=(
                "Verify whether each isolated symbol is dynamically invoked; remove confirmed dead code or connect it explicitly."
                if en else
                "Kiểm tra xem các ký hiệu này có được gọi động hay không; xóa mã không còn dùng hoặc kết nối rõ ràng vào luồng xử lý."
            ),
            steps=[
                "Inspect the isolated symbols listed in evidence." if en else "Rà soát các ký hiệu cô lập trong danh sách bằng chứng.",
                "Check dynamic references (reflection, DI, config exports) before deleting." if en else "Kiểm tra tham chiếu động (reflection, DI, export cấu hình) trước khi xóa.",
                "Remove unused code or add clear entry/export bindings." if en else "Gỡ bỏ mã chết hoặc bổ sung điểm gọi/export rõ ràng.",
            ],
            expected_impact=(
                "Shrinks maintenance surface and removes noise from search and impact graphs."
                if en else
                "Thu gọn bề mặt bảo trì và giảm nhiễu trên đồ thị tìm kiếm và vùng ảnh hưởng."
            ),
            evidence=ev,
        ))

    if b.ambiguous_total >= 3:
        out.append(_suggestion(
            sid="rule:t1:ambiguous_edges",
            tier=1,
            category="modularity",
            priority="P2",
            effort="S",
            title=(
                f"Clarify {b.ambiguous_total} ambiguous symbol reference(s)"
                if en else f"Làm rõ {b.ambiguous_total} liên kết ký hiệu mơ hồ (AMBIGUOUS)"
            ),
            problem=(
                f"{b.ambiguous_total} call/reference edge(s) could only be resolved with low confidence due to dynamic dispatch or duplicate names."
                if en else
                f"Có {b.ambiguous_total} cạnh gọi/tham chiếu chỉ phân giải được ở mức tin cậy thấp do kiểu động hoặc trùng tên ký hiệu."
            ),
            recommendation=(
                "Add explicit type annotations or unambiguous imports around these call sites to make static analysis and IDE navigation reliable."
                if en else
                "Bổ sung kiểu dữ liệu tường minh hoặc import trực tiếp tại các điểm gọi này để phân tích tĩnh và điều hướng mã chính xác hơn."
            ),
            steps=[
                "Add explicit parameter/return types on shared interfaces." if en else "Bổ sung chú thích kiểu tham số và giá trị trả về cho các giao diện dùng chung.",
                "Avoid overly generic duplicate helper names across modules." if en else "Tránh đặt trùng tên hàm tiện ích quá chung chung giữa nhiều mô-đun.",
            ],
            expected_impact=(
                "Increases static impact accuracy and code readability."
                if en else
                "Tăng độ chính xác khi phân tích vùng ảnh hưởng và khả năng đọc hiểu mã."
            ),
            evidence=[],
        ))

    return out


def _tier2_suggestions(b: AdvisorSignalBundle, lang: str, table_nodes: dict[str, str | None]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    en = lang == "en"

    if b.cycles_total > 0:
        max_size = max((c["size"] for c in b.cycles_items), default=2)
        ev: list[dict[str, Any]] = []
        for cyc in b.cycles_items[:3]:
            for path in cyc["files"][:2]:
                if len(ev) < 6:
                    ev.append(_ev(path, file=path, line=1))
        out.append(_suggestion(
            sid="rule:t2:import_cycles",
            tier=2,
            category="modularity",
            priority="P0" if (b.cycles_total >= 3 or max_size >= 4) else "P1",
            effort="M",
            title=(
                f"Break {b.cycles_total} circular import cycle(s)"
                if en else f"Phá vỡ {b.cycles_total} vòng lặp phụ thuộc import"
            ),
            problem=(
                f"Detected {b.cycles_total} circular import strongly connected component(s) (largest involves {max_size} files), causing tight coupling and fragile initialization order."
                if en else
                f"Phát hiện {b.cycles_total} cụm import vòng tròn (cụm lớn nhất gồm {max_size} tệp), gây phụ thuộc chặt và dễ lỗi thứ tự khởi tạo mô-đun."
            ),
            recommendation=(
                "Extract shared types/interfaces into a lower-level module or invert one dependency direction via dependency injection/callbacks."
                if en else
                "Tách các kiểu/giao diện dùng chung xuống mô-đun tầng thấp hơn hoặc đảo chiều phụ thuộc bằng callback/dependency injection."
            ),
            steps=[
                "Identify the shared types or helpers causing two-way imports between files." if en else "Xác định kiểu dữ liệu hoặc hàm dùng chung gây import hai chiều giữa các tệp.",
                "Move shared contracts into a leaf module that imports neither side." if en else "Chuyển phần hợp đồng dùng chung sang một mô-đun lá không import ngược lại hai bên.",
                "Update imports and add a cycle-check rule to prevent regressions." if en else "Cập nhật lại đường dẫn import và bổ sung kiểm tra chống vòng lặp.",
            ],
            expected_impact=(
                "Decouples modules, speeds up builds/tests, and eliminates circular initialization bugs."
                if en else
                "Giảm phụ thuộc chéo giữa mô-đun, tăng tốc kiểm thử và triệt tiêu lỗi khởi tạo vòng tròn."
            ),
            evidence=ev,
        ))

    violations = int(b.arch_pattern.get("violations_count", 0))
    if violations > 0:
        viol_flows = [f for f in b.arch_pattern.get("layer_flows", []) if f.get("is_violation")]
        layer_map = {l["id"]: l for l in b.arch_pattern.get("layers", [])}
        ev = []
        flow_desc_parts: list[str] = []
        for f in viol_flows[:4]:
            src_layer = layer_map.get(f["from_layer"])
            dst_layer = layer_map.get(f["to_layer"])
            src_label = src_layer["label"] if src_layer else f["from_layer"]
            dst_label = dst_layer["label"] if dst_layer else f["to_layer"]
            flow_desc_parts.append(f"{src_label} → {dst_label} ({f['edge_count']})")
            sample = src_layer["sample_paths"][0] if src_layer and src_layer.get("sample_paths") else None
            ev.append(_ev(f"{src_label} → {dst_label}", file=sample, line=1 if sample else None))
        flow_summary = ", ".join(flow_desc_parts)
        pname = str(b.arch_pattern.get("primary_name", ""))
        out.append(_suggestion(
            sid="rule:t2:layer_violations",
            tier=2,
            category="architecture",
            priority="P0" if violations >= 5 else "P1",
            effort="M",
            title=(
                f"Resolve {violations} architectural layer violation(s)"
                if en else f"Khắc phục {violations} vi phạm chiều phụ thuộc tầng kiến trúc"
            ),
            problem=(
                f"Under the detected {pname} pattern, {violations} cross-layer edge(s) point against expected dependency direction ({flow_summary})."
                if en else
                f"Theo mô hình kiến trúc {pname} đã nhận diện, có {violations} cạnh vượt tầng đi ngược chiều phụ thuộc chuẩn ({flow_summary})."
            ),
            recommendation=(
                "Introduce port/interface abstractions in the inner layer or relocate misplaced helpers so dependencies flow strictly one way."
                if en else
                "Đưa giao diện/port vào tầng lõi hoặc chuyển hàm tiện ích đặt sai tầng để luồng phụ thuộc chỉ đi theo một chiều chuẩn."
            ),
            steps=[
                "Inspect the violating layer transitions in the Architecture tab." if en else "Xem chi tiết các luồng cạnh vi phạm trong tab Kiến trúc.",
                "Invert reverse calls via interfaces/callbacks or extract shared primitives." if en else "Đảo chiều các lời gọi ngược bằng interface/callback hoặc tách kiểu dữ liệu dùng chung.",
                "Enforce layer boundaries in CI/lint rules." if en else "Khóa chặt quy tắc ranh giới tầng trong bước kiểm tra tự động.",
            ],
            expected_impact=(
                "Prevents architectural drift and makes inner domain/data layers independently testable."
                if en else
                "Ngăn kiến trúc bị xói mòn và giúp kiểm thử độc lập các tầng lõi/dữ liệu."
            ),
            evidence=ev,
        ))

    if b.flagged_god_nodes:
        n = len(b.flagged_god_nodes)
        top = b.flagged_god_nodes[0]
        max_deg = int(top["degree"])
        ev = [
            _ev(f"{g['label']} (deg {g['degree']})", node_id=g["node_id"], file=g["file"], line=g["line"])
            for g in b.flagged_god_nodes[:5]
        ]
        out.append(_suggestion(
            sid="rule:t2:god_nodes",
            tier=2,
            category="modularity",
            priority="P0" if max_deg >= GOD_NODE_CRITICAL_DEGREE else "P1",
            effort="M",
            title=(
                f"Decompose {n} high-degree God Node(s) (peak degree {max_deg})"
                if en else f"Tách nhỏ {n} God Node có mật độ liên kết cao (tối đa {max_deg} cạnh)"
            ),
            problem=(
                f"{n} symbol(s) concentrate excessive incoming/outgoing connections (top: `{top['label']}` with degree {max_deg}), turning routine edits into high-blast-radius changes."
                if en else
                f"Có {n} ký hiệu tập trung quá nhiều kết nối vào/ra (cao nhất là `{top['label']}` với bậc {max_deg}), khiến mỗi lần sửa nhỏ có vùng ảnh hưởng rất rộng."
            ),
            recommendation=(
                "Split responsibilities into smaller, cohesive collaborators behind focused interfaces while keeping the original facade thin."
                if en else
                "Chia tách trách nhiệm thành các mô-đun/hàm nhỏ gắn kết theo từng nghiệp vụ và giữ lớp mặt tiền mỏng để tương thích."
            ),
            steps=[
                f"Inspect incoming callers and outgoing dependencies of `{top['label']}`." if en else f"Kiểm tra danh sách nơi gọi vào và phụ thuộc ra của `{top['label']}`.",
                "Group cohesive responsibilities into dedicated helper modules/classes." if en else "Gom các nhóm trách nhiệm cùng chủ đề thành mô-đun/lớp chuyên biệt.",
                "Migrate callers incrementally with regression tests in place." if en else "Chuyển dần các nơi gọi kèm kiểm thử hồi quy ở từng bước.",
            ],
            expected_impact=(
                "Lowers change blast radius, eases onboarding, and raises modularity score."
                if en else
                "Giảm vùng ảnh hưởng khi thay đổi mã, dễ đọc hiểu và cải thiện điểm mô-đun hóa."
            ),
            evidence=ev,
        ))

    fk_cycles = [d for d in b.db_diagnostics if d["rule"] == "fk_cycle"]
    if fk_cycles:
        out.append(_suggestion(
            sid="rule:t2:db_fk_cycles",
            tier=2,
            category="database",
            priority="P0",
            effort="M",
            title=(
                f"Break {len(fk_cycles)} database foreign key cycle(s)"
                if en else f"Gỡ {len(fk_cycles)} chu trình khóa ngoại trong lược đồ CSDL"
            ),
            problem=(
                f"Detected {len(fk_cycles)} circular foreign key dependency group(s), complicating ordered inserts, deletes, and schema migrations."
                if en else
                f"Phát hiện {len(fk_cycles)} chu trình phụ thuộc khóa ngoại giữa các bảng, gây trở ngại khi chèn/xóa dữ liệu theo thứ tự hoặc chạy migration."
            ),
            recommendation=(
                "Break each cycle by introducing a nullable link table, deferrable constraint, or inverting one optional reference."
                if en else
                "Phá chu trình bằng bảng liên kết trung gian, ràng buộc có thể trì hoãn (DEFERRABLE), hoặc đảo chiều tham chiếu phụ."
            ),
            steps=[
                "Review the cyclic tables in the Database ERD inspector." if en else "Xem các bảng nằm trong chu trình trên sơ đồ Cơ sở dữ liệu.",
                "Decide which edge represents a secondary/optional relationship." if en else "Xác định khóa ngoại nào là quan hệ phụ hoặc có thể tách bảng nối.",
                "Refactor schema via a safe expand-and-contract migration." if en else "Tái cấu trúc lược đồ qua migration từng bước an toàn.",
            ],
            expected_impact=(
                "Simplifies transactional writes, seeding, and zero-downtime migrations."
                if en else
                "Đơn giản hóa ghi giao dịch, nạp dữ liệu mẫu và chạy migration không gián đoạn."
            ),
            evidence=_db_diag_evidence(fk_cycles, table_nodes),
        ))

    deep_cascades = [d for d in b.db_diagnostics if d["rule"] == "deep_cascade_chain"]
    if deep_cascades:
        has_err = any(d["severity"] == "error" for d in deep_cascades)
        out.append(_suggestion(
            sid="rule:t2:db_deep_cascade",
            tier=2,
            category="database",
            priority="P0" if has_err else "P1",
            effort="M",
            title=(
                f"Review {len(deep_cascades)} deep ON DELETE CASCADE chain(s)"
                if en else f"Rà soát {len(deep_cascades)} chuỗi ON DELETE CASCADE sâu nhiều bậc"
            ),
            problem=(
                f"{len(deep_cascades)} root table(s) trigger multi-level cascading deletes (depth >= 2), creating risk of accidental bulk data loss and long table locks."
                if en else
                f"Có {len(deep_cascades)} bảng gốc kích hoạt xóa dây chuyền từ 2 bậc trở lên, tiềm ẩn rủi ro mất dữ liệu hàng loạt và khóa bảng kéo dài."
            ),
            recommendation=(
                "Replace risky mid-chain CASCADE rules with RESTRICT or soft-delete workflows controlled at the application/service layer."
                if en else
                "Chuyển các mắt xích CASCADE rủi ro sang RESTRICT hoặc dùng cơ chế xóa mềm (soft delete) được kiểm soát ở tầng dịch vụ."
            ),
            steps=[
                "Simulate delete impact for each flagged root table in the Database tab." if en else "Chạy mô phỏng ảnh hưởng xóa cho từng bảng gốc trong tab Cơ sở dữ liệu.",
                "Switch critical audit/financial child links from CASCADE to RESTRICT." if en else "Đổi các liên kết dữ liệu quan trọng (hóa đơn, nhật ký) từ CASCADE sang RESTRICT.",
                "Handle intentional archival/deletion asynchronously in service code." if en else "Xử lý việc dọn dẹp/lưu trữ dữ liệu có chủ đích ở tầng dịch vụ.",
            ],
            expected_impact=(
                "Protects against accidental cascading data loss and reduces DB lock contention."
                if en else
                "Ngăn xóa nhầm dữ liệu dây chuyền và giảm xung đột khóa trên CSDL."
            ),
            evidence=_db_diag_evidence(deep_cascades, table_nodes),
        ))

    conflicts = [d for d in b.db_diagnostics if d["rule"] == "schema_conflict"]
    if conflicts:
        out.append(_suggestion(
            sid="rule:t2:db_schema_conflict",
            tier=2,
            category="database",
            priority="P1",
            effort="M",
            title=(
                f"Reconcile {len(conflicts)} SQL vs ORM schema definition conflict(s)"
                if en else f"Đồng bộ {len(conflicts)} xung đột định nghĩa lược đồ SQL và ORM"
            ),
            problem=(
                f"Detected {len(conflicts)} divergence(s) between SQL/migration definitions and ORM/Prisma models, risking runtime query failures."
                if en else
                f"Phát hiện {len(conflicts)} điểm lệch định nghĩa giữa tệp SQL/migration và model ORM/Prisma, dễ gây lỗi truy vấn lúc chạy thật."
            ),
            recommendation=(
                "Designate a single source of truth (SQL migrations or Prisma schema) and regenerate or align the secondary definitions."
                if en else
                "Chốt một nguồn sự thật duy nhất (SQL migration hoặc Prisma/ORM) rồi đồng bộ lại các tệp định nghĩa còn lại."
            ),
            steps=[
                "Compare differing column types/constraints across reported definitions." if en else "Đối chiếu sự khác biệt kiểu cột/ràng buộc ở các tệp được báo cáo.",
                "Align ORM models with production migrations and add a CI drift check." if en else "Đồng bộ model ORM với migration sản phẩm và thêm bước kiểm tra lệch lược đồ.",
            ],
            expected_impact=(
                "Eliminates subtle runtime schema drift bugs across environments."
                if en else
                "Loại bỏ lỗi lệch lược đồ ngầm giữa môi trường phát triển và triển khai."
            ),
            evidence=_db_diag_evidence(conflicts, table_nodes),
        ))

    if b.oversized_hotspots:
        n = len(b.oversized_hotspots)
        top = b.oversized_hotspots[0]
        ev = [
            _ev(f"{h['label']} ({h['lines']}L)", node_id=h["node_id"], file=h["file"], line=h["line_start"])
            for h in b.oversized_hotspots[:5]
        ]
        out.append(_suggestion(
            sid="rule:t2:oversized_hotspots",
            tier=2,
            category="performance",
            priority="P1" if int(top["lines"]) >= 250 else "P2",
            effort="M",
            title=(
                f"Refactor {n} oversized function/class hotspot(s)"
                if en else f"Tái cấu trúc {n} hàm/lớp quá lớn cần chia nhỏ"
            ),
            problem=(
                f"{n} symbol(s) exceed recommended length thresholds (largest: `{top['label']}` at {top['lines']} lines), increasing cognitive load and defect density."
                if en else
                f"Có {n} ký hiệu vượt ngưỡng độ dài khuyến nghị (lớn nhất là `{top['label']}` dài {top['lines']} dòng), làm tăng độ phức tạp và mật độ lỗi."
            ),
            recommendation=(
                "Extract pure sub-steps, guard clauses, and domain helpers to keep each function/class focused on a single responsibility."
                if en else
                "Tách các bước xử lý thuần túy, điều kiện chặn đầu và hàm phụ trợ để mỗi hàm/lớp chỉ đảm nhiệm một trách nhiệm rõ ràng."
            ),
            steps=[
                f"Break `{top['label']}` into cohesive helper functions with clear inputs/outputs." if en else f"Chia `{top['label']}` thành các hàm phụ có đầu vào/đầu ra rõ ràng.",
                "Add targeted unit tests for each extracted helper." if en else "Viết unit test trực tiếp cho từng hàm phụ vừa tách.",
            ],
            expected_impact=(
                "Improves maintainability, code review speed, and unit testability."
                if en else
                "Tăng khả năng bảo trì, tốc độ review mã và mức độ dễ kiểm thử đơn vị."
            ),
            evidence=ev,
        ))

    return out


def _tier3_suggestions(b: AdvisorSignalBundle, lang: str, table_nodes: dict[str, str | None]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    en = lang == "en"

    primary_id = str(b.arch_pattern.get("primary_id", "modular_flat"))
    primary_name = str(b.arch_pattern.get("primary_name", primary_id))
    violations = int(b.arch_pattern.get("violations_count", 0))
    layers = [l for l in b.arch_pattern.get("layers", []) if l.get("role") != "tests"]
    low_coh_comms = [c for c in b.communities if float(c.get("cohesion", 1.0)) < 0.35 and int(c.get("size", 0)) >= 4]

    needs_arch_strategy = (
        b.prod_files_count >= 3
        and (
            violations > 0
            or primary_id in ("modular_flat", "script_or_library")
            or bool(b.surprising)
            or bool(low_coh_comms)
            or len(layers) >= 2
        )
    )
    if needs_arch_strategy:
        ev: list[dict[str, Any]] = []
        for item in b.arch_pattern.get("evidence", [])[:4]:
            path = item.get("path") or None
            ev.append(_ev(str(item.get("label", primary_name)), file=path, line=1 if path else None))
        for s in b.surprising[:2]:
            sf = s["source_files"][0] if s.get("source_files") else None
            if len(ev) < 6:
                ev.append(_ev(f"{s['source']} ↔ {s['target']}", file=sf, line=1 if sf else None))
        if primary_id in ("modular_flat", "script_or_library"):
            problem_en = (
                f"Detected `{primary_name}` across {b.prod_files_count} source file(s): module boundaries are not yet codified into clear architectural layers or vertical feature slices."
            )
            problem_vi = (
                f"Dự án hiện mang dạng `{primary_name}` trên {b.prod_files_count} tệp mã nguồn: ranh giới giữa các mô-đun chưa được chuẩn hóa thành tầng kiến trúc hoặc lát cắt tính năng rõ ràng."
            )
            rec_en = (
                "Establish explicit domain/feature boundaries (e.g., Feature-based Modular or Clean/Layered structure) with public module entrypoints and automated boundary checks."
            )
            rec_vi = (
                "Thiết lập ranh giới domain/tính năng rõ ràng (kiểu Feature-based Modular hoặc Clean/Layered), quy ước cổng export công khai cho mỗi mô-đun và thêm luật kiểm tra biên tự động."
            )
        else:
            layer_names = ", ".join(l["label"] for l in layers[:4])
            problem_en = (
                f"The codebase follows `{primary_name}` ({layer_names}), with {violations} layer violation(s), {len(b.surprising)} surprising cross-module link(s), and {len(low_coh_comms)} low-cohesion community cluster(s)."
            )
            problem_vi = (
                f"Dự án theo mô hình `{primary_name}` ({layer_names}), ghi nhận {violations} vi phạm tầng, {len(b.surprising)} liên kết chéo bất thường và {len(low_coh_comms)} cụm mô-đun gắn kết thấp."
            )
            rec_en = (
                f"Harden `{primary_name}` module boundaries by defining explicit contract packages, eliminating cross-domain shortcuts, and enforcing dependency rules in CI."
            )
            rec_vi = (
                f"Củng cố ranh giới mô-đun cho mô hình `{primary_name}` bằng cách tách hợp đồng giao diện dùng chung, loại bỏ các đường tắt chéo miền nghiệp vụ và khóa luật phụ thuộc trên CI."
            )
        prio = "P1" if (violations > 0 or (primary_id == "modular_flat" and b.prod_files_count >= 10)) else "P2"
        out.append(_suggestion(
            sid="rule:t3:arch_boundaries",
            tier=3,
            category="architecture",
            priority=prio,
            effort="L",
            title=(
                f"Strengthen domain & module boundaries ({primary_name})"
                if en else f"Chuẩn hóa ranh giới domain & mô-đun ({primary_name})"
            ),
            problem=problem_en if en else problem_vi,
            recommendation=rec_en if en else rec_vi,
            steps=[
                "Document target module boundaries and allowed dependency directions." if en else "Tài liệu hóa ranh giới mô-đun mục tiêu và chiều phụ thuộc cho phép.",
                "Consolidate cross-module types into a shared contracts/domain layer." if en else "Gom các kiểu dữ liệu trao đổi liên mô-đun vào tầng contracts/domain dùng chung.",
                "Add automated import-boundary checks to guard future changes." if en else "Bổ sung công cụ kiểm tra ranh giới import tự động trong quy trình CI.",
            ],
            expected_impact=(
                "Enables independent feature scaling, safer parallel development, and sustained architectural clarity."
                if en else
                "Cho phép mở rộng tính năng độc lập, phát triển song song an toàn và giữ kiến trúc sạch dài hạn."
            ),
            evidence=ev,
        ))

    heavy_flows = [
        f for f in b.deep_flows
        if int(f["depth"]) >= DEEP_FLOW_DEPTH_MIN or int(f["steps"]) >= DEEP_FLOW_STEPS_MIN
    ]
    if heavy_flows or (len(b.flagged_god_nodes) >= 2 and b.deep_flows):
        chosen = heavy_flows if heavy_flows else b.deep_flows[:3]
        top_f = chosen[0]
        ev = [
            _ev(
                f"{f['name']} (depth {f['depth']}, {f['steps']} steps)",
                node_id=f["entry_node_id"],
                file=f["file"],
                line=f["line"],
            )
            for f in chosen[:4]
        ]
        prio = "P1" if (int(top_f["depth"]) >= 7 or int(top_f["steps"]) >= 15) else "P2"
        out.append(_suggestion(
            sid="rule:t3:decouple_flows",
            tier=3,
            category="performance",
            priority=prio,
            effort="L",
            title=(
                f"Decouple {len(chosen)} deep execution callflow(s)"
                if en else f"Tách giảm khớp nối cho {len(chosen)} luồng thực thi sâu"
            ),
            problem=(
                f"Critical callflows span up to depth {top_f['depth']} and {top_f['steps']} steps across {top_f['files']} file(s) (`{top_f['name']}`), amplifying latency and debugging complexity."
                if en else
                f"Các luồng thực thi trọng yếu kéo dài tới độ sâu {top_f['depth']} với {top_f['steps']} bước qua {top_f['files']} tệp (`{top_f['name']}`), làm tăng độ trễ và khó truy vết sự cố."
            ),
            recommendation=(
                "Break synchronous deep chains into explicit application stages, async/background tasks, or event-driven boundaries with clear timeouts and observability."
                if en else
                "Chia chuỗi gọi đồng bộ sâu thành các pha ứng dụng rõ ràng, tác vụ nền bất đồng bộ hoặc ranh giới sự kiện có giám sát và giới hạn thời gian."
            ),
            steps=[
                f"Trace `{top_f['name']}` in the Flows view to identify orchestration vs side-effect steps." if en else f"Mở luồng `{top_f['name']}` trong tab Luồng để tách bước điều phối với các tác vụ phụ.",
                "Decouple heavy I/O or cross-service work behind async queues or dedicated workers." if en else "Đưa các bước I/O nặng hoặc gọi chéo dịch vụ sang hàng đợi/worker riêng.",
                "Add boundary metrics and error isolation between stages." if en else "Bổ sung cô lập lỗi và đo đạc thời gian tại từng ranh giới pha.",
            ],
            expected_impact=(
                "Improves responsiveness, fault isolation, and scalability under load."
                if en else
                "Cải thiện độ phản hồi, khả năng cô lập lỗi và mở rộng khi tải cao."
            ),
            evidence=ev,
        ))

    unused_tables = [d for d in b.db_diagnostics if d["rule"] == "unused_table"]
    if b.db_tables and (unused_tables or len(b.db_diagnostics) >= 2 or len(b.db_tables) >= 5):
        n_tables = len(b.db_tables)
        n_unused = len(unused_tables)
        if unused_tables:
            ev = _db_diag_evidence(unused_tables, table_nodes, limit=5)
        else:
            ev = [
                _ev(t["full_name"], node_id=t.get("node_id"), file=t.get("file"), line=t.get("line_start"))
                for t in b.db_tables[:5]
            ]
        out.append(_suggestion(
            sid="rule:t3:schema_evolution",
            tier=3,
            category="database",
            priority="P1" if (n_unused >= 3 or len(b.db_diagnostics) >= 5) else "P2",
            effort="L",
            title=(
                f"Plan long-term schema normalization & cleanup ({n_tables} table(s))"
                if en else f"Chuẩn hóa lược đồ CSDL dài hạn & dọn bảng chưa dùng ({n_tables} bảng)"
            ),
            problem=(
                f"Database schema tracks {n_tables} table(s)/view(s) with {n_unused} unreferenced table(s) and {len(b.db_diagnostics)} total diagnostic finding(s)."
                if en else
                f"Lược đồ CSDL hiện có {n_tables} bảng/khung nhìn, trong đó {n_unused} bảng chưa có mã nguồn tham chiếu và tổng cộng {len(b.db_diagnostics)} cảnh báo chẩn đoán."
            ),
            recommendation=(
                "Group tables by bounded context/schema, deprecate verified unused tables safely, and establish versioned migration & indexing standards."
                if en else
                "Nhóm các bảng theo bounded context/schema nghiệp vụ, lên lộ trình gỡ bỏ an toàn các bảng không còn dùng và chuẩn hóa quy trình migration kèm kiểm tra chỉ mục."
            ),
            steps=[
                "Audit unreferenced tables against external analytics/ETL jobs before deprecation." if en else "Đối chiếu các bảng chưa có mã tham chiếu với tác vụ ETL/báo cáo ngoài trước khi gỡ bỏ.",
                "Align table ownership with application domain modules." if en else "Gắn quyền sở hữu bảng dữ liệu tương ứng với từng mô-đun nghiệp vụ.",
                "Automate schema drift, FK index, and cascade-safety checks in migrations." if en else "Tự động hóa kiểm tra lệch lược đồ, chỉ mục FK và an toàn CASCADE cho mỗi migration.",
            ],
            expected_impact=(
                "Keeps database evolution predictable, reduces storage/maintenance debt, and supports future scaling."
                if en else
                "Giữ tiến hóa CSDL ổn định, giảm nợ bảo trì và sẵn sàng cho giai đoạn mở rộng dữ liệu."
            ),
            evidence=ev,
        ))

    return out


def generate_baseline_suggestions(b: AdvisorSignalBundle, *, lang: str = "vi") -> list[dict[str, Any]]:
    """Sinh danh sách `UpgradeSuggestion[]` tất định (`source='graph_rule'`) cho cả 3 cấp độ."""
    locale = "en" if lang == "en" else "vi"
    table_nodes = _db_table_node_map(b)
    items = [
        *_tier1_suggestions(b, locale, table_nodes),
        *_tier2_suggestions(b, locale, table_nodes),
        *_tier3_suggestions(b, locale, table_nodes),
    ]
    prio_rank = {"P0": 0, "P1": 1, "P2": 2}
    items.sort(key=lambda s: (s["tier"], prio_rank.get(s["priority"], 9), s["category"], s["id"]))
    return items
