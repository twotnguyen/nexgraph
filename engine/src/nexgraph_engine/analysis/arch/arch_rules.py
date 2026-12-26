"""Đánh giá luật kiến trúc khai báo (`B09`) và đối chiếu mốc vi phạm (`B10`).

Thiết kế cho tầng `analysis.arch` (chỉ import `analysis.policy`, `core`, `storage`; 0 vòng phụ thuộc):
- Không bao giờ thực thi tệp cấu hình/JS của dự án.
- Tự kiểm tra ReDoS (nested quantifiers, overlapping alternation, adjacent unbounded quantifiers)
  cho 100% biểu thức chính quy ở cả `allowed`, `forbidden`, `required`, `orphan`, `reachable`
  trước khi biên dịch `re.compile` (fail-closed).
- Hỗ trợ đủ 5 loại luật (`allowed`, `forbidden`, `required`, `orphan`, `reachable`) + `thresholds`.
- Sinh `stable_id` bền qua đổi dòng và kết quả đủ 3 cấp (`file`, `folder`, `block`) kèm `evidence_path`/`evidence_edges`.
- Đối chiếu baseline (`moc_vi_pham_kien_truc`): gắn `rule_set_hash` + `scope_digest` + `scope`;
  vô hiệu hóa (`invalidated=True`, `stale=True`, `invalidatedReason=...`) khi đổi luật hoặc thu hẹp phạm vi.
- Tôn trọng `SourcePolicy` khi chạy cho ngữ cảnh mô hình AI.
"""
from __future__ import annotations

import hashlib
import json
import posixpath
import re
import sqlite3
from collections import Counter, defaultdict, deque
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from typing import Any, Literal

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.core.ids import EXTERNAL_FILE
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.storage.store.app_prefs_store import AppPrefsStore

ArchRuleKind = Literal["allowed", "forbidden", "required", "orphan", "reachable"]
ArchRuleGranularity = Literal["file", "folder", "block"]
ArchRuleSeverity = Literal["error", "warning", "info"]

VALID_RULE_KINDS = frozenset({"allowed", "forbidden", "required", "orphan", "reachable"})
VALID_GRANULARITIES: tuple[ArchRuleGranularity, ...] = ("file", "folder", "block")
VALID_SEVERITIES = frozenset({"error", "warning", "info"})

DEFAULT_DEPENDENCY_EDGE_TYPES: tuple[str, ...] = (
    EdgeType.IMPORTS.value,
    EdgeType.CALLS.value,
    EdgeType.INHERITS.value,
    EdgeType.IMPLEMENTS.value,
    EdgeType.REFERENCES.value,
    EdgeType.USES_TYPE.value,
    EdgeType.DEPENDS_ON.value,
    EdgeType.COMPOSES.value,
    EdgeType.NAVIGATES_TO.value,
    EdgeType.HTTP_CALLS.value,
)

_FORBIDDEN_CODE_KEYS = frozenset({
    "script", "js", "javascript", "eval", "exec", "command", "shell",
    "code_exec", "handler", "callback", "fn", "function", "predicate",
})

_MAX_REGEX_LEN = 512
_MAX_REGEX_DEPTH = 16
_MAX_REPEAT_BOUND = 200
_MAX_INDIRECT_PATH_LEN = 12
_MAX_EVIDENCE_EDGES = 50


# -------------------------------------------------------------------------------------------------
# Bộ kiểm tra an toàn Regex chống ReDoS (chạy trước khi gọi `re.compile`, fail-closed)
# -------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class _CharClassSummary:
    """Tóm tắt tập ký tự có thể khớp ở đầu một nhánh để phát hiện chồng lấn dưới vòng lặp."""

    wildcard: bool = False
    chars: frozenset[int] = frozenset()
    negated: bool = False
    digits: bool = False
    word: bool = False
    space: bool = False

    def overlaps(self, other: _CharClassSummary) -> bool:
        if self.wildcard or other.wildcard or self.negated or other.negated:
            return True
        if self.word and (other.word or other.digits or any(_is_word_ord(c) for c in other.chars)):
            return True
        if other.word and (self.digits or any(_is_word_ord(c) for c in self.chars)):
            return True
        if self.digits and (other.digits or any(48 <= c <= 57 for c in other.chars)):
            return True
        if other.digits and any(48 <= c <= 57 for c in self.chars):
            return True
        if self.space and (other.space or any(chr(c).isspace() for c in other.chars)):
            return True
        if other.space and any(chr(c).isspace() for c in self.chars):
            return True
        return bool(self.chars & other.chars)

    def merge(self, other: _CharClassSummary) -> _CharClassSummary:
        if self.wildcard or other.wildcard:
            return _CharClassSummary(wildcard=True)
        return _CharClassSummary(
            wildcard=False,
            chars=self.chars | other.chars,
            negated=self.negated or other.negated,
            digits=self.digits or other.digits,
            word=self.word or other.word,
            space=self.space or other.space,
        )


def _is_word_ord(code: int) -> bool:
    ch = chr(code)
    return ch.isalnum() or ch == "_"


@dataclass(frozen=True)
class _AtomInfo:
    has_quantifier: bool
    star_height: int
    can_match_empty: bool
    unbounded_or_multi_repeat: bool
    first_chars: _CharClassSummary


