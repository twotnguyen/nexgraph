"""So sánh mô hình kiến trúc chuẩn (Canonical) với luồng phụ thuộc thực tế của dự án.

Tầng `analysis.arch`: tái sử dụng `detect_arch_pattern` và bộ phân loại tệp trong cùng package
`analysis.arch.pattern`, không import sibling `analysis.*` để giữ 0 vòng phụ thuộc.
"""
from __future__ import annotations

import posixpath
import re
from collections import Counter, defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.arch.pattern import (
    _LAYER_LABELS,
    _collect_graph_data,
    _scan_manifests,
    detect_arch_pattern,
)
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.storage.store.graph_store import GraphStore

_MAX_EVIDENCE_PER_FLOW = 10
_MAX_VIOLATIONS = 50
_VIEW_DIR_TOKENS = frozenset({"views", "view", "templates", "screens", "screen", "widgets", "widget", "pages", "components"})
_VIEW_FILE_RE = re.compile(r"(?:^|[._-])(view|screen|widget|page|component)$", re.IGNORECASE)
_VIEW_EXTS = frozenset({".html", ".jinja", ".jinja2", ".ejs", ".pug", ".cshtml", ".vue", ".svelte"})


@dataclass(frozen=True)
class _CanonicalLayerSpec:
    role: str
    order: int
    allowed_targets: tuple[str, ...]
    desc_vi: str
    desc_en: str


