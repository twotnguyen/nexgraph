"""H10: Quản lý holder theo content-hash (`ContentHashHolderSelection`) và xem trước đóng góp/tác động gỡ nguồn tài liệu."""
from __future__ import annotations

import hashlib
import logging
import sqlite3
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from nexgraph_engine.core.schema.enums import EdgeType, NodeKind
from nexgraph_engine.indexing.docs.extract import DocLocation, extract_doc_locations
from nexgraph_engine.indexing.docs.secrets import sanitize_untrusted_doc_text
from nexgraph_engine.indexing.docs.text import doc_text

logger = logging.getLogger(__name__)
SOURCES_PREFIX = "sources/"
_DOC_TEXT_LANGUAGES = frozenset({"markdown", "text", "html", "docx", "xlsx", "pdf"})


class PathPolicy(Protocol):
    """Giao diện tối thiểu để kiểm tra quyền truy cập tệp (tương thích `SourcePolicy` mà không tạo phụ thuộc chéo tầng)."""

    def allows(self, rel_path: str, *, directory: bool = False) -> bool: ...


@dataclass(frozen=True)
class DocHolderRecord:
    """Bản ghi theo dõi chủ sở hữu nội dung theo SHA-256 (`content_hash`), khóa bằng `doc_id` chuẩn (không dùng basename)."""

    doc_id: str
    content_hash: str
    created_at: int = 0
    has_content: bool = True
    is_duplicate: bool = False
    duplicate_kind: str | None = None
    original_doc_id: str | None = None


def is_excluded_hash_marker(rec: DocHolderRecord, *, exclude_doc_id: str | None = None) -> bool:
    """Quy tắc `ContentHashHolderSelection`: lọc bỏ chính mình, marker trùng lặp rỗng (`content_hash`) và con trỏ ngược.

    - Khi `exclude_doc_id` là `None`: không lọc marker (truy vấn kiểm kê thuần).
    - Bản ghi bị hạ cấp bởi sửa xung đột (`is_duplicate=True`, `duplicate_kind=None`, `has_content=True`,
      `original_doc_id != exclude_doc_id`) vẫn giữ được nội dung nên KHÔNG bị loại trừ.
    """
    if exclude_doc_id is None:
        return False
    if rec.doc_id == exclude_doc_id:
        return True
    if rec.is_duplicate and rec.duplicate_kind == "content_hash":
        return True
    if rec.is_duplicate and rec.original_doc_id == exclude_doc_id:
        return True
    return not rec.has_content


def select_content_hash_holder(
    records: Iterable[DocHolderRecord],
    content_hash: str,
    *,
    exclude_doc_id: str | None = None,
) -> DocHolderRecord | None:
    """Chọn tất định holder sớm nhất `(created_at, doc_id)` cho `content_hash`, loại bỏ các marker rỗng."""
    candidates = sorted(
        (r for r in records if r.content_hash == content_hash),
        key=lambda r: (r.created_at, r.doc_id),
    )
    for rec in candidates:
        if not is_excluded_hash_marker(rec, exclude_doc_id=exclude_doc_id):
            return rec
    return None