class _RegexSafetyParser:
    """Bộ phân tích cú pháp regex xác định star-height, lặp chồng lấn và ReDoS trước khi compile."""

    def __init__(self, pattern: str) -> None:
        self.pattern = pattern
        self.n = len(pattern)
        self.pos = 0

    def parse(self) -> None:
        self._parse_alternation(depth=0)
        if self.pos != self.n:
            raise ValueError(f"Cú pháp regex dư ký tự tại vị trí {self.pos}")

    def _parse_alternation(self, *, depth: int) -> tuple[bool, int, bool, _CharClassSummary, bool]:
        if depth > _MAX_REGEX_DEPTH:
            raise ValueError(f"Độ lồng ngoặc regex vượt quá {_MAX_REGEX_DEPTH}")
        branches: list[tuple[bool, int, bool, _CharClassSummary, bool]] = []
        while True:
            branches.append(self._parse_concat(depth=depth))
            if self.pos < self.n and self.pattern[self.pos] == "|":
                self.pos += 1
                continue
            break
        has_quant = any(b[0] for b in branches)
        max_star = max((b[1] for b in branches), default=0)
        can_empty = any(b[2] for b in branches)
        merged_first = _CharClassSummary()
        for b in branches:
            merged_first = merged_first.merge(b[3])
        has_backref = any(b[4] for b in branches)
        self._check_alternation_branches(branches)
        return has_quant, max_star, can_empty, merged_first, has_backref

    @staticmethod
    def _check_alternation_branches(
        branches: list[tuple[bool, int, bool, _CharClassSummary, bool]],
    ) -> None:
        # Lưu các thông tin cần thiết để kiểm tra khi nhóm bọc ngoài được lặp (`max_rep > 1`).
        return None

    def _parse_concat(self, *, depth: int) -> tuple[bool, int, bool, _CharClassSummary, bool]:
        atoms: list[_AtomInfo] = []
        has_backref = False
        while self.pos < self.n:
            ch = self.pattern[self.pos]
            if ch in "|)":
                break
            atom, atom_backref = self._parse_piece(depth=depth)
            if atom_backref:
                has_backref = True
            atoms.append(atom)

        # Kiểm tra 2 quantifier kề nhau có khả năng ăn ký tự chồng lấn: vd `.*.*`, `\w+\w+`, `a+a+`.
        for idx in range(len(atoms) - 1):
            left, right = atoms[idx], atoms[idx + 1]
            if (
                left.unbounded_or_multi_repeat
                and right.unbounded_or_multi_repeat
                and left.first_chars.overlaps(right.first_chars)
            ):
                raise ValueError("Hai quantifier liên tiếp khớp tập ký tự chồng lấn (nguy cơ ReDoS bậc hai)")

        has_quant = any(a.has_quantifier for a in atoms)
        max_star = max((a.star_height for a in atoms), default=0)
        can_empty = all(a.can_match_empty for a in atoms) if atoms else True
        first_chars = _CharClassSummary()
        for a in atoms:
            first_chars = first_chars.merge(a.first_chars)
            if not a.can_match_empty:
                break
        return has_quant, max_star, can_empty, first_chars, has_backref

    def _parse_piece(self, *, depth: int) -> tuple[_AtomInfo, bool]:
        atom_has_quant, atom_star, atom_empty, atom_first, atom_is_group, atom_branches, atom_backref = (
            self._parse_atom(depth=depth)
        )
        quant = self._parse_quantifier()
        if quant is None:
            return (
                _AtomInfo(
                    has_quantifier=atom_has_quant,
                    star_height=atom_star,
                    can_match_empty=atom_empty,
                    unbounded_or_multi_repeat=False,
                    first_chars=atom_first,
                ),
                atom_backref,
            )

        min_rep, max_rep = quant
        is_multi = max_rep is None or max_rep > 1
        if is_multi:
            if atom_backref:
                raise ValueError("Backreference bên trong phần lặp có nguy cơ ReDoS")
            if atom_has_quant or atom_star >= 1:
                raise ValueError("Quantifier lồng nhau (star-height >= 2) có nguy cơ ReDoS")
            if atom_empty:
                raise ValueError("Biểu thức con có thể khớp chuỗi rỗng nằm trong quantifier lặp (nguy cơ ReDoS)")
            if atom_is_group and len(atom_branches) > 1:
                for i in range(len(atom_branches)):
                    if atom_branches[i][0] or atom_branches[i][2]:
                        raise ValueError("Nhánh luân phiên chứa quantifier hoặc rỗng nằm trong vòng lặp (ReDoS)")
                    for j in range(i + 1, len(atom_branches)):
                        if atom_branches[i][3].overlaps(atom_branches[j][3]):
                            raise ValueError("Các nhánh luân phiên chồng lấn nằm trong vòng lặp (nguy cơ ReDoS)")
            next_star = max(1, atom_star + 1)
        else:
            # `?` hoặc `{0,1}` chỉ lặp tối đa 1 lần: chỉ chặn nếu bên trong đã có star-height >= 2.
            if atom_star >= 2:
                raise ValueError("Quantifier lồng nhau (star-height >= 2) có nguy cơ ReDoS")
            next_star = max(1, atom_star)

        return (
            _AtomInfo(
                has_quantifier=True,
                star_height=next_star,
                can_match_empty=(min_rep == 0) or atom_empty,
                unbounded_or_multi_repeat=is_multi,
                first_chars=atom_first,
            ),
            atom_backref,
        )

    def _parse_atom(
        self, *, depth: int,
    ) -> tuple[bool, int, bool, _CharClassSummary, bool, list[tuple[bool, int, bool, _CharClassSummary, bool]], bool]:
        if self.pos >= self.n:
            raise ValueError("Regex kết thúc bất ngờ")
        ch = self.pattern[self.pos]
        if ch in "*+?":
            raise ValueError(f"Quantifier '{ch}' không có biểu thức đứng trước")
        if ch == "{":
            if self._looks_like_quantifier_brace():
                raise ValueError("Quantifier '{...}' không có biểu thức đứng trước")
            self.pos += 1
            return False, 0, False, _CharClassSummary(chars=frozenset({ord("{")})), False, [], False
        if ch == "(":
            return self._parse_group(depth=depth)
        if ch == "[":
            cs = self._parse_char_class()
            return False, 0, False, cs, False, [], False
        if ch == ".":
            self.pos += 1
            return False, 0, False, _CharClassSummary(wildcard=True), False, [], False
        if ch in "^$":
            self.pos += 1
            return False, 0, True, _CharClassSummary(), False, [], False
        if ch == "\\":
            return self._parse_escape()
        self.pos += 1
        return False, 0, False, _CharClassSummary(chars=frozenset({ord(ch)})), False, [], False

    def _consume_group_prefix(
        self,
    ) -> tuple[
        bool,
        tuple[bool, int, bool, _CharClassSummary, bool, list[tuple[bool, int, bool, _CharClassSummary, bool]], bool] | None,
    ]:
        if not (self.pos < self.n and self.pattern[self.pos] == "?"):
            return False, None
        self.pos += 1
        if self.pos >= self.n:
            raise ValueError("Nhóm regex '(?' chưa hoàn chỉnh")
        nxt = self.pattern[self.pos]
        if nxt == ":":
            self.pos += 1
            return False, None
        if nxt in ("=", "!"):
            self.pos += 1
            return True, None
        if nxt == "<":
            self.pos += 1
            if self.pos < self.n and self.pattern[self.pos] in ("=", "!"):
                self.pos += 1
                return True, None
            self._skip_until(">", "Nhóm regex '(?P<...>' chưa đóng")
            return False, None
        if nxt == "P":
            return self._consume_named_p_group()
        if nxt == "#":
            self.pos += 1
            self._skip_until(")", "Comment regex '(?#...' chưa đóng")
            return False, (False, 0, True, _CharClassSummary(), False, [], False)
        while self.pos < self.n and self.pattern[self.pos] not in ":)":
            self.pos += 1
        if self.pos >= self.n:
            raise ValueError("Nhóm flag regex chưa đóng")
        if self.pattern[self.pos] == ")":
            self.pos += 1
            return False, (False, 0, True, _CharClassSummary(), False, [], False)
        self.pos += 1
        return False, None

    def _skip_until(self, target: str, err_msg: str) -> None:
        while self.pos < self.n and self.pattern[self.pos] != target:
            self.pos += 1
        if self.pos >= self.n:
            raise ValueError(err_msg)
        self.pos += 1

    def _consume_named_p_group(
        self,
    ) -> tuple[
        bool,
        tuple[bool, int, bool, _CharClassSummary, bool, list[tuple[bool, int, bool, _CharClassSummary, bool]], bool] | None,
    ]:
        self.pos += 1
        if self.pos < self.n and self.pattern[self.pos] == "=":
            self._skip_until(")", "Backreference '(?P=...)' chưa đóng")
            return False, (False, 0, False, _CharClassSummary(wildcard=True), False, [], True)
        if self.pos < self.n and self.pattern[self.pos] == "<":
            self.pos += 1
            self._skip_until(">", "Nhóm regex '(?P<...>' chưa đóng")
            return False, None
        raise ValueError("Cú pháp nhóm '(?P...' không hợp lệ")

    def _parse_group(
        self, *, depth: int,
    ) -> tuple[bool, int, bool, _CharClassSummary, bool, list[tuple[bool, int, bool, _CharClassSummary, bool]], bool]:
        self.pos += 1  # skip '('
        is_assertion, early = self._consume_group_prefix()
        if early is not None:
            return early

        if depth + 1 > _MAX_REGEX_DEPTH:
            raise ValueError(f"Độ lồng ngoặc regex vượt quá {_MAX_REGEX_DEPTH}")
        branch_list: list[tuple[bool, int, bool, _CharClassSummary, bool]] = []
        while True:
            branch_list.append(self._parse_concat(depth=depth + 1))
            if self.pos < self.n and self.pattern[self.pos] == "|":
                self.pos += 1
                continue
            break

        if self.pos >= self.n or self.pattern[self.pos] != ")":
            raise ValueError("Thiếu ngoặc đóng ')' trong regex")
        self.pos += 1

        has_quant = any(b[0] for b in branch_list)
        max_star = max((b[1] for b in branch_list), default=0)
        can_empty = is_assertion or any(b[2] for b in branch_list)
        first_chars = _CharClassSummary()
        for b in branch_list:
            first_chars = first_chars.merge(b[3])
        has_backref = any(b[4] for b in branch_list)
        return has_quant, max_star, can_empty, first_chars, True, branch_list, has_backref

    def _parse_char_class(self) -> _CharClassSummary:
        self.pos += 1  # skip '['
        if self.pos >= self.n:
            raise ValueError("Lớp ký tự '[' chưa đóng")
        negated = False
        if self.pattern[self.pos] == "^":
            negated = True
            self.pos += 1
        chars: set[int] = set()
        digits = False
        word = False
        space = False
        first = True
        prev_char: int | None = None
        while self.pos < self.n:
            ch = self.pattern[self.pos]
            if ch == "]" and not first:
                self.pos += 1
                return _CharClassSummary(
                    wildcard=False,
                    chars=frozenset(chars),
                    negated=negated,
                    digits=digits,
                    word=word,
                    space=space,
                )
            first = False
            if ch == "\\" and self.pos + 1 < self.n:
                esc = self.pattern[self.pos + 1]
                self.pos += 2
                if esc == "d":
                    digits = True
                elif esc == "w":
                    word = True
                elif esc == "s":
                    space = True
                elif esc in ("D", "W", "S"):
                    negated = True
                else:
                    code = ord(_escape_char(esc))
                    chars.add(code)
                    prev_char = code
                continue
            if ch == "-" and prev_char is not None and self.pos + 1 < self.n and self.pattern[self.pos + 1] != "]":
                end_ch = self.pattern[self.pos + 1]
                if end_ch == "\\" and self.pos + 2 < self.n:
                    end_code = ord(_escape_char(self.pattern[self.pos + 2]))
                    self.pos += 3
                else:
                    end_code = ord(end_ch)
                    self.pos += 2
                lo, hi = min(prev_char, end_code), max(prev_char, end_code)
                if hi - lo <= 256:
                    chars.update(range(lo, hi + 1))
                else:
                    negated = True
                prev_char = None
                continue
            code = ord(ch)
            chars.add(code)
            prev_char = code
            self.pos += 1
        raise ValueError("Lớp ký tự '[' chưa đóng")

    def _parse_escape(
        self,
    ) -> tuple[bool, int, bool, _CharClassSummary, bool, list[tuple[bool, int, bool, _CharClassSummary, bool]], bool]:
        self.pos += 1
        if self.pos >= self.n:
            raise ValueError("Dấu '\\' treo ở cuối regex")
        esc = self.pattern[self.pos]
        self.pos += 1
        if esc in ("b", "B", "A", "Z"):
            return False, 0, True, _CharClassSummary(), False, [], False
        if esc.isdigit() and esc != "0":
            return False, 0, False, _CharClassSummary(wildcard=True), False, [], True
        if esc == "d":
            return False, 0, False, _CharClassSummary(digits=True), False, [], False
        if esc == "w":
            return False, 0, False, _CharClassSummary(word=True), False, [], False
        if esc == "s":
            return False, 0, False, _CharClassSummary(space=True), False, [], False
        if esc in ("D", "W", "S"):
            return False, 0, False, _CharClassSummary(negated=True), False, [], False
        if esc == "k" and self.pos < self.n and self.pattern[self.pos] == "<":
            while self.pos < self.n and self.pattern[self.pos] != ">":
                self.pos += 1
            if self.pos >= self.n:
                raise ValueError("Backreference '\\k<...>' chưa đóng")
            self.pos += 1
            return False, 0, False, _CharClassSummary(wildcard=True), False, [], True
        return False, 0, False, _CharClassSummary(chars=frozenset({ord(_escape_char(esc))})), False, [], False

    def _looks_like_quantifier_brace(self) -> bool:
        m = re.match(r"\{\d+(?:,\d*)?\}", self.pattern[self.pos:])
        return m is not None

    def _parse_quantifier(self) -> tuple[int, int | None] | None:
        if self.pos >= self.n:
            return None
        ch = self.pattern[self.pos]
        min_rep: int
        max_rep: int | None
        if ch == "*":
            min_rep, max_rep = 0, None
            self.pos += 1
        elif ch == "+":
            min_rep, max_rep = 1, None
            self.pos += 1
        elif ch == "?":
            min_rep, max_rep = 0, 1
            self.pos += 1
        elif ch == "{":
            m = re.match(r"\{(\d+)(?:,(\d*))?\}", self.pattern[self.pos:])
            if m is None:
                return None
            min_rep = int(m.group(1))
            if m.group(2) is None:
                max_rep = min_rep
            elif m.group(2) == "":
                max_rep = None
            else:
                max_rep = int(m.group(2))
                if max_rep < min_rep:
                    raise ValueError(f"Khoảng lặp regex không hợp lệ: {{{min_rep},{max_rep}}}")
            if min_rep > _MAX_REPEAT_BOUND or (max_rep is not None and max_rep > _MAX_REPEAT_BOUND):
                raise ValueError(f"Giới hạn lặp regex vượt quá {_MAX_REPEAT_BOUND}")
            self.pos += len(m.group(0))
        else:
            return None

        # Modifier lazy (`?`) hoặc possessive (`+`) sau quantifier
        if self.pos < self.n and self.pattern[self.pos] in ("?", "+"):
            self.pos += 1
        return min_rep, max_rep


