"""Định danh nút (ADR 0005): `{rel_path}::{Qualified.Name}#{kind}`; nút tệp: `{rel_path}#file`."""
import hashlib
import re

from nexgraph_engine.core.schema.enums import NodeKind

REPOSITORY_ID = f".#{NodeKind.REPOSITORY.value}"
# Tệp tổng hợp chứa nút ngoài dự án không có `source_file` (thoả RB11); không phải tệp thật trên đĩa.
EXTERNAL_FILE = "__(graphify-external)"
# Tên hiển thị của tệp tổng hợp trên Kiến trúc/Bản đồ: không lộ tên nội bộ ra UI (ADR 0025).
EXTERNAL_LABEL = "Thư viện ngoài"

_UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_SHA256_RE = re.compile(r"[0-9a-f]{64}")


def is_valid_uuid(value: object) -> bool:
    """Kiểm chặt chuỗi UUID chuẩn 36 ký tự (8-4-4-4-12 hex), không nhận `../`, xuống dòng hay dạng lỏng (H-04)."""
    return isinstance(value, str) and _UUID_RE.fullmatch(value) is not None


def is_valid_sha256(value: object) -> bool:
    """Kiểm chặt chuỗi SHA-256 64 ký tự hex thường (khớp ràng buộc `tep.ma_bam`, gồm cả ZERO_SHA) (H-04)."""
    return isinstance(value, str) and _SHA256_RE.fullmatch(value) is not None


def node_id(rel_path: str, qualified_name: str, kind: NodeKind) -> str:
    return f"{rel_path}::{qualified_name}#{kind.value}"


def file_node_id(rel_path: str) -> str:
    return f"{rel_path}#{NodeKind.FILE.value}"


def directory_node_id(rel_path: str) -> str:
    return f"{rel_path}#{NodeKind.DIRECTORY.value}"


def membership_signature(files: list[str]) -> str:
    """Chữ ký thành viên của một cụm (như `.graphify_labels.json.sig`): SHA256 danh sách tệp đã sắp xếp."""
    return hashlib.sha256("\n".join(sorted(files)).encode("utf-8")).hexdigest()
