"""H07 & P0-20: Truy vấn hai trục thời gian nửa mở `[valid_at, invalid_at)` × `[known_at, expired_at)` và bộ lọc DNF an toàn."""
from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

# P0-20: Khoá hệ thống bất biến — input lọc từ người dùng hoặc MCP không bao giờ được đổi tên hay ghi đè.
MEMORY_RESERVED_KEYS: frozenset[str] = frozenset({
    "id",
    "loai",
    "kind",
    "noi_dung",
    "text",
    "node_ids",
    "node_ids_json",
    "ket_qua",
    "outcome",
    "tao_luc",
    "created_at",
    "known_at",
    "nguon",
    "source",
    "valid_at",
    "valid_from_commit",
    "invalid_at",
    "expired_at",
    "superseded_by",
    "trang_thai",
    "status",
    "as_of",
    "shared",
    "project_id",
    "rel_path",
    "content_digest",
})

_TEMPORAL_FIELD_COLUMNS: dict[str, str] = {
    "valid_at": "valid_at",
    "invalid_at": "invalid_at",
    "created_at": "tao_luc",
    "known_at": "tao_luc",
    "expired_at": "expired_at",
}

_ALLOWED_OPS: frozenset[str] = frozenset({
    "=",
    "!=",
    "<>",
    ">",
    "<",
    ">=",
    "<=",
    "IS NULL",
    "IS NOT NULL",
})


@dataclass(frozen=True)
class DateFilter:
    """Một điều kiện lọc trên trục thời gian của `ky_uc`."""

    field: str
    op: str
    value: int | None = None


def coerce_epoch(value: int | float | datetime | str | None) -> int | None:
    """Chuẩn hoá mốc thời gian về epoch giây (`int`); từ chối `bool`, `NaN`, `Infinity`."""
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("Mốc thời gian không được là boolean")
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=UTC)
        return int(dt.timestamp())
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            raise ValueError("Mốc thời gian phải là số hữu hạn")
        return int(value)
    if isinstance(value, str):
        cleaned = value.strip()
        if not cleaned:
            return None
        try:
            return int(cleaned)
        except ValueError:
            pass
        try:
            dt = datetime.fromisoformat(cleaned.replace("Z", "+00:00"))
        except ValueError as exc:
            raise ValueError(f"Mốc thời gian không hợp lệ: {value!r}") from exc
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return int(dt.timestamp())
    raise ValueError(f"Kiểu mốc thời gian không hợp lệ: {type(value).__name__}")


def _parse_date_filter(raw: DateFilter | Mapping[str, Any]) -> DateFilter:
    if isinstance(raw, DateFilter):
        field = raw.field
        op = raw.op
        val = raw.value
    elif isinstance(raw, Mapping):
        field = str(raw.get("field") or "").strip()
        op = str(raw.get("op") or "").strip().upper()
        val = raw.get("value")
    else:
        raise ValueError("Điều kiện lọc thời gian phải là DateFilter hoặc dict")

    if field not in _TEMPORAL_FIELD_COLUMNS:
        raise ValueError(f"Trường lọc thời gian không được phép: {field!r}")
    if op not in _ALLOWED_OPS:
        raise ValueError(f"Toán tử lọc thời gian không hợp lệ: {op!r}")

    if op in ("IS NULL", "IS NOT NULL"):
        if val is not None:
            raise ValueError(f"Toán tử {op} không nhận value")
        return DateFilter(field=field, op=op, value=None)

    coerced = coerce_epoch(val)
    if coerced is None:
        raise ValueError(f"Toán tử {op} yêu cầu value hợp lệ")
    return DateFilter(field=field, op=op, value=coerced)