def _escape_char(esc: str) -> str:
    return {"n": "\n", "r": "\r", "t": "\t", "f": "\f", "v": "\v"}.get(esc, esc)


def check_regex_safety(pattern: object) -> tuple[bool, str | None]:
    """Kiểm tra tĩnh mẫu regex chống ReDoS trước khi gọi `re.compile` (fail-closed)."""
    if not isinstance(pattern, str):
        return False, "Mẫu regex phải là chuỗi"
    if len(pattern) > _MAX_REGEX_LEN:
        return False, f"Mẫu regex quá dài (>{_MAX_REGEX_LEN} ký tự)"
    try:
        _RegexSafetyParser(pattern).parse()
    except ValueError as exc:
        return False, str(exc)
    return True, None


def _compile_safe_regex(
    pattern: object,
    *,
    rule_id: str,
    field: str,
    errors: list[dict[str, str]],
) -> re.Pattern[str] | None:
    ok, reason = check_regex_safety(pattern)
    if not ok:
        errors.append({
            "rule_id": rule_id,
            "field": field,
            "pattern": str(pattern),
            "reason": reason or "Mẫu regex không an toàn (ReDoS)",
        })
        return None
    assert isinstance(pattern, str)
    try:
        return re.compile(pattern)
    except re.error as exc:
        errors.append({
            "rule_id": rule_id,
            "field": field,
            "pattern": pattern,
            "reason": f"Regex không hợp lệ: {exc}",
        })
        return None


# -------------------------------------------------------------------------------------------------
# Chuẩn hóa tập luật, hash & phạm vi (`scope`)
# -------------------------------------------------------------------------------------------------


def _canonical_json(data: object) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def _canonical_hash(data: object) -> str:
    return hashlib.sha256(_canonical_json(data).encode("utf-8")).hexdigest()


def _assert_no_forbidden_keys(obj: object, path: str = "") -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            key_s = str(k)
            full_key = f"{path}.{key_s}" if path else key_s
            if key_s.lower() in _FORBIDDEN_CODE_KEYS:
                raise ValueError(f"Từ chối trường thực thi mã không an toàn: {full_key}")
            _assert_no_forbidden_keys(v, full_key)
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            _assert_no_forbidden_keys(item, f"{path}[{idx}]")


def _clean_via_dict(raw: object) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("via phải là object")
    out: dict[str, Any] = {}
    for k in ("path", "pathNot", "relation"):
        v = raw.get(k)
        if v is not None:
            out[k] = str(v)
    return out or None


def _clean_module_dict(raw: object) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("module phải là object")
    out: dict[str, Any] = {}
    for k in ("path", "pathNot", "block", "folder", "layer", "kind"):
        v = raw.get(k)
        if v is not None:
            out[k] = str(v)
    via = _clean_via_dict(raw.get("via"))
    if via is not None:
        out["via"] = via
    return out or None


def _clean_matcher_dict(raw: object) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("matcher phải là object")
    out: dict[str, Any] = {}
    for k in ("path", "pathNot", "block", "folder", "layer", "kind"):
        v = raw.get(k)
        if v is not None:
            out[k] = str(v)
    via = _clean_via_dict(raw.get("via"))
    if via is not None:
        out["via"] = via
    module = _clean_module_dict(raw.get("module"))
    if module is not None:
        out["module"] = module
    return out or None


def _clean_threshold_dict(raw: object) -> dict[str, Any] | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("threshold phải là object")
    out: dict[str, Any] = {}
    for k in ("maxEdges", "maxCycleSize", "maxFanOut", "maxFanIn"):
        v = raw.get(k)
        if v is not None:
            if isinstance(v, bool) or not isinstance(v, int) or v < 0:
                raise ValueError(f"threshold.{k} phải là số nguyên >= 0")
            out[k] = v
    if raw.get("maxInstability") is not None:
        val = raw["maxInstability"]
        if isinstance(val, bool) or not isinstance(val, (int, float)) or not (0.0 <= float(val) <= 1.0):
            raise ValueError("threshold.maxInstability phải nằm trong [0, 1]")
        out["maxInstability"] = float(val)
    return out or None


def normalize_rule_item(raw: dict[str, Any]) -> dict[str, Any]:
    """Chuẩn hóa một luật kiến trúc: chỉ giữ khóa `from`/`to`/`module`/`via`/`threshold` khi thực sự có."""
    if not isinstance(raw, dict):
        raise ValueError("Mỗi luật kiến trúc phải là object")
    _assert_no_forbidden_keys(raw)
    rid = str(raw.get("id") or "").strip()
    if not rid:
        raise ValueError("Luật kiến trúc phải có 'id'")
    kind = str(raw.get("kind") or "").strip()
    if kind not in VALID_RULE_KINDS:
        raise ValueError(f"Loại luật kiến trúc không hợp lệ: {kind!r}")
    ver = raw.get("version", 1)
    if isinstance(ver, bool) or not isinstance(ver, int) or ver < 1:
        raise ValueError(f"version của luật {rid!r} phải là số nguyên >= 1")
    severity = str(raw.get("severity") or "error").strip()
    if severity not in VALID_SEVERITIES:
        raise ValueError(f"severity của luật {rid!r} không hợp lệ: {severity!r}")

    out: dict[str, Any] = {
        "id": rid,
        "version": ver,
        "kind": kind,
        "severity": severity,
    }
    if raw.get("name") is not None:
        out["name"] = str(raw["name"])
    if raw.get("comment") is not None:
        out["comment"] = str(raw["comment"])
    if raw.get("enabled") is not None:
        out["enabled"] = bool(raw["enabled"])
    if raw.get("direct_only") is not None:
        out["direct_only"] = bool(raw["direct_only"])
    if raw.get("must_be_reachable") is not None:
        out["must_be_reachable"] = bool(raw["must_be_reachable"])
    if raw.get("edge_types") is not None:
        raw_et = raw["edge_types"]
        if not isinstance(raw_et, list):
            raise ValueError("edge_types phải là mảng")
        out["edge_types"] = sorted({str(t).strip().upper() for t in raw_et if str(t).strip()})

    # Chỉ sinh các khóa `from`, `to`, `module`, `via`, `threshold` khi luật thực sự có (`dependency-cruiser` PR #1149).
    cleaned_from = _clean_matcher_dict(raw.get("from"))
    if cleaned_from is not None:
        out["from"] = cleaned_from
    cleaned_to = _clean_matcher_dict(raw.get("to"))
    if cleaned_to is not None:
        out["to"] = cleaned_to
    cleaned_module = _clean_matcher_dict(raw.get("module"))
    if cleaned_module is not None:
        out["module"] = cleaned_module
    cleaned_via = _clean_via_dict(raw.get("via"))
    if cleaned_via is not None:
        out["via"] = cleaned_via
    cleaned_thresh = _clean_threshold_dict(raw.get("threshold"))
    if cleaned_thresh is not None:
        out["threshold"] = cleaned_thresh
    return out


def normalize_scope(scope: dict[str, Any] | None) -> dict[str, Any]:
    """Chuẩn hóa đối tượng phạm vi `ArchRuleScope` để tạo `scope_digest` ổn định."""
    if scope is None:
        return {
            "focus": None,
            "reaches": None,
            "collapsed": [],
            "granularity": list(VALID_GRANULARITIES),
            "include_indirect": False,
            "files": [],
        }
    if not isinstance(scope, dict):
        raise ValueError("scope phải là object")
    raw_gran = scope.get("granularity")
    if raw_gran is None:
        granularities: list[str] = list(VALID_GRANULARITIES)
    else:
        if not isinstance(raw_gran, (list, tuple)):
            raise ValueError("scope.granularity phải là mảng")
        granularities = []
        for g in raw_gran:
            gs = str(g).strip()
            if gs not in VALID_GRANULARITIES:
                raise ValueError(f"granularity không hợp lệ: {gs!r}")
            if gs not in granularities:
                granularities.append(gs)
        if not granularities:
            granularities = list(VALID_GRANULARITIES)

    raw_files = scope.get("files") or []
    if not isinstance(raw_files, (list, tuple)):
        raise ValueError("scope.files phải là mảng")
    files = sorted({str(f).replace("\\", "/").lstrip("/") for f in raw_files if str(f).strip()})

    raw_collapsed = scope.get("collapsed") or []
    if not isinstance(raw_collapsed, (list, tuple)):
        raise ValueError("scope.collapsed phải là mảng")
    collapsed = sorted({str(c).strip() for c in raw_collapsed if str(c).strip()})

    focus = str(scope["focus"]).strip() if scope.get("focus") else None
    reaches = str(scope["reaches"]).strip() if scope.get("reaches") else None
    include_indirect = bool(scope.get("include_indirect", False))
    return {
        "focus": focus,
        "reaches": reaches,
        "collapsed": collapsed,
        "granularity": granularities,
        "include_indirect": include_indirect,
        "files": files,
    }


def _extract_rule_set_payload(rule_set: dict[str, Any] | list[dict[str, Any]]) -> dict[str, Any]:
    raw_rules: Any
    if isinstance(rule_set, list):
        raw_rules = rule_set
        extra: dict[str, Any] = {}
    elif isinstance(rule_set, dict):
        _assert_no_forbidden_keys(rule_set)
        nested = rule_set.get("payload")
        src = nested if isinstance(nested, dict) else rule_set
        raw_rules = src.get("rules") if "rules" in src else []
        extra = {
            k: v
            for k, v in src.items()
            if k not in {"id", "project_id", "rule_set_hash", "version", "created_at", "updated_at", "rules", "scope"}
        }
    else:
        raise ValueError("rule_set phải là object hoặc danh sách luật")

    if not isinstance(raw_rules, list):
        raise ValueError("rules trong rule_set phải là mảng")
    rules = [normalize_rule_item(r) for r in raw_rules]
    payload: dict[str, Any] = {**extra, "rules": rules}
    if isinstance(rule_set, dict) and isinstance(rule_set.get("scope"), dict):
        payload["scope"] = normalize_scope(rule_set["scope"])
    return payload


