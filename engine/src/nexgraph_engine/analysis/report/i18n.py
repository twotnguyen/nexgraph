"""Dịch văn bản do Graphify sinh (câu hỏi gợi ý, lý do "bất ngờ") sang tiếng Việt ở lớp NexGraph.

Graphify là mã vendored: không sửa chuỗi trong `graphify/analyze.py`. Route/hàm của NexGraph nhận
`lang=vi|en` rồi hậu xử lý theo khoá chuỗi ở đây; chuỗi không khớp mẫu nào được giữ nguyên để bản
Graphify mới không làm vỡ báo cáo.
"""
from __future__ import annotations

import re

LANGS = ("vi", "en")

_FILE_CATEGORY = {"code": "mã", "doc": "tài liệu", "paper": "bài báo", "image": "ảnh"}

_QUESTIONS = (
    (re.compile(r"^What is the exact relationship between `(?P<a>.+?)` and `(?P<b>.+?)`\?$"),
     "Mối quan hệ chính xác giữa `{a}` và `{b}` là gì?"),
    (re.compile(r"^Edge tagged AMBIGUOUS \(relation: (?P<r>.*)\) - confidence is low\.$"),
     "Cạnh được gắn nhãn AMBIGUOUS (quan hệ: {r}) - độ tin cậy thấp."),
    (re.compile(r"^Why does `(?P<label>.+?)` connect `(?P<a>.+?)` to (?P<rest>.+)\?$"),
     "Vì sao `{label}` nối `{a}` với {rest}?"),
    (re.compile(r"^High betweenness centrality \((?P<score>.+?)\) - this node is a cross-community bridge\.$"),
     "Betweenness centrality cao ({score}) - nút này là cầu nối giữa các cộng đồng."),
    (re.compile(r"^Are the (?P<n>\d+) inferred relationships involving `(?P<label>.+?)` "
                r"\(e\.g\. with `(?P<a>.+?)` and `(?P<b>.+?)`\) actually correct\?$"),
     "{n} quan hệ suy luận liên quan tới `{label}` (ví dụ với `{a}` và `{b}`) có thực sự đúng không?"),
    (re.compile(r"^`(?P<label>.+?)` has (?P<n>\d+) INFERRED edges - "
                r"model-reasoned connections that need verification\.$"),
     "`{label}` có {n} cạnh INFERRED - các kết nối do mô hình suy ra, cần kiểm chứng."),
    (re.compile(r"^What connects (?P<labels>.+?) to the rest of the system\?$"),
     "Điều gì nối {labels} với phần còn lại của hệ thống?"),
    (re.compile(r"^(?P<n>\d+) weakly-connected nodes found - "
                r"(?P<reason>possible documentation gaps or missing edges|possible missing edges)\.$"),
     None),  # hai nhánh lý do, xử lý riêng bên dưới
    (re.compile(r"^Should `(?P<label>.+?)` be split into smaller, more focused modules\?$"),
     "Có nên tách `{label}` thành các mô-đun nhỏ hơn, tập trung hơn không?"),
    (re.compile(r"^Cohesion score (?P<score>.+?) - nodes in this community are weakly interconnected\.$"),
     "Độ gắn kết {score} - các nút trong cộng đồng này liên kết lỏng."),
)

_NO_SIGNAL = (
    "Not enough signal to generate questions. This usually means the corpus has no AMBIGUOUS edges, "
    "no bridge nodes, no INFERRED relationships, and all communities are tightly cohesive. "
    "Add more files or run with --mode deep to extract richer edges."
)
_NO_SIGNAL_VI = (
    "Không đủ tín hiệu để sinh câu hỏi. Điều này thường có nghĩa là corpus không có cạnh AMBIGUOUS, "
    "không có nút cầu nối, không có quan hệ INFERRED và mọi cộng đồng đều gắn kết chặt. "
    "Hãy thêm tệp hoặc chạy với --mode deep để trích xuất nhiều cạnh hơn."
)

_ISOLATED_REASONS = {
    "possible documentation gaps or missing edges": "có thể thiếu tài liệu hoặc thiếu cạnh",
    "possible missing edges": "nghi thiếu cạnh",
}

_WHY_EXACT = {
    "ambiguous connection - not explicitly stated in source":
        "kết nối AMBIGUOUS - không được nêu rõ trong mã nguồn",
    "inferred connection - not explicitly stated in source":
        "kết nối INFERRED - không được nêu rõ trong mã nguồn",
    "connects across different repos/directories": "nối các repo/thư mục khác nhau",
    "bridges separate communities": "bắc cầu giữa các cộng đồng riêng",
    "semantically similar concepts with no structural link":
        "khái niệm tương đồng ngữ nghĩa nhưng không có liên kết cấu trúc",
    "cross-file semantic connection": "kết nối ngữ nghĩa giữa các tệp",
}
_WHY_PATTERNS = (
    (re.compile(r"^crosses file types \((?P<a>[a-z]+) ↔ (?P<b>[a-z]+)\)$"),
     lambda m: f"vượt loại tệp ({_FILE_CATEGORY.get(m['a'], m['a'])} ↔ {_FILE_CATEGORY.get(m['b'], m['b'])})"),
    (re.compile(r"^peripheral node `(?P<a>.+?)` unexpectedly reaches hub `(?P<b>.+?)`$"),
     lambda m: f"nút ngoại vi `{m['a']}` bất ngờ chạm tới hub `{m['b']}`"),
    (re.compile(r"^Bridges graph structure \(betweenness=(?P<score>.+?)\)$"),
     lambda m: f"Bắc cầu cấu trúc đồ thị (betweenness={m['score']})"),
    (re.compile(r"^Bridges community (?P<a>\d+) → community (?P<b>\d+)$"),
     lambda m: f"Bắc cầu cộng đồng {m['a']} → cộng đồng {m['b']}"),
)