class ContentHashHolderRegistry:
    """Sổ đăng ký holder theo `content_hash` trong RAM phục vụ nạp, gỡ và phát hiện bản sao trùng."""

    def __init__(self, records: Iterable[DocHolderRecord] = ()) -> None:
        self._records: dict[str, DocHolderRecord] = {}
        self._seq = 0
        for rec in records:
            self._records[rec.doc_id] = rec
            self._seq = max(self._seq, rec.created_at + 1)

    def _next_ts(self, created_at: int | None) -> int:
        if created_at is not None:
            self._seq = max(self._seq, created_at + 1)
            return created_at
        ts = self._seq
        self._seq += 1
        return ts

    def get(self, doc_id: str) -> DocHolderRecord | None:
        return self._records.get(doc_id)

    def all_records(self) -> list[DocHolderRecord]:
        return sorted(self._records.values(), key=lambda r: (r.created_at, r.doc_id))

    def select_holder(self, content_hash: str, *, exclude_doc_id: str | None = None) -> DocHolderRecord | None:
        return select_content_hash_holder(self._records.values(), content_hash, exclude_doc_id=exclude_doc_id)

    def ingest(
        self,
        doc_id: str,
        content_hash: str,
        *,
        created_at: int | None = None,
        mark_duplicate_marker: bool = True,
    ) -> dict[str, Any]:
        """Nạp tài liệu `doc_id` với `content_hash`.

        Nếu tìm thấy holder hợp lệ (đã lọc marker rỗng và tự trỏ ngược):
        - `mark_duplicate_marker=True`: ghi marker `duplicate_kind='content_hash', has_content=False`.
        - `mark_duplicate_marker=False`: giữ bản sao đầy đủ (`has_content=True`) tham chiếu tới holder.
        Nếu không tìm thấy holder (kể cả khi chỉ còn marker rỗng sau khi xóa bản gốc): nhận làm holder chính!
        """
        ts = self._next_ts(created_at)
        holder = self.select_holder(content_hash, exclude_doc_id=doc_id)
        if holder is not None:
            rec = DocHolderRecord(
                doc_id=doc_id,
                content_hash=content_hash,
                created_at=ts,
                has_content=not mark_duplicate_marker,
                is_duplicate=True,
                duplicate_kind="content_hash" if mark_duplicate_marker else None,
                original_doc_id=holder.doc_id,
            )
            self._records[doc_id] = rec
            return {
                "doc_id": doc_id,
                "status": "duplicate_marker" if mark_duplicate_marker else "duplicate_copy",
                "holder_id": holder.doc_id,
                "admitted": True,
                "independent_sources": self.independent_source_count(),
            }
        rec = DocHolderRecord(
            doc_id=doc_id,
            content_hash=content_hash,
            created_at=ts,
            has_content=True,
            is_duplicate=False,
            duplicate_kind=None,
            original_doc_id=None,
        )
        self._records[doc_id] = rec
        return {
            "doc_id": doc_id,
            "status": "primary",
            "holder_id": doc_id,
            "admitted": True,
            "independent_sources": self.independent_source_count(),
        }

    def mark_repair_demoted(self, doc_id: str, primary_doc_id: str) -> DocHolderRecord:
        """Hạ cấp một bản ghi còn nội dung về trỏ `primary_doc_id` (không đặt `duplicate_kind='content_hash'`)."""
        cur = self._records.get(doc_id)
        if cur is None:
            raise KeyError(doc_id)
        updated = DocHolderRecord(
            doc_id=cur.doc_id,
            content_hash=cur.content_hash,
            created_at=cur.created_at,
            has_content=True,
            is_duplicate=True,
            duplicate_kind=None,
            original_doc_id=primary_doc_id,
        )
        self._records[doc_id] = updated
        return updated

    def remove(self, doc_id: str) -> dict[str, Any]:
        """Xóa `doc_id`; nếu còn bản sao giữ nội dung cùng hash thì giữ/thăng cấp bản đó, marker rỗng giữ nguyên FAILED."""
        removed = self._records.pop(doc_id, None)
        if removed is None:
            return {"removed": False, "doc_id": doc_id, "surviving_holder": None}

        surviving_holder = self.select_holder(removed.content_hash, exclude_doc_id=doc_id)
        # Nếu còn bản sao thật (has_content=True) từng trỏ về `doc_id`, thăng cấp bản sớm nhất thành primary.
        for key, rec in list(self._records.items()):
            if rec.content_hash == removed.content_hash and rec.original_doc_id == doc_id and rec.has_content:
                if surviving_holder is not None and rec.doc_id == surviving_holder.doc_id:
                    promoted = DocHolderRecord(
                        doc_id=rec.doc_id,
                        content_hash=rec.content_hash,
                        created_at=rec.created_at,
                        has_content=True,
                        is_duplicate=False,
                        duplicate_kind=None,
                        original_doc_id=None,
                    )
                    self._records[key] = promoted
                    surviving_holder = promoted
                elif surviving_holder is not None:
                    self._records[key] = DocHolderRecord(
                        doc_id=rec.doc_id,
                        content_hash=rec.content_hash,
                        created_at=rec.created_at,
                        has_content=True,
                        is_duplicate=True,
                        duplicate_kind=rec.duplicate_kind,
                        original_doc_id=surviving_holder.doc_id,
                    )
        return {
            "removed": True,
            "doc_id": doc_id,
            "surviving_holder": surviving_holder.doc_id if surviving_holder is not None else None,
            "independent_sources": self.independent_source_count(),
        }

    def independent_source_count(self, doc_ids: Iterable[str] | None = None) -> int:
        """Đếm số nguồn độc lập theo `content_hash` phân biệt (hai bản sao giống hệt nhau chỉ tính 1)."""
        wanted = set(doc_ids) if doc_ids is not None else None
        hashes: set[str] = set()
        for rec in self._records.values():
            if wanted is not None and rec.doc_id not in wanted:
                continue
            if rec.has_content:
                hashes.add(rec.content_hash)
        return len(hashes)