def compute_rule_set_hash(rule_set: dict[str, Any] | list[dict[str, Any]]) -> str:
    """Tính SHA-256 hex tất định của tập luật kiến trúc."""
    return _canonical_hash(_extract_rule_set_payload(rule_set))


def compute_scope_digest(scope: dict[str, Any] | None) -> str:
    """Tính SHA-256 hex tất định của phạm vi đánh giá."""
    return _canonical_hash(normalize_scope(scope))


# -------------------------------------------------------------------------------------------------
# Trình biên dịch matcher có kiểm ReDoS trên 100% trường regex
# -------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class _CompiledVia:
    path: re.Pattern[str] | None = None
    path_not: re.Pattern[str] | None = None
    relation: re.Pattern[str] | None = None


@dataclass(frozen=True)
class _CompiledMatcher:
    path: re.Pattern[str] | None = None
    path_not: re.Pattern[str] | None = None
    block: re.Pattern[str] | None = None
    folder: re.Pattern[str] | None = None
    layer: re.Pattern[str] | None = None
    kind: re.Pattern[str] | None = None
    via: _CompiledVia | None = None
    module: _CompiledMatcher | None = None


@dataclass(frozen=True)
class _CompiledRule:
    raw: dict[str, Any]
    id: str
    kind: ArchRuleKind
    severity: ArchRuleSeverity
    direct_only: bool
    must_be_reachable: bool
    edge_types: frozenset[str]
    from_m: _CompiledMatcher | None
    to_m: _CompiledMatcher | None
    module_m: _CompiledMatcher | None
    via_m: _CompiledVia | None
    threshold: dict[str, Any] | None


def _compile_via(
    raw: dict[str, Any] | None,
    *,
    rule_id: str,
    prefix: str,
    errors: list[dict[str, str]],
) -> tuple[_CompiledVia | None, bool]:
    if raw is None:
        return None, True
    prev_len = len(errors)
    p_re = _compile_safe_regex(raw["path"], rule_id=rule_id, field=f"{prefix}.path", errors=errors) if "path" in raw else None
    pn_re = (
        _compile_safe_regex(raw["pathNot"], rule_id=rule_id, field=f"{prefix}.pathNot", errors=errors)
        if "pathNot" in raw
        else None
    )
    rel_re = (
        _compile_safe_regex(raw["relation"], rule_id=rule_id, field=f"{prefix}.relation", errors=errors)
        if "relation" in raw
        else None
    )
    if len(errors) > prev_len:
        return None, False
    return _CompiledVia(path=p_re, path_not=pn_re, relation=rel_re), True


def _compile_matcher(
    raw: dict[str, Any] | None,
    *,
    rule_id: str,
    prefix: str,
    errors: list[dict[str, str]],
) -> tuple[_CompiledMatcher | None, bool]:
    if raw is None:
        return None, True
    prev_len = len(errors)
    p_re = _compile_safe_regex(raw["path"], rule_id=rule_id, field=f"{prefix}.path", errors=errors) if "path" in raw else None
    pn_re = (
        _compile_safe_regex(raw["pathNot"], rule_id=rule_id, field=f"{prefix}.pathNot", errors=errors)
        if "pathNot" in raw
        else None
    )
    blk_re = _compile_safe_regex(raw["block"], rule_id=rule_id, field=f"{prefix}.block", errors=errors) if "block" in raw else None
    fld_re = _compile_safe_regex(raw["folder"], rule_id=rule_id, field=f"{prefix}.folder", errors=errors) if "folder" in raw else None
    lay_re = _compile_safe_regex(raw["layer"], rule_id=rule_id, field=f"{prefix}.layer", errors=errors) if "layer" in raw else None
    knd_re = _compile_safe_regex(raw["kind"], rule_id=rule_id, field=f"{prefix}.kind", errors=errors) if "kind" in raw else None
    via_c, via_ok = _compile_via(raw.get("via"), rule_id=rule_id, prefix=f"{prefix}.via", errors=errors)
    mod_c, mod_ok = _compile_matcher(raw.get("module"), rule_id=rule_id, prefix=f"{prefix}.module", errors=errors)
    if len(errors) > prev_len or not via_ok or not mod_ok:
        return None, False
    return (
        _CompiledMatcher(
            path=p_re,
            path_not=pn_re,
            block=blk_re,
            folder=fld_re,
            layer=lay_re,
            kind=knd_re,
            via=via_c,
            module=mod_c,
        ),
        True,
    )


def validate_arch_rule_set(rule_set: dict[str, Any] | list[dict[str, Any]]) -> list[dict[str, str]]:
    """Kiểm tra ReDoS và cú pháp cho 100% trường regex trong toàn bộ tập luật (tất cả 5 loại luật)."""
    payload = _extract_rule_set_payload(rule_set)
    errors: list[dict[str, str]] = []
    for r in payload["rules"]:
        rid = str(r["id"])
        _compile_matcher(r.get("from"), rule_id=rid, prefix="from", errors=errors)
        _compile_matcher(r.get("to"), rule_id=rid, prefix="to", errors=errors)
        _compile_matcher(r.get("module"), rule_id=rid, prefix="module", errors=errors)
        _compile_via(r.get("via"), rule_id=rid, prefix="via", errors=errors)
    return errors


def _compile_rules(
    rules: list[dict[str, Any]],
    *,
    include_indirect: bool,
) -> tuple[list[_CompiledRule], list[dict[str, str]]]:
    compiled: list[_CompiledRule] = []
    errors: list[dict[str, str]] = []
    for r in rules:
        if r.get("enabled", True) is False:
            continue
        rid = str(r["id"])
        from_c, ok1 = _compile_matcher(r.get("from"), rule_id=rid, prefix="from", errors=errors)
        to_c, ok2 = _compile_matcher(r.get("to"), rule_id=rid, prefix="to", errors=errors)
        mod_c, ok3 = _compile_matcher(r.get("module"), rule_id=rid, prefix="module", errors=errors)
        via_c, ok4 = _compile_via(r.get("via"), rule_id=rid, prefix="via", errors=errors)
        if not (ok1 and ok2 and ok3 and ok4):
            continue
        raw_et = r.get("edge_types")
        et_set = frozenset(raw_et) if raw_et else frozenset(DEFAULT_DEPENDENCY_EDGE_TYPES)
        if "direct_only" in r:
            direct_only = bool(r["direct_only"])
        else:
            direct_only = not include_indirect
        compiled.append(
            _CompiledRule(
                raw=r,
                id=rid,
                kind=r["kind"],
                severity=r.get("severity", "error"),
                direct_only=direct_only,
                must_be_reachable=bool(r.get("must_be_reachable", True)),
                edge_types=et_set,
                from_m=from_c,
                to_m=to_c,
                module_m=mod_c,
                via_m=via_c,
                threshold=r.get("threshold"),
            )
        )
    return compiled, errors


# -------------------------------------------------------------------------------------------------
# Đọc đồ thị SQLite (`tep`, `nut`, `canh`, `khoi_kien_truc`)
# -------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class _FileUnit:
    file: str
    folder: str
    block_id: str
    block_label: str
    layer: str
    kinds: frozenset[str]
    is_test: bool


@dataclass(frozen=True)
class _DepEdge:
    edge_id: int
    from_file: str
    to_file: str
    relation: str
    line: int | None
    from_symbol: str
    to_symbol: str


_LAYER_TOKEN_SPLIT_RE = re.compile(r"[^a-z0-9_]+")


def _infer_layer(rel_path: str, block_label: str) -> str:
    raw = f"{rel_path} {block_label}".lower()
    tokens = {t for seg in _LAYER_TOKEN_SPLIT_RE.split(raw) if seg for t in (seg, *seg.split("_")) if t}
    if tokens & {"ui", "view", "views", "screen", "screens", "widget", "widgets", "controller", "controllers", "route", "routes", "router", "presentation", "component", "components"}:
        return "presentation"
    if tokens & {"service", "services", "usecase", "usecases", "application", "handler", "handlers", "workflow", "workflows", "logic"}:
        return "application"
    if tokens & {"domain", "entity", "entities", "model", "models", "core"}:
        return "domain"
    if tokens & {"db", "repo", "repos", "repository", "repositories", "store", "stores", "storage", "database", "databases", "dao", "sql", "data"}:
        return "data"
    if tokens & {"infra", "infrastructure", "adapter", "adapters", "gateway", "gateways", "client", "clients", "queue"}:
        return "infrastructure"
    return "shared"


def _default_block_for_file(rel_path: str) -> tuple[str, str]:
    folder = posixpath.dirname(rel_path)
    if not folder:
        return f"file:{rel_path}", posixpath.basename(rel_path)
    parts = [p for p in folder.split("/") if p]
    if len(parts) >= 2 and parts[0].lower() in ("src", "lib", "app", "packages", "apps"):
        top = f"{parts[0]}/{parts[1]}"
        return f"dir:{top}", parts[1]
    return f"dir:{parts[0]}", parts[0]


