"""Phân trang cursor & snapshot tái lập được cho tìm kiếm ngữ nghĩa / kết hợp / từ khoá (G024 D09).

Nguyên tắc:
- Tuyệt đối không nhồi mã nguồn thô hay đường dẫn tệp nhạy cảm vào chuỗi cursor.
- Khoá cursor chặt vào `query_digest`, `scope`, `mode`, `options_digest`, `revision`,
  `policy_digest` (`SourcePolicy`) và `index_fingerprint` (kho vector).
- Hoà điểm tất định theo `(-round(score, 6), id)` để không lặp/sót mục giữa các trang.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
from collections import OrderedDict
from collections.abc import Iterable
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from nexgraph_engine.analysis.policy import MAX_IGNORE_BYTES, SourcePolicy
from nexgraph_engine.analysis.semantic_search.index import (
    compute_index_fingerprint,
    open_vectors_db,
    vectors_db_path,
)
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.storage.store.graph_store import GraphStore

CURSOR_PREFIX = "ngc1."
MAX_CURSOR_BYTES = 4096
_MAX_SNAPSHOTS = 64
_MAX_IGNORE_SCAN_DIRS = 5000
_SKIP_DIRS = frozenset({
    ".git", ".nexgraph", ".npmrc", ".netrc", ".kube", ".dart_tool",
    "node_modules", "build", "__pycache__", ".venv", "venv", "dist", "target",
})

_SNAPSHOT_LOCK = threading.Lock()
_SNAPSHOT_CACHE: OrderedDict[str, _SnapshotEntry] = OrderedDict()


@dataclass(frozen=True)
class _SnapshotEntry:
    snapshot_id: str
    snapshot_digest: str
    items: tuple[dict[str, Any], ...]
    files: tuple[str, ...]
    skipped_count: int


class CursorError(ApiError):
    """Lỗi cursor phân trang (không hợp lệ hoặc đã lỗi thời)."""


class InvalidCursorError(CursorError):
    def __init__(self, message: str = "Cursor phân trang không hợp lệ hoặc bị hỏng") -> None:
        super().__init__(400, "invalid_cursor", message)


class StaleCursorError(CursorError):
    def __init__(self, code: str, message: str, *, reason: str | None = None) -> None:
        super().__init__(409, code, message)
        self.stale_reason = reason or code


def clear_snapshot_cache() -> None:
    with _SNAPSHOT_LOCK:
        _SNAPSHOT_CACHE.clear()


def _sha256_json(obj: Any) -> str:
    raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def query_digest(query: str) -> str:
    normalized = " ".join((query or "").strip().split())
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def normalize_scope(scope: str | None = None, *, kinds: Iterable[str] | None = None) -> str:
    parts: list[str] = []
    base = (scope or "").strip().replace("\\", "/")
    if base:
        parts.append(base)
    kind_list = sorted({str(k).strip().lower() for k in (kinds or ()) if str(k).strip()})
    if kind_list:
        parts.append("kinds=" + ",".join(kind_list))
    return "|".join(parts) if parts else "all"


def options_digest(
    *,
    kinds: Iterable[str] | None = None,
    order: str = "score_desc_id_asc",
    hide_utilities: bool = False,
    compact_tree: bool = False,
    include_tests: bool = False,
    extra: dict[str, Any] | None = None,
) -> str:
    payload = {
        "kinds": sorted({str(k).strip().lower() for k in (kinds or ()) if str(k).strip()}),
        "order": str(order or "score_desc_id_asc"),
        "hide_utilities": bool(hide_utilities),
        "compact_tree": bool(compact_tree),
        "include_tests": bool(include_tests),
        "extra": extra or {},
    }
    return _sha256_json(payload)


def graph_revision(store: GraphStore) -> str:
    """Dấu vân tay phiên bản hiện tại của `graph.db` (run hoàn tất + tệp + nút)."""
    last = store.conn.execute(
        "SELECT ma_lan, ket_thuc_luc, commit_sha, resolution_inputs_digest"
        " FROM lan_lap_chi_muc WHERE trang_thai = 'hoan_tat' ORDER BY ma_lan DESC LIMIT 1"
    ).fetchone()
    tep_agg = store.conn.execute(
        "SELECT count(*) AS n, coalesce(max(ma_tep), 0) AS m FROM tep"
    ).fetchone()
    nut_agg = store.conn.execute(
        "SELECT count(*) AS n, coalesce(max(ma_nut), 0) AS m FROM nut"
    ).fetchone()
    tep_rows = store.conn.execute(
        "SELECT duong_dan_tuong_doi, ma_bam FROM tep ORDER BY duong_dan_tuong_doi"
    ).fetchall()
    payload = {
        "run": tuple(last) if last else None,
        "tep_agg": (int(tep_agg["n"]), int(tep_agg["m"])) if tep_agg else (0, 0),
        "nut_agg": (int(nut_agg["n"]), int(nut_agg["m"])) if nut_agg else (0, 0),
        "tep_hashes": [[str(r["duong_dan_tuong_doi"]), str(r["ma_bam"])] for r in tep_rows],
    }
    return _sha256_json(payload)[:32]


def _scan_gitignore_digests(root: Path) -> list[list[str]]:
    out: list[list[str]] = []
    if not root.is_dir():
        return out
    visited = 0
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        visited += 1
        if visited > _MAX_IGNORE_SCAN_DIRS:
            break
        dirnames[:] = sorted(
            d for d in dirnames
            if d not in _SKIP_DIRS and not (Path(dirpath) / d).is_symlink()
        )
        if ".gitignore" not in filenames:
            continue
        gi = Path(dirpath) / ".gitignore"
        try:
            if gi.is_symlink() or not gi.is_file():
                continue
            st = gi.lstat()
            if st.st_size > MAX_IGNORE_BYTES:
                continue
            data = gi.read_bytes()
        except OSError:
            continue
        rel = gi.relative_to(root).as_posix()
        out.append([rel, hashlib.sha256(data).hexdigest()])
    out.sort(key=lambda pair: pair[0])
    return out


def policy_digest(source: SourcePolicy | None, *, exclude: Iterable[str] | None = None) -> str:
    """Digest SHA-256 gắn chặt vào `SourcePolicy` (exclude patterns + `.gitignore` + case sensitivity)."""
    if source is None:
        return _sha256_json({
            "policy": "none",
            "exclude": sorted(str(x) for x in (exclude or ()) if str(x)),
        })
    patterns = [
        [str(getattr(p, "pattern", p)), bool(getattr(p, "include", True))]
        for p in getattr(source._exclude, "patterns", ())
    ]
    return _sha256_json({
        "case_insensitive": bool(source._case_insensitive),
        "exclude": patterns,
        "gitignores": _scan_gitignore_digests(source.root),
    })


def index_fingerprint_for(
    data_dir: Path | None,
    project_id: str | None,
    *,
    mode: str = "keyword",
    store: GraphStore | None = None,
) -> str:
    """Lấy `index_fingerprint` đang hiệu lực cho chế độ truy vấn."""
    if mode in ("semantic", "hybrid") and data_dir is not None and project_id:
        vpath = vectors_db_path(Path(data_dir), project_id)
        if vpath.is_file():
            with closing(open_vectors_db(vpath)) as conn:
                fp = compute_index_fingerprint(conn)
                if fp is not None:
                    return fp
    if store is not None:
        return f"keyword:{graph_revision(store)}"
    return "keyword:empty"


def encode_cursor(payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
    token = CURSOR_PREFIX + base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    if len(token.encode("ascii")) > MAX_CURSOR_BYTES:
        raise InvalidCursorError("Cursor vượt kích thước cho phép")
    return token


def decode_cursor(token: str) -> dict[str, Any]:
    if not isinstance(token, str) or not token.startswith(CURSOR_PREFIX):
        raise InvalidCursorError()
    if len(token) > MAX_CURSOR_BYTES:
        raise InvalidCursorError("Cursor vượt kích thước cho phép")
    b64 = token[len(CURSOR_PREFIX):]
    pad = "=" * (-len(b64) % 4)
    try:
        raw = base64.urlsafe_b64decode(b64 + pad)
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise InvalidCursorError() from exc
    if not isinstance(data, dict) or data.get("v") != 1:
        raise InvalidCursorError()
    required = (
        "query_digest", "scope", "mode", "options_digest",
        "revision", "policy_digest", "index_fingerprint",
        "page_size", "offset", "snapshot_digest",
    )
    for key in required:
        if key not in data:
            raise InvalidCursorError(f"Cursor thiếu trường bắt buộc: {key}")
    offset = data.get("offset")
    page_size = data.get("page_size")
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise InvalidCursorError("Cursor có offset không hợp lệ")
    if isinstance(page_size, bool) or not isinstance(page_size, int) or page_size < 1:
        raise InvalidCursorError("Cursor có page_size không hợp lệ")
    return data


def _snapshot_files_blocked(source: SourcePolicy | None, files: Iterable[str] | None) -> bool:
    if source is None or not files:
        return False
    return any(not source.allows(rel) for rel in files if rel)


def normalize_cursor_input(raw: str | dict[str, Any] | None) -> str | None:
    """Chuẩn hoá cursor dạng chuỗi (`ngc1...`) hoặc object `SemanticSearchCursor` thành token chuỗi."""
    if raw is None:
        return None
    if isinstance(raw, str):
        cleaned = raw.strip()
        return cleaned or None
    if isinstance(raw, dict):
        tok = raw.get("token")
        if not isinstance(tok, str) or not tok.strip():
            raise InvalidCursorError("cursor.token không hợp lệ")
        return tok.strip()
    raise InvalidCursorError("Cursor phân trang không hợp lệ")


def _is_ui_counter_revision(rev: str) -> bool:
    return rev.isdigit() and len(rev) <= 6


def _validate_snapshot_str(snap_s: str, decoded: dict[str, Any]) -> None:
    if not snap_s:
        return
    idx_fp = str(decoded.get("index_fingerprint") or "")
    if snap_s.lower() == "none":
        if idx_fp.startswith("keyword:"):
            return
        raise StaleCursorError(
            "stale_cursor_index",
            "Snapshot chỉ mục không khớp với cursor cũ; hãy chạy lại tìm kiếm.",
        )
    if snap_s not in (idx_fp, str(decoded.get("revision") or ""), str(decoded.get("snapshot_id") or "")):
        raise StaleCursorError(
            "stale_cursor_index",
            "Snapshot chỉ mục không khớp với cursor cũ; hãy chạy lại tìm kiếm.",
        )


def _validate_snapshot_dict(snap: dict[str, Any], decoded: dict[str, Any]) -> None:
    idx_fp_decoded = str(decoded.get("index_fingerprint") or "")
    raw_fp = snap.get("index_fingerprint")
    if isinstance(raw_fp, str) and raw_fp.strip():
        fp_s = raw_fp.strip()
        if fp_s.lower() == "none":
            if not idx_fp_decoded.startswith("keyword:"):
                raise StaleCursorError(
                    "stale_cursor_index",
                    "Snapshot chỉ mục không khớp với cursor cũ; hãy chạy lại tìm kiếm.",
                )
        elif fp_s != idx_fp_decoded:
            raise StaleCursorError(
                "stale_cursor_index",
                "Snapshot chỉ mục không khớp với cursor cũ; hãy chạy lại tìm kiếm.",
            )

    raw_snap_id = snap.get("snapshot_id")
    if isinstance(raw_snap_id, str) and raw_snap_id.strip() and raw_snap_id.strip() != str(decoded.get("snapshot_id") or ""):
        raise StaleCursorError(
            "stale_cursor_index",
            "Snapshot chỉ mục không khớp với cursor cũ; hãy chạy lại tìm kiếm.",
        )

    raw_pol = snap.get("policy_digest") if snap.get("policy_digest") is not None else snap.get("policy")
    if isinstance(raw_pol, str) and raw_pol.strip():
        pol_s = raw_pol.strip()
        if pol_s.lower() not in ("none", "default") and pol_s != str(decoded.get("policy_digest") or ""):
            raise StaleCursorError(
                "stale_cursor_policy",
                "Quyền truy cập tệp (SourcePolicy) đã thay đổi giữa các trang; hãy chạy lại tìm kiếm.",
            )

    raw_rev = snap.get("revision")
    if isinstance(raw_rev, str) and raw_rev.strip():
        rev_s = raw_rev.strip()
        if rev_s != str(decoded.get("revision") or "") and not _is_ui_counter_revision(rev_s):
            raise StaleCursorError(
                "stale_cursor_revision",
                "Phiên bản đồ thị (revision) đã thay đổi giữa các trang; hãy chạy lại tìm kiếm.",
            )


def validate_snapshot_arg(snapshot: str | dict[str, Any] | None, decoded: dict[str, Any]) -> None:
    """Đối chiếu `snapshot` (chuỗi hoặc object từ UI) với cursor đã giải mã."""
    if snapshot is None:
        return
    if isinstance(snapshot, str):
        _validate_snapshot_str(snapshot.strip(), decoded)
        return
    if isinstance(snapshot, dict):
        _validate_snapshot_dict(snapshot, decoded)
        return
    raise InvalidCursorError("Snapshot phân trang không hợp lệ")


def validate_cursor(
    decoded: dict[str, Any],
    *,
    expected_query_digest: str,
    expected_scope: str,
    expected_mode: str,
    expected_options_digest: str,
    expected_revision: str,
    expected_policy_digest: str,
    expected_index_fingerprint: str,
    expected_snapshot: str | dict[str, Any] | None = None,
    source: SourcePolicy | None = None,
    snapshot_files: Iterable[str] | None = None,
) -> None:
    """Kiểm mọi ràng buộc của cursor; nếu lệch một yếu tố thì từ chối rõ ràng và buộc chạy lại."""
    if decoded.get("query_digest") != expected_query_digest:
        raise StaleCursorError("cursor_query_mismatch", "Truy vấn đã thay đổi so với cursor; hãy chạy lại tìm kiếm.")
    if (
        decoded.get("scope") != expected_scope
        or decoded.get("mode") != expected_mode
        or decoded.get("options_digest") != expected_options_digest
    ):
        raise StaleCursorError(
            "cursor_scope_mismatch",
            "Phạm vi, chế độ hoặc tuỳ chọn hiển thị đã thay đổi so với cursor; hãy chạy lại tìm kiếm.",
        )
    if decoded.get("policy_digest") != expected_policy_digest or _snapshot_files_blocked(source, snapshot_files):
        raise StaleCursorError(
            "stale_cursor_policy",
            "Quyền truy cập tệp (SourcePolicy) đã thay đổi giữa các trang; hãy chạy lại tìm kiếm.",
        )
    if decoded.get("index_fingerprint") != expected_index_fingerprint:
        raise StaleCursorError(
            "stale_cursor_index",
            "Chỉ mục đã thay đổi giữa các trang; không thể dùng cursor cũ, hãy chạy lại tìm kiếm.",
        )
    validate_snapshot_arg(expected_snapshot, decoded)
    if decoded.get("revision") != expected_revision:
        raise StaleCursorError(
            "stale_cursor_revision",
            "Phiên bản đồ thị (revision) đã thay đổi giữa các trang; hãy chạy lại tìm kiếm.",
        )


def _store_snapshot(entry: _SnapshotEntry) -> None:
    with _SNAPSHOT_LOCK:
        _SNAPSHOT_CACHE[entry.snapshot_id] = entry
        _SNAPSHOT_CACHE.move_to_end(entry.snapshot_id)
        while len(_SNAPSHOT_CACHE) > _MAX_SNAPSHOTS:
            _SNAPSHOT_CACHE.popitem(last=False)


def _get_snapshot(snapshot_id: str | None) -> _SnapshotEntry | None:
    if not snapshot_id:
        return None
    with _SNAPSHOT_LOCK:
        entry = _SNAPSHOT_CACHE.get(snapshot_id)
        if entry is not None:
            _SNAPSHOT_CACHE.move_to_end(snapshot_id)
        return entry


def _item_id(item: dict[str, Any]) -> str:
    if isinstance(item.get("id"), str) and item["id"]:
        return str(item["id"])
    node = item.get("node")
    if isinstance(node, dict) and isinstance(node.get("id"), str):
        return str(node["id"])
    return ""


def _item_file(item: dict[str, Any]) -> str | None:
    if isinstance(item.get("file"), str) and item["file"]:
        return str(item["file"])
    node = item.get("node")
    if isinstance(node, dict) and isinstance(node.get("file"), str) and node["file"]:
        return str(node["file"])
    return None


def _sort_deterministic(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(
        items,
        key=lambda it: (-round(float(it.get("score", 0.0)), 6), _item_id(it)),
    )


def paginate_with_cursor(
    ranked_items: list[dict[str, Any]],
    *,
    query: str,
    mode: str,
    scope: str,
    revision: str,
    policy_digest_val: str,
    index_fingerprint_val: str,
    options_digest_val: str,
    page_size: int | None = None,
    cursor_token: str | dict[str, Any] | None = None,
    snapshot: str | dict[str, Any] | None = None,
    source: SourcePolicy | None = None,
    skipped_count: int = 0,
) -> dict[str, Any]:
    """Phân trang ổn định trên tập kết quả đã xếp hạng với cursor ràng buộc snapshot/policy/index."""
    ordered = _sort_deterministic(ranked_items)
    ordered_digest = _sha256_json([[_item_id(it), round(float(it.get("score", 0.0)), 6)] for it in ordered])
    q_dig = query_digest(query)
    normalized_cursor = normalize_cursor_input(cursor_token)

    if normalized_cursor is not None:
        decoded = decode_cursor(normalized_cursor)
        snap_entry = _get_snapshot(decoded.get("snapshot_id"))
        validate_cursor(
            decoded,
            expected_query_digest=q_dig,
            expected_scope=scope,
            expected_mode=mode,
            expected_options_digest=options_digest_val,
            expected_revision=revision,
            expected_policy_digest=policy_digest_val,
            expected_index_fingerprint=index_fingerprint_val,
            expected_snapshot=snapshot,
            source=source,
            snapshot_files=snap_entry.files if snap_entry is not None else None,
        )
        if snap_entry is None:
            if decoded.get("snapshot_digest") != ordered_digest:
                raise StaleCursorError(
                    "stale_cursor_index",
                    "Tập kết quả chỉ mục đã thay đổi giữa các trang; hãy chạy lại tìm kiếm.",
                )
            frozen_items = ordered
            eff_skipped = skipped_count
        else:
            frozen_items = list(snap_entry.items)
            eff_skipped = snap_entry.skipped_count
        offset = int(decoded["offset"])
        eff_page_size = int(page_size) if page_size is not None else int(decoded["page_size"])
        eff_page_size = max(1, min(eff_page_size, 200))
        if offset > len(frozen_items):
            raise InvalidCursorError("Offset của cursor vượt quá độ dài snapshot")
        expected_tie = decoded.get("tie_breaker_id")
        if offset > 0 and expected_tie is not None and _item_id(frozen_items[offset - 1]) != expected_tie:
            raise StaleCursorError(
                "stale_cursor_index",
                "Thứ tự snapshot đã thay đổi; hãy chạy lại tìm kiếm.",
            )
        snap_id = str(decoded.get("snapshot_id") or "")
        snap_digest = str(decoded["snapshot_digest"])
    else:
        eff_page_size = max(1, min(int(page_size or 20), 200))
        offset = 0
        frozen_items = ordered
        eff_skipped = skipped_count
        snap_digest = ordered_digest
        snap_files = tuple(sorted({f for it in frozen_items if (f := _item_file(it)) is not None}))
        if _snapshot_files_blocked(source, snap_files):
            frozen_items = [it for it in frozen_items if (f := _item_file(it)) is None or source is None or source.allows(f)]
            snap_files = tuple(sorted({f for it in frozen_items if (f := _item_file(it)) is not None}))
            snap_digest = _sha256_json([[_item_id(it), round(float(it.get("score", 0.0)), 6)] for it in frozen_items])
        snap_id = _sha256_json({
            "q": q_dig, "s": scope, "m": mode, "o": options_digest_val,
            "r": revision, "p": policy_digest_val, "i": index_fingerprint_val, "d": snap_digest,
        })[:16]
        _store_snapshot(_SnapshotEntry(
            snapshot_id=snap_id,
            snapshot_digest=snap_digest,
            items=tuple(frozen_items),
            files=snap_files,
            skipped_count=eff_skipped,
        ))

    page_items = frozen_items[offset:offset + eff_page_size]
    next_offset = offset + len(page_items)
    has_more = next_offset < len(frozen_items)
    next_token: str | None = None
    cursor_obj: dict[str, Any] | None = None
    if has_more and page_items:
        tie_id = _item_id(page_items[-1])
        next_token = encode_cursor({
            "v": 1,
            "query_digest": q_dig,
            "scope": scope,
            "mode": mode,
            "options_digest": options_digest_val,
            "revision": revision,
            "policy_digest": policy_digest_val,
            "index_fingerprint": index_fingerprint_val,
            "page_size": eff_page_size,
            "offset": next_offset,
            "tie_breaker_id": tie_id,
            "snapshot_id": snap_id,
            "snapshot_digest": snap_digest,
        })
        cursor_obj = {
            "token": next_token,
            "revision": revision,
            "policy_digest": policy_digest_val,
            "index_fingerprint": index_fingerprint_val,
            "scope": scope,
            "mode": mode,
            "page_size": eff_page_size,
            "offset": next_offset,
            "tie_breaker_id": tie_id,
        }

    return {
        "items": page_items,
        "cursor": cursor_obj,
        "next_cursor": next_token,
        "has_more": has_more,
        "skipped_count": eff_skipped,
        "stale_index_required": False,
        "stale_reason": None,
        "snapshot": index_fingerprint_val,
        "revision": revision,
        "policy_digest": policy_digest_val,
        "index_fingerprint": index_fingerprint_val,
        "total_in_snapshot": len(frozen_items),
    }