def _normalize_rel_path(rel_path: str) -> str:
    return rel_path.replace("\\", "/").lstrip("/")


def _source_allowed(policy: PathPolicy | None, rel_path: str) -> bool:
    if policy is None:
        return True
    cleaned = _normalize_rel_path(rel_path)
    if cleaned.startswith("nguon://"):
        return True
    return policy.allows(cleaned)


def _resolve_disk_doc_path(rel_path: str, *, root: Path | None, sources_dir: Path | None) -> Path | None:
    cleaned = _normalize_rel_path(rel_path)
    if cleaned.startswith(SOURCES_PREFIX) and sources_dir is not None:
        sub = cleaned.removeprefix(SOURCES_PREFIX)
        cand = Path(sources_dir) / sub
        try:
            resolved_dir = Path(sources_dir).resolve()
            resolved_cand = cand.resolve()
            if not resolved_cand.is_relative_to(resolved_dir):
                return None
            if cand.is_symlink() or not resolved_cand.is_file():
                return None
            return resolved_cand
        except OSError:
            return None
    if root is not None:
        cand = Path(root) / cleaned
        try:
            resolved_root = Path(root).resolve()
            resolved_cand = cand.resolve()
            if not resolved_cand.is_relative_to(resolved_root):
                return None
            if cand.is_symlink() or not resolved_cand.is_file():
                return None
            return resolved_cand
        except OSError:
            return None
    return None


def _doc_files_from_db(
    conn: sqlite3.Connection,
    *,
    policy: PathPolicy | None = None,
) -> list[dict[str, Any]]:
    rows = conn.execute(
        "SELECT t.ma_tep, t.duong_dan_tuong_doi, t.ngon_ngu, t.kich_thuoc, t.mtime, t.ma_bam"
        " FROM tep t"
        " WHERE t.ngon_ngu IN ('markdown', 'text', 'html', 'docx', 'xlsx', 'pdf', 'media', 'google_workspace')"
        "    OR t.duong_dan_tuong_doi LIKE 'sources/%'"
        "    OR EXISTS (SELECT 1 FROM nut n WHERE n.ma_tep = t.ma_tep AND n.loai_nut = 'document')"
        " ORDER BY t.duong_dan_tuong_doi ASC"
    ).fetchall()
    out: list[dict[str, Any]] = []
    for r in rows:
        rel = _normalize_rel_path(str(r[1]))
        if not _source_allowed(policy, rel):
            continue
        out.append({
            "ma_tep": int(r[0]),
            "rel_path": rel,
            "language": str(r[2]),
            "size": int(r[3]),
            "mtime": int(r[4]),
            "content_hash": str(r[5]),
        })
    return out