def _load_graph_snapshot(
    conn: sqlite3.Connection,
    *,
    keep: Callable[[str], bool] | None,
) -> tuple[dict[str, _FileUnit], list[_DepEdge], bool]:
    files_rows = conn.execute(
        "SELECT duong_dan_tuong_doi, la_kiem_thu FROM tep"
        " WHERE duong_dan_tuong_doi <> ?"
        " ORDER BY duong_dan_tuong_doi",
        (EXTERNAL_FILE,),
    ).fetchall()

    comm_names: dict[int, str] = {}
    try:
        for cid, cname in conn.execute("SELECT ma_khoi, ten FROM khoi_kien_truc"):
            comm_names[int(cid)] = str(cname)
    except sqlite3.Error:
        comm_names = {}

    file_comm: dict[str, int] = {}
    file_kinds: dict[str, set[str]] = defaultdict(set)
    for rel, loai_nut, ma_khoi in conn.execute(
        "SELECT t.duong_dan_tuong_doi, n.loai_nut, n.ma_khoi"
        " FROM nut n JOIN tep t ON t.ma_tep = n.ma_tep"
        " WHERE t.duong_dan_tuong_doi <> ?",
        (EXTERNAL_FILE,),
    ):
        rel_s = str(rel)
        file_kinds[rel_s].add(str(loai_nut))
        if ma_khoi is not None and (str(loai_nut) == "file" or rel_s not in file_comm):
            file_comm[rel_s] = int(ma_khoi)

    units: dict[str, _FileUnit] = {}
    filtered_any = False
    for rel, is_test in files_rows:
        rel_s = str(rel)
        if keep is not None and not keep(rel_s):
            filtered_any = True
            continue
        folder = posixpath.dirname(rel_s) or "."
        cid = file_comm.get(rel_s)
        if cid is not None and cid in comm_names:
            block_id = f"com:{cid}"
            block_label = comm_names[cid]
        else:
            block_id, block_label = _default_block_for_file(rel_s)
        kinds = frozenset(file_kinds.get(rel_s) or {"file"})
        units[rel_s] = _FileUnit(
            file=rel_s,
            folder=folder,
            block_id=block_id,
            block_label=block_label,
            layer=_infer_layer(rel_s, block_label),
            kinds=kinds,
            is_test=bool(is_test),
        )

    edges: list[_DepEdge] = []
    for eid, etype, line, src_id, dst_id, src_file, dst_file in conn.execute(
        "SELECT c.ma_canh, c.loai_canh, c.dong_bang_chung,"
        " ns.id_nut, nd.id_nut, ts.duong_dan_tuong_doi, td.duong_dan_tuong_doi"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " JOIN tep ts ON ts.ma_tep = ns.ma_tep"
        " JOIN tep td ON td.ma_tep = nd.ma_tep"
        " WHERE ts.duong_dan_tuong_doi <> ? AND td.duong_dan_tuong_doi <> ?"
        " AND ts.duong_dan_tuong_doi <> td.duong_dan_tuong_doi"
        " ORDER BY c.ma_canh",
        (EXTERNAL_FILE, EXTERNAL_FILE),
    ):
        sf = str(src_file)
        df = str(dst_file)
        if sf not in units or df not in units:
            if keep is not None and (not keep(sf) or not keep(df)):
                filtered_any = True
            continue
        edges.append(
            _DepEdge(
                edge_id=int(eid),
                from_file=sf,
                to_file=df,
                relation=str(etype),
                line=int(line) if line is not None else None,
                from_symbol=str(src_id),
                to_symbol=str(dst_id),
            )
        )

    return units, edges, filtered_any


# -------------------------------------------------------------------------------------------------
# Khớp điều kiện & đánh giá 5 loại luật + threshold
# -------------------------------------------------------------------------------------------------


def _matches_unit(unit: _FileUnit, m: _CompiledMatcher | None) -> bool:
    if m is None:
        return True
    if m.path is not None and not m.path.search(unit.file):
        return False
    if m.path_not is not None and m.path_not.search(unit.file):
        return False
    if m.folder is not None and not m.folder.search(unit.folder):
        return False
    if m.block is not None and not (m.block.search(unit.block_label) or m.block.search(unit.block_id)):
        return False
    if m.layer is not None and not m.layer.search(unit.layer):
        return False
    if m.kind is not None and not any(m.kind.search(k) for k in unit.kinds):
        return False
    return m.module is None or _matches_unit(unit, m.module)


def _matches_via_edge(edge: _DepEdge, via: _CompiledVia | None) -> bool:
    if via is None:
        return True
    if via.relation is not None and not via.relation.search(edge.relation):
        return False
    if via.path is not None and not (via.path.search(edge.from_file) or via.path.search(edge.to_file)):
        return False
    return not (
        via.path_not is not None and (via.path_not.search(edge.from_file) or via.path_not.search(edge.to_file))
    )


def _matches_via_path(path_edges: list[_DepEdge], via: _CompiledVia | None) -> bool:
    if via is None:
        return True
    if via.relation is not None and not all(via.relation.search(e.relation) for e in path_edges):
        return False
    intermediate_files = [e.from_file for e in path_edges[1:]]
    if via.path is not None:
        hay = intermediate_files if intermediate_files else [path_edges[0].from_file]
        if not any(via.path.search(p) for p in hay):
            return False
    if via.path_not is not None:
        all_files = [e.from_file for e in path_edges] + [path_edges[-1].to_file]
        if any(via.path_not.search(p) for p in all_files):
            return False
    return True


def _stable_violation_id(
    rule_id: str,
    rule_kind: str,
    granularity: ArchRuleGranularity,
    from_key: str,
    to_key: str | None,
) -> str:
    raw = f"{rule_id}|{rule_kind}|{granularity}|{from_key}|{to_key or ''}"
    if len(raw) <= 240:
        return raw
    return f"{rule_id[:64]}:{granularity}:{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:32]}"


def _edge_evidence_dict(edge: _DepEdge) -> dict[str, Any]:
    return {
        "edge_id": edge.edge_id,
        "from": edge.from_file,
        "to": edge.to_file,
        "file": edge.from_file,
        "line": edge.line,
        "relation": edge.relation,
    }


def _build_violation_record(
    *,
    rule: _CompiledRule,
    granularity: ArchRuleGranularity,
    from_id: str | None,
    to_id: str | None,
    from_file: str | None,
    to_file: str | None,
    from_folder: str | None,
    to_folder: str | None,
    from_block: str | None,
    to_block: str | None,
    message: str,
    reason: str | None,
    evidence_edges: list[_DepEdge],
    evidence_path: list[str] | None = None,
) -> dict[str, Any]:
    from_key = from_id or from_file or from_folder or from_block or "*"
    to_key = to_id or to_file or to_folder or to_block
    ev_dicts = [_edge_evidence_dict(e) for e in evidence_edges[:_MAX_EVIDENCE_EDGES]]
    first_edge = evidence_edges[0] if evidence_edges else None
    return {
        "stable_id": _stable_violation_id(rule.id, rule.kind, granularity, from_key, to_key),
        "rule_id": rule.id,
        "rule_kind": rule.kind,
        "severity": rule.severity,
        "granularity": granularity,
        "message": message,
        "reason": reason,
        "from_id": from_id,
        "to_id": to_id,
        "from_file": from_file,
        "to_file": to_file,
        "from_folder": from_folder,
        "to_folder": to_folder,
        "from_block": from_block,
        "to_block": to_block,
        "edge_id": first_edge.edge_id if first_edge is not None else None,
        "line": first_edge.line if first_edge is not None else None,
        "evidence_path": evidence_path or [],
        "evidence_edges": ev_dicts,
    }


def _emit_edge_violations_for_granularities(
    *,
    rule: _CompiledRule,
    units: dict[str, _FileUnit],
    raw_matches: list[tuple[str, str, list[_DepEdge], list[str], str]],
    granularities: tuple[ArchRuleGranularity, ...],
    out: list[dict[str, Any]],
) -> None:
    """Phát vi phạm cạnh ở đủ các cấp (`file`, `folder`, `block`) đã yêu cầu."""
    if "file" in granularities:
        by_pair: dict[tuple[str, str], tuple[list[_DepEdge], list[str], str]] = {}
        for u_f, v_f, ev_edges, ev_path, msg in raw_matches:
            key = (u_f, v_f)
            if key not in by_pair:
                by_pair[key] = (list(ev_edges), ev_path, msg)
            else:
                by_pair[key][0].extend(ev_edges)
        for (u_f, v_f), (ev_edges, ev_path, msg) in sorted(by_pair.items()):
            u, v = units[u_f], units[v_f]
            out.append(
                _build_violation_record(
                    rule=rule,
                    granularity="file",
                    from_id=f"file:{u.file}",
                    to_id=f"file:{v.file}",
                    from_file=u.file,
                    to_file=v.file,
                    from_folder=u.folder,
                    to_folder=v.folder,
                    from_block=u.block_label,
                    to_block=v.block_label,
                    message=msg,
                    reason=rule.raw.get("comment"),
                    evidence_edges=ev_edges,
                    evidence_path=ev_path,
                )
            )

    if "folder" in granularities:
        by_folder: dict[tuple[str, str], tuple[list[_DepEdge], list[str], str]] = {}
        for u_f, v_f, ev_edges, _ev_path, _msg in raw_matches:
            u, v = units[u_f], units[v_f]
            key = (u.folder, v.folder)
            if key not in by_folder:
                by_folder[key] = (
                    list(ev_edges),
                    [u.folder, v.folder],
                    f"Vi phạm luật '{rule.id}' ở cấp thư mục: {u.folder} → {v.folder}",
                )
            else:
                by_folder[key][0].extend(ev_edges)
        for (u_dir, v_dir), (ev_edges, ev_path, msg) in sorted(by_folder.items()):
            u_rep = units[ev_edges[0].from_file]
            v_rep = units[ev_edges[-1].to_file]
            out.append(
                _build_violation_record(
                    rule=rule,
                    granularity="folder",
                    from_id=f"dir:{u_dir}",
                    to_id=f"dir:{v_dir}",
                    from_file=None,
                    to_file=None,
                    from_folder=u_dir,
                    to_folder=v_dir,
                    from_block=u_rep.block_label,
                    to_block=v_rep.block_label,
                    message=msg,
                    reason=rule.raw.get("comment"),
                    evidence_edges=ev_edges,
                    evidence_path=ev_path,
                )
            )

    if "block" in granularities:
        by_block: dict[tuple[str, str], tuple[list[_DepEdge], list[str], str]] = {}
        for u_f, v_f, ev_edges, _ev_path, _msg in raw_matches:
            u, v = units[u_f], units[v_f]
            key = (u.block_id, v.block_id)
            if key not in by_block:
                by_block[key] = (
                    list(ev_edges),
                    [u.block_label, v.block_label],
                    f"Vi phạm luật '{rule.id}' ở cấp khối: {u.block_label} → {v.block_label}",
                )
            else:
                by_block[key][0].extend(ev_edges)
        for (u_bid, v_bid), (ev_edges, ev_path, msg) in sorted(by_block.items()):
            u_rep = units[ev_edges[0].from_file]
            v_rep = units[ev_edges[-1].to_file]
            out.append(
                _build_violation_record(
                    rule=rule,
                    granularity="block",
                    from_id=u_bid,
                    to_id=v_bid,
                    from_file=None,
                    to_file=None,
                    from_folder=None,
                    to_folder=None,
                    from_block=u_rep.block_label,
                    to_block=v_rep.block_label,
                    message=msg,
                    reason=rule.raw.get("comment"),
                    evidence_edges=ev_edges,
                    evidence_path=ev_path,
                )
            )


