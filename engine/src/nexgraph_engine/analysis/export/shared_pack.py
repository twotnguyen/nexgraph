"""Gói tri thức dùng chung (`.nexgraph-shared/`): bộ nhớ, nhãn cộng đồng và luật kiến trúc.

Export ghi `memory.jsonl` (mỗi dòng một MemoryItem đúng shape của
`analysis.memory._row_to_item`), `labels.json` (`{community_id: nhãn}` từ
`synced_community_names`, bỏ tên giữ chỗ) và `arch-rules.yaml` (multi-doc nối các
tệp `.nexgraph/rules/*.yml|*.yaml` đã sort). Import đọc ngược lại qua API store
hiện hữu (`remember`/`update_memory`/`soft_delete_memory`, bảng `nhan_cum` +
`khoi_kien_truc` như `semantic.ingest.write_labels`), chống trùng theo
(kind, chữ chuẩn hoá, tập node, trạng thái) và bỏ qua từng dòng/mục hỏng kèm đếm.
"""
from __future__ import annotations

import json
import os
import re
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path

import yaml

from nexgraph_engine.analysis.arch.builder import synced_community_names
from nexgraph_engine.analysis.memory import (
    KINDS,
    SOURCES,
    STATUSES,
    _row_to_item,
    normalize,
    remember,
    soft_delete_memory,
    source_filter,
    update_memory,
)
from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import membership_signature
from nexgraph_engine.indexing.docs.secrets import redact_doc_secrets
from nexgraph_engine.storage.store.graph_store import GraphStore

PACK_DIR = ".nexgraph-shared"
MEMORY_FILE = "memory.jsonl"
LABELS_FILE = "labels.json"
RULES_FILE = "arch-rules.yaml"
NO_RULES = "# no arch rules\n"
# Tên giữ chỗ của cộng đồng (giống `_PLACEHOLDER` ở semantic.ingest): chưa phải nhãn thật.
_PLACEHOLDER = re.compile(r"^(community|cluster|cụm|group|nhóm)\s*#?\d*$", re.IGNORECASE)
_INT_KEY = re.compile(r"\d+")


def _resolve_root(root: Path) -> Path:
    return root.expanduser().resolve()


def _pack_dir(root_res: Path, explicit: Path | None) -> Path:
    """Thư mục gói: tường minh thì resolve cho phép ngoài gốc; mặc định phải nằm trong gốc."""
    if explicit is not None:
        return explicit.expanduser().resolve()
    target = (root_res / PACK_DIR).resolve()
    if not target.is_relative_to(root_res):
        raise ValueError(f"Thư mục gói dùng chung nằm ngoài dự án: {target}")
    return target


def _write_atomic(target: Path, content: str) -> None:
    """Ghi tệp tạm cùng thư mục rồi `os.replace` (precedent `export.run._replace_atomic`)."""
    tmp = target.with_name(f".{target.name}.{uuid.uuid4().hex}.tmp")
    try:
        tmp.write_text(content, encoding="utf-8")
        os.replace(tmp, target)
    finally:
        tmp.unlink(missing_ok=True)


