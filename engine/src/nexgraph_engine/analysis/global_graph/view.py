"""Đọc graph chung (W8): tìm kiếm gộp, graph gộp chỉ đọc cho "Xem chung", xuất graph.json gộp như `merge-graphs`."""
from __future__ import annotations

from contextlib import suppress
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.bridge.to_nx import _top_by_degree, build_nx
from nexgraph_engine.analysis.global_graph.contracts import get_global_contract, list_global_contracts
from nexgraph_engine.analysis.global_graph.link import Member, gid
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.query.contracts import edge_json, node_json, search_json
from nexgraph_engine.analysis.query.model_view import ModelGraph
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.projects import ProjectRegistry

GLOBAL_EXPORT_NAME = "nexgraph-global-graph.json"
_RELATION = {"member_call": "calls", "import_symbol": "calls", "same_type_as": "same_type_as", "http_route": "http_calls"}


def search_global(members: list[Member], q: str, limit: int, *, for_model: bool = False) -> list[dict]:
    hits = []
    for m in members:  # FTS trên từng CSDL rồi gộp; câu tìm rỗng ném ApiError 400 ở thành viên đầu tiên
        store = GraphStore(m.conn)
        source = SourcePolicy(m.info.path, store.last_exclude()) if for_model else None
        hits += [{"project_id": m.project_id, "project_name": m.info.name, **h}
                 for h in search_json(store, q, None, limit, source=source, root=m.info.path)]
    return sorted(hits, key=lambda h: -h["score"])[:limit]


def _cross_edge_json(i: int, e: dict) -> dict:
    return {"id": i, "source": gid(e["du_an_nguon"], e["id_nut_nguon"]), "target": gid(e["du_an_dich"], e["id_nut_dich"]),
            "type": e["loai_canh"], "subtype": e["loai_con"], "confidence": e["muc_tin_cay"],
            "confidence_score": e["diem_tin_cay"], "origin": "resolver", "cross_repo": True,
            "evidence": {"file": e["tep_bang_chung"], "line": e["dong_bang_chung"], "col": None}
            if e["dong_bang_chung"] else None}


def graph_global(members: list[Member], cross: list[dict], limit: int, *, for_model: bool = False) -> dict:
    """Graph gộp, tối đa `limit` nút (`limit <= 0` = không cắt cho Sigma WebGL): trước hết hai đầu của cạnh liên repo,
    phần còn lại chia đều cho các dự án theo bậc cao nhất.

    Id nút có dạng `<project_id>::<id nút>` để hai dự án không đụng nhau.
    """
    nodes, edges, hyperedges, truncated = [], [], [], False
    uncapped = limit <= 0
    budget = limit
    plan = []
    for m in members:  # nút ép (hai đầu cạnh liên repo) cũng tính vào `limit`
        store = GraphStore(m.conn)
        source = SourcePolicy(m.info.path, store.last_exclude()) if for_model else None
        model = ModelGraph(store, m.info.path, source=source) if for_model else None
        forced = [e["id_nut_nguon"] for e in cross if e["du_an_nguon"] == m.project_id]
        forced += [e["id_nut_dich"] for e in cross if e["du_an_dich"] == m.project_id]
        forced_pks = []
        for node_id in dict.fromkeys(forced):
            if model is not None and not model.allows_node(node_id):
                continue
            with suppress(KeyError):  # cạnh cũ trỏ tới nút đã mất sau lần index mới: bỏ, lần relink sau sẽ dọn
                forced_pks.append(store.pk_of(node_id))
        if not uncapped:
            truncated |= len(forced_pks) > budget
            forced_pks = forced_pks[:max(0, budget)]
            budget -= len(forced_pks)
        plan.append((m, store, forced_pks, source, model))
    per = budget // max(1, len(members)) if not uncapped else 0
    for m, store, forced_pks, source, model in plan:
        candidates = [r[0] for r in m.conn.execute(
            "SELECT ma_nut FROM nut WHERE loai_nut NOT IN ('repository', 'directory')")]
        if uncapped:
            pks = candidates
        else:
            truncated |= len(candidates) > per + len(forced_pks)
            forced_set = set(forced_pks)
            top = [pk for pk in _top_by_degree(store, candidates, per + len(forced_pks)) if pk not in forced_set]
            pks = [*forced_pks, *top[:per]]
        keep = set(pks)
        member_nodes = []
        for n in store.nodes_by_pk(pks):
            if model is not None and not model.allows_node(n.id):
                truncated = True
                continue
            nd = node_json(n)
            if model is not None:
                nd = model.filter(nd)
            member_nodes.append({**nd, "id": gid(m.project_id, n.id), "project_id": m.project_id})
        nodes += member_nodes
        allowed_local_ids = {n["id"].partition("::")[2] for n in member_nodes}
        for r in store._edge_rows(pks, None, "out") if pks else []:
            if r["ma_nut_dich"] in keep and r["ma_nut_nguon"] != r["ma_nut_dich"]:
                e = edge_json(store.row_to_edge(r))
                if e["source"] not in allowed_local_ids or e["target"] not in allowed_local_ids:
                    continue
                edges.append({**e, "source": gid(m.project_id, e["source"]), "target": gid(m.project_id, e["target"])})
        if pks:
            for he in store.list_hyperedges(node_pks=pks):
                if source is not None and he.file and not source.allows(he.file):
                    continue
                he_nodes = [gid(m.project_id, nid) for nid in he.nodes if nid in allowed_local_ids]
                if for_model and len(he_nodes) != len(he.nodes):
                    continue
                if he_nodes:
                    hyperedges.append({
                        "id": gid(m.project_id, he.id),
                        "label": he.label,
                        "relation": he.relation,
                        "nodes": he_nodes,
                        "confidence": he.confidence.value,
                        "confidence_score": he.confidence_score,
                        "origin": he.origin.value,
                        "rationale": he.rationale,
                        "file": he.file,
                        "project_id": m.project_id,
                    })
    present = {n["id"] for n in nodes}
    edges += [_cross_edge_json(0, e) for e in cross]
    edges = [{**e, "id": i} for i, e in enumerate(edges, 1) if e["source"] in present and e["target"] in present]
    return {"projects": [{"project_id": m.project_id, "name": m.info.name} for m in members],
            "nodes": nodes, "edges": edges, "hyperedges": hyperedges, "truncated": truncated}