def _emit_unit_violations_for_granularities(
    *,
    rule: _CompiledRule,
    units: dict[str, _FileUnit],
    matched_units: list[tuple[str, str, list[_DepEdge], list[str]]],
    granularities: tuple[ArchRuleGranularity, ...],
    out: list[dict[str, Any]],
) -> None:
    """Phát vi phạm đơn vị (`required`, `orphan`, `reachable`, `threshold`) cho 3 cấp độ."""
    if "file" in granularities:
        for file_path, msg, ev_edges, ev_path in matched_units:
            u = units[file_path]
            out.append(
                _build_violation_record(
                    rule=rule,
                    granularity="file",
                    from_id=f"file:{u.file}",
                    to_id=None,
                    from_file=u.file,
                    to_file=None,
                    from_folder=u.folder,
                    to_folder=None,
                    from_block=u.block_label,
                    to_block=None,
                    message=msg,
                    reason=rule.raw.get("comment"),
                    evidence_edges=ev_edges,
                    evidence_path=ev_path,
                )
            )
    if "folder" in granularities:
        by_folder: dict[str, tuple[str, list[_DepEdge], list[str], str]] = {}
        for file_path, msg, ev_edges, ev_path in matched_units:
            u = units[file_path]
            if u.folder not in by_folder:
                by_folder[u.folder] = (msg, list(ev_edges), list(ev_path), u.block_label)
            else:
                by_folder[u.folder][1].extend(ev_edges)
        for folder, (msg, ev_edges, ev_path, blk) in sorted(by_folder.items()):
            out.append(
                _build_violation_record(
                    rule=rule,
                    granularity="folder",
                    from_id=f"dir:{folder}",
                    to_id=None,
                    from_file=None,
                    to_file=None,
                    from_folder=folder,
                    to_folder=None,
                    from_block=blk,
                    to_block=None,
                    message=msg,
                    reason=rule.raw.get("comment"),
                    evidence_edges=ev_edges,
                    evidence_path=ev_path or [folder],
                )
            )
    if "block" in granularities:
        by_block: dict[str, tuple[str, list[_DepEdge], list[str], str]] = {}
        for file_path, msg, ev_edges, ev_path in matched_units:
            u = units[file_path]
            if u.block_id not in by_block:
                by_block[u.block_id] = (msg, list(ev_edges), list(ev_path), u.block_label)
            else:
                by_block[u.block_id][1].extend(ev_edges)
        for bid, (msg, ev_edges, ev_path, blabel) in sorted(by_block.items()):
            out.append(
                _build_violation_record(
                    rule=rule,
                    granularity="block",
                    from_id=bid,
                    to_id=None,
                    from_file=None,
                    to_file=None,
                    from_folder=None,
                    to_folder=None,
                    from_block=blabel,
                    to_block=None,
                    message=msg,
                    reason=rule.raw.get("comment"),
                    evidence_edges=ev_edges,
                    evidence_path=ev_path or [blabel],
                )
            )


def _find_shortest_edge_path(
    start_file: str,
    adj: dict[str, list[_DepEdge]],
    target_predicate: Callable[[_FileUnit], bool],
    units: dict[str, _FileUnit],
    allowed_relations: frozenset[str],
    via: _CompiledVia | None,
) -> list[_DepEdge] | None:
    queue: deque[tuple[str, list[_DepEdge]]] = deque([(start_file, [])])
    visited: set[str] = {start_file}
    while queue:
        cur, path = queue.popleft()
        if len(path) >= _MAX_INDIRECT_PATH_LEN:
            continue
        for edge in adj.get(cur, ()):
            if edge.relation not in allowed_relations:
                continue
            nxt = edge.to_file
            if nxt in visited:
                continue
            new_path = [*path, edge]
            if target_predicate(units[nxt]) and _matches_via_path(new_path, via):
                return new_path
            visited.add(nxt)
            queue.append((nxt, new_path))
    return None


def _reachable_from_sources(
    sources: Iterable[str],
    adj: dict[str, list[_DepEdge]],
    allowed_relations: frozenset[str],
) -> set[str]:
    visited: set[str] = set(sources)
    queue: deque[str] = deque(sources)
    while queue:
        cur = queue.popleft()
        for edge in adj.get(cur, ()):
            if edge.relation not in allowed_relations:
                continue
            if edge.to_file not in visited:
                visited.add(edge.to_file)
                queue.append(edge.to_file)
    return visited


def _apply_scope_filter(
    units: dict[str, _FileUnit],
    edges: list[_DepEdge],
    norm_scope: dict[str, Any],
) -> tuple[dict[str, _FileUnit], list[_DepEdge]]:
    scoped_files: set[str] = set(units)
    if norm_scope["files"]:
        req_files = set(norm_scope["files"])
        scoped_files &= req_files

    focus = norm_scope["focus"]
    if focus:
        focus_clean = focus.removeprefix("file:").removeprefix("dir:")
        focused = {
            f
            for f, u in units.items()
            if f in scoped_files
            and (
                f == focus_clean
                or f.startswith(focus_clean.rstrip("/") + "/")
                or u.folder == focus_clean
                or u.block_id == focus
                or u.block_label == focus
            )
        }
        # Giữ cả láng giềng trực tiếp đích của tập focus để cạnh ra từ focus được kiểm.
        neighbor_targets = {e.to_file for e in edges if e.from_file in focused and e.to_file in scoped_files}
        scoped_files = focused | neighbor_targets

    reaches = norm_scope["reaches"]
    if reaches:
        reaches_clean = reaches.removeprefix("file:").removeprefix("dir:")
        seeds = {
            f
            for f, u in units.items()
            if f in scoped_files
            and (
                f == reaches_clean
                or f.startswith(reaches_clean.rstrip("/") + "/")
                or u.folder == reaches_clean
                or u.block_id == reaches
                or u.block_label == reaches
            )
        }
        rev_adj: dict[str, list[str]] = defaultdict(list)
        for e in edges:
            if e.from_file in scoped_files and e.to_file in scoped_files:
                rev_adj[e.to_file].append(e.from_file)
        can_reach: set[str] = set(seeds)
        q: deque[str] = deque(seeds)
        while q:
            cur = q.popleft()
            for prev in rev_adj.get(cur, ()):
                if prev not in can_reach:
                    can_reach.add(prev)
                    q.append(prev)
        scoped_files &= can_reach

    kept_units = {f: u for f, u in units.items() if f in scoped_files}
    kept_edges = [e for e in edges if e.from_file in kept_units and e.to_file in kept_units]
    return kept_units, kept_edges


def _evaluate_forbidden(
    rule: _CompiledRule,
    units: dict[str, _FileUnit],
    edges: list[_DepEdge],
    adj: dict[str, list[_DepEdge]],
    granularities: tuple[ArchRuleGranularity, ...],
    out: list[dict[str, Any]],
) -> None:
    raw_matches: list[tuple[str, str, list[_DepEdge], list[str], str]] = []
    if rule.direct_only:
        for e in edges:
            if e.relation not in rule.edge_types:
                continue
            u, v = units[e.from_file], units[e.to_file]
            if not (_matches_unit(u, rule.from_m) and _matches_unit(v, rule.to_m)):
                continue
            if not _matches_via_edge(e, rule.via_m):
                continue
            raw_matches.append((
                u.file,
                v.file,
                [e],
                [u.file, v.file],
                f"Vi phạm luật cấm '{rule.id}': {u.file} → {v.file} ({e.relation})",
            ))
    else:
        src_files = [f for f, u in sorted(units.items()) if _matches_unit(u, rule.from_m)]
        for sf in src_files:
            path_edges = _find_shortest_edge_path(
                sf,
                adj,
                lambda target: _matches_unit(target, rule.to_m),
                units,
                rule.edge_types,
                rule.via_m,
            )
            if path_edges:
                target_f = path_edges[-1].to_file
                ev_path = [path_edges[0].from_file] + [pe.to_file for pe in path_edges]
                raw_matches.append((
                    sf,
                    target_f,
                    path_edges,
                    ev_path,
                    f"Vi phạm luật cấm '{rule.id}': {sf} →* {target_f}",
                ))
    if raw_matches:
        _emit_edge_violations_for_granularities(
            rule=rule,
            units=units,
            raw_matches=raw_matches,
            granularities=granularities,
            out=out,
        )


def _evaluate_allowed_rules(
    allowed_rules: list[_CompiledRule],
    units: dict[str, _FileUnit],
    edges: list[_DepEdge],
    granularities: tuple[ArchRuleGranularity, ...],
    out: list[dict[str, Any]],
) -> None:
    if not allowed_rules:
        return
    has_unscoped = any(r.from_m is None for r in allowed_rules)
    for r in allowed_rules:
        # Nhóm theo từng rule: mỗi edge có `from` khớp rule này phải khớp ít nhất 1 rule `allowed`.
        bad_matches: list[tuple[str, str, list[_DepEdge], list[str], str]] = []
        for e in edges:
            if e.relation not in r.edge_types:
                continue
            u, v = units[e.from_file], units[e.to_file]
            if not has_unscoped and not _matches_unit(u, r.from_m):
                continue
            if has_unscoped and r.from_m is not None and not _matches_unit(u, r.from_m):
                continue
            # Cạnh hợp lệ nếu được ít nhất 1 luật `allowed` cho phép.
            is_permitted = any(
                e.relation in ar.edge_types
                and _matches_unit(u, ar.from_m)
                and _matches_unit(v, ar.to_m)
                and _matches_via_edge(e, ar.via_m)
                for ar in allowed_rules
            )
            if not is_permitted:
                bad_matches.append((
                    u.file,
                    v.file,
                    [e],
                    [u.file, v.file],
                    f"Phụ thuộc không nằm trong danh sách cho phép '{r.id}': {u.file} → {v.file}",
                ))
        if bad_matches:
            _emit_edge_violations_for_granularities(
                rule=r,
                units=units,
                raw_matches=bad_matches,
                granularities=granularities,
                out=out,
            )


