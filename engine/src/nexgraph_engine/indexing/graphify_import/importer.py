"""NG-IMP-1 — nạp `graph.json` của Graphify vào `graph.db` (ADR 0023).

Đồ thị nguồn là `graph.json` do pipeline Graphify ghi vào `<dự án>/.nexgraph/`; SQLite chỉ là
chỉ mục truy vấn. Bộ nạp không trích xuất lại mã nguồn: nó ánh xạ thẳng nút/cạnh/cộng đồng,
sinh `TESTED_BY` bằng `impact.tested_by`, và (NG-IMP-2) bổ sung các trường graph.json không có
bằng cách đọc lại từng tệp một.

Id giữ ổn định giữa các lần nạp: nút ký hiệu là `<id vendor>#<kind>`, nút tệp là
`nexgraph_engine.core.ids.file_node_id(rel_path)` để `impact.analyze` tìm được hạt giống `…​#file`.
"""
from __future__ import annotations

import hashlib
import json
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

from nexgraph_engine.indexing.graphify_import.enrich import enrich_missing_fields
from nexgraph_engine.indexing.graphify_import.mapping import (
    EXTERNAL_FILE,
    NEEDS_EVIDENCE,
    normalise_rel_path,
    origin_of,
    parse_location,
    relation_to_edge,
)
from nexgraph_engine.indexing.graphify_import.paths import report_path, resolve_inside_root, root_realpath
from nexgraph_engine.core.ids import file_node_id
from nexgraph_engine.indexing.index.tested_by import derive_tested_by
from nexgraph_engine.indexing.index.discovery import (
    compile_include_spec,
    is_test_path,
    language_of,
    matches_include_spec,
)
from nexgraph_engine.indexing.index.source_state import RACY_SECONDS, _git_head, compute_resolution_inputs_digest
from nexgraph_engine.core.text.keywords import search_keywords
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.models import FileRec, Hyperedge

CHUNK = 2000
_ZERO_SHA = "0" * 64
_CODE_KINDS = (NodeKind.CLASS, NodeKind.FUNCTION, NodeKind.METHOD)
# Tên cộng đồng đã đặt (AI/người dùng) được giữ khi tập thành viên đổi nhưng còn đủ trùng.
_KEEP_NAME_JACCARD = 0.8


@dataclass(frozen=True)
class CommunityRow:
    key: int
    name: str
    cohesion: float | None


@dataclass(frozen=True)
class NodeRow:
    """Một nút đã ánh xạ, chưa ghi CSDL (dùng chung cho nạp đầy đủ và nạp tăng dần)."""

    gid: str
    node_id: str
    kind: NodeKind
    label: str
    qualified_name: str
    file: str
    line_start: int | None
    line_end: int | None
    origin: Origin
    doc: str | None
    community: int | None


@dataclass(frozen=True)
class EdgeRow:
    source: str  # node_id, không phải id vendor
    target: str
    type: EdgeType
    subtype: str | None
    confidence: Confidence
    score: float
    origin: Origin
    line: int | None
    rationale: str | None = None


@dataclass
class ParsedGraph:
    """Kết quả đọc graph.json, chưa phụ thuộc CSDL."""

    files: list[str] = field(default_factory=list)
    communities: list[CommunityRow] = field(default_factory=list)
    nodes: list[NodeRow] = field(default_factory=list)
    edges: list[EdgeRow] = field(default_factory=list)
    hyperedges: list[Hyperedge] = field(default_factory=list)
    kinds: dict[str, int] = field(default_factory=dict)
    built_at_commit: str | None = None
    degraded_no_line: int = 0
    skipped_nodes: int = 0
    skipped_edges: int = 0
    rejected_paths: list[str] = field(default_factory=list)

    def node_by_id(self) -> dict[str, NodeRow]:
        return {n.node_id: n for n in self.nodes}


@dataclass(frozen=True)
class ImportReport:
    graph_json: str
    files: int
    nodes: int
    edges: int
    communities: int
    tested_by: int
    skipped_nodes: int
    skipped_edges: int
    degraded_no_line: int
    missing_files: tuple[str, ...]
    kinds: dict[str, int]
    enriched_nodes: int
    estimated_nodes: int
    rejected_paths: tuple[str, ...]
    seconds: float


