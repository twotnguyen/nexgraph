"""Lớp đọc/ghi chuẩn hoá cho các bảng lược đồ CSDL: db_bang, db_cot, db_khoa_ngoai, db_chi_muc (v9), db_enum (v11)."""
from __future__ import annotations

import json
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass, field


@dataclass(frozen=True)
class DbColumnRecord:
    name: str
    data_type: str = "unknown"
    is_pk: bool = False
    is_fk: bool = False
    is_unique: bool = False
    is_nullable: bool = True
    default_value: str | None = None
    order: int = 0
    pk: int | None = None
    description: str | None = None
    enum_name: str | None = None
    default_origin: str | None = None  # 'db' | 'app'


@dataclass(frozen=True)
class DbEnumRecord:
    schema: str
    name: str
    values: tuple[str, ...] = ()
    file: str | None = None
    line: int | None = None

    @property
    def full_name(self) -> str:
        return f"{self.schema}.{self.name}"


@dataclass(frozen=True)
class DbIndexRecord:
    name: str
    columns: tuple[str, ...] = ()
    is_unique: bool = False


@dataclass(frozen=True)
class DbConflictRecord:
    source: str
    file: str | None
    line: int | None
    detail: str


@dataclass(frozen=True)
class DbTableRecord:
    schema: str
    name: str
    full_name: str
    kind: str  # 'table' | 'view' | 'collection'
    source: str  # 'sql' | 'prisma' | 'orm' | 'sqlite' | 'postgres'
    file: str | None = None
    line_start: int | None = None
    line_end: int | None = None
    description: str | None = None
    node_id: str | None = None
    columns: tuple[DbColumnRecord, ...] = ()
    indexes: tuple[DbIndexRecord, ...] = ()
    conflicts: tuple[DbConflictRecord, ...] = ()
    pk: int | None = None


@dataclass(frozen=True)
class DbForeignKeyRecord:
    source_table: str  # full_name
    source_column: str
    target_table: str  # full_name
    target_column: str
    constraint_name: str | None = None
    on_delete: str = "NO ACTION"
    on_update: str = "NO ACTION"
    file: str | None = None
    line: int | None = None
    pk: int | None = None


@dataclass
class DbSchemaSnapshot:
    tables: list[DbTableRecord] = field(default_factory=list)
    foreign_keys: list[DbForeignKeyRecord] = field(default_factory=list)
    enums: list[DbEnumRecord] = field(default_factory=list)


def table_contract_id(full_name: str) -> str:
    return f"db:{full_name}"


def column_contract_id(full_name: str, col_name: str) -> str:
    return f"db:{full_name}.{col_name}"