def _as_int(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _dt(value: object) -> datetime | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return None
    try:
        return datetime.fromtimestamp(value, UTC)
    except (OverflowError, OSError, ValueError):
        return None


def _read_rules(root_res: Path) -> tuple[str, int]:
    """Nối các tệp `.nexgraph/rules/*.yml|*.yaml` (sort theo tên) thành multi-doc YAML."""
    rules_dir = root_res / ".nexgraph" / "rules"
    if not rules_dir.is_dir():
        return NO_RULES, 0
    paths = sorted({*rules_dir.glob("*.yml"), *rules_dir.glob("*.yaml")})
    if not paths:
        return NO_RULES, 0
    parts = []
    for path in paths:
        text = path.read_text(encoding="utf-8", errors="replace")
        if not text.endswith("\n"):
            text += "\n"
        parts.append(text)
    return "---\n".join(parts), len(paths)


def export_shared_pack(
    store: GraphStore,
    root: Path,
    out_dir: Path | None = None,
    *,
    source: SourcePolicy | None = None,
    redact_secrets: bool = False,
    private_markers: tuple[str, ...] = ("PRIVATE_SECRET_MARKER",),
) -> dict:
    """Ghi gói tri thức dùng chung; trả stats `{memory, labels, rule_files, out_dir}`."""
    root_res = _resolve_root(root)
    target = _pack_dir(root_res, out_dir)
    target.mkdir(parents=True, exist_ok=True)
    conn = store.conn
    allows = source_filter(source, conn) if source is not None else None
    marks = ",".join("?" * len(KINDS))
    rows = conn.execute(
        f"SELECT * FROM ky_uc WHERE loai IN ({marks}) ORDER BY tao_luc ASC, id ASC", KINDS
    ).fetchall()
    items: list[dict] = []
    for row in rows:
        item = _row_to_item(row)
        if allows is not None:
            nids = item.get("node_ids") or []
            if any(not allows(str(nid)) for nid in nids):
                continue
        text = str(item.get("text") or "")
        if redact_secrets:
            if any(m and m in text for m in private_markers):
                continue
            item["text"] = redact_doc_secrets(text)
        items.append(item)
    _write_atomic(
        target / MEMORY_FILE,
        "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in items),
    )
    labels = {
        str(cid): name.strip()
        for cid, name in sorted(synced_community_names(conn).items())
        if isinstance(name, str) and name.strip() and not _PLACEHOLDER.match(name.strip())
    }
    _write_atomic(target / LABELS_FILE, json.dumps(labels, ensure_ascii=False, indent=2) + "\n")
    rules_text, rule_files = _read_rules(root_res)
    _write_atomic(target / RULES_FILE, rules_text)
    return {"memory": len(items), "labels": len(labels), "rule_files": rule_files, "out_dir": str(target)}


def _import_one(conn, root_res: Path, item: dict, index: dict, id_map: dict, pred_of: dict) -> bool:
    """Thêm một MemoryItem qua `remember`; trả True khi thực sự thêm mới."""
    kind, text = item.get("kind"), item.get("text")
    if kind not in KINDS or not isinstance(text, str) or not text.strip():
        return False
    raw_nodes = item.get("node_ids") or []
    if not isinstance(raw_nodes, list) or not all(isinstance(n, str) for n in raw_nodes):
        return False
    status = item.get("trang_thai") or "hieu_luc"
    if status not in STATUSES:
        return False
    nodes = sorted(set(raw_nodes))
    key = (kind, normalize(text), tuple(nodes), status)
    source_id = _as_int(item.get("id"))
    if key in index:
        if source_id is not None:
            id_map[source_id] = index[key]
        return False
    raw_source = item.get("source")
    source = raw_source if isinstance(raw_source, str) and raw_source in SOURCES else "nguoi_dung"
    created_dt = _dt(item.get("created_at"))
    predecessor = pred_of.get(source_id) if source_id is not None else None
    supersedes_id = id_map.get(predecessor) if predecessor is not None else None
    commit = item.get("valid_from_commit")
    try:
        res = remember(
            conn, kind, text, nodes, source,
            now=created_dt, root=root_res,
            valid_from_commit=commit if isinstance(commit, str) else None,
            supersedes_id=supersedes_id,
        )
    except ValueError:
        return False
    new_id = _as_int(res.get("id"))
    if new_id is None:
        return False
    if source_id is not None:
        id_map[source_id] = new_id
    if not res.get("created"):
        return False  # `remember` tự gộp trùng bản đang hiệu lực
    try:
        if status == "can_ra_lai":
            update_memory(conn, new_id, trang_thai="can_ra_lai",
                          now=_dt(item.get("invalid_at")) or created_dt)
        elif status == "het_hieu_luc":
            soft_delete_memory(conn, new_id,
                               now=_dt(item.get("expired_at")) or _dt(item.get("invalid_at")) or created_dt)
    except (ValueError, KeyError):
        return False
    index[key] = new_id
    return True


def _import_memories(conn, root_res: Path, path: Path) -> tuple[int, int]:
    if not path.is_file():
        return 0, 0
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return 0, 1
    parsed: list[dict] = []
    skipped = 0
    for line in lines:
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            skipped += 1
            continue
        if not isinstance(obj, dict):
            skipped += 1
            continue
        parsed.append(obj)
    # Đảo ngược `superseded_by` (gói ghi id của bản thay thế) thành quan hệ supersedes.
    pred_of: dict[int, int] = {}
    for item in parsed:
        source_id, successor = _as_int(item.get("id")), _as_int(item.get("superseded_by"))
        if source_id is not None and successor is not None:
            pred_of[successor] = source_id
    marks = ",".join("?" * len(KINDS))
    index: dict[tuple, int] = {}
    for row in conn.execute(
        f"SELECT id, loai, noi_dung, node_ids_json, trang_thai FROM ky_uc WHERE loai IN ({marks})", KINDS
    ):
        index[(row["loai"], normalize(row["noi_dung"]),
               tuple(sorted(set(json.loads(row["node_ids_json"])))),
               row["trang_thai"] or "hieu_luc")] = row["id"]
    id_map: dict[int, int] = {}
    added = 0
    for item in parsed:
        if _import_one(conn, root_res, item, index, id_map, pred_of):
            added += 1
        else:
            skipped += 1
    return added, skipped


def _import_labels(store: GraphStore, path: Path) -> tuple[int, int]:
    if not path.is_file():
        return 0, 0
    try:
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError):
        return 0, 1
    if not isinstance(data, dict):
        return 0, 1
    conn = store.conn
    communities = {c["id"]: c["files"] for c in store.communities()}
    applied = skipped = 0
    now_ts = int(time.time())
    for key, value in data.items():
        if not _INT_KEY.fullmatch(key) or not isinstance(value, str) or not value.strip():
            skipped += 1
            continue
        cid = int(key)
        files = communities.get(cid)
        if files is None:
            skipped += 1
            continue
        name = value.strip()[:200]
        conn.execute("DELETE FROM nhan_cum WHERE cum_id = ?", (str(cid),))
        conn.execute(
            "INSERT INTO nhan_cum (cum_id, ten, chu_ky_thanh_vien, nguon, tao_luc)"
            " VALUES (?, ?, ?, 'nguoi_dung', ?)",
            (str(cid), name, membership_signature(files), now_ts),
        )
        conn.execute("UPDATE khoi_kien_truc SET ten = ? WHERE ma_khoi = ?", (name, cid))
        applied += 1
    return applied, skipped