def _chunks(items: list, size: int = CHUNK):
    for i in range(0, len(items), size):
        yield items[i:i + size]


def _confidence(raw: object) -> Confidence:
    return Confidence(raw) if raw in ("EXTRACTED", "INFERRED", "AMBIGUOUS") else Confidence.INFERRED


def _score(raw: object, confidence: Confidence) -> float:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return max(0.0, min(1.0, float(raw)))
    return 1.0 if confidence is Confidence.EXTRACTED else 0.6


def _load_analysis(analysis_path: Path | None) -> tuple[dict[str, float], dict[str, int]]:
    """Đọc `.graphify_analysis.json`: trả `(cohesion theo mã cụm, mã cụm theo id nút vendor)`.

    Pipeline vendor `cluster-only` ghi danh sách thành viên cộng đồng vào `.graphify_analysis.json`,
    trong khi phần lớn nút trong `graph.json` có thể không có trường `community`. Nạp bản đồ ngược
    từ `communities` đảm bảo SQLite nhận đủ 100% cộng đồng cho Bản đồ và Báo cáo.
    """
    if analysis_path is None or not analysis_path.is_file():
        return {}, {}
    try:
        payload = json.loads(analysis_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}, {}
    if not isinstance(payload, dict):
        return {}, {}
    cohesion: dict[str, float] = {}
    for key, value in (payload.get("cohesion") or {}).items():
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            cohesion[str(key)] = max(0.0, min(1.0, float(value)))
    node_community: dict[str, int] = {}
    raw_comms = payload.get("communities") or {}
    if isinstance(raw_comms, dict):
        for key, members in raw_comms.items():
            try:
                cid = int(key)
            except (TypeError, ValueError):
                continue
            if not isinstance(members, list):
                continue
            for member in members:
                if member is not None:
                    node_community.setdefault(str(member), cid)
    return cohesion, node_community


def load_graph_json(graph_json_path: Path) -> dict:
    """Đọc graph.json; lỗi định dạng là lỗi thật (không im lặng nạp đồ thị rỗng)."""
    data = json.loads(Path(graph_json_path).read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("nodes"), list) or not isinstance(data.get("links"), list):
        raise ValueError(f"graph.json không đúng định dạng node-link: {graph_json_path}")
    return data


def _collect_graph_files(
    raw_nodes: list[dict], raw_links: list[dict], root: Path, sourceless: str
) -> tuple[set[str], dict[int, str], set[str]]:
    files: set[str] = set()
    node_file: dict[int, str] = {}
    rejected: set[str] = set()
    need_external = False
    path_cache: dict[str, str] = {}
    for index, node in enumerate(raw_nodes):
        raw = node.get("source_file")
        rel = normalise_rel_path(raw, root, cache=path_cache)
        node_file[index] = rel
        if rel:
            files.add(rel)
        else:
            if isinstance(raw, str) and raw.strip():
                rejected.add(report_path(raw.strip()))
            if sourceless == "external":
                need_external = True
    for link in raw_links:
        raw = link.get("source_file")
        rel = normalise_rel_path(raw, root, cache=path_cache)
        if rel:
            files.add(rel)
        elif isinstance(raw, str) and raw.strip():
            rejected.add(report_path(raw.strip()))
    if need_external:
        files.add(EXTERNAL_FILE)
    return files, node_file, rejected


def _community_of(node: dict, analysis_community: dict[str, int]) -> int | None:
    raw_cid = node.get("community")
    if raw_cid is not None:
        return int(raw_cid)
    return analysis_community.get(str(node.get("id") or ""))


def _collect_communities(
    raw_nodes: list[dict], cohesion: dict[str, float], analysis_community: dict[str, int]
) -> list[CommunityRow]:
    names: dict[int, str] = {}
    found_cids: set[int] = set()
    for node in raw_nodes:
        cid = _community_of(node, analysis_community)
        if cid is not None:
            found_cids.add(cid)
            name = node.get("community_name")
            if name and cid not in names:
                names[cid] = str(name)[:200]
    return [CommunityRow(key=cid, name=names.get(cid, f"Community {cid}"), cohesion=cohesion.get(str(cid)))
            for cid in sorted(found_cids)]


