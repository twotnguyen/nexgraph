"""Tách định danh và chuẩn hoá truy vấn cho tìm kiếm FTS5 (camelCase, PascalCase, snake_case, kebab-case, viết tắt, chữ số, CJK)."""
from __future__ import annotations

import re
import unicodedata

_SEPARATORS = re.compile(r"[\W_]+", re.UNICODE)
_LINE_ANCHOR_RE = re.compile(r"(?:^|(?<=[\s(\"'`]))([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+):(\d+)(?:-\d+)?")
_KIND_SUFFIX_RE = re.compile(r"#(?:file|class|function|method|module|test|widget|screen|route|document|concept|type|variable|table|resource|config_key|mixin|enum|extension|package|directory|repository)$")
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")


def _fold_ascii(text: str) -> str:
    folded = text.replace("đ", "d").replace("Đ", "D")
    decomposed = unicodedata.normalize("NFKD", folded)
    return "".join(ch for ch in decomposed if not unicodedata.combining(ch)).lower()


def _split_camel(segment: str) -> list[str]:
    parts: list[str] = []
    start = 0
    for i in range(1, len(segment)):
        prev, cur = segment[i - 1], segment[i]
        boundary = (
            (prev.islower() and cur.isupper())
            or (prev.isalpha() and cur.isdigit())
            or (prev.isdigit() and cur.isalpha())
            # "HTTPServer": ranh giới đứng trước chữ hoa cuối của chuỗi viết tắt khi chữ sau nó là chữ thường
            or (prev.isupper() and cur.isupper() and i + 1 < len(segment) and segment[i + 1].islower())
        )
        if boundary:
            parts.append(segment[start:i])
            start = i
    parts.append(segment[start:])
    return [p.lower() for p in parts if p]


def _segment_cjk(segment: str) -> list[str]:
    if not _CJK_RE.search(segment):
        return [segment]
    try:
        import jieba
    except ImportError:
        return [segment]
    tokens = [tok.strip() for tok in jieba.cut_for_search(segment) if tok.strip()]
    return tokens or [segment]


def split_identifier(name: str) -> list[str]:
    """Tách một định danh thành các từ con hạ chữ thường theo snake_case, camelCase, chữ số và CJK."""
    out: list[str] = []
    for raw_seg in _SEPARATORS.split(name):
        if not raw_seg:
            continue
        for seg in _segment_cjk(raw_seg):
            out.extend(_split_camel(seg))
    return out


def _compound_forms(name: str) -> list[str]:
    """Sinh dạng ghép liền (vd. `auth_service` → `authservice`) để khớp chéo camelCase/snake_case trong FTS5."""
    cleaned = _KIND_SUFFIX_RE.sub("", name or "")
    out: list[str] = []
    for raw_seg in re.split(r"[\s/\\:.\-()\[\]{}<>,;]+", cleaned):
        if not raw_seg:
            continue
        parts = split_identifier(raw_seg)
        if len(parts) >= 2:
            joined = "".join(parts)
            if len(joined) >= 3:
                out.append(joined)
    return out


def search_keywords(label: str, qualified_name: str, signature: str = "") -> str:
    """Từ khoá của một nút cho cột `tu_khoa` của `nut_fts`.

    Gồm: các phần đã tách `camelCase`/`snake_case` của nhãn, tên đầy đủ và chữ ký (nếu có),
    dạng ghép liền không dấu ngăn để khớp chéo giữa `auth_service` và `AuthService`,
    cùng bản bỏ dấu cho định danh có dấu tiếng Việt. Luôn bỏ trùng và giữ thứ tự.
    """
    seen: dict[str, None] = {}
    cleaned_qname = _KIND_SUFFIX_RE.sub("", qualified_name or "")
    sources = (label or "", cleaned_qname, signature or "")
    for src in sources:
        for word in split_identifier(src):
            seen.setdefault(word)
            folded = _fold_ascii(word)
            if folded and folded != word:
                seen.setdefault(folded)
    for src in (label or "", cleaned_qname):
        for form in _compound_forms(src):
            seen.setdefault(form)
            folded = _fold_ascii(form)
            if folded and folded != form:
                seen.setdefault(folded)
    return " ".join(seen)


def query_tokens(query: str) -> list[str]:
    """Trích danh sách token đã chuẩn hoá từ câu truy vấn tự nhiên hoặc tên ký hiệu."""
    if not query:
        return []
    # Bỏ hậu tố `:dòng` trên line anchor để số dòng không làm nhiễu từ khoá FTS5.
    stripped = _LINE_ANCHOR_RE.sub(lambda m: m.group(1), query)
    stripped = _KIND_SUFFIX_RE.sub("", stripped)
    seen: dict[str, None] = {}
    for raw in _SEPARATORS.split(stripped):
        if not raw:
            continue
        for seg in _segment_cjk(raw):
            parts = _split_camel(seg)
            if len(parts) >= 2:
                low = seg.lower()
                if low:
                    seen.setdefault(low)
            for p in parts:
                seen.setdefault(p)
    return list(seen)


def normalize_query(query: str) -> str:
    """Chuẩn hoá câu truy vấn thành chuỗi tìm kiếm tách rõ `camelCase`/`snake_case` cho FTS5."""
    return " ".join(query_tokens(query))