def _import_rules(root_res: Path, path: Path) -> tuple[int, int]:
    if not path.is_file():
        return 0, 0
    try:
        docs = [d for d in yaml.safe_load_all(path.read_text(encoding="utf-8", errors="replace")) if d is not None]
    except (OSError, yaml.YAMLError):
        return 0, 1
    if not docs:
        return 0, 0
    rules_dir = (root_res / ".nexgraph" / "rules").resolve()
    if not rules_dir.is_relative_to(root_res):
        raise ValueError(f"Thư mục rules nằm ngoài dự án: {rules_dir}")
    rules_dir.mkdir(parents=True, exist_ok=True)
    written = skipped = 0
    for doc in docs:
        try:
            content = yaml.safe_dump(doc, allow_unicode=True, sort_keys=False)
        except (yaml.YAMLError, TypeError, ValueError):
            skipped += 1
            continue
        _write_atomic(rules_dir / f"rule-{written + 1:03d}.yaml", content)
        written += 1
    return written, skipped


def import_shared_pack(store: GraphStore, root: Path, from_dir: Path | None = None) -> dict:
    """Đọc gói từ `.nexgraph-shared/` đưa trở lại store; thiếu tệp coi như rỗng phần đó."""
    root_res = _resolve_root(root)
    source = _pack_dir(root_res, from_dir)
    conn = store.conn
    memory_added, memory_skipped = _import_memories(conn, root_res, source / MEMORY_FILE)
    labels_applied, labels_skipped = _import_labels(store, source / LABELS_FILE)
    rule_files, rules_skipped = _import_rules(root_res, source / RULES_FILE)
    return {
        "memory_added": memory_added,
        "memory_skipped": memory_skipped,
        "labels_applied": labels_applied,
        "labels_skipped": labels_skipped,
        "rule_files": rule_files,
        "skipped": memory_skipped + labels_skipped + rules_skipped,
    }