class DbStore:
    """Đọc/ghi 4 bảng `db_*` trên kết nối SQLite của `graph.db`."""

    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn

    def clear(self) -> None:
        self.conn.execute("DELETE FROM db_bang")
        self.conn.execute("DELETE FROM db_enum")

    def set_analyzer_revision(self, revision: int) -> None:
        """Ghi phiên bản bộ phân tích đã dựng lược đồ `db_*` hiện có (A1: báo chỉ mục dựng bằng bộ phân tích cũ)."""
        self.conn.execute("UPDATE du_an SET phien_ban_phan_tich_db = ?", (int(revision),))

    def analyzer_revision(self) -> int | None:
        row = self.conn.execute("SELECT phien_ban_phan_tich_db FROM du_an LIMIT 1").fetchone()
        return int(row[0]) if row is not None and row[0] is not None else None

    def table_count(self) -> int:
        row = self.conn.execute("SELECT count(*) FROM db_bang").fetchone()
        return int(row[0]) if row else 0

    def _file_pk(self, rel_path: str | None, cache: dict[str, int | None]) -> int | None:
        if not rel_path:
            return None
        if rel_path not in cache:
            row = self.conn.execute(
                "SELECT ma_tep FROM tep WHERE duong_dan_tuong_doi = ?", (rel_path,)
            ).fetchone()
            cache[rel_path] = int(row[0]) if row else None
        return cache[rel_path]

    def _node_pk(self, node_id: str | None, cache: dict[str, int | None]) -> int | None:
        if not node_id:
            return None
        if node_id not in cache:
            row = self.conn.execute("SELECT ma_nut FROM nut WHERE id_nut = ?", (node_id,)).fetchone()
            cache[node_id] = int(row[0]) if row else None
        return cache[node_id]

    def replace_all(
        self,
        tables: Sequence[DbTableRecord],
        foreign_keys: Sequence[DbForeignKeyRecord],
        enums: Sequence[DbEnumRecord] = (),
    ) -> tuple[int, int]:
        """Thay toàn bộ dữ liệu các bảng `db_*` trong giao dịch hiện tại; trả `(so_bang, so_fk)`."""
        self.clear()
        file_cache: dict[str, int | None] = {}
        node_cache: dict[str, int | None] = {}
        col_pk_map: dict[tuple[str, str], int] = {}
        col_pk_lower: dict[tuple[str, str], int] = {}
        inserted_tables = 0

        seen_tables: set[str] = set()
        for table in tables:
            schema_clean = (table.schema or "").strip()[:128] or "public"
            name_clean = (table.name or "").strip()[:255]
            full_clean = (table.full_name or "").strip()[:384] or f"{schema_clean}.{name_clean}"[:384]
            if not name_clean or full_clean in seen_tables:
                continue
            seen_tables.add(full_clean)
            conflicts_json: str | None = None
            if table.conflicts:
                conflicts_json = json.dumps(
                    [
                        {
                            "source": c.source,
                            "file": c.file,
                            "line": c.line,
                            "detail": c.detail,
                        }
                        for c in table.conflicts
                    ],
                    ensure_ascii=False,
                )
            line_start = table.line_start if table.line_start and table.line_start >= 1 else None
            line_end = table.line_end
            if line_start is not None and line_end is not None and line_end < line_start:
                line_end = line_start
            cur = self.conn.execute(
                "INSERT INTO db_bang (ma_nut, schema_ten, ten_bang, ten_day_du, loai, nguon, mo_ta,"
                " ma_tep, dong_bat_dau, dong_ket_thuc, xung_dot_json)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    self._node_pk(table.node_id, node_cache),
                    schema_clean,
                    name_clean,
                    full_clean,
                    table.kind,
                    table.source,
                    table.description,
                    self._file_pk(table.file, file_cache),
                    line_start,
                    line_end,
                    conflicts_json,
                ),
            )
            assert cur.lastrowid is not None
            table_pk = int(cur.lastrowid)
            inserted_tables += 1

            seen_cols: set[str] = set()
            for idx_order, col in enumerate(table.columns):
                col_name = (col.name or "").strip()[:255]
                if not col_name or col_name in seen_cols:
                    continue
                seen_cols.add(col_name)
                col_cur = self.conn.execute(
                    "INSERT INTO db_cot (ma_bang, ten_cot, kieu_du_lieu, is_pk, is_fk, is_unique,"
                    " is_nullable, mac_dinh, thu_tu, mo_ta, ten_enum, nguon_mac_dinh)"
                    " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        table_pk,
                        col_name,
                        col.data_type or "unknown",
                        int(bool(col.is_pk)),
                        int(bool(col.is_fk)),
                        int(bool(col.is_unique)),
                        int(bool(col.is_nullable)),
                        col.default_value,
                        max(0, col.order if col.order >= 0 else idx_order),
                        (col.description or "")[:2000] or None,
                        (col.enum_name or "").strip()[:255] or None,
                        col.default_origin if col.default_origin in ("db", "app") else None,
                    ),
                )
                assert col_cur.lastrowid is not None
                cpk = int(col_cur.lastrowid)
                col_pk_map[(table.full_name, col.name)] = cpk
                col_pk_map[(full_clean, col_name)] = cpk
                col_pk_lower[(table.full_name.lower(), col.name.lower())] = cpk
                col_pk_lower[(full_clean.lower(), col_name.lower())] = cpk

            for idx in table.indexes:
                idx_name = (idx.name or "").strip()[:255]
                if not idx_name:
                    continue
                self.conn.execute(
                    "INSERT INTO db_chi_muc (ma_bang, ten_chi_muc, is_unique, cot_json) VALUES (?, ?, ?, ?)",
                    (
                        table_pk,
                        idx_name,
                        int(bool(idx.is_unique)),
                        json.dumps(list(idx.columns), ensure_ascii=False),
                    ),
                )

        seen_enums: set[tuple[str, str]] = set()
        for enum in enums:
            enum_schema = (enum.schema or "").strip()[:128] or "public"
            enum_name = (enum.name or "").strip()[:255]
            key = (enum_schema.lower(), enum_name.lower())
            if not enum_name or key in seen_enums:
                continue
            seen_enums.add(key)
            self.conn.execute(
                "INSERT INTO db_enum (schema_ten, ten, gia_tri_json, ma_tep, dong_bat_dau) VALUES (?, ?, ?, ?, ?)",
                (
                    enum_schema,
                    enum_name,
                    json.dumps(list(enum.values), ensure_ascii=False),
                    self._file_pk(enum.file, file_cache),
                    enum.line if enum.line and enum.line >= 1 else None,
                ),
            )

        inserted_fks = 0
        seen_fks: set[tuple[int, int, str, str | None]] = set()
        for fk in foreign_keys:
            src_pk = col_pk_map.get((fk.source_table, fk.source_column)) or col_pk_lower.get(
                (fk.source_table.lower(), fk.source_column.lower())
            )
            dst_pk = col_pk_map.get((fk.target_table, fk.target_column)) or col_pk_lower.get(
                (fk.target_table.lower(), fk.target_column.lower())
            )
            if src_pk is None or dst_pk is None:
                continue
            dedup_key = (src_pk, dst_pk, fk.on_delete, fk.constraint_name)
            if dedup_key in seen_fks:
                continue
            seen_fks.add(dedup_key)
            fk_line = fk.line if fk.line and fk.line >= 1 else None
            self.conn.execute(
                "INSERT INTO db_khoa_ngoai (ma_cot_nguon, ma_cot_dich, ten_rang_buoc, on_delete,"
                " on_update, ma_tep, dong) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    src_pk,
                    dst_pk,
                    fk.constraint_name,
                    fk.on_delete,
                    fk.on_update,
                    self._file_pk(fk.file, file_cache),
                    fk_line,
                ),
            )
            # Đảm bảo cột nguồn luôn mang cờ is_fk = 1 khi đã có FK trỏ đi.
            self.conn.execute("UPDATE db_cot SET is_fk = 1 WHERE ma_cot = ?", (src_pk,))
            inserted_fks += 1

        return inserted_tables, inserted_fks

    def load_snapshot(self) -> DbSchemaSnapshot:
        """Đọc trọn bộ bảng, cột, chỉ mục và khoá ngoại từ `graph.db`."""
        table_rows = self.conn.execute(
            "SELECT b.*, t.duong_dan_tuong_doi AS tep_path, n.id_nut AS nut_id"
            " FROM db_bang b"
            " LEFT JOIN tep t ON t.ma_tep = b.ma_tep"
            " LEFT JOIN nut n ON n.ma_nut = b.ma_nut"
            " ORDER BY b.schema_ten, b.ten_bang"
        ).fetchall()
        enums: list[DbEnumRecord] = []
        for r in self.conn.execute(
            "SELECT e.*, t.duong_dan_tuong_doi AS tep_path FROM db_enum e"
            " LEFT JOIN tep t ON t.ma_tep = e.ma_tep ORDER BY e.schema_ten, e.ten"
        ).fetchall():
            raw_vals = json.loads(r["gia_tri_json"]) if r["gia_tri_json"] else []
            enums.append(
                DbEnumRecord(
                    schema=r["schema_ten"],
                    name=r["ten"],
                    values=tuple(str(v) for v in raw_vals if isinstance(v, str)),
                    file=r["tep_path"],
                    line=r["dong_bat_dau"],
                )
            )
        if not table_rows:
            return DbSchemaSnapshot(enums=enums)

        cols_by_table: dict[int, list[DbColumnRecord]] = {}
        for r in self.conn.execute(
            "SELECT * FROM db_cot ORDER BY ma_bang, thu_tu, ma_cot"
        ).fetchall():
            cols_by_table.setdefault(int(r["ma_bang"]), []).append(
                DbColumnRecord(
                    pk=int(r["ma_cot"]),
                    name=r["ten_cot"],
                    data_type=r["kieu_du_lieu"],
                    is_pk=bool(r["is_pk"]),
                    is_fk=bool(r["is_fk"]),
                    is_unique=bool(r["is_unique"]),
                    is_nullable=bool(r["is_nullable"]),
                    default_value=r["mac_dinh"],
                    order=int(r["thu_tu"]),
                    description=r["mo_ta"],
                    enum_name=r["ten_enum"],
                    default_origin=r["nguon_mac_dinh"],
                )
            )

        idxs_by_table: dict[int, list[DbIndexRecord]] = {}
        for r in self.conn.execute(
            "SELECT * FROM db_chi_muc ORDER BY ma_bang, ma_chi_muc"
        ).fetchall():
            raw_cols = json.loads(r["cot_json"]) if r["cot_json"] else []
            cols = tuple(str(c) for c in raw_cols if isinstance(c, str))
            idxs_by_table.setdefault(int(r["ma_bang"]), []).append(
                DbIndexRecord(name=r["ten_chi_muc"], columns=cols, is_unique=bool(r["is_unique"]))
            )

        tables: list[DbTableRecord] = []
        for r in table_rows:
            ma_bang = int(r["ma_bang"])
            conflicts: list[DbConflictRecord] = []
            if r["xung_dot_json"]:
                for item in json.loads(r["xung_dot_json"]):
                    if isinstance(item, dict) and item.get("detail"):
                        conflicts.append(
                            DbConflictRecord(
                                source=str(item.get("source") or "orm"),
                                file=item.get("file") if isinstance(item.get("file"), str) else None,
                                line=int(item["line"]) if isinstance(item.get("line"), int) else None,
                                detail=str(item["detail"]),
                            )
                        )
            tables.append(
                DbTableRecord(
                    pk=ma_bang,
                    schema=r["schema_ten"],
                    name=r["ten_bang"],
                    full_name=r["ten_day_du"],
                    kind=r["loai"],
                    source=r["nguon"],
                    file=r["tep_path"],
                    line_start=r["dong_bat_dau"],
                    line_end=r["dong_ket_thuc"],
                    description=r["mo_ta"],
                    node_id=r["nut_id"],
                    columns=tuple(cols_by_table.get(ma_bang, ())),
                    indexes=tuple(idxs_by_table.get(ma_bang, ())),
                    conflicts=tuple(conflicts),
                )
            )

        fk_rows = self.conn.execute(
            "SELECT fk.*, bs.ten_day_du AS src_table, cs.ten_cot AS src_col,"
            " bd.ten_day_du AS dst_table, cd.ten_cot AS dst_col, t.duong_dan_tuong_doi AS fk_file"
            " FROM db_khoa_ngoai fk"
            " JOIN db_cot cs ON cs.ma_cot = fk.ma_cot_nguon"
            " JOIN db_bang bs ON bs.ma_bang = cs.ma_bang"
            " JOIN db_cot cd ON cd.ma_cot = fk.ma_cot_dich"
            " JOIN db_bang bd ON bd.ma_bang = cd.ma_bang"
            " LEFT JOIN tep t ON t.ma_tep = fk.ma_tep"
            " ORDER BY fk.ma_fk"
        ).fetchall()
        foreign_keys = [
            DbForeignKeyRecord(
                pk=int(r["ma_fk"]),
                source_table=r["src_table"],
                source_column=r["src_col"],
                target_table=r["dst_table"],
                target_column=r["dst_col"],
                constraint_name=r["ten_rang_buoc"],
                on_delete=r["on_delete"],
                on_update=r["on_update"],
                file=r["fk_file"],
                line=r["dong"],
            )
            for r in fk_rows
        ]
        return DbSchemaSnapshot(tables=tables, foreign_keys=foreign_keys, enums=enums)