def _classify_node_kind(node: dict, gid: str, file_node_gid: dict[str, str], method_targets: set[str]) -> NodeKind:
    file_type = str(node.get("file_type") or "code").lower()
    if gid in file_node_gid:
        return NodeKind.FILE
    if file_type in ("rationale", "document"):
        return NodeKind.DOCUMENT
    if file_type == "concept":
        return NodeKind.CONCEPT
    if node.get("_callable_class"):
        return NodeKind.CLASS
    if gid in method_targets:
        return NodeKind.METHOD
    if node.get("_callable"):
        return NodeKind.FUNCTION
    return NodeKind.VARIABLE


def _parse_nodes(
    raw_nodes: list[dict],
    raw_links: list[dict],
    node_file: dict[int, str],
    analysis_community: dict[str, int],
    sourceless: str,
) -> tuple[list[NodeRow], dict[str, int], int, int]:
    file_node_gid = {
        str(node.get("id")): node_file[index]
        for index, node in enumerate(raw_nodes)
        if node_file[index] and node.get("label") in (node_file[index].rsplit("/", 1)[-1], node_file[index])
    }
    method_targets = {str(link.get("target")) for link in raw_links if link.get("relation") == "method"}
    max_evidence: dict[str, int] = {}
    for link in raw_links:
        line = parse_location(link.get("source_location"))
        src_key = str(link.get("source"))
        if line is not None and max_evidence.get(src_key, 0) < line:
            max_evidence[src_key] = line

    nodes: list[NodeRow] = []
    seen_ids: set[str] = set()
    kinds: Counter[str] = Counter()
    degraded = skipped = 0
    for index, node in enumerate(raw_nodes):
        gid = str(node.get("id") or "")
        rel = node_file[index]
        if not gid:
            skipped += 1
            continue
        raw_label = node.get("label") or "?"
        file_type = str(node.get("file_type") or "code").lower()
        kind = _classify_node_kind(node, gid, file_node_gid, method_targets)
        start = parse_location(node.get("source_location"))
        if kind in _CODE_KINDS and start is None:
            degraded += 1
            kind = NodeKind.VARIABLE
        end = max(start, max_evidence.get(gid, start)) if start is not None and kind in (*_CODE_KINDS, NodeKind.VARIABLE) else start
        if kind in (NodeKind.FILE, NodeKind.DOCUMENT, NodeKind.CONCEPT):
            start = end = None if kind is NodeKind.FILE else start
        file_ref = rel or (EXTERNAL_FILE if sourceless == "external" else "")
        if not file_ref:
            skipped += 1
            continue
        if gid in file_node_gid:
            node_id = file_node_id(file_node_gid[gid])
            qualified = file_node_gid[gid]
            start = end = None
        else:
            node_id = f"{gid}#{kind.value}"[:2048]
            qualified = (f"{rel}::{raw_label}" if rel else raw_label)[:1024]
        if node_id in seen_ids:
            skipped += 1
            continue
        seen_ids.add(node_id)
        label = str(raw_label).strip()[:255] or "?"
        doc = str(raw_label) if file_type in ("rationale", "document") else None
        nodes.append(NodeRow(
            gid=gid, node_id=node_id, kind=kind, label=label, qualified_name=qualified,
            file=file_ref, line_start=start, line_end=end, origin=origin_of(node.get("_origin")),
            doc=doc, community=_community_of(node, analysis_community),
        ))
        kinds[kind.value] += 1

    file_votes: dict[str, Counter[int]] = {}
    for row in nodes:
        if row.community is not None and row.kind is not NodeKind.FILE:
            file_votes.setdefault(row.file, Counter())[row.community] += 1
    if file_votes:
        nodes = [
            NodeRow(
                gid=row.gid, node_id=row.node_id, kind=row.kind, label=row.label,
                qualified_name=row.qualified_name, file=row.file, line_start=row.line_start,
                line_end=row.line_end, origin=row.origin, doc=row.doc,
                community=min(file_votes[row.file], key=lambda k: (-file_votes[row.file][k], k)),
            )
            if row.kind is NodeKind.FILE and row.community is None and row.file in file_votes
            else row
            for row in nodes
        ]
    return nodes, dict(kinds), degraded, skipped