CANONICAL_PATTERNS: dict[str, tuple[_CanonicalLayerSpec, ...]] = {
    "clean": (
        _CanonicalLayerSpec(
            "presentation", 1, ("application", "domain", "shared"),
            "Giao diện, API controller/route tiếp nhận yêu cầu từ bên ngoài.",
            "UI, API controllers, and routes handling external input.",
        ),
        _CanonicalLayerSpec(
            "infrastructure", 2, ("application", "domain", "shared"),
            "Adapter CSDL, HTTP client, queue và dịch vụ hạ tầng bên ngoài.",
            "Database adapters, external APIs, queues, and framework drivers.",
        ),
        _CanonicalLayerSpec(
            "data", 3, ("domain", "shared"),
            "Lưu trữ bền vững cài đặt các port do Domain định nghĩa.",
            "Persistence implementations fulfilling Domain repository ports.",
        ),
        _CanonicalLayerSpec(
            "application", 4, ("domain", "shared"),
            "Use case và điều phối nghiệp vụ, không phụ thuộc trực tiếp hạ tầng.",
            "Application use cases and orchestration depending only on Domain.",
        ),
        _CanonicalLayerSpec(
            "domain", 5, ("shared",),
            "Thực thể cốt lõi, quy tắc nghiệp vụ và cổng (ports) thuần túy.",
            "Core entities, business rules, and port interfaces with zero outward deps.",
        ),
        _CanonicalLayerSpec(
            "shared", 6, (),
            "Tiện ích và kiểu dùng chung không phụ thuộc ngược các tầng trên.",
            "Shared utilities and types with no upward layer dependencies.",
        ),
    ),
    "hexagonal": (
        _CanonicalLayerSpec(
            "presentation", 1, ("application", "domain", "shared"),
            "Driving adapters (REST, CLI, GraphQL) gọi vào Application/Ports.",
            "Driving adapters (REST, CLI, GraphQL) invoking Application/Ports.",
        ),
        _CanonicalLayerSpec(
            "infrastructure", 2, ("application", "domain", "shared"),
            "Driven adapters (DB, Broker, 3rd-party) cài đặt Output Ports.",
            "Driven adapters (DB, Broker, 3rd-party) implementing Output Ports.",
        ),
        _CanonicalLayerSpec(
            "application", 3, ("domain", "shared"),
            "Tầng điều phối Use Case nối Driving và Driven Ports.",
            "Use case orchestration connecting Driving and Driven Ports.",
        ),
        _CanonicalLayerSpec(
            "domain", 4, ("shared",),
            "Lõi nghiệp vụ và Ports độc lập hoàn toàn với công nghệ ngoài.",
            "Hexagon core domain and port definitions independent of infrastructure.",
        ),
        _CanonicalLayerSpec(
            "shared", 5, (),
            "Tiện ích dùng chung.",
            "Shared cross-cutting helpers.",
        ),
    ),
    "layered": (
        _CanonicalLayerSpec(
            "presentation", 1, ("application", "domain", "shared"),
            "Tầng trình bày / API chỉ gọi xuống Application/Service, không chạm trực tiếp DB/Repo.",
            "Presentation/API layer calls Application/Service only, never bypassing to Data/Repo.",
        ),
        _CanonicalLayerSpec(
            "application", 2, ("domain", "data", "infrastructure", "shared"),
            "Tầng nghiệp vụ / Service xử lý logic và điều phối truy cập dữ liệu.",
            "Application/Service layer coordinating business logic and data access.",
        ),
        _CanonicalLayerSpec(
            "domain", 3, ("shared",),
            "Mô hình nghiệp vụ và thực thể cốt lõi.",
            "Domain entities and core models.",
        ),
        _CanonicalLayerSpec(
            "data", 4, ("domain", "shared"),
            "Tầng dữ liệu / Repository đóng gói truy vấn CSDL.",
            "Data/Repository layer encapsulating persistence queries.",
        ),
        _CanonicalLayerSpec(
            "infrastructure", 5, ("domain", "data", "shared"),
            "Tích hợp hạ tầng và dịch vụ ngoài.",
            "Infrastructure and external service integrations.",
        ),
        _CanonicalLayerSpec(
            "shared", 6, (),
            "Tiện ích dùng chung.",
            "Shared utilities and configuration.",
        ),
    ),
    "mvc": (
        _CanonicalLayerSpec(
            "presentation", 1, ("domain", "data", "application", "shared"),
            "Controller điều phối Model & View; View chỉ hiển thị dữ liệu, không truy vấn DB trực tiếp.",
            "Controllers coordinate Models and Views; Views render output without querying DB directly.",
        ),
        _CanonicalLayerSpec(
            "domain", 2, ("shared",),
            "Model chứa dữ liệu và logic nghiệp vụ.",
            "Models representing data and domain rules.",
        ),
        _CanonicalLayerSpec(
            "data", 3, ("domain", "shared"),
            "Truy xuất dữ liệu phục vụ Model/Controller.",
            "Data access serving Models/Controllers.",
        ),
        _CanonicalLayerSpec(
            "shared", 4, (),
            "Tiện ích dùng chung.",
            "Shared helpers and config.",
        ),
    ),
    "mvvm": (
        _CanonicalLayerSpec(
            "presentation", 1, ("state", "domain", "shared"),
            "View / Screen hiển thị UI và ràng buộc với ViewModel.",
            "Views/Screens render UI and bind to ViewModels.",
        ),
        _CanonicalLayerSpec(
            "state", 2, ("application", "domain", "data", "shared"),
            "ViewModel quản lý trạng thái UI và gọi Service/Repository.",
            "ViewModels manage UI state and call Services/Repositories.",
        ),
        _CanonicalLayerSpec(
            "application", 3, ("domain", "data", "shared"),
            "Dịch vụ nghiệp vụ hỗ trợ ViewModel.",
            "Application services supporting ViewModels.",
        ),
        _CanonicalLayerSpec(
            "domain", 4, ("shared",),
            "Model/Entity nghiệp vụ thuần túy.",
            "Pure domain entities/models.",
        ),
        _CanonicalLayerSpec(
            "data", 5, ("domain", "shared"),
            "Repository / DataSource cung cấp dữ liệu.",
            "Repositories and DataSources.",
        ),
        _CanonicalLayerSpec(
            "shared", 6, (),
            "Tiện ích dùng chung.",
            "Shared utilities.",
        ),
    ),
    "bloc": (
        _CanonicalLayerSpec(
            "presentation", 1, ("state", "domain", "shared"),
            "Widget / Screen phát sự kiện tới BLoC/Cubit và lắng nghe State.",
            "Widgets/Screens dispatch events to BLoC/Cubit and render States.",
        ),
        _CanonicalLayerSpec(
            "state", 2, ("application", "domain", "data", "shared"),
            "BLoC / Cubit xử lý Event -> State qua UseCase/Repository.",
            "BLoC/Cubit maps Events to States via UseCases/Repositories.",
        ),
        _CanonicalLayerSpec(
            "domain", 3, ("shared",),
            "Entity & Repository interfaces.",
            "Entities and domain contracts.",
        ),
        _CanonicalLayerSpec(
            "data", 4, ("domain", "shared"),
            "Repository implementation & remote/local DataSources.",
            "Repository implementations and DataSources.",
        ),
        _CanonicalLayerSpec(
            "shared", 5, (),
            "Tiện ích dùng chung.",
            "Shared helpers and theme.",
        ),
    ),
    "feature_sliced": (
        _CanonicalLayerSpec(
            "features", 1, ("presentation", "state", "application", "domain", "data", "shared"),
            "Mỗi lát cắt tính năng độc lập, giao tiếp qua cổng công khai hoặc shared.",
            "Independent vertical feature slices communicating via public APIs or shared.",
        ),
        _CanonicalLayerSpec(
            "presentation", 2, ("state", "application", "domain", "shared"),
            "Giao diện và route cấp ứng dụng.",
            "App-level UI and routing.",
        ),
        _CanonicalLayerSpec(
            "domain", 3, ("shared",),
            "Thực thể dùng chung giữa các tính năng.",
            "Core domain models shared across features.",
        ),
        _CanonicalLayerSpec(
            "shared", 4, (),
            "Hạ tầng UI và tiện ích nền (không phụ thuộc ngược vào features).",
            "Low-level shared modules (must not depend on features).",
        ),
    ),
    "modular": (
        _CanonicalLayerSpec(
            "general", 1, ("shared",),
            "Các mô-đun chức năng ngang hàng tách biệt.",
            "Peer modular units with flat organization.",
        ),
        _CanonicalLayerSpec(
            "shared", 2, (),
            "Tiện ích và cấu hình dùng chung.",
            "Shared utilities and config.",
        ),
    ),
    "script": (
        _CanonicalLayerSpec(
            "general", 1, ("shared",),
            "Mã nguồn gọn dạng script hoặc thư viện đơn tầng.",
            "Compact script or single-tier library codebase.",
        ),
    ),
}

