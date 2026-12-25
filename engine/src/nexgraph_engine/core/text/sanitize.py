"""Thoát ký tự điều khiển / Bidi / zero-width / variation selectors cho tên hiển thị gửi model (G008/J02).

Chỉ dùng thư viện chuẩn Python để dùng chung mọi tầng mà không tạo phụ thuộc ngược hay vòng.
"""
from __future__ import annotations

import re

# Bidi overrides/isolates/marks: U+202A–U+202E, U+2066–U+2069, U+200E–U+200F, U+061C
# Zero-width: U+200B–U+200D, U+FEFF
# C0/C1 control chars: U+0000–U+001F, U+007F–U+009F
# Variation selectors: U+FE00–U+FE0F, U+E0100–U+E01EF
_SPOOFABLE_CHAR_RE = re.compile(
    "["
    "\u0000-\u001f"
    "\u007f-\u009f"
    "\u061c"
    "\u200b-\u200f"
    "\u202a-\u202e"
    "\u2066-\u2069"
    "\ufe00-\ufe0f"
    "\ufeff"
    "\U000e0100-\U000e01ef"
    "]"
)


def _format_escape(match: re.Match[str]) -> str:
    return f"\\u{{{ord(match.group(0)):04X}}}"


def escape_display_identifier(value: str) -> str:
    """Thoát ký tự Bidi / zero-width / C0 / C1 / variation selectors thành `\\u{XXXX}`.

    Văn bản sạch không chứa các ký tự trên được giữ nguyên 100% (`out == value`).
    Chỉ áp dụng cho tên hiển thị (symbol/community/flow/label), KHÔNG áp dụng cho
    thân đoạn mã (`\\n`, `\\t`) hay ID thật dùng để tra cứu SQLite.
    """
    if not value or not _SPOOFABLE_CHAR_RE.search(value):
        return value
    return _SPOOFABLE_CHAR_RE.sub(_format_escape, value)