# Cảnh báo của /report (banner trong tab Báo cáo): câu cố định, chọn theo `lang` (MIN-45b (1)).
_WARNINGS = {
    "benchmark_failed": (
        "Không chạy được benchmark của báo cáo ({detail})",
        "Could not run the report benchmark ({detail})",
    ),
    "benchmark_error": (
        "Benchmark trả lỗi: {detail}",
        "Benchmark returned an error: {detail}",
    ),
}


def warning_text(key: str, lang: str, **params: str) -> str:
    """Câu cảnh báo của báo cáo theo `lang`; `vi` giữ nguyên câu cũ (tương thích)."""
    vi, en = _WARNINGS[key]
    return (vi if lang == "vi" else en).format(**params)


def community_label(name: str, lang: str) -> str:
    """Chuẩn hoá nhãn cụm theo `lang` ở tầng hiển thị (MIN-51b, P1-REPORT-POLISH).

    CSDL có thể lưu tên Việt (`Cụm quanh X`, `Cộng đồng N`, `Khác`) hoặc tên mặc định từ pipeline
    (`Community N`). Trả tên Việt sạch cho `vi` và tên Anh cho `en`.
    """
    if lang == "vi":
        for en, vi in (("Cluster around ", "Cụm quanh "), ("Community ", "Cộng đồng ")):
            if name.startswith(en):
                return vi + name[len(en):]
        return "Khác" if name == "Other" else name
    if lang != "en":
        return name
    for vi, en in (("Cụm quanh ", "Cluster around "), ("Cộng đồng ", "Community ")):
        if name.startswith(vi):
            return en + name[len(vi):]
    return "Other" if name == "Khác" else name


_LONG_FLOAT = re.compile(r"\b\d+\.\d{4,}\b")
_BRIDGE_QUESTION_EN = re.compile(r"^Why does `(?P<label>.+?)` connect `(?P<a>.+?)` to (?P<rest>.+)\?$")
_BACKTICK_ITEM = re.compile(r"`[^`]+`")
_MAX_BRIDGE_COMMUNITIES = 3


def _round_long_floats(text: str | None) -> str | None:
    """Làm tròn số thực quá dài (>= 4 chữ số thập phân, vd 0.053821800090456805 → 0.05)."""
    if not text:
        return text
    return _LONG_FLOAT.sub(lambda m: f"{float(m.group(0)):.2f}", text)


def _compact_bridge_rest(rest: str, lang: str) -> str:
    items = _BACKTICK_ITEM.findall(rest)
    if len(items) <= _MAX_BRIDGE_COMMUNITIES + 1:
        return rest
    shown = ", ".join(items[:_MAX_BRIDGE_COMMUNITIES])
    extra = len(items) - _MAX_BRIDGE_COMMUNITIES
    suffix = f" và {extra} cộng đồng khác" if lang == "vi" else f" and {extra} other communities"
    return shown + suffix


def check_lang(lang: str | None, default: str) -> str:
    """Chuẩn hoá `lang` của route; None giữ hành vi cũ của route đó."""
    value = default if lang is None else lang
    if value not in LANGS:
        raise ValueError(f"lang phải là 'vi' hoặc 'en', nhận {value!r}")
    return value


def _translate_question(text: str | None) -> str | None:
    if text is None:
        return None
    if text == _NO_SIGNAL:
        return _NO_SIGNAL_VI
    for pattern, template in _QUESTIONS:
        match = pattern.match(text)
        if match is None:
            continue
        if template is None:  # isolated_nodes: lý do có hai nhánh
            reason = _ISOLATED_REASONS.get(match["reason"])
            if reason is None:
                return _round_long_floats(text)
            return f"Có {match['n']} nút ít kết nối - {reason}."
        groups = match.groupdict()
        if "rest" in groups:
            groups["rest"] = _compact_bridge_rest(groups["rest"], "vi")
        if "score" in groups:
            groups["score"] = _round_long_floats(groups["score"]) or groups["score"]
        return template.format(**groups)
    return _round_long_floats(text)


def _translate_why(text: str) -> str:
    parts = []
    for segment in text.split("; "):
        translated = _WHY_EXACT.get(segment)
        if translated is None:
            for pattern, render in _WHY_PATTERNS:
                match = pattern.match(segment)
                if match is not None:
                    translated = render(match)
                    break
        parts.append(translated if translated is not None else segment)
    return "; ".join(parts)


def _compact_en_question(text: str | None) -> str | None:
    if not text:
        return text
    m = _BRIDGE_QUESTION_EN.match(text)
    if m is not None:
        rest = _compact_bridge_rest(m["rest"], "en")
        if rest != m["rest"]:
            text = f"Why does `{m['label']}` connect `{m['a']}` to {rest}?"
    return _round_long_floats(text)


def translate_questions(items: list[dict], lang: str) -> list[dict]:
    if lang != "vi":
        return [
            {
                **item,
                "question": _compact_en_question(item.get("question")),
                "why": _round_long_floats(item.get("why")) if item.get("why") else item.get("why", ""),
            }
            for item in items
        ]
    out = []
    for item in items:
        why = item.get("why") or ""
        why_vi = _translate_question(why) if why else why
        if why_vi == why and why:
            why_vi = _round_long_floats(_translate_why(why)) or ""
        out.append({**item, "question": _translate_question(item.get("question")), "why": why_vi})
    return out


def translate_surprising(items: list[dict], lang: str) -> list[dict]:
    if lang != "vi":
        return items
    return [{**item, "why": _translate_why(item["why"]) if item.get("why") else item.get("why", "")}
            for item in items]