def _evaluate_required(
    rule: _CompiledRule,
    units: dict[str, _FileUnit],
    adj: dict[str, list[_DepEdge]],
    granularities: tuple[ArchRuleGranularity, ...],
    out: list[dict[str, Any]],
) -> None:
    subject_matcher = rule.from_m if rule.from_m is not None else rule.module_m
    subjects = [u for _, u in sorted(units.items()) if _matches_unit(u, subject_matcher)]
    missing: list[tuple[str, str, list[_DepEdge], list[str]]] = []
    for u in subjects:
        out_edges = [e for e in adj.get(u.file, ()) if e.relation in rule.edge_types]
        if rule.direct_only:
            satisfied = any(
                _matches_unit(units[e.to_file], rule.to_m) and _matches_via_edge(e, rule.via_m)
                for e in out_edges
            )
        else:
            path = _find_shortest_edge_path(
                u.file,
                adj,
                lambda target: _matches_unit(target, rule.to_m),
                units,
                rule.edge_types,
                rule.via_m,
            )
            satisfied = path is not None
        if not satisfied:
            missing.append((
                u.file,
                f"Thiếu phụ thuộc bắt buộc theo luật '{rule.id}': {u.file}",
                [],
                [u.file],
            ))
    if missing:
        _emit_unit_violations_for_granularities(
            rule=rule,
            units=units,
            matched_units=missing,
            granularities=granularities,
            out=out,
        )


def _evaluate_orphan(
    rule: _CompiledRule,
    units: dict[str, _FileUnit],
    edges: list[_DepEdge],
    granularities: tuple[ArchRuleGranularity, ...],
    out: list[dict[str, Any]],
) -> None:
    subject_matcher = rule.module_m if rule.module_m is not None else rule.from_m
    in_deg: Counter[str] = Counter()
    out_deg: Counter[str] = Counter()
    for e in edges:
        if e.relation in rule.edge_types:
            out_deg[e.from_file] += 1
            in_deg[e.to_file] += 1

    orphans: list[tuple[str, str, list[_DepEdge], list[str]]] = []
    for f, u in sorted(units.items()):
        if subject_matcher is None and u.is_test:
            continue
        if not _matches_unit(u, subject_matcher):
            continue
        if in_deg[f] == 0 and out_deg[f] == 0:
            orphans.append((f, f"Mô-đun cô lập (orphan) theo luật '{rule.id}': {f}", [], [f]))

    if orphans:
        _emit_unit_violations_for_granularities(
            rule=rule,
            units=units,
            matched_units=orphans,
            granularities=granularities,
            out=out,
        )


def _evaluate_reachable(
    rule: _CompiledRule,
    units: dict[str, _FileUnit],
    edges: list[_DepEdge],
    adj: dict[str, list[_DepEdge]],
    granularities: tuple[ArchRuleGranularity, ...],
    out: list[dict[str, Any]],
) -> None:
    if rule.from_m is not None:
        sources = [f for f, u in sorted(units.items()) if _matches_unit(u, rule.from_m)]
    else:
        in_deg = Counter(e.to_file for e in edges if e.relation in rule.edge_types)
        sources = [f for f, u in sorted(units.items()) if in_deg[f] == 0 and not u.is_test]

    reachable = _reachable_from_sources(sources, adj, rule.edge_types)
    if rule.to_m is not None:
        targets = [f for f, u in sorted(units.items()) if _matches_unit(u, rule.to_m)]
    else:
        targets = [f for f, u in sorted(units.items()) if not u.is_test and f not in set(sources)]

    if rule.must_be_reachable:
        bad: list[tuple[str, str, list[_DepEdge], list[str]]] = []
        for tf in targets:
            if tf not in reachable:
                bad.append((tf, f"Không đi tới được (unreachable) theo luật '{rule.id}': {tf}", [], [tf]))
        if bad:
            _emit_unit_violations_for_granularities(
                rule=rule,
                units=units,
                matched_units=bad,
                granularities=granularities,
                out=out,
            )
    else:
        raw_matches: list[tuple[str, str, list[_DepEdge], list[str], str]] = []
        for sf in sources:
            path_edges = _find_shortest_edge_path(
                sf,
                adj,
                lambda target: _matches_unit(target, rule.to_m),
                units,
                rule.edge_types,
                rule.via_m,
            )
            if path_edges:
                tf = path_edges[-1].to_file
                ev_path = [path_edges[0].from_file] + [pe.to_file for pe in path_edges]
                raw_matches.append((
                    sf,
                    tf,
                    path_edges,
                    ev_path,
                    f"Đường tới bị cấm theo luật '{rule.id}': {sf} →* {tf}",
                ))
        if raw_matches:
            _emit_edge_violations_for_granularities(
                rule=rule,
                units=units,
                raw_matches=raw_matches,
                granularities=granularities,
                out=out,
            )


def _tarjan_scc_files(nodes: list[str], adj: dict[str, set[str]]) -> list[list[str]]:
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    on_stack: set[str] = set()
    stack: list[str] = []
    comps: list[list[str]] = []
    idx_counter = 0

    for root in nodes:
        if root in index:
            continue
        work: list[tuple[str, list[str], int]] = [(root, sorted(adj.get(root, ())), 0)]
        while work:
            node, nbrs, i = work[-1]
            if i == 0:
                index[node] = low[node] = idx_counter
                idx_counter += 1
                stack.append(node)
                on_stack.add(node)
            descending = False
            while i < len(nbrs):
                nxt = nbrs[i]
                i += 1
                if nxt not in index:
                    work[-1] = (node, nbrs, i)
                    work.append((nxt, sorted(adj.get(nxt, ())), 0))
                    descending = True
                    break
                if nxt in on_stack:
                    low[node] = min(low[node], index[nxt])
            if descending:
                continue
            if low[node] == index[node]:
                comp: list[str] = []
                while True:
                    w = stack.pop()
                    on_stack.discard(w)
                    comp.append(w)
                    if w == node:
                        break
                if len(comp) >= 2:
                    comps.append(sorted(comp))
            work.pop()
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[node])
    return comps


def _evaluate_thresholds(
    rule: _CompiledRule,
    units: dict[str, _FileUnit],
    edges: list[_DepEdge],
    granularities: tuple[ArchRuleGranularity, ...],
    out: list[dict[str, Any]],
) -> None:
    thresh = rule.threshold
    if not thresh:
        return
    subject_m = rule.from_m if rule.from_m is not None else rule.module_m
    matching_edges = [
        e
        for e in edges
        if e.relation in rule.edge_types
        and _matches_unit(units[e.from_file], subject_m)
        and _matches_unit(units[e.to_file], rule.to_m)
        and _matches_via_edge(e, rule.via_m)
    ]

    if "maxEdges" in thresh:
        limit_edges = int(thresh["maxEdges"])
        if len(matching_edges) > limit_edges:
            rep = matching_edges[0].from_file if matching_edges else (next(iter(sorted(units)), None))
            if rep is not None:
                _emit_unit_violations_for_granularities(
                    rule=rule,
                    units=units,
                    matched_units=[(
                        rep,
                        f"Vượt ngưỡng maxEdges={limit_edges} (thực tế {len(matching_edges)}) ở luật '{rule.id}'",
                        matching_edges,
                        [rep],
                    )],
                    granularities=granularities,
                    out=out,
                )

    out_edges_by_file: dict[str, list[_DepEdge]] = defaultdict(list)
    in_edges_by_file: dict[str, list[_DepEdge]] = defaultdict(list)
    for e in edges:
        if e.relation in rule.edge_types:
            out_edges_by_file[e.from_file].append(e)
            in_edges_by_file[e.to_file].append(e)

    viol_units: list[tuple[str, str, list[_DepEdge], list[str]]] = []
    for f, u in sorted(units.items()):
        if not _matches_unit(u, subject_m):
            continue
        ce = len({e.to_file for e in out_edges_by_file.get(f, ())})
        ca = len({e.from_file for e in in_edges_by_file.get(f, ())})
        if "maxFanOut" in thresh and ce > int(thresh["maxFanOut"]):
            viol_units.append((
                f,
                f"Vượt ngưỡng maxFanOut={thresh['maxFanOut']} (thực tế {ce}): {f}",
                out_edges_by_file[f],
                [f],
            ))
        if "maxFanIn" in thresh and ca > int(thresh["maxFanIn"]):
            viol_units.append((
                f,
                f"Vượt ngưỡng maxFanIn={thresh['maxFanIn']} (thực tế {ca}): {f}",
                in_edges_by_file[f],
                [f],
            ))
        if "maxInstability" in thresh and (ca + ce) > 0:
            instab = ce / (ca + ce)
            if instab > float(thresh["maxInstability"]):
                viol_units.append((
                    f,
                    f"Vượt ngưỡng maxInstability={thresh['maxInstability']:.2f} (thực tế {instab:.2f}): {f}",
                    out_edges_by_file[f],
                    [f],
                ))

    if "maxCycleSize" in thresh:
        max_cyc = int(thresh["maxCycleSize"])
        adj_set: dict[str, set[str]] = defaultdict(set)
        for e in edges:
            if e.relation in rule.edge_types:
                adj_set[e.from_file].add(e.to_file)
        for comp in _tarjan_scc_files(sorted(units), adj_set):
            if len(comp) > max_cyc and any(_matches_unit(units[f], subject_m) for f in comp):
                viol_units.append((
                    comp[0],
                    f"Vượt ngưỡng maxCycleSize={max_cyc} (kích thước vòng {len(comp)}) ở luật '{rule.id}'",
                    [e for e in edges if e.from_file in set(comp) and e.to_file in set(comp)],
                    comp,
                ))

    if viol_units:
        _emit_unit_violations_for_granularities(
            rule=rule,
            units=units,
            matched_units=viol_units,
            granularities=granularities,
            out=out,
        )


# -------------------------------------------------------------------------------------------------
# Đối chiếu Baseline (`moc_vi_pham_kien_truc`, G035 B10)
# -------------------------------------------------------------------------------------------------