def _tags(members: list[Member]) -> dict[str, str]:
    """Tiền tố id theo tên dự án, thêm `-2`, `-3` khi trùng (như `distinct_repo_tags` của merge-graphs)."""
    seen: dict[str, int] = {}
    out = {}
    for m in members:
        seen[m.info.name] = seen.get(m.info.name, 0) + 1
        out[m.project_id] = m.info.name if seen[m.info.name] == 1 else f"{m.info.name}-{seen[m.info.name]}"
    return out


def export_global(members: list[Member], cross: list[dict], out_dir: Path, *, enforce_policy: bool = True) -> dict:
    """Ghi `graph.json` gộp theo cách của `graphify merge-graphs`: tiền tố `tag::`, lệch id cộng đồng, cạnh liên repo."""
    import networkx as nx
    from nexgraph_engine.adapters.graphify.serve import prefix_graph_for_global
    from nexgraph_engine.adapters.graphify.serve import write_json_atomic
    from networkx.readwrite import json_graph

    from nexgraph_engine.analysis.export.run import write_new_file

    tags = _tags(members)
    merged, offset, truncated = nx.Graph(), 0, False
    all_hyperedges: list[dict] = []
    for m in members:
        store = GraphStore(m.conn)
        keep_file = SourcePolicy(m.info.path, store.last_exclude()).allows if enforce_policy else None
        bg = build_nx(store, keep_file=keep_file)
        truncated |= bg.truncated
        for _, _, d in bg.G.edges(data=True):
            d["_src"], d["_tgt"] = d.pop("source"), d.pop("target")  # giữ chiều cạnh qua graph vô hướng
        prefixed = prefix_graph_for_global(bg.G, tags[m.project_id], community_offset=offset)
        all_hyperedges.extend(prefixed.graph.get("hyperedges") or [])
        cids = [d["community"] for _, d in prefixed.nodes(data=True) if isinstance(d.get("community"), int)]
        offset = max([offset, *(c + 1 for c in cids)])
        merged.update(prefixed)
    for e in cross:
        a = f"{tags[e['du_an_nguon']]}::{e['id_nut_nguon']}"
        b = f"{tags[e['du_an_dich']]}::{e['id_nut_dich']}"
        if a in merged and b in merged and not merged.has_edge(a, b):
            merged.add_edge(a, b, relation=_RELATION.get(e["loai_con"], "calls"),
                            confidence=e.get("muc_tin_cay") or "INFERRED",
                            confidence_score=e["diem_tin_cay"], context="cross_repo",
                            source_file=e["tep_bang_chung"] or "", weight=1.0, _src=a, _tgt=b,
                            source_location=f"L{e['dong_bang_chung']}" if e["dong_bang_chung"] else "")
    data = json_graph.node_link_data(merged, edges="links")
    for link in data["links"]:
        link["source"], link["target"] = link.pop("_src", link["source"]), link.pop("_tgt", link["target"])
    data["hyperedges"] = all_hyperedges
    # Tệp cũ của người dùng không bị ghi đè: ghi tạm rồi link sang tên mới (GFY-09).
    target = write_new_file(Path(out_dir) / GLOBAL_EXPORT_NAME,
                            lambda path: write_json_atomic(path, data, compact=True))
    return {"files": [str(target)], "nodes": merged.number_of_nodes(), "edges": merged.number_of_edges(),
            "truncated": truncated}


def contracts_global(
    data_dir: Path,
    registry: ProjectRegistry,
    *,
    project_ids: list[str] | None = None,
    cursor: str | None = None,
    limit: int = 50,
    protocol: str | None = None,
    status: str | None = None,
    repo_id: str | None = None,
    include_unmatched: bool = False,
    for_model: bool = True,
    q: str | None = None,
) -> dict[str, Any]:
    """Khung nhìn hợp đồng liên repo theo 5 khóa, luôn kiểm thành viên active và `SourcePolicy`."""
    return list_global_contracts(
        data_dir,
        registry,
        project_ids=project_ids,
        cursor=cursor,
        limit=limit,
        protocol=protocol,
        status=status,
        repo_id=repo_id,
        include_unmatched=include_unmatched,
        for_model=for_model,
        q=q,
    )


def contract_detail_global(
    data_dir: Path,
    registry: ProjectRegistry,
    contract_id: str,
    *,
    project_ids: list[str] | None = None,
    for_model: bool = True,
) -> dict[str, Any] | None:
    """Tra cứu 1 hợp đồng liên repo theo ID đã lưu; trả `None` nếu đã thu hồi hoặc bị ẩn."""
    return get_global_contract(
        data_dir,
        registry,
        contract_id,
        project_ids=project_ids,
        for_model=for_model,
    )