def build_dnf_sql(
    dnf: Sequence[Sequence[DateFilter | Mapping[str, Any]]] | None,
    *,
    param_prefix: str = "dnf",
) -> tuple[str, dict[str, Any]]:
    """Dựng mệnh đề SQLite DNF `(branch_0 OR branch_1 ...)` với tham số riêng `:prefix_{i}_{j}`.

    - Tập rỗng (`None`, `[]`, `[[]]`) là no-op `("", {})`.
    - Bảo toàn `MEMORY_RESERVED_KEYS`: `param_prefix` không được trùng khoá hệ thống,
      mọi cột được ánh xạ qua whitelist `_TEMPORAL_FIELD_COLUMNS`, mỗi nhánh dùng tham số riêng.
    """
    if not param_prefix or not param_prefix.isidentifier() or param_prefix in MEMORY_RESERVED_KEYS:
        raise ValueError(f"Tiền tố tham số không hợp lệ hoặc trùng khoá hệ thống: {param_prefix!r}")
    if not dnf:
        return "", {}

    or_clauses: list[str] = []
    params: dict[str, Any] = {}
    for i, raw_branch in enumerate(dnf):
        if not raw_branch:
            continue
        and_clauses: list[str] = []
        for j, raw_cond in enumerate(raw_branch):
            flt = _parse_date_filter(raw_cond)
            col = _TEMPORAL_FIELD_COLUMNS[flt.field]
            if flt.op in ("IS NULL", "IS NOT NULL"):
                and_clauses.append(f"{col} {flt.op}")
            else:
                pname = f"{param_prefix}_{i}_{j}"
                if pname in MEMORY_RESERVED_KEYS:
                    raise ValueError(f"Tên tham số trùng khoá hệ thống: {pname!r}")
                and_clauses.append(f"{col} {flt.op} :{pname}")
                params[pname] = flt.value
        if and_clauses:
            or_clauses.append("(" + " AND ".join(and_clauses) + ")")

    if not or_clauses:
        return "", {}
    if len(or_clauses) == 1:
        return or_clauses[0], params
    return "(" + " OR ".join(or_clauses) + ")", params


def build_bitemporal_clauses(
    *,
    as_of: int | float | datetime | str | None = None,
    known_at: int | float | datetime | str | None = None,
    include_history: bool = False,
) -> tuple[str, dict[str, Any]]:
    """Dựng điều kiện SQLite cho truy vấn hai trục thời gian nửa mở `[valid_at, invalid_at)` × `[known_at, expired_at)`.

    Hai nhánh DNF dùng tham số hoàn toàn độc lập (`bt_b1_*` và `bt_b2_*`) để không trùng hoặc ghi đè lẫn nhau.
    - Nhánh 1: Bản ghi đã được biết tại `known_at` và chưa hết hạn giao dịch (`expired_at IS NULL OR known_at < expired_at`).
    - Nhánh 2: Bản ghi đã bị thay thế (`superseded_by IS NOT NULL` tại `expired_at <= known_at`), nhưng `as_of`
      nằm trong khoảng hiệu lực lịch sử nửa mở `[valid_at, invalid_at)`.
    - Bản ghi cũ thiếu `valid_at` (`valid_at IS NULL`) vẫn đi qua được điều kiện nhưng được gắn dấu không xác định ở tầng trả về.
    """
    as_of_ts = coerce_epoch(as_of)
    known_ts = coerce_epoch(known_at)

    if as_of_ts is None and known_ts is None:
        if include_history:
            return "", {}
        return "trang_thai <> 'het_hieu_luc'", {}

    params: dict[str, Any] = {}
    if known_ts is not None and as_of_ts is not None:
        params.update({
            "bt_b1_known": known_ts,
            "bt_b1_expired_lt": known_ts,
            "bt_b1_as_of": as_of_ts,
            "bt_b1_invalid_lt": as_of_ts,
            "bt_b2_known": known_ts,
            "bt_b2_expired_ge": known_ts,
            "bt_b2_as_of": as_of_ts,
            "bt_b2_invalid_lt": as_of_ts,
        })
        branch_1 = (
            "(tao_luc <= :bt_b1_known"
            " AND (expired_at IS NULL OR :bt_b1_expired_lt < expired_at)"
            " AND (valid_at IS NULL OR valid_at <= :bt_b1_as_of)"
            " AND (superseded_by IS NOT NULL OR invalid_at IS NULL OR :bt_b1_invalid_lt < invalid_at))"
        )
        branch_2 = (
            "(tao_luc <= :bt_b2_known"
            " AND expired_at IS NOT NULL"
            " AND :bt_b2_expired_ge >= expired_at"
            " AND superseded_by IS NOT NULL"
            " AND (valid_at IS NULL OR valid_at <= :bt_b2_as_of)"
            " AND (invalid_at IS NULL OR :bt_b2_invalid_lt < invalid_at))"
        )
        return f"({branch_1} OR {branch_2})", params

    if known_ts is not None:
        params["bt_b1_known"] = known_ts
        if include_history:
            return "tao_luc <= :bt_b1_known", params
        params["bt_b1_expired_lt"] = known_ts
        return "(tao_luc <= :bt_b1_known AND (expired_at IS NULL OR :bt_b1_expired_lt < expired_at))", params

    # Chỉ truyền as_of (dùng tri thức hiện tại của hệ thống)
    assert as_of_ts is not None
    params.update({
        "bt_b1_as_of": as_of_ts,
        "bt_b1_invalid_lt": as_of_ts,
        "bt_b2_as_of": as_of_ts,
        "bt_b2_invalid_lt": as_of_ts,
    })
    branch_1 = (
        "(expired_at IS NULL"
        " AND (valid_at IS NULL OR valid_at <= :bt_b1_as_of)"
        " AND (invalid_at IS NULL OR :bt_b1_invalid_lt < invalid_at))"
    )
    branch_2 = (
        "(expired_at IS NOT NULL"
        " AND superseded_by IS NOT NULL"
        " AND (valid_at IS NULL OR valid_at <= :bt_b2_as_of)"
        " AND (invalid_at IS NULL OR :bt_b2_invalid_lt < invalid_at))"
    )
    return f"({branch_1} OR {branch_2})", params