def _parse_edges(raw_links: list[dict], nodes: list[NodeRow]) -> tuple[list[EdgeRow], int]:
    by_gid = {row.gid: row for row in nodes}
    ranges = {row.gid: (row.line_start, row.line_end) for row in nodes}
    edges: list[EdgeRow] = []
    skipped_edges = 0
    for link in raw_links:
        src_row = by_gid.get(str(link.get("source")))
        dst_row = by_gid.get(str(link.get("target")))
        if src_row is None or dst_row is None or src_row.node_id == dst_row.node_id:
            skipped_edges += 1
            continue
        edge_type, subtype = relation_to_edge(str(link.get("relation") or "")[:50])
        line = parse_location(link.get("source_location"))
        first, last = ranges.get(src_row.gid, (None, None))
        if line is not None and first is not None and not (first <= line <= (last or first)):
            line = first if edge_type.value in NEEDS_EVIDENCE else None
        if line is None and edge_type.value in NEEDS_EVIDENCE:
            if first is not None:
                line = first
            elif src_row.kind == NodeKind.FILE:
                line = 1
            else:
                skipped_edges += 1
                continue
        confidence = _confidence(link.get("confidence"))
        rationale_raw = link.get("rationale")
        rationale = str(rationale_raw).strip()[:2000] or None if isinstance(rationale_raw, str) else None
        edges.append(EdgeRow(
            source=src_row.node_id, target=dst_row.node_id, type=edge_type, subtype=subtype,
            confidence=confidence, score=_score(link.get("confidence_score"), confidence),
            origin=origin_of(link.get("_origin")), line=line, rationale=rationale,
        ))
    return edges, skipped_edges


def _parse_hyperedges(data: dict, nodes: list[NodeRow], root: Path, known_files: set[str]) -> list[Hyperedge]:
    """Đọc siêu cạnh từ cả `data['hyperedges']` lẫn `data['graph']['hyperedges']` (v10)."""
    raw_items = data.get("hyperedges")
    if not isinstance(raw_items, list):
        graph_meta = data.get("graph")
        raw_items = graph_meta.get("hyperedges") if isinstance(graph_meta, dict) else []
    if not isinstance(raw_items, list):
        return []
    by_gid = {row.gid: row for row in nodes}
    by_nid = {row.node_id: row for row in nodes}
    out: list[Hyperedge] = []
    seen_ids: set[str] = set()
    for idx, item in enumerate(raw_items):
        if not isinstance(item, dict):
            continue
        raw_members = item.get("nodes") or item.get("members") or []
        if not isinstance(raw_members, list):
            continue
        member_rows: list[NodeRow] = []
        seen_members: set[str] = set()
        for raw_m in raw_members:
            key = str(raw_m or "")
            row = by_gid.get(key) or by_nid.get(key)
            if row is not None and row.node_id not in seen_members:
                seen_members.add(row.node_id)
                member_rows.append(row)
        if not member_rows:  # quy tắc #1916: giữ khi còn >= 1 thành viên hợp lệ
            continue
        hid = str(item.get("id") or f"hyperedge_{idx}").strip()[:512]
        if not hid or hid in seen_ids:
            continue
        seen_ids.add(hid)
        label = str(item.get("label") or hid).strip()[:255] or hid[:255]
        relation = str(item.get("relation") or item.get("type") or "relates").strip()[:100] or "relates"
        conf = _confidence(item.get("confidence"))
        score = _score(item.get("confidence_score"), conf)
        origin = origin_of(item.get("_origin") or "llm")
        rat_raw = item.get("rationale")
        rationale = str(rat_raw).strip()[:2000] or None if isinstance(rat_raw, str) else None
        src_file = item.get("source_file") or item.get("file")
        file_ref: str | None = None
        if isinstance(src_file, str) and src_file.strip():
            norm = normalise_rel_path(src_file, root)
            if norm and norm in known_files:
                file_ref = norm
        if file_ref is None:
            member_files = {r.file for r in member_rows if r.file and r.file != EXTERNAL_FILE}
            if len(member_files) == 1:
                only_file = next(iter(member_files))
                if only_file in known_files:
                    file_ref = only_file
        out.append(Hyperedge(
            id=hid, label=label, relation=relation,
            nodes=tuple(r.node_id for r in member_rows),
            confidence=conf, confidence_score=score,
            origin=origin, rationale=rationale, file=file_ref,
        ))
    return out