_PATTERN_KEY_ALIAS: dict[str, str] = {
    "clean_architecture": "clean",
    "clean": "clean",
    "hexagonal": "hexagonal",
    "layered_ntier": "layered",
    "layered": "layered",
    "mvc": "mvc",
    "mvvm": "mvvm",
    "bloc": "bloc",
    "feature_modular": "feature_sliced",
    "feature_sliced": "feature_sliced",
    "modular_flat": "modular",
    "modular": "modular",
    "script_or_library": "script",
    "script": "script",
    "unknown": "script",
}


def _resolve_canonical_key(primary_id: str, secondary_tags: list[str], frameworks: list[str]) -> str:
    if primary_id == "mvvm" and ("BLoC" in secondary_tags or "BLoC" in frameworks):
        return "bloc"
    return _PATTERN_KEY_ALIAS.get(primary_id, "script")


def _is_view_file(rel: str) -> bool:
    parts = [p.lower() for p in rel.split("/")[:-1]]
    if any(p in _VIEW_DIR_TOKENS for p in parts):
        return True
    fname = posixpath.basename(rel).lower()
    stem, ext = posixpath.splitext(fname)
    if ext in _VIEW_EXTS:
        return True
    return bool(_VIEW_FILE_RE.search(stem))


def _check_edge_violation(
    *,
    canon_key: str,
    src_role: str,
    dst_role: str,
    src_file: str,
    allowed_map: dict[str, frozenset[str]],
    has_app_layer: bool,
    locale: str,
) -> tuple[str, str] | None:
    if src_role == dst_role or src_role == "tests" or dst_role == "tests":
        return None
    if src_role == "general" or dst_role == "general":
        return None

    # Ngoại lệ thực tế cho `layered` khi không có tầng `application`: cho phép presentation -> domain (không cho chạm trực tiếp data/repo nếu có application).
    if canon_key == "layered" and src_role == "presentation" and dst_role == "data":
        if has_app_layer:
            msg = (
                "Tầng trình bày/API gọi thẳng Data/Repository bỏ qua tầng Service/Application."
                if locale == "vi"
                else "Presentation/API bypasses Application/Service layer to access Data/Repository directly."
            )
            return "no_bypass_application", msg
        return None

    # MVC: Controller -> Data/Model hợp lệ, nhưng View -> Data/Repository bỏ qua Controller là vi phạm.
    if canon_key == "mvc" and src_role == "presentation" and dst_role == "data" and _is_view_file(src_file):
        msg = (
            "View/UI truy cập trực tiếp Repository/Data bỏ qua Controller."
            if locale == "vi"
            else "View/UI bypasses Controller to access Repository/Data directly."
        )
        return "view_bypass_controller", msg

    allowed_targets = allowed_map.get(src_role)
    if allowed_targets is None:
        return None
    if dst_role not in allowed_targets:
        labels = _LAYER_LABELS[locale]
        src_lbl = labels.get(src_role, src_role)
        dst_lbl = labels.get(dst_role, dst_role)
        if src_role in ("domain", "application") and dst_role == "presentation":
            rule = "core_to_ui"
            msg = (
                f"Lõi {src_lbl} không được phụ thuộc ngược lên giao diện {dst_lbl}."
                if locale == "vi"
                else f"Core {src_lbl} must not depend upward on UI/Presentation ({dst_lbl})."
            )
        elif src_role == "domain" and dst_role in ("infrastructure", "data"):
            rule = "inward_dependency"
            msg = (
                f"Tầng nghiệp vụ {src_lbl} không được phụ thuộc ra ngoài tới {dst_lbl}."
                if locale == "vi"
                else f"Domain layer ({src_lbl}) must not depend outward on {dst_lbl}."
            )
        else:
            rule = f"disallowed_{src_role}_to_{dst_role}"
            msg = (
                f"Phụ thuộc không hợp chuẩn từ {src_lbl} tới {dst_lbl}."
                if locale == "vi"
                else f"Disallowed dependency from {src_lbl} to {dst_lbl}."
            )
        return rule, msg
    return None