def _is_scope_narrowed(baseline_scope: dict[str, Any], current_scope: dict[str, Any]) -> bool:
    if current_scope.get("focus") and not baseline_scope.get("focus"):
        return True
    if current_scope.get("reaches") and not baseline_scope.get("reaches"):
        return True
    if baseline_scope.get("include_indirect") and not current_scope.get("include_indirect"):
        return True
    base_files = set(baseline_scope.get("files") or [])
    curr_files = set(current_scope.get("files") or [])
    if curr_files and (not base_files or curr_files < base_files):
        return True
    base_gran = set(baseline_scope.get("granularity") or VALID_GRANULARITIES)
    curr_gran = set(current_scope.get("granularity") or VALID_GRANULARITIES)
    if curr_gran < base_gran:
        return True
    base_col = set(baseline_scope.get("collapsed") or [])
    curr_col = set(current_scope.get("collapsed") or [])
    return curr_col > base_col


def compare_with_baseline(
    *,
    current_violations: list[dict[str, Any]],
    rule_set_hash: str,
    scope_digest: str,
    scope: dict[str, Any],
    baseline: dict[str, Any] | None,
    incomplete_scope: bool = False,
) -> dict[str, Any]:
    """So sánh danh sách vi phạm hiện tại với mốc baseline cũ; vô hiệu hóa nếu lệch luật hoặc phạm vi."""
    norm_scope = normalize_scope(scope)
    if baseline is None:
        return {
            "baseline_id": None,
            "new": list(current_violations),
            "existing": [],
            "resolved": [],
            "stale": True,
            "invalidated": True,
            "invalidatedReason": "missing_baseline",
            "can_reduce_debt": False,
        }

    baseline_id = baseline.get("id")
    if incomplete_scope:
        return {
            "baseline_id": baseline_id,
            "new": list(current_violations),
            "existing": [],
            "resolved": [],
            "stale": True,
            "invalidated": True,
            "invalidatedReason": "incomplete_scope",
            "can_reduce_debt": False,
        }

    if baseline.get("rule_set_hash") != rule_set_hash:
        return {
            "baseline_id": baseline_id,
            "new": list(current_violations),
            "existing": [],
            "resolved": [],
            "stale": True,
            "invalidated": True,
            "invalidatedReason": "rule_set_changed",
            "can_reduce_debt": False,
        }

    base_scope_raw = baseline.get("scope") if "scope" in baseline else baseline.get("scope_json")
    base_scope = normalize_scope(base_scope_raw if isinstance(base_scope_raw, dict) else {})
    base_scope_digest = baseline.get("scope_digest") or compute_scope_digest(base_scope)
    if base_scope_digest != scope_digest:
        reason = "scope_narrowed" if _is_scope_narrowed(base_scope, norm_scope) else "scope_changed"
        return {
            "baseline_id": baseline_id,
            "new": list(current_violations),
            "existing": [],
            "resolved": [],
            "stale": True,
            "invalidated": True,
            "invalidatedReason": reason,
            "can_reduce_debt": False,
        }

    raw_base_viols = (
        baseline.get("violations") if "violations" in baseline else baseline.get("violations_json")
    ) or []
    base_by_id: dict[str, dict[str, Any]] = {}
    for item in raw_base_viols:
        if isinstance(item, dict) and item.get("stable_id"):
            base_by_id[str(item["stable_id"])] = item

    curr_by_id: dict[str, dict[str, Any]] = {}
    new_list: list[dict[str, Any]] = []
    existing_list: list[dict[str, Any]] = []
    for v in current_violations:
        sid = str(v["stable_id"])
        curr_by_id[sid] = v
        if sid in base_by_id:
            existing_list.append(v)
        else:
            new_list.append(v)

    resolved_list = [v for sid, v in base_by_id.items() if sid not in curr_by_id]
    return {
        "baseline_id": baseline_id,
        "new": new_list,
        "existing": existing_list,
        "resolved": resolved_list,
        "stale": False,
        "invalidated": False,
        "invalidatedReason": None,
        "can_reduce_debt": len(resolved_list) > 0,
    }


def _filter_baseline_for_policy(
    baseline: dict[str, Any] | None,
    keep: Callable[[str], bool] | None,
) -> dict[str, Any] | None:
    if baseline is None or keep is None:
        return baseline
    raw_viols = (
        baseline.get("violations") if "violations" in baseline else baseline.get("violations_json")
    ) or []
    safe_viols = []
    for v in raw_viols:
        if not isinstance(v, dict):
            continue
        ff, tf = v.get("from_file"), v.get("to_file")
        if ff and not keep(str(ff)):
            continue
        if tf and not keep(str(tf)):
            continue
        safe_viols.append(v)
    return {**baseline, "violations": safe_viols}


def check_arch_rules(
    conn: sqlite3.Connection,
    rule_set: dict[str, Any] | list[dict[str, Any]],
    *,
    scope: dict[str, Any] | None = None,
    baseline: dict[str, Any] | None = None,
    compare_baseline: bool = False,
    source: SourcePolicy | None = None,
    keep_file: Callable[[str], bool] | None = None,
    incomplete_scope: bool = False,
) -> dict[str, Any]:
    """Đánh giá tập luật kiến trúc khai báo trên đồ thị SQLite và (tùy chọn) đối chiếu baseline."""
    payload = _extract_rule_set_payload(rule_set)
    effective_scope = normalize_scope(scope if scope is not None else payload.get("scope"))
    rule_set_hash = compute_rule_set_hash(payload)
    scope_digest = compute_scope_digest(effective_scope)
    granularities = tuple(effective_scope["granularity"])

    compiled_rules, regex_errors = _compile_rules(
        payload["rules"],
        include_indirect=bool(effective_scope["include_indirect"]),
    )

    effective_keep: Callable[[str], bool] | None
    if source is not None and keep_file is not None:
        def _both_keep(rel: str) -> bool:
            return source.allows(rel) and keep_file(rel)

        effective_keep = _both_keep
    elif source is not None:
        effective_keep = source.allows
    else:
        effective_keep = keep_file

    units, edges, filtered_any = _load_graph_snapshot(conn, keep=effective_keep)
    scoped_units, scoped_edges = _apply_scope_filter(units, edges, effective_scope)

    adj: dict[str, list[_DepEdge]] = defaultdict(list)
    for e in scoped_edges:
        adj[e.from_file].append(e)

    violations: list[dict[str, Any]] = []
    allowed_rules = [r for r in compiled_rules if r.kind == "allowed"]
    _evaluate_allowed_rules(allowed_rules, scoped_units, scoped_edges, granularities, violations)

    for r in compiled_rules:
        if r.kind == "forbidden":
            _evaluate_forbidden(r, scoped_units, scoped_edges, adj, granularities, violations)
        elif r.kind == "required":
            _evaluate_required(r, scoped_units, adj, granularities, violations)
        elif r.kind == "orphan":
            _evaluate_orphan(r, scoped_units, scoped_edges, granularities, violations)
        elif r.kind == "reachable":
            _evaluate_reachable(r, scoped_units, scoped_edges, adj, granularities, violations)
        if r.threshold:
            _evaluate_thresholds(r, scoped_units, scoped_edges, granularities, violations)

    # Khử trùng theo stable_id và sắp xếp tất định
    deduped: dict[str, dict[str, Any]] = {}
    for v in violations:
        deduped.setdefault(str(v["stable_id"]), v)
    ordered_violations = sorted(
        deduped.values(),
        key=lambda item: (item["granularity"], item["rule_id"], item["stable_id"]),
    )

    baseline_cmp: dict[str, Any] | None = None
    if baseline is not None or compare_baseline:
        safe_baseline = _filter_baseline_for_policy(baseline, effective_keep)
        baseline_cmp = compare_with_baseline(
            current_violations=ordered_violations,
            rule_set_hash=rule_set_hash,
            scope_digest=scope_digest,
            scope=effective_scope,
            baseline=safe_baseline,
            incomplete_scope=incomplete_scope,
        )

    return {
        "rule_set_hash": rule_set_hash,
        "scope_digest": scope_digest,
        "scope": effective_scope,
        "violations": ordered_violations,
        "baseline": baseline_cmp,
        "regex_errors": regex_errors,
        "filtered_by_policy": bool(source is not None or filtered_any),
    }


def save_and_check_arch_rules(
    graph_conn: sqlite3.Connection,
    app_conn: sqlite3.Connection,
    project_id: str,
    rule_set: dict[str, Any] | list[dict[str, Any]] | None = None,
    *,
    scope: dict[str, Any] | None = None,
    save_baseline: bool = False,
    baseline_id: str | None = None,
    source: SourcePolicy | None = None,
) -> dict[str, Any]:
    """Tiện ích tích hợp lưu/đọc `luat_kien_truc` & `moc_vi_pham_kien_truc` qua `AppPrefsStore`."""
    store = AppPrefsStore(app_conn)
    if rule_set is None:
        stored_rules = store.get_arch_rules(project_id)
        if stored_rules is None:
            return {
                "rule_set_hash": compute_rule_set_hash({"rules": []}),
                "scope_digest": compute_scope_digest(scope),
                "scope": normalize_scope(scope),
                "violations": [],
                "baseline": compare_with_baseline(
                    current_violations=[],
                    rule_set_hash=compute_rule_set_hash({"rules": []}),
                    scope_digest=compute_scope_digest(scope),
                    scope=normalize_scope(scope),
                    baseline=None,
                ),
                "regex_errors": [],
                "filtered_by_policy": source is not None,
            }
        effective_rules = stored_rules["payload"]
    else:
        effective_rules = _extract_rule_set_payload(rule_set)

    norm_scope = normalize_scope(scope if scope is not None else effective_rules.get("scope"))
    r_hash = compute_rule_set_hash(effective_rules)
    s_digest = compute_scope_digest(norm_scope)

    existing_baseline = store.get_arch_baseline(project_id, baseline_id)
    result = check_arch_rules(
        graph_conn,
        effective_rules,
        scope=norm_scope,
        baseline=existing_baseline,
        compare_baseline=True,
        source=source,
    )

    if save_baseline and not result["regex_errors"]:
        saved = store.save_arch_baseline(
            project_id,
            {
                **({"id": baseline_id} if baseline_id else {}),
                "rule_set_hash": r_hash,
                "scope_digest": s_digest,
                "scope": norm_scope,
                "violations": result["violations"],
            },
        )
        result["saved_baseline"] = saved
    return result