def parse_graph(graph_json_path: Path, *, root: Path, analysis_path: Path | None = None,
                sourceless: str = "external", include_globs: list[str] | None = None) -> ParsedGraph:
    """Ánh xạ graph.json → các hàng chờ ghi. Hàm thuần, không mở CSDL."""
    data = load_graph_json(graph_json_path)
    raw_nodes: list[dict] = data["nodes"]
    raw_links: list[dict] = data["links"]
    root = Path(root).resolve()

    files, node_file, rejected = _collect_graph_files(raw_nodes, raw_links, root, sourceless)
    cohesion, analysis_community = _load_analysis(analysis_path)
    communities = _collect_communities(raw_nodes, cohesion, analysis_community)
    nodes, kinds, degraded, skipped = _parse_nodes(raw_nodes, raw_links, node_file, analysis_community, sourceless)
    include_spec = compile_include_spec(include_globs)
    if include_spec is not None:
        files = {f for f in files if f == EXTERNAL_FILE or matches_include_spec(include_spec, f)}
        nodes = [n for n in nodes if n.file in files]
        node_files = {n.file for n in nodes}
        if EXTERNAL_FILE in files and EXTERNAL_FILE not in node_files:
            files.discard(EXTERNAL_FILE)
        kinds = dict(Counter(n.kind.value for n in nodes))
    edges, skipped_edges = _parse_edges(raw_links, nodes)
    hyperedges = _parse_hyperedges(data, nodes, root, files)

    commit = data.get("built_at_commit")
    return ParsedGraph(
        files=sorted(files), communities=communities, nodes=nodes, edges=edges, hyperedges=hyperedges, kinds=kinds,
        built_at_commit=commit if isinstance(commit, str) and 40 <= len(commit) <= 64 else None,
        degraded_no_line=degraded, skipped_nodes=skipped, skipped_edges=skipped_edges,
        rejected_paths=sorted(rejected),
    )


def file_records(root: Path, files: list[str]) -> tuple[dict[str, FileRec], list[str], list[str]]:
    """`(FileRec, tệp thiếu trên đĩa, đường dẫn bị chặn vì thoát gốc dự án)`.

    Đường dẫn được xác thực đích thật **trước khi** stat/đọc (QA #67.2): tuyệt đối, `..` hoặc
    symlink ra ngoài bị bỏ và ghi vào danh sách thứ ba, không đọc nội dung.
    """
    root = Path(root)
    root_real = root_realpath(root)
    records: dict[str, FileRec] = {}
    missing: list[str] = []
    rejected: list[str] = []
    now = time.time()
    for rel in files:
        if rel == EXTERNAL_FILE:
            records[rel] = FileRec(rel_path=rel, language="external", size=0, mtime=0, sha256=_ZERO_SHA)
            continue
        path = resolve_inside_root(root_real, rel)
        if path is None:
            rejected.append(rel)
            continue
        try:
            stat = path.stat()
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            raw_mtime = int(stat.st_mtime)
            size, mtime = stat.st_size, (raw_mtime if abs(now - raw_mtime) >= RACY_SECONDS else 0)
        except OSError:
            missing.append(rel)
            size, mtime, digest = 0, 0, _ZERO_SHA
        language = (language_of(rel, root) or Path(rel).suffix.lstrip(".").lower() or "unknown")[:20]
        records[rel] = FileRec(rel_path=rel, language=language, size=size, mtime=mtime,
                               sha256=digest, is_test=is_test_path(rel))
    return records, missing, sorted(rejected)


@dataclass(frozen=True)
class PriorCommunity:
    """Một cộng đồng như nó có TRƯỚC lần nạp này (chụp trước mọi thay đổi, QA vòng 3.2)."""

    ma_khoi: int
    name: str
    override: bool  # nguồn tên: True = AI/người dùng đặt (`nhan_cum` còn khớp), False = tên từ graph.json
    members: frozenset[str]  # `member_key` của từng nút thành viên


