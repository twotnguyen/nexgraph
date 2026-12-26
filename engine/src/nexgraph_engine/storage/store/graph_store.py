"""Ghi và đọc đồ thị của một project trong SQLite. Nơi duy nhất dịch giữa mã tiếng Anh và cột tiếng Việt."""
from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from collections.abc import Iterable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Literal

from nexgraph_engine.core.ids import is_valid_sha256, is_valid_uuid
from nexgraph_engine.core.paths import is_reparse_or_symlink
from nexgraph_engine.core.text.keywords import search_keywords
from nexgraph_engine.core.schema.db import GRAPH_SCHEMA_VERSION
from nexgraph_engine.core.schema.enums import Confidence, EdgeType, NodeKind, Origin
from nexgraph_engine.storage.store.models import (
    ArchSnapshot,
    Edge,
    FileRec,
    Hyperedge,
    Neighborhood,
    Node,
    RunState,
    StoredEdge,
    UnresolvedRef,
)

_CHUNK = 400
_END_STATES = ("hoan_tat", "loi", "huy")
ARCH_SNAPSHOT_LIMIT = 20


def _chunks(items: list, size: int = _CHUNK) -> Iterator[list]:
    for i in range(0, len(items), size):
        yield items[i:i + size]


class GraphStore:
    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn
        self._file_pk: dict[str, int] = {}
        self._node_pk: dict[str, int] = {}
        self._atomic_depth = 0  # >0: đang trong `atomic()`, các commit bên trong chỉ là mốc
        self._include_globs: list[str] | None = None

    def _scope_globs_path(self) -> Path | None:
        """Đường dẫn tệp phụ `include-globs.json` cạnh `graph.db` (None cho `:memory:`)."""
        try:
            for row in self.conn.execute("PRAGMA database_list"):
                if str(row[1]) == "main":
                    raw = str(row[2] or "").strip()
                    if raw:
                        p = Path(raw)
                        return p.with_name("include-globs.json")
        except sqlite3.Error:
            return None
        return None

    def set_include_globs(self, include_globs: list[str] | None) -> None:
        """Lưu bền vững `include_globs` (tệp phụ nguyên tử cạnh `graph.db` + bộ nhớ) để refresh dùng lại."""
        cleaned = [g.strip() for g in (include_globs or []) if isinstance(g, str) and g.strip()]
        self._include_globs = cleaned
        path = self._scope_globs_path()
        if path is None or is_reparse_or_symlink(path) or is_reparse_or_symlink(path.parent):
            return
        try:
            if not cleaned:
                path.unlink(missing_ok=True)
                return
            tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
            try:
                tmp.write_text(json.dumps(cleaned, ensure_ascii=False), encoding="utf-8")
                os.replace(tmp, path)
            finally:
                with suppress(OSError):
                    tmp.unlink(missing_ok=True)
        except OSError:
            pass

    def last_include_globs(self) -> list[str]:
        """Đọc lại `include_globs` của lần lập chỉ mục đầy đủ gần nhất (rỗng nếu không giới hạn)."""
        if self._include_globs is not None:
            return list(self._include_globs)
        path = self._scope_globs_path()
        if path is None or not path.is_file() or is_reparse_or_symlink(path):
            return []
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        if not isinstance(data, list):
            return []
        cleaned = [g.strip() for g in data if isinstance(g, str) and g.strip()]
        self._include_globs = cleaned
        return list(cleaned)

    # --- dự án và lần lập chỉ mục ---------------------------------------------------
    def init_project(self, name: str, has_git: bool, project_id: str | None = None) -> str:
        row = self.conn.execute("SELECT ma_du_an FROM du_an").fetchone()
        if row:
            existing = row["ma_du_an"]
            if not is_valid_uuid(existing):
                raise ValueError(f"Mã dự án trong CSDL không phải UUID hợp lệ: {existing!r}")
            return existing
        if project_id is not None and not is_valid_uuid(project_id):
            raise ValueError(f"Mã dự án không phải UUID hợp lệ: {project_id!r}")
        pid = project_id or str(uuid.uuid4())
        self.conn.execute(
            "INSERT INTO du_an (ma_du_an, ten, co_git, phien_ban_schema, tao_luc) VALUES (?, ?, ?, ?, ?)",
            (pid, name[:255] or "project", int(has_git), GRAPH_SCHEMA_VERSION, int(time.time())),
        )
        self._commit()
        return pid

    def project_id(self) -> str | None:
        row = self.conn.execute("SELECT ma_du_an FROM du_an").fetchone()
        if not row:
            return None
        pid = row["ma_du_an"]
        if not is_valid_uuid(pid):
            raise ValueError(f"Mã dự án trong CSDL không phải UUID hợp lệ: {pid!r}")
        return pid

    def begin_run(self, files_total: int = 0, commit_sha: str | None = None, *,
                  kind: Literal["day_du", "tang_dan"] = "day_du", subdir: str | None = None,
                  exclude: list[str] | None = None, include_docs: bool = False, include_media: bool = False,
                  include_config: bool = False, include_images: bool = False,
                  resolution_inputs_digest: str | None = None) -> int:
        if resolution_inputs_digest is not None and not is_valid_sha256(resolution_inputs_digest):
            raise ValueError(f"resolution_inputs_digest không hợp lệ: {resolution_inputs_digest!r}")
        pid = self.project_id()
        cur = self.conn.execute(
            "INSERT INTO lan_lap_chi_muc (ma_du_an, loai, trang_thai, bat_dau_luc, so_tep_tong, commit_sha, thu_muc_con,"
            " mau_bo_qua, gom_tai_lieu, gom_media, gom_cau_hinh, gom_anh, resolution_inputs_digest)"
            " VALUES (?, ?, 'cho', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (pid, kind, int(time.time()), files_total, commit_sha, subdir, json.dumps(exclude) if exclude else None,
             int(include_docs), int(include_media), int(include_config), int(include_images), resolution_inputs_digest),
        )
        self._commit()
        return self._rowid(cur)

    def last_scope(self) -> str | None:
        """Thư mục con của lần lập chỉ mục đầy đủ gần nhất (đã xong hoặc đang chạy); None = cả project."""
        row = self.conn.execute(
            "SELECT thu_muc_con FROM lan_lap_chi_muc WHERE loai = 'day_du'"
            " AND trang_thai IN ('cho', 'cau_truc', 'phan_giai', 'hoan_tat') ORDER BY ma_lan DESC LIMIT 1").fetchone()
        return row["thu_muc_con"] if row else None

    def last_exclude(self) -> list[str]:
        """Mẫu bỏ qua của lần lập chỉ mục đầy đủ gần nhất; refresh tăng dần dùng lại để không thêm tệp đã loại."""
        row = self.conn.execute(
            "SELECT mau_bo_qua FROM lan_lap_chi_muc WHERE loai = 'day_du'"
            " AND trang_thai IN ('cho', 'cau_truc', 'phan_giai', 'hoan_tat') ORDER BY ma_lan DESC LIMIT 1").fetchone()
        return json.loads(row["mau_bo_qua"]) if row and row["mau_bo_qua"] else []

    def last_doc_flags(self) -> tuple[bool, bool]:
        """(gồm tài liệu, gồm media) của lần lập chỉ mục đầy đủ gần nhất; refresh dùng lại như mẫu bỏ qua."""
        row = self.conn.execute(
            "SELECT gom_tai_lieu, gom_media FROM lan_lap_chi_muc WHERE loai = 'day_du'"
            " AND trang_thai IN ('cho', 'cau_truc', 'phan_giai', 'hoan_tat') ORDER BY ma_lan DESC LIMIT 1").fetchone()
        return (bool(row["gom_tai_lieu"]), bool(row["gom_media"])) if row else (False, False)

    def last_config_flag(self) -> bool:
        """Lần lập chỉ mục đầy đủ gần nhất có gồm tệp cấu hình không (W2); refresh dùng lại."""
        row = self.conn.execute(
            "SELECT gom_cau_hinh FROM lan_lap_chi_muc WHERE loai = 'day_du'"
            " AND trang_thai IN ('cho', 'cau_truc', 'phan_giai', 'hoan_tat') ORDER BY ma_lan DESC LIMIT 1").fetchone()
        return bool(row["gom_cau_hinh"]) if row else False

    def last_image_flag(self) -> bool:
        """Lần lập chỉ mục đầy đủ gần nhất có gồm ảnh cục bộ không (E10); refresh dùng lại."""
        row = self.conn.execute(
            "SELECT gom_anh FROM lan_lap_chi_muc WHERE loai = 'day_du'"
            " AND trang_thai IN ('cho', 'cau_truc', 'phan_giai', 'hoan_tat') ORDER BY ma_lan DESC LIMIT 1").fetchone()
        return bool(row["gom_anh"]) if row else False

    # --- kiểu biến và mốc tệp (lược đồ v2) -------------------------------------------------
    def add_bindings(self, bindings: dict[str, dict[str, str]]) -> None:
        for node_id, names in bindings.items():
            pk = self.pk_of(node_id)
            for name, typ in names.items():
                if not name or not typ:
                    continue
                self.conn.execute(
                    "INSERT INTO kieu_bien (ma_nut, ten, kieu) VALUES (?, ?, ?)"
                    " ON CONFLICT (ma_nut, ten) DO UPDATE SET kieu = excluded.kieu",
                    (pk, name[:255], typ[:255]))

    def bindings(self) -> dict[str, dict[str, str]]:
        out: dict[str, dict[str, str]] = {}
        for r in self.conn.execute("SELECT n.id_nut, k.ten, k.kieu FROM kieu_bien k JOIN nut n ON n.ma_nut = k.ma_nut"):
            out.setdefault(r["id_nut"], {})[r["ten"]] = r["kieu"]
        return out

    def delete_bindings_of_file(self, rel_path: str) -> None:
        self.conn.execute(
            "DELETE FROM kieu_bien WHERE ma_nut IN (SELECT n.ma_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ?)", (rel_path,))

    def snapshot_baseline(self) -> None:
        self.conn.execute("DELETE FROM moc_tep")
        self.conn.execute("INSERT INTO moc_tep (duong_dan_tuong_doi, ma_bam) SELECT duong_dan_tuong_doi, ma_bam FROM tep")

    def baseline(self) -> dict[str, str]:
        return {
            r[0]: (r[1] if is_valid_sha256(r[1]) else "")
            for r in self.conn.execute("SELECT duong_dan_tuong_doi, ma_bam FROM moc_tep")
        }

    def set_run_state(self, run_id: int, state: RunState, *, files_done: int | None = None,
                      files_total: int | None = None, error: str | None = None,
                      resolution_inputs_digest: str | None = None) -> None:
        sets = ["trang_thai = ?"]
        args: list[object] = [state]
        if files_total is not None:
            sets.append("so_tep_tong = ?")
            args.append(files_total)
        if files_done is not None:
            sets.append("so_tep_xu_ly = ?")
            args.append(files_done)
        if resolution_inputs_digest is not None:
            if not is_valid_sha256(resolution_inputs_digest):
                raise ValueError(f"resolution_inputs_digest không hợp lệ: {resolution_inputs_digest!r}")
            sets.append("resolution_inputs_digest = ?")
            args.append(resolution_inputs_digest)
        if state in _END_STATES:
            sets.append("ket_thuc_luc = max(bat_dau_luc, ?)")
            args.append(int(time.time()))
        if state == "loi":
            sets.append("thong_bao_loi = ?")
            args.append(error or "lỗi không rõ")
        self.conn.execute(f"UPDATE lan_lap_chi_muc SET {', '.join(sets)} WHERE ma_lan = ?", (*args, run_id))
        self._commit()

    def abort_stale_runs(self) -> int:
        """Đánh dấu lỗi các lần còn ở trạng thái đang chạy (engine từng thoát giữa chừng), để không chặn RB19."""
        cur = self.conn.execute(
            "UPDATE lan_lap_chi_muc SET trang_thai = 'loi', ket_thuc_luc = max(bat_dau_luc, ?),"
            " thong_bao_loi = 'Bị gián đoạn: engine thoát trước khi lập chỉ mục xong'"
            " WHERE trang_thai IN ('cho', 'cau_truc', 'phan_giai')", (int(time.time()),))
        self._commit()
        return cur.rowcount

    def last_completed_run(self) -> tuple[int, str | None] | None:
        row = self.conn.execute(
            "SELECT ket_thuc_luc, commit_sha FROM lan_lap_chi_muc WHERE trang_thai = 'hoan_tat'"
            " ORDER BY ma_lan DESC LIMIT 1").fetchone()
        return (row["ket_thuc_luc"], row["commit_sha"]) if row else None

    def last_resolution_inputs_digest(self) -> str | None:
        """Dấu vân tay SHA-256 cấu hình phân giải của lần hoàn tất gần nhất (None nếu chưa ghi)."""
        row = self.conn.execute(
            "SELECT resolution_inputs_digest FROM lan_lap_chi_muc WHERE trang_thai = 'hoan_tat'"
            " ORDER BY ma_lan DESC LIMIT 1"
        ).fetchone()
        if not row:
            return None
        val = row["resolution_inputs_digest"]
        return val if isinstance(val, str) and is_valid_sha256(val) else None

    def has_published_graph(self) -> bool:
        """Lần full gần nhất trong graph.db phải hoàn tất mới dùng được đồ thị."""
        # Một bản cũ từng index lại tại chỗ có thể còn lịch sử thành công
        # dù lần full cuối đã xoá đồ thị rồi bị huỷ hoặc gián đoạn.
        last_full = self.conn.execute(
            "SELECT trang_thai FROM lan_lap_chi_muc WHERE loai = 'day_du' ORDER BY ma_lan DESC LIMIT 1"
        ).fetchone()
        return last_full is not None and last_full[0] == "hoan_tat"

    def set_last_run_commit(self, sha: str | None, *, resolution_inputs_digest: str | None = None) -> None:
        """Ghi lại commit (và tuỳ chọn digest cấu hình phân giải) của lần hoàn tất gần nhất."""
        if sha:
            self.conn.execute(
                "UPDATE lan_lap_chi_muc SET commit_sha = ? WHERE ma_lan = (SELECT max(ma_lan) FROM lan_lap_chi_muc"
                " WHERE trang_thai = 'hoan_tat')", (sha,))
        if resolution_inputs_digest is not None:
            self.set_last_run_resolution_digest(resolution_inputs_digest)

    def set_last_run_resolution_digest(self, digest: str | None) -> None:
        """Cập nhật `resolution_inputs_digest` của lần hoàn tất gần nhất."""
        if digest is not None and not is_valid_sha256(digest):
            raise ValueError(f"resolution_inputs_digest không hợp lệ: {digest!r}")
        self.conn.execute(
            "UPDATE lan_lap_chi_muc SET resolution_inputs_digest = ? WHERE ma_lan = (SELECT max(ma_lan)"
            " FROM lan_lap_chi_muc WHERE trang_thai = 'hoan_tat')",
            (digest,),
        )

    def commit(self) -> None:
        """Commit ngay; trong `atomic()` chỉ ghi nhận mốc (giao dịch đóng ở cuối khối)."""
        self._commit()

    def _commit(self) -> None:
        """Commit thật khi ngoài `atomic()`; trong giao dịch thì để cuối khối commit một lần."""
        if not self._atomic_depth:
            self.conn.commit()

    @contextmanager
    def atomic(self) -> Iterator[None]:
        """Một giao dịch SQLite cho cả khối: lỗi hoặc tiến trình bị kill thì đồ thị cũ còn nguyên.

        Dùng cho refresh tăng dần trên CSDL thật (REV-10) thay vì chép CSDL sang bản staging:
        `commit()` bên trong chỉ là mốc, chỉ COMMIT một lần ở cuối; lỗi bất kỳ thì ROLLBACK.
        `kill -9` để SQLite tự phục hồi journal/WAL khi mở lại.
        """
        if self._atomic_depth:
            raise RuntimeError("GraphStore.atomic() không lồng nhau; dùng savepoint() cho từng bước")
        conn = self.conn
        if conn.in_transaction:  # giao dịch ngầm còn dở: đóng trước để tự quản lý BEGIN
            conn.commit()
        previous = conn.isolation_level
        conn.isolation_level = None
        self._atomic_depth = 1
        committed = False
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                self._file_pk.clear()
                self._node_pk.clear()
                raise
            if conn.in_transaction:
                conn.execute("COMMIT")
            committed = True
        finally:
            self._atomic_depth = 0
            # COMMIT ném lỗi (đĩa đầy, SQLITE_BUSY…) thì giao dịch có thể vẫn mở: rollback ngay
            # trước khi handler lỗi ghi trạng thái, tránh `set_run_state('loi')` commit lại dữ liệu dở (N3).
            if not committed:
                if conn.in_transaction:
                    with suppress(sqlite3.Error):
                        conn.execute("ROLLBACK")  # SQLite đã tự rollback hoặc CSDL hỏng: lỗi COMMIT gốc mới là thứ cần báo
                self._file_pk.clear()
                self._node_pk.clear()
            conn.isolation_level = previous

    def savepoint(self, name: str) -> None:
        """Mốc lùi riêng một bước trong giao dịch hiện tại (ví dụ phần phụ lỗi thì bỏ, không mất cả refresh)."""
        if not name.isidentifier():
            raise ValueError(name)
        self.conn.execute(f"SAVEPOINT {name}")

    def rollback_to(self, name: str) -> None:
        """Bỏ các ghi từ `savepoint(name)` tới giờ, giữ nguyên phần trước đó của giao dịch."""
        if not name.isidentifier():
            raise ValueError(name)
        self.conn.execute(f"ROLLBACK TO {name}")
        self.conn.execute(f"RELEASE {name}")
        self._file_pk.clear()
        self._node_pk.clear()

    def release(self, name: str) -> None:
        """Giữ các ghi từ `savepoint(name)` (gộp vào giao dịch ngoài)."""
        if not name.isidentifier():
            raise ValueError(name)
        self.conn.execute(f"RELEASE {name}")

    def clear_graph(self) -> None:
        for table in ("sieu_canh", "db_enum", "db_bang", "canh", "nut", "tep", "khoi_kien_truc", "luong"):
            self.conn.execute(f"DELETE FROM {table}")
        self._commit()
        self._file_pk.clear()
        self._node_pk.clear()

    # --- ghi --------------------------------------------------------------------------
    def add_file(self, run_id: int, rec: FileRec) -> int:
        if not is_valid_sha256(rec.sha256):
            raise ValueError(f"Mã băm sha256 không hợp lệ cho tệp {rec.rel_path!r}")
        cur = self.conn.execute(
            "INSERT INTO tep (duong_dan_tuong_doi, ngon_ngu, kich_thuoc, mtime, ma_bam, la_kiem_thu, ma_lan)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (rec.rel_path, rec.language, rec.size, rec.mtime, rec.sha256, int(rec.is_test), run_id),
        )
        rowid = self._rowid(cur)
        self._file_pk[rec.rel_path] = rowid
        return rowid

    def add_file_error(self, rel_path: str, kind: str, detail: str | None) -> None:
        self.conn.execute(
            "INSERT INTO loi_phan_tich (ma_tep, loai, chi_tiet) VALUES (?, ?, ?)"
            " ON CONFLICT (ma_tep, loai) DO UPDATE SET chi_tiet = excluded.chi_tiet",
            (self._file(rel_path), kind, detail),
        )

    def update_node_span(self, node_id: str, *, kind: NodeKind, line_end: int,
                         signature: str | None, origin: Origin = Origin.AST) -> str:
        """Cập nhật loại nút/khoảng dòng/chữ ký sau khi đọc lại tệp nguồn (NG-IMP-2).

        `id_nut` là `<id vendor>#<kind>`: loại nút đổi thì id đổi theo, còn cạnh trỏ `ma_nut`
        nên không mất liên kết. Trả về `id_nut` mới.
        """
        row = self.conn.execute(
            "SELECT ma_nut, id_nut, nhan, ten_day_du, tai_lieu FROM nut WHERE id_nut = ?", (node_id,)).fetchone()
        if row is None:
            raise KeyError(node_id)
        pk, old_id = row["ma_nut"], row["id_nut"]
        gid = old_id.rpartition("#")[0]
        new_id = f"{gid}#{kind.value}" if gid else old_id
        signature = (signature or None) and signature[:2000]
        if new_id != old_id:
            collision = self.conn.execute(
                "SELECT 1 FROM nut WHERE id_nut = ? AND ma_nut <> ?", (new_id, pk)
            ).fetchone()
            if collision is not None:
                # Tránh va chạm UNIQUE `id_nut` khi nâng loại nút: giữ `id_nut` cũ, vẫn cập nhật span/chữ ký.
                new_id = old_id
        self.conn.execute(
            "UPDATE nut SET id_nut = ?, loai_nut = ?, dong_ket_thuc = ?, chu_ky = ?, nguon_goc = ? WHERE ma_nut = ?",
            (new_id, kind.value, line_end, signature, origin.value, pk))
        self.conn.execute("DELETE FROM nut_fts WHERE rowid = ?", (pk,))
        if kind != NodeKind.REPOSITORY:
            self.conn.execute(
                "INSERT INTO nut_fts (rowid, nhan, ten_day_du, chu_ky, tai_lieu, tu_khoa) VALUES (?, ?, ?, ?, ?, ?)",
                (pk, row["nhan"], row["ten_day_du"], signature, row["tai_lieu"],
                 search_keywords(row["nhan"], row["ten_day_du"])))
        self._node_pk.pop(old_id, None)
        self._node_pk[new_id] = pk
        return new_id

    def mark_node_estimated(self, node_id: str) -> None:
        """Ghi cờ `resolver` cho nút còn trường ước lượng (không đọc lại được nguồn, NG-IMP-2)."""
        self.conn.execute("UPDATE nut SET nguon_goc = 'resolver' WHERE id_nut = ? AND nguon_goc <> 'llm'",
                          (node_id,))

    def update_file_stat(self, rel_path: str, *, size: int, mtime: int, sha256: str) -> None:
        """Làm mới kích thước/mtime/sha256 của tệp đã có, đọc từ đĩa (NG-IMP-2)."""
        if not is_valid_sha256(sha256):
            raise ValueError(f"Mã băm sha256 không hợp lệ cho tệp {rel_path!r}")
        self.conn.execute("UPDATE tep SET kich_thuoc = ?, mtime = ?, ma_bam = ? WHERE duong_dan_tuong_doi = ?",
                          (size, mtime, sha256, rel_path))

    def add_nodes(self, nodes: Iterable[Node]) -> None:
        for n in nodes:
            cur = self.conn.execute(
                "INSERT INTO nut (id_nut, loai_nut, nhan, ten_day_du, dong_bat_dau, dong_ket_thuc, la_kiem_thu,"
                " nguon_goc, chu_ky, tai_lieu, ma_tep, id_graphify) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                self._node_values(n))
            rowid = self._rowid(cur)
            self._node_pk[n.id] = rowid
            self._index_fts(rowid, n)

    def _node_values(self, n: Node) -> tuple:
        gid = (n.id_graphify or "").strip()[:512] or None
        return (n.id, n.kind.value, n.label[:255] or "?", n.qualified_name[:1024] or "?", n.line_start,
                n.line_end, int(n.is_test), n.origin.value, (n.signature or None) and n.signature[:2000],
                n.doc, self._file(n.file) if n.file else None, gid)

    def _index_fts(self, pk: int, n: Node) -> None:
        if n.kind != NodeKind.REPOSITORY:  # nút gốc không phải thứ để tìm
            self.conn.execute(
                "INSERT INTO nut_fts (rowid, nhan, ten_day_du, chu_ky, tai_lieu, tu_khoa) VALUES (?, ?, ?, ?, ?, ?)",
                (pk, n.label[:255], n.qualified_name[:1024], n.signature and n.signature[:2000], n.doc,
                 search_keywords(n.label[:255], n.qualified_name[:1024])))

    def add_edges(self, edges: Iterable[Edge]) -> int:
        return len(self.insert_edges(edges))

    def update_call_order(self, updates: Iterable[tuple[int, int | None, str | None]]) -> int:
        """Cập nhật hàng loạt `thu_tu_goi` và `nhan_dieu_khien` cho cạnh CALLS theo `ma_canh` (W3.4)."""
        rows = [(order, label, edge_pk) for edge_pk, order, label in updates]
        if not rows:
            return 0
        self.conn.executemany(
            "UPDATE canh SET thu_tu_goi = ?, nhan_dieu_khien = ? WHERE ma_canh = ?",
            rows,
        )
        return len(rows)

    def insert_edges(self, edges: Iterable[Edge]) -> list[Edge]:
        """Ghi từng cạnh và trả về đúng các cạnh đã chèn.

        Cạnh trùng hoàn toàn (RB16) và cạnh vi phạm ràng buộc khác (đáng chú ý RB22: dòng bằng chứng nằm
        ngoài khoảng dòng của nút nguồn) đều bị bỏ qua, không làm hỏng cả lần lập chỉ mục. Trường hợp sau
        được ghi thành lỗi của tệp nguồn để người dùng thấy bằng chứng bị loại.
        """
        added: list[Edge] = []
        for e in edges:
            try:
                rationale = (e.rationale or "").strip()[:2000] or None
                self.conn.execute(
                    "INSERT INTO canh (ma_nut_nguon, ma_nut_dich, loai_canh, loai_con, muc_tin_cay, diem_tin_cay,"
                    " nguon_goc, dong_bang_chung, cot_bang_chung, thu_tu_goi, nhan_dieu_khien, giai_thich)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (self.pk_of(e.source), self.pk_of(e.target), e.type.value, e.subtype, e.confidence.value,
                     e.confidence_score, e.origin.value, e.line, e.col, e.call_order, e.control_label, rationale),
                )
            except sqlite3.IntegrityError as exc:
                if "UNIQUE constraint failed" in str(exc):  # RB16: cạnh trùng hoàn toàn
                    continue
                self._report_invalid_edge(e, str(exc))
                continue
            added.append(e)
        return added

    def _report_invalid_edge(self, e: Edge, detail: str) -> None:
        """Ghi lỗi RB22/loại khác vào tệp nguồn của cạnh (nếu có) rồi bỏ qua cạnh đó."""
        try:
            source_file = self.nodes_by_pk([self.pk_of(e.source)])[0].file
        except (KeyError, IndexError):
            return
        if source_file:
            with suppress(KeyError, sqlite3.Error):
                # `loai` phải nằm trong RB4: dùng 'extract' (lỗi khi dựng cạnh), chi tiết giữ nguyên RB22.
                self.add_file_error(source_file, "extract", f"{e.source} -> {e.target} ({e.type.value}): {detail}")

    def add_unresolved(self, refs: Iterable[UnresolvedRef]) -> None:
        for r in refs:
            self.conn.execute(
                "INSERT INTO tham_chieu_chua_phan_giai (ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot)"
                " VALUES (?, ?, ?, ?, ?) ON CONFLICT (ma_nut_nguon, ten_tham_chieu, loai_tham_chieu, dong, cot)"
                " DO NOTHING",
                (self.pk_of(r.source), r.name[:500], r.type.value, r.line, r.col),
            )

    def pending_refs(self) -> list[tuple[int, UnresolvedRef]]:
        rows = self.conn.execute(
            "SELECT t.ma_tc, n.id_nut, t.ten_tham_chieu, t.loai_tham_chieu, t.dong, t.cot"
            " FROM tham_chieu_chua_phan_giai t JOIN nut n ON n.ma_nut = t.ma_nut_nguon"
            " WHERE t.trang_thai = 'cho' ORDER BY t.ma_tc").fetchall()
        return [(r["ma_tc"], UnresolvedRef(source=r["id_nut"], name=r["ten_tham_chieu"],
                                           type=EdgeType(r["loai_tham_chieu"]), line=r["dong"], col=r["cot"]))
                for r in rows]

    def delete_refs(self, ref_ids: list[int]) -> None:
        for chunk in _chunks(ref_ids):
            self.conn.execute(f"DELETE FROM tham_chieu_chua_phan_giai WHERE ma_tc IN ({','.join('?' * len(chunk))})", chunk)

    def fail_pending_refs(self) -> int:
        cur = self.conn.execute("UPDATE tham_chieu_chua_phan_giai SET trang_thai = 'that_bai' WHERE trang_thai = 'cho'")
        return cur.rowcount

    def clear_communities(self) -> None:
        self.conn.execute("UPDATE nut SET ma_khoi = NULL")
        self.conn.execute("DELETE FROM khoi_kien_truc")

    def add_community(self, name: str, cohesion: float, files: list[str]) -> int:
        cur = self.conn.execute("INSERT INTO khoi_kien_truc (ten, do_gan_ket) VALUES (?, ?)",
                                (name[:200] or "Cụm", max(0.0, min(1.0, cohesion))))
        block_id = self._rowid(cur)
        for chunk in _chunks(list(files)):
            self.conn.execute(
                "UPDATE nut SET ma_khoi = ? WHERE ma_tep IN (SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi IN"
                f" ({','.join('?' * len(chunk))}))", [block_id, *chunk])
        return block_id

    def communities(self) -> list[dict]:
        out = []
        for k in self.conn.execute("SELECT ma_khoi, ten, do_gan_ket FROM khoi_kien_truc ORDER BY ma_khoi"):
            files = [r[0] for r in self.conn.execute(
                "SELECT t.duong_dan_tuong_doi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
                " WHERE n.ma_khoi = ? AND n.loai_nut = 'file' ORDER BY t.duong_dan_tuong_doi", (k["ma_khoi"],))]
            out.append({"id": k["ma_khoi"], "name": k["ten"], "cohesion": k["do_gan_ket"], "files": files})
        return out

    def file_community(self, rel_path: str) -> int | None:
        row = self.conn.execute(
            "SELECT n.ma_khoi FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND n.loai_nut = 'file'", (rel_path,)).fetchone()
        return row["ma_khoi"] if row else None

    # --- cập nhật tăng dần (kế hoạch con 4) -------------------------------------------------
    @staticmethod
    def _file_rec(r: sqlite3.Row) -> FileRec:
        raw_sha = r["ma_bam"]
        sha = raw_sha if is_valid_sha256(raw_sha) else ""
        return FileRec(
            rel_path=r["duong_dan_tuong_doi"], language=r["ngon_ngu"], size=r["kich_thuoc"],
            mtime=r["mtime"], sha256=sha, is_test=bool(r["la_kiem_thu"]),
        )

    def file_records(self) -> dict[str, FileRec]:
        return {r["duong_dan_tuong_doi"]: self._file_rec(r) for r in self.conn.execute("SELECT * FROM tep")}

    def touch_file(self, rec: FileRec) -> None:
        """Nội dung không đổi (cùng mã băm) nhưng kích thước/mtime khác: chỉ làm mới dấu vết để lần sau khỏi băm lại."""
        self.conn.execute("UPDATE tep SET kich_thuoc = ?, mtime = ? WHERE duong_dan_tuong_doi = ?",
                          (rec.size, rec.mtime, rec.rel_path))

    def file_graph_signature(self) -> tuple[int, int]:
        """(số cặp tệp có cạnh IMPORTS/CALLS, tổng số cạnh): dùng để biết khi nào cần chia lại cộng đồng."""
        row = self.conn.execute(
            "SELECT count(DISTINCT ns.ma_tep || '>' || nd.ma_tep), count(*) FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " WHERE c.loai_canh IN ('IMPORTS', 'CALLS') AND ns.ma_tep <> nd.ma_tep").fetchone()
        return (row[0], row[1])

    def node_ids_of_file(self, rel_path: str) -> dict[str, int]:
        return {r["id_nut"]: r["ma_nut"] for r in self.conn.execute(
            "SELECT n.id_nut, n.ma_nut FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ?", (rel_path,))}

    def replace_file(self, run_id: int, rec: FileRec, nodes: list[Node], edges: list[Edge],
                     refs: list[UnresolvedRef], bindings: dict[str, dict[str, str]],
                     errors: list[tuple[str, str]]) -> None:
        """Thay nội dung một tệp đã có tại chỗ: nút còn giữ nguyên `id_nut` (cạnh đi vào còn nguyên)."""
        if not is_valid_sha256(rec.sha256):
            raise ValueError(f"Mã băm sha256 không hợp lệ cho tệp {rec.rel_path!r}")
        c = self.conn
        c.execute("UPDATE tep SET ngon_ngu = ?, kich_thuoc = ?, mtime = ?, ma_bam = ?, la_kiem_thu = ?, ma_lan = ?"
                  " WHERE duong_dan_tuong_doi = ?",
                  (rec.language, rec.size, rec.mtime, rec.sha256, int(rec.is_test), run_id, rec.rel_path))
        file_pk = self._file(rec.rel_path)
        old = self.node_ids_of_file(rec.rel_path)
        for chunk in _chunks(list(old.values())):
            marks = ",".join("?" * len(chunk))
            c.execute(f"DELETE FROM canh WHERE ma_nut_nguon IN ({marks})", chunk)
            c.execute(f"DELETE FROM tham_chieu_chua_phan_giai WHERE ma_nut_nguon IN ({marks})", chunk)
            c.execute(f"DELETE FROM kieu_bien WHERE ma_nut IN ({marks})", chunk)
        c.execute("DELETE FROM loi_phan_tich WHERE ma_tep = ?", (file_pk,))
        new_ids = {n.id for n in nodes}
        gone = [pk for nid, pk in old.items() if nid not in new_ids]
        for chunk in _chunks(gone):
            c.execute(f"DELETE FROM nut WHERE ma_nut IN ({','.join('?' * len(chunk))})", chunk)
        for nid in old:
            if nid not in new_ids:
                self._node_pk.pop(nid, None)
        for n in nodes:
            pk = old.get(n.id)
            if pk is None:
                self.add_nodes([n])
                continue
            v = self._node_values(n)
            c.execute("UPDATE nut SET loai_nut = ?, nhan = ?, ten_day_du = ?, dong_bat_dau = ?, dong_ket_thuc = ?,"
                      " la_kiem_thu = ?, nguon_goc = ?, chu_ky = ?, tai_lieu = ?, ma_tep = ?, id_graphify = ?"
                      " WHERE ma_nut = ?",
                      (*v[1:], pk))
            c.execute("DELETE FROM nut_fts WHERE rowid = ?", (pk,))
            self._index_fts(pk, n)
        self.add_edges(edges)
        self.add_unresolved(refs)
        self.add_bindings(bindings)
        for kind, detail in errors:
            self.add_file_error(rec.rel_path, kind, detail)

    def remove_file(self, rel_path: str) -> None:
        """Xoá tệp cùng nút, cạnh, tham chiếu, kiểu biến, lỗi của nó (khoá ngoại ON DELETE CASCADE)."""
        for nid in self.node_ids_of_file(rel_path):
            self._node_pk.pop(nid, None)
        self.conn.execute("DELETE FROM tep WHERE duong_dan_tuong_doi = ?", (rel_path,))
        self._file_pk.pop(rel_path, None)

    def remove_node(self, node_id: str) -> None:
        self.conn.execute("DELETE FROM nut WHERE id_nut = ?", (node_id,))
        self._node_pk.pop(node_id, None)

    def has_outgoing(self, node_id: str, type_: EdgeType) -> bool:
        return self.conn.execute(
            "SELECT 1 FROM canh c JOIN nut n ON n.ma_nut = c.ma_nut_nguon WHERE n.id_nut = ? AND c.loai_canh = ?"
            " LIMIT 1", (node_id, type_.value)).fetchone() is not None

    def requeue_failed_refs(self, tails: Iterable[str] | None = None, *, imports: bool = False) -> int:
        """Đưa tham chiếu thất bại về hàng đợi để phân giải lại khi có ký hiệu mới."""
        if tails is None:
            cur = self.conn.execute("UPDATE tham_chieu_chua_phan_giai SET trang_thai = 'cho' WHERE trang_thai = 'that_bai'")
            return cur.rowcount
        total = 0
        tails_list = list(tails)
        expr = "substr(ten_tham_chieu, length(rtrim(ten_tham_chieu, replace(ten_tham_chieu, '.', ''))) + 1)"
        for chunk in _chunks(tails_list, 400):
            if not chunk:
                continue
            placeholders = ",".join("?" for _ in chunk)
            cur = self.conn.execute(
                f"UPDATE tham_chieu_chua_phan_giai SET trang_thai = 'cho' WHERE trang_thai = 'that_bai' AND {expr} IN ({placeholders})",
                chunk,
            )
            total += cur.rowcount
        if imports:
            cur = self.conn.execute(
                "UPDATE tham_chieu_chua_phan_giai SET trang_thai = 'cho' WHERE trang_thai = 'that_bai' AND loai_tham_chieu = 'IMPORTS'"
            )
            total += cur.rowcount
        return total

    def import_edges(self) -> list[tuple[str, str, str | None]]:
        """(tệp nguồn, tệp đích, loai_con) của các cạnh IMPORTS đã phân giải giữa hai nút tệp."""
        return [(r[0], r[1], r[2]) for r in self.conn.execute(
            "SELECT ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi, c.loai_con FROM canh c"
            " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            " JOIN tep ts ON ts.ma_tep = ns.ma_tep JOIN tep td ON td.ma_tep = nd.ma_tep"
            " WHERE c.loai_canh = 'IMPORTS' AND ns.loai_nut = 'file' AND nd.loai_nut = 'file'")]

    _DEP_TYPES = "('CONTAINS', 'DEFINES', 'TESTED_BY')"

    def files_with_edges_into(self, node_pks: list[int]) -> set[str]:
        """Tệp có cạnh phụ thuộc (không phải CONTAINS/DEFINES/TESTED_BY) tới một trong các nút."""
        out: set[str] = set()
        for chunk in _chunks(node_pks):
            for r in self.conn.execute(
                    "SELECT DISTINCT t.duong_dan_tuong_doi FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                    " JOIN tep t ON t.ma_tep = ns.ma_tep"
                    f" WHERE c.ma_nut_dich IN ({','.join('?' * len(chunk))}) AND c.loai_canh NOT IN {self._DEP_TYPES}",
                    chunk):
                out.add(r[0])
        return out

    def files_with_edges_to_names(self, names: list[str], kinds: list[str]) -> set[str]:
        """Tệp có cạnh phụ thuộc tới nút loại `kinds` có `ten_day_du` thuộc `names` (nguồn gốc của mơ hồ mới)."""
        out: set[str] = set()
        kind_marks = ",".join("?" * len(kinds))
        for chunk in _chunks(names):
            for r in self.conn.execute(
                    "SELECT DISTINCT t.duong_dan_tuong_doi FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                    " JOIN tep t ON t.ma_tep = ns.ma_tep JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                    f" WHERE nd.ten_day_du IN ({','.join('?' * len(chunk))}) AND nd.loai_nut IN ({kind_marks})"
                    f" AND c.loai_canh NOT IN {self._DEP_TYPES}", [*chunk, *kinds]):
                out.add(r[0])
        return out

    def has_export_edges(self, rel_path: str) -> bool:
        return self.conn.execute(
            "SELECT 1 FROM canh c JOIN nut n ON n.ma_nut = c.ma_nut_nguon JOIN tep t ON t.ma_tep = n.ma_tep"
            " WHERE t.duong_dan_tuong_doi = ? AND c.loai_canh = 'IMPORTS' AND c.loai_con IN ('export', 'part')"
            " LIMIT 1", (rel_path,)).fetchone() is not None

    # --- siêu cạnh 3NF và ảnh chụp kiến trúc (lược đồ v10) -----------------------------------
    def upsert_hyperedges(self, items: Iterable[Hyperedge]) -> int:
        """Ghi hoặc cập nhật danh sách siêu cạnh 3NF vào `sieu_canh` + `sieu_canh_thanh_vien`.

        Bỏ qua thành viên không tồn tại trong `nut`; bỏ qua siêu cạnh rỗng để không vi phạm RB39.
        Chèn/cập nhật thành viên mới TRƯỚC khi xoá thành viên cũ để trigger `RB39` không xoá nhầm hàng cha.
        """
        upserted = 0
        for item in items:
            hid = (item.id or "").strip()[:512]
            label = (item.label or "").strip()[:255]
            relation = (item.relation or "").strip()[:100]
            if not hid or not label or not relation:
                continue
            member_pks: list[int] = []
            seen_pks: set[int] = set()
            for node_id in item.nodes:
                try:
                    pk = self.pk_of(node_id)
                except KeyError:
                    continue
                if pk not in seen_pks:
                    seen_pks.add(pk)
                    member_pks.append(pk)
            if not member_pks:
                continue
            file_pk: int | None = None
            if item.file:
                with suppress(KeyError):
                    file_pk = self._file(item.file)
            rationale = (item.rationale or "").strip()[:2000] or None
            score = max(0.0, min(1.0, float(item.confidence_score)))
            self.conn.execute(
                "INSERT INTO sieu_canh (id_sieu_canh, nhan, loai_quan_he, muc_tin_cay, diem_tin_cay,"
                " nguon_goc, giai_thich, ma_tep) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
                " ON CONFLICT (id_sieu_canh) DO UPDATE SET"
                " nhan = excluded.nhan, loai_quan_he = excluded.loai_quan_he,"
                " muc_tin_cay = excluded.muc_tin_cay, diem_tin_cay = excluded.diem_tin_cay,"
                " nguon_goc = excluded.nguon_goc, giai_thich = excluded.giai_thich,"
                " ma_tep = excluded.ma_tep",
                (hid, label, relation, item.confidence.value, score, item.origin.value, rationale, file_pk),
            )
            row = self.conn.execute(
                "SELECT ma_sieu_canh FROM sieu_canh WHERE id_sieu_canh = ?", (hid,)
            ).fetchone()
            assert row is not None
            sc_pk = int(row["ma_sieu_canh"])
            for order, pk in enumerate(member_pks):
                self.conn.execute(
                    "INSERT INTO sieu_canh_thanh_vien (ma_sieu_canh, ma_nut, thu_tu) VALUES (?, ?, ?)"
                    " ON CONFLICT (ma_sieu_canh, ma_nut) DO UPDATE SET thu_tu = excluded.thu_tu",
                    (sc_pk, pk, order),
                )
            marks = ",".join("?" for _ in member_pks)
            self.conn.execute(
                f"DELETE FROM sieu_canh_thanh_vien WHERE ma_sieu_canh = ? AND ma_nut NOT IN ({marks})",
                [sc_pk, *member_pks],
            )
            upserted += 1
        self._commit()
        return upserted

    def delete_llm_hyperedges_for_files(self, files: Iterable[str]) -> int:
        """Xoá siêu cạnh `nguon_goc = 'llm'` gắn với các tệp cho trước (dọn trước khi nạp lại W9)."""
        paths = sorted({p for p in files if p})
        if not paths:
            return 0
        deleted = 0
        for chunk in _chunks(paths):
            marks = ",".join("?" for _ in chunk)
            cur = self.conn.execute(
                "DELETE FROM sieu_canh WHERE nguon_goc = 'llm'"
                f" AND ma_tep IN (SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi IN ({marks}))",
                chunk,
            )
            deleted += cur.rowcount
        self._commit()
        return deleted

    def list_hyperedges(
        self,
        node_pks: Iterable[int] | None = None,
        *,
        node_ids: Iterable[str] | None = None,
    ) -> list[Hyperedge]:
        """Đọc siêu cạnh kèm danh sách `id_nut` thành viên theo đúng `thu_tu`.

        Khi truyền `node_pks` hoặc `node_ids`: chỉ trả các siêu cạnh chứa ít nhất một nút thuộc tập đó.
        """
        filter_pks: set[int] | None = None
        if node_pks is not None:
            filter_pks = {int(pk) for pk in node_pks}
        if node_ids is not None:
            resolved_ids: set[int] = set()
            for nid in node_ids:
                with suppress(KeyError):
                    resolved_ids.add(self.pk_of(nid))
            filter_pks = resolved_ids if filter_pks is None else (filter_pks | resolved_ids)

        if filter_pks is not None:
            if not filter_pks:
                return []
            sc_pks: set[int] = set()
            for chunk in _chunks(sorted(filter_pks)):
                marks = ",".join("?" for _ in chunk)
                for r in self.conn.execute(
                    f"SELECT DISTINCT ma_sieu_canh FROM sieu_canh_thanh_vien WHERE ma_nut IN ({marks})",
                    chunk,
                ):
                    sc_pks.add(int(r[0]))
            if not sc_pks:
                return []
            sc_rows: list[sqlite3.Row] = []
            for chunk in _chunks(sorted(sc_pks)):
                marks = ",".join("?" for _ in chunk)
                sc_rows.extend(
                    self.conn.execute(
                        "SELECT sc.*, t.duong_dan_tuong_doi AS file FROM sieu_canh sc"
                        " LEFT JOIN tep t ON t.ma_tep = sc.ma_tep"
                        f" WHERE sc.ma_sieu_canh IN ({marks})",
                        chunk,
                    ).fetchall()
                )
            sc_rows.sort(key=lambda r: (str(r["id_sieu_canh"]), int(r["ma_sieu_canh"])))
        else:
            sc_rows = self.conn.execute(
                "SELECT sc.*, t.duong_dan_tuong_doi AS file FROM sieu_canh sc"
                " LEFT JOIN tep t ON t.ma_tep = sc.ma_tep"
                " ORDER BY sc.id_sieu_canh, sc.ma_sieu_canh"
            ).fetchall()

        if not sc_rows:
            return []
        members_by_sc: dict[int, list[str]] = {int(r["ma_sieu_canh"]): [] for r in sc_rows}
        for chunk in _chunks(list(members_by_sc)):
            marks = ",".join("?" for _ in chunk)
            for m in self.conn.execute(
                "SELECT v.ma_sieu_canh, n.id_nut FROM sieu_canh_thanh_vien v"
                " JOIN nut n ON n.ma_nut = v.ma_nut"
                f" WHERE v.ma_sieu_canh IN ({marks})"
                " ORDER BY v.ma_sieu_canh, v.thu_tu, v.ma_nut",
                chunk,
            ):
                members_by_sc[int(m[0])].append(str(m[1]))

        return [
            Hyperedge(
                id=str(r["id_sieu_canh"]),
                label=str(r["nhan"]),
                relation=str(r["loai_quan_he"]),
                nodes=tuple(members_by_sc[int(r["ma_sieu_canh"])]),
                confidence=Confidence(str(r["muc_tin_cay"])),
                confidence_score=float(r["diem_tin_cay"]),
                origin=Origin(str(r["nguon_goc"])),
                rationale=r["giai_thich"],
                file=r["file"],
            )
            for r in sc_rows
            if members_by_sc[int(r["ma_sieu_canh"])]
        ]

    def save_arch_snapshot(
        self,
        commit_sha: str,
        arch_json: str,
        *,
        created_at: int | None = None,
        max_keep: int = ARCH_SNAPSHOT_LIMIT,
    ) -> int:
        """Lưu ảnh chụp kiến trúc cho `commit_sha` và chỉ giữ tối đa `max_keep` (mặc định 20) bản gần nhất."""
        sha = (commit_sha or "").strip()
        if not (40 <= len(sha) <= 64):
            raise ValueError(f"commit_sha không hợp lệ (cần 40–64 ký tự): {commit_sha!r}")
        ts = int(time.time()) if created_at is None else int(created_at)
        self.conn.execute("DELETE FROM anh_chup_kien_truc WHERE commit_sha = ?", (sha,))
        cur = self.conn.execute(
            "INSERT INTO anh_chup_kien_truc (commit_sha, tao_luc, kien_truc_json) VALUES (?, ?, ?)",
            (sha, ts, arch_json),
        )
        snap_id = self._rowid(cur)
        keep = max(1, int(max_keep))
        self.conn.execute(
            "DELETE FROM anh_chup_kien_truc WHERE ma_anh_chup NOT IN ("
            " SELECT ma_anh_chup FROM anh_chup_kien_truc ORDER BY tao_luc DESC, ma_anh_chup DESC LIMIT ?"
            ")",
            (keep,),
        )
        self._commit()
        return snap_id

    def list_arch_snapshots(self, *, limit: int = ARCH_SNAPSHOT_LIMIT) -> list[ArchSnapshot]:
        """Liệt kê ảnh chụp kiến trúc mới nhất trước (tối đa `limit`)."""
        rows = self.conn.execute(
            "SELECT ma_anh_chup, commit_sha, tao_luc, kien_truc_json FROM anh_chup_kien_truc"
            " ORDER BY tao_luc DESC, ma_anh_chup DESC LIMIT ?",
            (max(1, int(limit)),),
        ).fetchall()
        return [
            ArchSnapshot(
                id=int(r["ma_anh_chup"]),
                commit_sha=str(r["commit_sha"]),
                created_at=int(r["tao_luc"]),
                arch_json=str(r["kien_truc_json"]),
            )
            for r in rows
        ]

    def get_arch_snapshot(self, commit_sha: str) -> ArchSnapshot | None:
        """Lấy ảnh chụp kiến trúc theo `commit_sha` đầy đủ hoặc tiền tố duy nhất (>= 7 ký tự)."""
        sha = (commit_sha or "").strip()
        if not sha:
            return None
        row = self.conn.execute(
            "SELECT ma_anh_chup, commit_sha, tao_luc, kien_truc_json FROM anh_chup_kien_truc"
            " WHERE commit_sha = ? ORDER BY tao_luc DESC, ma_anh_chup DESC LIMIT 1",
            (sha,),
        ).fetchone()
        if row is None and 7 <= len(sha) < 40:
            matches = self.conn.execute(
                "SELECT ma_anh_chup, commit_sha, tao_luc, kien_truc_json FROM anh_chup_kien_truc"
                " WHERE commit_sha LIKE ? ORDER BY tao_luc DESC, ma_anh_chup DESC LIMIT 2",
                (sha + "%",),
            ).fetchall()
            if len(matches) == 1:
                row = matches[0]
        if row is None:
            return None
        return ArchSnapshot(
            id=int(row["ma_anh_chup"]),
            commit_sha=str(row["commit_sha"]),
            created_at=int(row["tao_luc"]),
            arch_json=str(row["kien_truc_json"]),
        )

    # --- đọc --------------------------------------------------------------------------
    def get_node(self, node_id: str) -> Node | None:
        row = self.conn.execute(self._NODE_SQL + " WHERE n.id_nut = ?", (node_id,)).fetchone()
        return self._node(row) if row else None

    def all_nodes(self, kinds: set[NodeKind] | None = None) -> Iterator[Node]:
        sql, args = self._NODE_SQL, []
        if kinds:
            sql += f" WHERE n.loai_nut IN ({','.join('?' * len(kinds))})"
            args = [k.value for k in kinds]
        for row in self.conn.execute(sql + " ORDER BY n.ma_nut", args):
            yield self._node(row)

    def nodes_for_names(self, names: Iterable[str]) -> Iterator[Node]:
        """Mọi nút tệp, cùng các nút có id, nhãn hoặc tên đầy đủ nằm trong `names` (theo thứ tự `ma_nut` như all_nodes)."""
        c = self.conn
        c.execute("DROP TABLE IF EXISTS temp._names")
        c.execute("CREATE TEMP TABLE _names (v TEXT PRIMARY KEY) WITHOUT ROWID")
        c.executemany("INSERT OR IGNORE INTO temp._names VALUES (?)", ((n,) for n in names))
        try:
            rows = c.execute(
                self._NODE_SQL + " WHERE n.loai_nut = 'file' OR n.nhan IN (SELECT v FROM temp._names)"
                " OR n.ten_day_du IN (SELECT v FROM temp._names) OR n.id_nut IN (SELECT v FROM temp._names)"
                " ORDER BY n.ma_nut").fetchall()
        finally:
            c.execute("DROP TABLE temp._names")
        for row in rows:
            yield self._node(row)

    def pending_ref_owners(self) -> list[str]:
        """Tên đầy đủ của các nút đang có tham chiếu chờ phân giải."""
        return [r[0] for r in self.conn.execute(
            "SELECT DISTINCT n.ten_day_du FROM tham_chieu_chua_phan_giai t JOIN nut n ON n.ma_nut = t.ma_nut_nguon"
            " WHERE t.trang_thai = 'cho'")]

    def file_record(self, rel_path: str) -> FileRec | None:
        r = self.conn.execute(
            "SELECT * FROM tep WHERE duong_dan_tuong_doi = ?", (rel_path,)).fetchone()
        if not r:
            return None
        return self._file_rec(r)

    def neighbors(self, node_id: str, *, types: set[EdgeType] | None = None,
                  direction: Literal["in", "out", "both"] = "both", depth: int = 1,
                  limit: int = 500) -> Neighborhood:
        start = self.pk_of(node_id)  # KeyError nếu không có
        included: list[int] = [start]
        seen = {start}
        edge_rows: dict[int, sqlite3.Row] = {}
        truncated = False
        frontier = [start]
        for _ in range(depth):
            nxt: list[int] = []
            for chunk in _chunks(frontier):
                for row in self._edge_rows(chunk, types, direction):
                    for pk in (row["ma_nut_nguon"], row["ma_nut_dich"]):
                        if pk in seen:
                            continue
                        if len(seen) >= limit:
                            truncated = True
                            continue
                        seen.add(pk)
                        included.append(pk)
                        nxt.append(pk)
                    edge_rows[row["ma_canh"]] = row
            frontier = nxt
            if not frontier:
                break
        nodes = self.nodes_by_pk(included)
        edges = [
            self._stored_edge(r)
            for _, r in sorted(edge_rows.items())
            if r["ma_nut_nguon"] in seen and r["ma_nut_dich"] in seen
        ]
        total: int | None = None
        if depth == 1:
            type_cond = ""
            params: list = []
            if types:
                ph = ",".join("?" for _ in types)
                type_cond = f" AND loai_canh IN ({ph})"
                params.extend([t.value for t in types])

            if direction == "out":
                sql = f"SELECT count(DISTINCT ma_nut_dich) FROM canh WHERE ma_nut_nguon = ?{type_cond} AND ma_nut_dich != ?"
                total = self.conn.execute(sql, [start, *params, start]).fetchone()[0]
            elif direction == "in":
                sql = f"SELECT count(DISTINCT ma_nut_nguon) FROM canh WHERE ma_nut_dich = ?{type_cond} AND ma_nut_nguon != ?"
                total = self.conn.execute(sql, [start, *params, start]).fetchone()[0]
            else:
                sql = (
                    f"SELECT count(DISTINCT CASE WHEN ma_nut_nguon = ? THEN ma_nut_dich ELSE ma_nut_nguon END)"
                    f" FROM canh WHERE (ma_nut_nguon = ? OR ma_nut_dich = ?){type_cond}"
                    f" AND CASE WHEN ma_nut_nguon = ? THEN ma_nut_dich ELSE ma_nut_nguon END != ?"
                )
                total = self.conn.execute(sql, [start, start, start, *params, start, start]).fetchone()[0]

        return Neighborhood(nodes=nodes, edges=edges, truncated=truncated, total=total)

    def stats(self) -> dict:
        q = self.conn.execute
        edges_by_type = {r[0]: r[1] for r in q("SELECT loai_canh, count(*) FROM canh GROUP BY loai_canh")}
        unresolved = q("SELECT count(*) FROM tham_chieu_chua_phan_giai").fetchone()[0]
        unresolved_failed = q(
            "SELECT count(*) FROM tham_chieu_chua_phan_giai WHERE trang_thai = 'that_bai'"
        ).fetchone()[0]
        unresolved_calls = q(
            "SELECT count(*) FROM tham_chieu_chua_phan_giai WHERE loai_tham_chieu = 'CALLS' AND trang_thai = 'that_bai'"
        ).fetchone()[0]
        resolved_calls = edges_by_type.get("CALLS", 0)
        total_calls = resolved_calls + unresolved_calls
        call_resolution_rate = round(resolved_calls / total_calls, 4) if total_calls > 0 else 1.0
        return {
            "files": q("SELECT count(*) FROM tep").fetchone()[0],
            "nodes_by_kind": {r[0]: r[1] for r in q("SELECT loai_nut, count(*) FROM nut GROUP BY loai_nut")},
            "edges_by_type": edges_by_type,
            "languages": {r[0]: r[1] for r in q("SELECT ngon_ngu, count(*) FROM tep GROUP BY ngon_ngu")},
            "unresolved": unresolved,
            "unresolved_ref_count": unresolved_failed,
            "call_resolution_rate": call_resolution_rate,
            "hyperedges": q("SELECT count(*) FROM sieu_canh").fetchone()[0],
        }

    # --- nội bộ -----------------------------------------------------------------------
    _NODE_SQL = (
        "SELECT n.*, t.duong_dan_tuong_doi AS file, t.ngon_ngu AS language"
        " FROM nut n LEFT JOIN tep t ON t.ma_tep = n.ma_tep"
    )

    def _file(self, rel_path: str) -> int:
        pk = self._file_pk.get(rel_path)
        if pk is None:
            row = self.conn.execute("SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi = ?", (rel_path,)).fetchone()
            if not row:
                raise KeyError(f"tệp chưa được thêm: {rel_path}")
            pk = self._file_pk[rel_path] = row["ma_tep"]
        return pk

    def pk_of(self, node_id: str) -> int:
        """Khoá chính của nút theo `id_nut`; ném KeyError nếu nút không tồn tại."""
        pk = self._node_pk.get(node_id)
        if pk is None:
            row = self.conn.execute("SELECT ma_nut FROM nut WHERE id_nut = ?", (node_id,)).fetchone()
            if not row:
                raise KeyError(node_id)
            pk = self._node_pk[node_id] = row["ma_nut"]
        return pk

    _pk = pk_of  # alias cho mã cũ

    @staticmethod
    def _rowid(cur: sqlite3.Cursor) -> int:
        assert cur.lastrowid is not None
        return int(cur.lastrowid)

    def _edge_rows(self, pks: list[int], types: set[EdgeType] | None, direction: str) -> list[sqlite3.Row]:
        marks = ",".join("?" * len(pks))
        args: list[object]
        if direction == "out":
            where, args = f"c.ma_nut_nguon IN ({marks})", list(pks)
        elif direction == "in":
            where, args = f"c.ma_nut_dich IN ({marks})", list(pks)
        else:
            where, args = f"(c.ma_nut_nguon IN ({marks}) OR c.ma_nut_dich IN ({marks}))", [*pks, *pks]
        if types:
            where += f" AND c.loai_canh IN ({','.join('?' * len(types))})"
            args.extend(t.value for t in types)
        return self.conn.execute(
            "SELECT c.*, ns.id_nut AS src_id, nd.id_nut AS dst_id, ts.duong_dan_tuong_doi AS ev_file"
            " FROM canh c JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
            f" LEFT JOIN tep ts ON ts.ma_tep = ns.ma_tep WHERE {where} ORDER BY c.ma_canh", args).fetchall()

    def nodes_by_pk(self, pks: list[int]) -> list[Node]:
        """Các nút theo khoá chính, giữ nguyên thứ tự `pks`."""
        by_pk: dict[int, Node] = {}
        for chunk in _chunks(pks):
            rows = self.conn.execute(
                f"{self._NODE_SQL} WHERE n.ma_nut IN ({','.join('?' * len(chunk))})", chunk).fetchall()
            by_pk.update({r["ma_nut"]: self._node(r) for r in rows})
        return [by_pk[pk] for pk in pks]

    _nodes_by_pk = nodes_by_pk  # alias cho mã cũ

    @staticmethod
    def _stored_edge(r: sqlite3.Row) -> StoredEdge:
        """Hàng gồm cột của `canh` kèm `src_id`, `dst_id`, `ev_file` (xem `_edge_rows`)."""
        keys = r.keys()
        return StoredEdge(id=r["ma_canh"], file=r["ev_file"], edge=Edge(
            source=r["src_id"], target=r["dst_id"], type=EdgeType(r["loai_canh"]), subtype=r["loai_con"],
            confidence=Confidence(r["muc_tin_cay"]), confidence_score=r["diem_tin_cay"],
            origin=Origin(r["nguon_goc"]), line=r["dong_bang_chung"], col=r["cot_bang_chung"],
            call_order=r["thu_tu_goi"] if "thu_tu_goi" in keys else None,
            control_label=r["nhan_dieu_khien"] if "nhan_dieu_khien" in keys else None,
            rationale=r["giai_thich"] if "giai_thich" in keys else None))

    row_to_edge = _stored_edge

    @staticmethod
    def _node(r: sqlite3.Row) -> Node:
        keys = r.keys()
        return Node(id=r["id_nut"], kind=NodeKind(r["loai_nut"]), label=r["nhan"], qualified_name=r["ten_day_du"],
                    language=r["language"], file=r["file"], line_start=r["dong_bat_dau"], line_end=r["dong_ket_thuc"],
                    is_test=bool(r["la_kiem_thu"]), origin=Origin(r["nguon_goc"]), signature=r["chu_ky"],
                    doc=r["tai_lieu"], id_graphify=r["id_graphify"] if "id_graphify" in keys else None)

    row_to_node = _node  # dùng cho store/search.py (hàng có thêm cột `file`, `language`)