def _doc_target_links(
    conn: sqlite3.Connection,
    *,
    policy: PathPolicy | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """Lấy mọi nút đích được từng tài liệu tham chiếu qua `DOCUMENTS` hoặc `REFERENCES`."""
    rows = conn.execute(
        "SELECT t_src.duong_dan_tuong_doi AS src_rel,"
        "       n_tgt.id_nut AS tgt_id, n_tgt.nhan AS tgt_label, n_tgt.loai_nut AS tgt_kind,"
        "       t_tgt.duong_dan_tuong_doi AS tgt_rel, c.loai_canh AS edge_type"
        " FROM canh c"
        " JOIN nut n_src ON n_src.ma_nut = c.ma_nut_nguon"
        " JOIN tep t_src ON t_src.ma_tep = n_src.ma_tep"
        " JOIN nut n_tgt ON n_tgt.ma_nut = c.ma_nut_dich"
        " LEFT JOIN tep t_tgt ON t_tgt.ma_tep = n_tgt.ma_tep"
        " WHERE c.loai_canh IN (?, ?)"
        " ORDER BY src_rel, tgt_id",
        (EdgeType.DOCUMENTS.value, EdgeType.REFERENCES.value),
    ).fetchall()
    by_source: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        src_rel = _normalize_rel_path(str(r[0]))
        if not _source_allowed(policy, src_rel):
            continue
        tgt_rel = _normalize_rel_path(str(r[4])) if r[4] is not None else None
        if tgt_rel and not _source_allowed(policy, tgt_rel):
            continue
        by_source.setdefault(src_rel, []).append({
            "node_id": str(r[1]),
            "label": str(r[2]),
            "kind": str(r[3]),
            "file": tgt_rel,
            "edge_type": str(r[5]),
        })
    return by_source


def _read_locations_for_doc(
    conn: sqlite3.Connection,
    doc_rec: dict[str, Any],
    *,
    root: Path | None,
    sources_dir: Path | None,
) -> tuple[list[DocLocation], list[str]]:
    rel = doc_rec["rel_path"]
    lang = doc_rec["language"]
    disk_path = _resolve_disk_doc_path(rel, root=root, sources_dir=sources_dir)
    warnings: list[str] = []
    if disk_path is not None and lang in _DOC_TEXT_LANGUAGES:
        try:
            raw_text = doc_text(disk_path, lang)
            cleaned, text_warns = sanitize_untrusted_doc_text(raw_text)
            warnings.extend(text_warns)
            locs = extract_doc_locations(rel, cleaned, language=lang)
            for loc in locs:
                for w in loc.untrusted_warnings:
                    if w not in warnings:
                        warnings.append(w)
            if locs:
                return locs, warnings
        except Exception as exc:
            logger.warning("Không đọc/phân tích được tài liệu %s trên đĩa (%s: %s)", rel, type(exc).__name__, exc)
            warnings.append(f"disk_read_failed:{rel}:{type(exc).__name__}")

    # Dự phòng từ các nút `document` đã lưu trong graph.db (vẫn giữ khóa đầy đủ `rel_path`, không dùng basename).
    node_rows = conn.execute(
        "SELECT id_nut, nhan, dong_bat_dau, dong_ket_thuc FROM nut"
        " WHERE ma_tep = ? AND loai_nut = ? ORDER BY dong_bat_dau, id_nut",
        (doc_rec["ma_tep"], NodeKind.DOCUMENT.value),
    ).fetchall()
    locs = []
    for r in node_rows:
        clean_label, warns = sanitize_untrusted_doc_text(str(r[1]), redact_secrets_flag=True)
        for w in warns:
            if w not in warnings:
                warnings.append(w)
        line_start = int(r[2]) if r[2] is not None else 1
        line_end = int(r[3]) if r[3] is not None else line_start
        locs.append(
            DocLocation(
                location_id=str(r[0]),
                location_kind="heading",
                location_label=" ".join(clean_label.split())[:200] or rel,
                line_start=line_start,
                line_end=max(line_start, line_end),
                untrusted_warnings=tuple(warns),
            )
        )
    if not locs:
        locs.append(
            DocLocation(
                location_id=f"{rel}::chunk:1",
                location_kind="chunk",
                location_label=rel.rsplit("/", 1)[-1],
                line_start=1,
                line_end=1,
            )
        )
    return locs, warnings


def _build_registry_from_db(doc_files: list[dict[str, Any]]) -> ContentHashHolderRegistry:
    records = [
        DocHolderRecord(
            doc_id=d["rel_path"],
            content_hash=d["content_hash"],
            created_at=d["mtime"],
            has_content=True,
        )
        for d in doc_files
    ]
    return ContentHashHolderRegistry(records)


def _resolve_target_source_id(doc_files: list[dict[str, Any]], source_query: str) -> str:
    cleaned = _normalize_rel_path(source_query.strip())
    if not cleaned:
        raise ValueError("Tên hoặc đường dẫn nguồn không được rỗng")
    by_id = {d["rel_path"]: d for d in doc_files}
    if cleaned in by_id:
        return cleaned
    if not cleaned.startswith(SOURCES_PREFIX) and f"{SOURCES_PREFIX}{cleaned}" in by_id:
        return f"{SOURCES_PREFIX}{cleaned}"
    matches = [d["rel_path"] for d in doc_files if d["rel_path"].rsplit("/", 1)[-1] == cleaned]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise ValueError(f"Tên tệp trùng lặp giữa nhiều nguồn ({', '.join(matches)}); hãy truyền đường dẫn đầy đủ")
    raise KeyError(source_query)


def compute_source_contributions(
    conn: sqlite3.Connection,
    *,
    source_filter: str | None = None,
    root: Path | None = None,
    sources_dir: Path | None = None,
    policy: PathPolicy | None = None,
) -> dict[str, Any]:
    """Xem trước đóng góp (location chuẩn hoá, hash nội dung, chia sẻ hay độc quyền) của các tài liệu ngoài."""
    doc_files = _doc_files_from_db(conn, policy=policy)
    registry = _build_registry_from_db(doc_files)
    links_by_src = _doc_target_links(conn, policy=policy)

    # Nhóm theo content_hash và theo target_node_id để tính phần dùng chung giữa các nguồn.
    by_hash: dict[str, list[str]] = {}
    target_to_sources: dict[str, set[str]] = {}
    for d in doc_files:
        by_hash.setdefault(d["content_hash"], []).append(d["rel_path"])
        for link in links_by_src.get(d["rel_path"], ()):
            target_to_sources.setdefault(link["node_id"], set()).add(d["rel_path"])

    selected_docs = doc_files
    if source_filter is not None and source_filter.strip():
        resolved_id = _resolve_target_source_id(doc_files, source_filter)
        selected_docs = [d for d in doc_files if d["rel_path"] == resolved_id]

    contributions: list[dict[str, Any]] = []
    untrusted_warnings: list[str] = []
    for d in selected_docs:
        rel = d["rel_path"]
        chash = d["content_hash"]
        locs, warns = _read_locations_for_doc(conn, d, root=root, sources_dir=sources_dir)
        for w in warns:
            if w not in untrusted_warnings:
                untrusted_warnings.append(w)

        same_hash_peers = {p for p in by_hash.get(chash, ()) if p != rel}
        linked_targets = links_by_src.get(rel, [])
        shared_by_target: set[str] = set()
        for link in linked_targets:
            shared_by_target.update(p for p in target_to_sources.get(link["node_id"], ()) if p != rel)

        shared_with = sorted(same_hash_peers | shared_by_target)
        # Nếu chỉ chia sẻ với bản sao cùng hash thì phần hash vẫn chỉ là 1 nguồn độc lập, không có nguồn độc lập khác.
        independent_peers = [
            p for p in shared_with
            if next((x["content_hash"] for x in doc_files if x["rel_path"] == p), None) != chash
        ]
        holder = registry.select_holder(chash)
        for loc in locs:
            contributions.append({
                "source_id": rel,
                "source_name": rel.rsplit("/", 1)[-1],
                "content_hash": chash,
                "holder_id": holder.doc_id if holder is not None else rel,
                "location_id": loc.location_id,
                "location_kind": loc.location_kind,
                "location_label": loc.location_label,
                "line_start": loc.line_start,
                "line_end": loc.line_end,
                "shared_with_sources": shared_with,
                "exclusive": len(shared_with) == 0,
                "has_independent_corroboration": len(independent_peers) > 0,
                "target_node_ids": [lk["node_id"] for lk in linked_targets],
            })

    return {
        "contributions": contributions,
        "independent_sources": registry.independent_source_count(),
        "total_sources": len(doc_files),
        "untrusted_warnings": untrusted_warnings,
    }


def preview_source_removal(
    conn: sqlite3.Connection,
    source_name_or_path: str,
    *,
    root: Path | None = None,
    sources_dir: Path | None = None,
    policy: PathPolicy | None = None,
) -> dict[str, Any]:
    """Xem trước tác động khi gỡ nguồn `D1`: tách đích độc quyền (sẽ mất) vs đích còn nguồn khác/bản sao `D1_copy` giữ."""
    doc_files = _doc_files_from_db(conn, policy=policy)
    target_id = _resolve_target_source_id(doc_files, source_name_or_path)
    target_doc = next(d for d in doc_files if d["rel_path"] == target_id)
    target_hash = target_doc["content_hash"]

    registry = _build_registry_from_db(doc_files)
    before_independent = registry.independent_source_count()
    links_by_src = _doc_target_links(conn, policy=policy)

    surviving_docs = [d for d in doc_files if d["rel_path"] != target_id]
    identical_copies = sorted(d["rel_path"] for d in surviving_docs if d["content_hash"] == target_hash)
    removal_res = registry.remove(target_id)
    after_independent = removal_res["independent_sources"]
    holder_after = removal_res["surviving_holder"]

    surviving_by_target: dict[str, list[str]] = {}
    for d in surviving_docs:
        for link in links_by_src.get(d["rel_path"], ()):
            surviving_by_target.setdefault(link["node_id"], []).append(d["rel_path"])

    exclusive_targets: list[dict[str, Any]] = []
    shared_targets: list[dict[str, Any]] = []
    seen_targets: set[str] = set()
    target_links = links_by_src.get(target_id, [])
    for link in target_links:
        nid = link["node_id"]
        if nid in seen_targets:
            continue
        seen_targets.add(nid)
        survivors = sorted(set(surviving_by_target.get(nid, ())))
        if not survivors and identical_copies:
            # Nếu `D1_copy` cùng content_hash tồn tại nhưng chưa trích cạnh riêng (post-parse dedup),
            # quyền tham chiếu hợp lệ vẫn được giữ bởi `D1_copy`.
            survivors = list(identical_copies)
        if survivors:
            shared_targets.append({
                "node_id": nid,
                "label": link["label"],
                "kind": link["kind"],
                "surviving_sources": survivors,
            })
        else:
            exclusive_targets.append({
                "node_id": nid,
                "label": link["label"],
                "kind": link["kind"],
            })

    _, warnings = _read_locations_for_doc(conn, target_doc, root=root, sources_dir=sources_dir)
    return {
        "source_id": target_id,
        "content_hash": target_hash,
        "identical_copies": identical_copies,
        "holder_after_removal": holder_after,
        "exclusive_targets": exclusive_targets,
        "shared_targets": shared_targets,
        "removed_links_count": len(target_links),
        "independent_sources_before": before_independent,
        "independent_sources_after": after_independent,
        "untrusted_warnings": warnings,
    }


def section_contributions(
    conn: sqlite3.Connection,
    node_id: str,
    *,
    root: Path | None = None,
    sources_dir: Path | None = None,
    policy: PathPolicy | None = None,
) -> dict[str, Any]:
    """Đóng góp của mục tài liệu (`get_section(include_contributions=True)`): độc quyền, dùng chung & số nguồn độc lập."""
    row = conn.execute(
        "SELECT t.duong_dan_tuong_doi, t.ma_bam FROM nut n"
        " JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE n.id_nut = ?",
        (node_id,),
    ).fetchone()
    if row is None:
        raise KeyError(node_id)
    rel = _normalize_rel_path(str(row[0]))
    if not _source_allowed(policy, rel):
        raise PermissionError(rel)
    contrib = compute_source_contributions(
        conn,
        source_filter=rel,
        root=root,
        sources_dir=sources_dir,
        policy=policy,
    )
    impact = preview_source_removal(
        conn,
        rel,
        root=root,
        sources_dir=sources_dir,
        policy=policy,
    )
    return {
        "source_id": rel,
        "content_hash": str(row[1]),
        "contributions": contrib["contributions"],
        "independent_sources": contrib["independent_sources"],
        "exclusive_targets": impact["exclusive_targets"],
        "shared_targets": impact["shared_targets"],
        "identical_copies": impact["identical_copies"],
        "untrusted_warnings": contrib["untrusted_warnings"],
    }


def hash_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