def member_key(node_id: str) -> str:
    """Khoá so thành viên giữa hai lần nạp: `<id vendor>` không kèm `#kind`.

    Bước enrich có thể đổi `#function` thành `#method`, nên cùng một nút có thể mang hai `id_nut`
    ở hai lần nạp; so theo id nguyên văn sẽ coi nó là nút khác.
    """
    return node_id.rpartition("#")[0] or node_id


def snapshot_communities(store: GraphStore) -> dict[int, PriorCommunity]:
    """Chụp (ma_khoi, tên, nguồn tên, tập thành viên) của mọi cộng đồng hiện có.

    Phải gọi TRƯỚC khi lần nạp thay/gỡ bất kỳ nút nào (`clear_graph`, `replace_file`, `remove_file`):
    chụp sau thì thành viên đã xoá biến mất khỏi tập "cũ" và phần còn lại bị coi là khớp tuyệt đối.

    Nguồn tên: chỉ tên do `semantic.ingest.write_labels` ghi (hàng `nhan_cum` có `cum_id` = `ma_khoi`
    VÀ `ten` đúng bằng tên hiện tại của khối) mới là override. Hàng `nhan_cum` còn sót từ cộng đồng
    đã đổi tên khác đi (id được tái dùng) không khớp `ten` nên không bị gán nhầm cho khối mới.
    """
    conn = store.conn
    overrides = {int(row[0]) for row in conn.execute(
        "SELECT k.ma_khoi FROM khoi_kien_truc k"
        " JOIN nhan_cum l ON l.cum_id = CAST(k.ma_khoi AS TEXT) AND l.ten = k.ten")}
    members: dict[int, set[str]] = {}
    for row in conn.execute("SELECT ma_khoi, id_nut FROM nut WHERE ma_khoi IS NOT NULL"):
        members.setdefault(int(row["ma_khoi"]), set()).add(member_key(row["id_nut"]))
    return {int(row["ma_khoi"]): PriorCommunity(ma_khoi=int(row["ma_khoi"]), name=row["ten"],
                                                override=int(row["ma_khoi"]) in overrides,
                                                members=frozenset(members.get(int(row["ma_khoi"]), ())))
            for row in conn.execute("SELECT ma_khoi, ten FROM khoi_kien_truc")}


def _match_prior_communities(
    keys: list[int],
    member_sets: dict[int, set[str]],
    prior: dict[int, PriorCommunity],
) -> dict[int, tuple[int, str | None]]:
    used_old: set[int] = set()
    assigned: dict[int, tuple[int, str | None]] = {}

    def kept_name(old_id: int) -> str | None:
        old = prior[old_id]
        return old.name if old.override else None

    exact: dict[frozenset[str], list[int]] = {}
    for old_id, old in prior.items():
        if old.members:
            exact.setdefault(old.members, []).append(old_id)
    for key in keys:  # 1) tập thành viên không đổi → giữ nguyên id (và tên nếu là override)
        members = member_sets.get(key, set())
        candidates = exact.get(frozenset(members)) if members else None
        if candidates and len(candidates) == 1 and candidates[0] not in used_old:
            old_id = candidates[0]
            used_old.add(old_id)
            assigned[key] = (old_id, kept_name(old_id))
    for key in keys:  # 2) Jaccard ≥ 0.8 với đúng một cộng đồng cũ → giữ id (và tên nếu là override)
        if key in assigned or not member_sets.get(key):
            continue
        new_set = member_sets[key]
        best: int | None = None
        best_score, tie = 0.0, False
        for old_id, old in prior.items():
            if old_id in used_old or not old.members:
                continue
            score = len(new_set & old.members) / len(new_set | old.members)
            if score > best_score + 1e-9:
                best, best_score, tie = old_id, score, False
            elif abs(score - best_score) <= 1e-9 and score >= _KEEP_NAME_JACCARD:
                tie = True
        if best is not None and best_score >= _KEEP_NAME_JACCARD and not tie:
            used_old.add(best)
            assigned[key] = (best, kept_name(best))
    return assigned