def matches_bitemporal(
    row: Mapping[str, Any],
    *,
    as_of: int | float | datetime | str | None = None,
    known_at: int | float | datetime | str | None = None,
    include_history: bool = False,
) -> bool:
    """Đánh giá cùng quy tắc hai trục thời gian trên một bản ghi dict (dùng cho kiểm thử/kiểm chứng)."""
    as_of_ts = coerce_epoch(as_of)
    known_ts = coerce_epoch(known_at)
    if as_of_ts is None and known_ts is None:
        return include_history or row.get("trang_thai", "hieu_luc") != "het_hieu_luc"

    tao_luc = int(row["tao_luc"])
    valid_at = row.get("valid_at")
    invalid_at = row.get("invalid_at")
    expired_at = row.get("expired_at")
    superseded_by = row.get("superseded_by")

    if known_ts is not None and as_of_ts is not None:
        b1 = (
            tao_luc <= known_ts
            and (expired_at is None or known_ts < int(expired_at))
            and (valid_at is None or int(valid_at) <= as_of_ts)
            and (superseded_by is not None or invalid_at is None or as_of_ts < int(invalid_at))
        )
        b2 = (
            tao_luc <= known_ts
            and expired_at is not None
            and known_ts >= int(expired_at)
            and superseded_by is not None
            and (valid_at is None or int(valid_at) <= as_of_ts)
            and (invalid_at is None or as_of_ts < int(invalid_at))
        )
        return b1 or b2

    if known_ts is not None:
        if include_history:
            return tao_luc <= known_ts
        return tao_luc <= known_ts and (expired_at is None or known_ts < int(expired_at))

    assert as_of_ts is not None
    b1 = (
        expired_at is None
        and (valid_at is None or int(valid_at) <= as_of_ts)
        and (invalid_at is None or as_of_ts < int(invalid_at))
    )
    b2 = (
        expired_at is not None
        and superseded_by is not None
        and (valid_at is None or int(valid_at) <= as_of_ts)
        and (invalid_at is None or as_of_ts < int(invalid_at))
    )
    return b1 or b2