def build_pattern_compare(
    store: GraphStore,
    root: Path,
    *,
    keep_file: Callable[[str], bool] | None = None,
    lang: str = "vi",
) -> dict[str, Any]:
    """So sánh kiến trúc chuẩn của pattern phát hiện được với phụ thuộc thực tế kèm bằng chứng `file:line`."""
    locale = "en" if lang == "en" else "vi"
    root_path = Path(root)

    detected = detect_arch_pattern(store, root_path, lang=locale, keep_file=keep_file)
    primary_id = str(detected["primary_id"])
    canon_key = _resolve_canonical_key(primary_id, detected.get("secondary_tags", []), detected.get("frameworks", []))
    specs = CANONICAL_PATTERNS.get(canon_key, CANONICAL_PATTERNS["script"])

    labels = _LAYER_LABELS[locale]
    canonical_layers: list[dict[str, Any]] = [
        {
            "id": f"layer:{s.role}",
            "role": s.role,
            "label": labels.get(s.role, s.role),
            "order": s.order,
            "description": s.desc_vi if locale == "vi" else s.desc_en,
            "allowed_targets": [f"layer:{t}" for t in s.allowed_targets],
        }
        for s in specs
    ]
    allowed_map = {s.role: frozenset(s.allowed_targets) for s in specs}

    # Dựng ánh xạ tệp -> vai trò & quét cạnh thực tế kèm dòng bằng chứng
    manifests = _scan_manifests(root_path, keep_file)
    sig = _collect_graph_data(store, keep_file, manifests)
    prod_set = set(sig.prod_files)
    final_role: dict[str, str] = {}
    for f in sig.prod_files:
        if primary_id == "feature_modular" and sig.slice_of.get(f):
            final_role[f] = "features"
        else:
            final_role[f] = sig.arch_role[f]

    has_app_layer = any(role == "application" for role in final_role.values())

    edge_rows = store.conn.execute(
        "SELECT ts.duong_dan_tuong_doi AS src_file, td.duong_dan_tuong_doi AS dst_file,"
        " c.loai_canh AS edge_type, COALESCE(c.dong_bang_chung, 1) AS line,"
        " ns.nhan AS src_label, nd.nhan AS dst_label"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE c.loai_canh IN (?, ?) AND ns.ma_tep <> nd.ma_tep"
        " ORDER BY ts.duong_dan_tuong_doi, line, c.ma_canh",
        (EdgeType.IMPORTS.value, EdgeType.CALLS.value),
    ).fetchall()

    flow_counts: Counter[tuple[str, str]] = Counter()
    flow_evidence: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    viol_groups: dict[tuple[str, str, str], dict[str, Any]] = {}

    for row in edge_rows:
        src_f = str(row["src_file"])
        dst_f = str(row["dst_file"])
        if src_f not in prod_set or dst_f not in prod_set:
            continue
        src_role = final_role.get(src_f)
        dst_role = final_role.get(dst_f)
        if not src_role or not dst_role or src_role == dst_role:
            continue

        line = int(row["line"] or 1)
        ev_item = {
            "file": src_f,
            "line": line,
            "ref": f"{src_f}:{line}",
            "target_file": dst_f,
            "source_symbol": str(row["src_label"]),
            "target_symbol": str(row["dst_label"]),
            "edge_type": str(row["edge_type"]),
        }

        pair = (src_role, dst_role)
        flow_counts[pair] += 1
        if len(flow_evidence[pair]) < _MAX_EVIDENCE_PER_FLOW:
            flow_evidence[pair].append(ev_item)

        viol_info = _check_edge_violation(
            canon_key=canon_key,
            src_role=src_role,
            dst_role=dst_role,
            src_file=src_f,
            allowed_map=allowed_map,
            has_app_layer=has_app_layer,
            locale=locale,
        )
        if viol_info is not None:
            rule, message = viol_info
            vkey = (src_role, dst_role, rule)
            bucket = viol_groups.get(vkey)
            if bucket is None:
                viol_groups[vkey] = {
                    "from_layer": f"layer:{src_role}",
                    "to_layer": f"layer:{dst_role}",
                    "rule": rule,
                    "message": message,
                    "edge_count": 1,
                    "file": src_f,
                    "line": line,
                    "ref": f"{src_f}:{line}",
                    "evidence": [ev_item],
                }
            else:
                bucket["edge_count"] += 1
                if len(bucket["evidence"]) < _MAX_EVIDENCE_PER_FLOW:
                    bucket["evidence"].append(ev_item)

    viol_pairs = {(v["from_layer"], v["to_layer"]) for v in viol_groups.values()}
    layer_flows: list[dict[str, Any]] = []
    for (src_role, dst_role), cnt in sorted(
        flow_counts.items(),
        key=lambda item: (
            (f"layer:{item[0][0]}", f"layer:{item[0][1]}") not in viol_pairs,
            -item[1],
            item[0][0],
            item[0][1],
        ),
    ):
        from_l = f"layer:{src_role}"
        to_l = f"layer:{dst_role}"
        layer_flows.append({
            "from_layer": from_l,
            "to_layer": to_l,
            "edge_count": cnt,
            "is_violation": (from_l, to_l) in viol_pairs,
            "evidence": flow_evidence[(src_role, dst_role)],
        })

    violations = sorted(
        viol_groups.values(),
        key=lambda v: (-v["edge_count"], v["from_layer"], v["to_layer"], v["file"], v["line"]),
    )[:_MAX_VIOLATIONS]

    total_edge_count = sum(f["edge_count"] for f in layer_flows)
    violation_edge_count = sum(v["edge_count"] for v in violations)
    adherence_pct = (
        round(max(0.0, (total_edge_count - violation_edge_count) * 100.0 / total_edge_count), 1)
        if total_edge_count > 0
        else 100.0
    )

    return {
        "detected_pattern": {
            "id": primary_id,
            "canonical_id": canon_key,
            "label": detected["primary_name"],
            "confidence": detected["confidence"],
            "summary": detected["summary"],
        },
        "canonical_layers": canonical_layers,
        "actual_layers": detected["layers"],
        "layer_flows": layer_flows,
        "violations": violations,
        "stats": {
            "adherence_pct": adherence_pct,
            "total_flows": len(layer_flows),
            "violations_count": len(violations),
            "canonical_layers_count": len(canonical_layers),
        },
    }