def sync_communities(store: GraphStore, parsed: ParsedGraph, prior: dict[int, PriorCommunity]) -> int:
    """Đồng bộ bảng cộng đồng + quan hệ thành viên toàn bộ theo `graph.json` (QA #67.1, vòng 2.2, 3.2, 3.3)."""
    conn = store.conn
    db_ids = {row[0] for row in conn.execute("SELECT id_nut FROM nut")}
    by_gid: dict[str, list[str]] = {}
    for node_id in db_ids:
        by_gid.setdefault(node_id.rpartition("#")[0], []).append(node_id)

    def db_id(row: NodeRow) -> str:
        if row.node_id in db_ids:
            return row.node_id
        candidates = by_gid.get(row.gid) or []
        return candidates[0] if len(candidates) == 1 else row.node_id

    member_sets: dict[int, set[str]] = {}
    for row in parsed.nodes:
        node_id = db_id(row)
        if row.community is not None and node_id in db_ids:
            member_sets.setdefault(row.community, set()).add(member_key(node_id))
    meta = {row.key: row for row in parsed.communities}
    keys = sorted(set(meta) | set(member_sets))

    assigned = _match_prior_communities(keys, member_sets, prior)
    used_ids = {old_id for old_id, _ in assigned.values()}
    next_id = 1
    final: dict[int, tuple[int, str, float | None]] = {}
    for key in keys:
        matched_id: int | None
        override_name: str | None
        matched_id, override_name = assigned.get(key, (None, None))
        if matched_id is None:
            while next_id in used_ids:
                next_id += 1
            matched_id = next_id
            used_ids.add(matched_id)
        name = override_name or (meta[key].name if key in meta else f"Community {key}")
        final[key] = (matched_id, name, meta[key].cohesion if key in meta else None)

    conn.execute("UPDATE nut SET ma_khoi = NULL")
    conn.execute("DELETE FROM khoi_kien_truc")
    if final:
        conn.executemany("INSERT INTO khoi_kien_truc (ma_khoi, ten, do_gan_ket) VALUES (?, ?, ?)",
                         [(cid, name, cohesion) for cid, name, cohesion in final.values()])
    member_map = {db_id(row): final[row.community][0] for row in parsed.nodes
                  if row.community is not None and row.community in final}
    if member_map:
        conn.execute("CREATE TEMP TABLE _thanh_vien_cong_dong (id TEXT PRIMARY KEY, ma_khoi INTEGER)")
        conn.executemany("INSERT OR REPLACE INTO temp._thanh_vien_cong_dong (id, ma_khoi) VALUES (?, ?)",
                         list(member_map.items()))
        conn.execute(
            "UPDATE nut SET ma_khoi = (SELECT ma_khoi FROM temp._thanh_vien_cong_dong t"
            " WHERE t.id = nut.id_nut)")
        conn.execute("DROP TABLE temp._thanh_vien_cong_dong")
    return len(final)


def edge_insert_rows(parsed: ParsedGraph, pk_of_id: dict[str, int]) -> list[tuple]:
    rows: list[tuple] = []
    for edge in parsed.edges:
        a, b = pk_of_id.get(edge.source), pk_of_id.get(edge.target)
        if a is None or b is None:
            continue
        rows.append((a, b, edge.type.value, edge.subtype, edge.confidence.value, edge.score,
                     edge.origin.value, edge.line, None, edge.rationale))
    return rows


def import_graph_json(store: GraphStore, root: Path, graph_json_path: Path,
                      analysis_path: Path | None = None, *, exclude: list[str] | None = None,
                      include_globs: list[str] | None = None) -> ImportReport:
    """Nạp đầy đủ một `graph.json` vào CSDL hiện có; một giao dịch, đồ thị cũ bị thay trọn vẹn.

    `root` là gốc dự án (khoá tương đối của `source_file`). `analysis_path` mặc định là
    `.graphify_analysis.json` cạnh graph.json (độ gắn kết cộng đồng; thiếu thì bỏ trống).
    """
    started = time.perf_counter()
    root = Path(root).resolve()
    graph_json_path = Path(graph_json_path)
    analysis_path = analysis_path or graph_json_path.parent / ".graphify_analysis.json"
    parsed = parse_graph(graph_json_path, root=root, analysis_path=analysis_path, include_globs=include_globs)
    records, missing, rejected_disk = file_records(root, parsed.files)
    resolution_digest = compute_resolution_inputs_digest(root)

    conn = store.conn
    with store.atomic():
        prior = snapshot_communities(store)  # TRƯỚC clear_graph: tên/thành viên cũ còn nguyên (QA vòng 3.2)
        if store.project_id() is None:
            store.init_project(root.name, has_git=(root / ".git").exists())
        store.clear_graph()
        run_id = store.begin_run(files_total=len(records), commit_sha=parsed.built_at_commit or _git_head(root), kind="day_du",
                                 exclude=exclude or None)

        file_pk: dict[str, int] = {}
        for rel in parsed.files:
            record = records.get(rel)
            if record is None:  # bị chặn ở bước đọc (symlink đổi đích giữa parse và đọc)
                continue
            file_pk[rel] = store.add_file(run_id, record)
            if rel in missing:
                store.add_file_error(rel, "read", "graph.json nhắc tới nhưng không có trên đĩa")

        pk_of_id: dict[str, int] = {}
        node_rows: list[tuple] = []
        fts_rows: list[tuple] = []
        for row in parsed.nodes:
            if row.file not in file_pk:
                continue
            pk = len(pk_of_id) + 1
            pk_of_id[row.node_id] = pk
            is_test = 1 if is_test_path(row.file) else 0
            node_rows.append((pk, row.node_id, row.kind.value, row.label, row.qualified_name,
                              row.line_start, row.line_end, is_test, row.origin.value, None, row.doc,
                              file_pk[row.file], None, (row.gid or "").strip()[:512] or None))
            fts_rows.append((pk, row.label, row.qualified_name, None, row.doc,
                             search_keywords(row.label, row.qualified_name)))
        for part in _chunks(node_rows):
            conn.executemany(
                "INSERT INTO nut (ma_nut, id_nut, loai_nut, nhan, ten_day_du, dong_bat_dau, dong_ket_thuc,"
                " la_kiem_thu, nguon_goc, chu_ky, tai_lieu, ma_tep, ma_khoi, id_graphify)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", part)
        for part in _chunks(fts_rows):
            conn.executemany(
                "INSERT INTO nut_fts (rowid, nhan, ten_day_du, chu_ky, tai_lieu, tu_khoa)"
                " VALUES (?, ?, ?, ?, ?, ?)", part)
        sync_communities(store, parsed, prior)

        edge_rows = edge_insert_rows(parsed, pk_of_id)
        inserted = 0
        for part in _chunks(edge_rows):
            cur = conn.executemany(
                "INSERT OR IGNORE INTO canh (ma_nut_nguon, ma_nut_dich, loai_canh, loai_con,"
                " muc_tin_cay, diem_tin_cay, nguon_goc, dong_bang_chung, cot_bang_chung, giai_thich)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", part)
            inserted += cur.rowcount
        if parsed.hyperedges:
            store.upsert_hyperedges(parsed.hyperedges)
        enrich = enrich_missing_fields(store, root)
        tested_by = derive_tested_by(store)
        store.snapshot_baseline()
        store.set_run_state(
            run_id,
            "hoan_tat",
            files_done=len(file_pk),
            files_total=len(file_pk),
            resolution_inputs_digest=resolution_digest,
        )

    conn.execute("PRAGMA optimize")
    return ImportReport(
        graph_json=str(graph_json_path), files=len(file_pk), nodes=len(node_rows), edges=inserted,
        communities=len(parsed.communities), tested_by=tested_by, skipped_nodes=parsed.skipped_nodes,
        skipped_edges=len(parsed.edges) - len(edge_rows) + parsed.skipped_edges,
        degraded_no_line=parsed.degraded_no_line, missing_files=tuple(missing), kinds=parsed.kinds,
        enriched_nodes=enrich.nodes_enriched, estimated_nodes=enrich.nodes_estimated,
        rejected_paths=tuple(sorted(set(parsed.rejected_paths) | set(rejected_disk))),
        seconds=round(time.perf_counter() - started, 3),
    )
