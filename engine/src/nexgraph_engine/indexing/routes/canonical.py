"""Chuẩn hoá đường dẫn HTTP thành khoá tuyến tất định `__route__<METHOD>__<canon_path>` (W2.6).

Thay thế mọi tham số động (`:id`, `{id}`, `<int:id>`, `${x}`, `$id`, `%s`) bằng `{}`,
loại bỏ đường dẫn tệp cục bộ (`./`, `.json`, `.png`, ...) và các mẫu quá rộng (`/{}`, `/{}/{}`).
"""
from __future__ import annotations

import re
from dataclasses import dataclass

CANON_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ANY"})

LOCAL_FILE_EXTS = frozenset({
    ".json", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico",
    ".css", ".scss", ".less", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
    ".html", ".htm", ".xml", ".txt", ".md", ".yaml", ".yml", ".pdf",
    ".woff", ".woff2", ".ttf", ".eot", ".map", ".wasm", ".csv",
})

_SCHEME_HOST_RE = re.compile(r"^https?://([^/?#]+)", re.IGNORECASE)
_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1"})
_LEAD_TEMPLATE_VAR_RE = re.compile(r"^(?:\$\{[^}]+\}|\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_.]*|%s)(?=/)")
_DISALLOWED_SCHEME_RE = re.compile(r"^(?:mailto|tel|data|javascript|file|ws|wss|ftp):", re.IGNORECASE)
_PARAM_SEGMENT_RE = re.compile(
    r"^(?:"
    r":[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?"   # :id, :userId, :id(\d+)
    r"|\{[^}]+\}"                               # {id}, {id:int}, {id:\d+}
    r"|<[^>]+>"                                 # <int:id>, <id>, <uuid:pk>
    r"|\$\{[^}]+\}"                             # ${id}, ${user.id}
    r"|\$[A-Za-z_][A-Za-z0-9_.]*"               # $id (Dart/PHP string interpolation)
    r"|%[sdif]"                                 # %s, %d
    r"|\*"                                      # wildcard *
    r")$"
)
_INLINE_PARAM_RE = re.compile(r"\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\{[^}]+\}|<[^>]+>|:[A-Za-z_][A-Za-z0-9_]*")


@dataclass(frozen=True)
class CanonicalRoute:
    method: str
    path: str
    key: str


def _normalize_segment(seg: str) -> str:
    if _PARAM_SEGMENT_RE.match(seg):
        return "{}"
    if _INLINE_PARAM_RE.search(seg):
        replaced = _INLINE_PARAM_RE.sub("{}", seg)
        # Nếu cả đoạn biến thành placeholder sau khi thay (vd `prefix-{id}` hay `{id}`), giữ dạng gọn
        return "{}" if replaced == "{}" else replaced
    return seg


def is_external_http_url(raw: str) -> bool:
    """True nếu `raw` là URL HTTP/HTTPS trỏ tới host ngoài (không phải localhost / placeholder)."""
    if not raw or not isinstance(raw, str):
        return False
    text = raw.strip().strip("'\"`")
    m = _SCHEME_HOST_RE.match(text)
    if not m:
        return False
    host_port = m.group(1).strip().lower()
    if any(tok in host_port for tok in ("{", "}", "$", "%s")):
        return False
    host = host_port.split("@")[-1]
    if host.startswith("["):
        host = host.split("]", 1)[0] + "]"
    else:
        host = host.split(":", 1)[0]
    return host not in _LOCAL_HOSTS


def canonicalize_path(raw: str) -> str | None:
    """Chuẩn hoá URL/path HTTP; trả `None` nếu là tệp cục bộ, không hợp lệ hoặc quá rộng (`/{}`)."""
    if not raw or not isinstance(raw, str):
        return None
    text = raw.strip().strip("'\"`")
    if not text or any(ch.isspace() for ch in text):
        return None
    if _DISALLOWED_SCHEME_RE.match(text):
        return None
    if text.startswith(("./", "../", ".\\", "..\\")):
        return None

    had_scheme = False
    m_scheme = _SCHEME_HOST_RE.match(text)
    if m_scheme:
        text = text[m_scheme.end():] or "/"
        had_scheme = True
    else:
        m_var = _LEAD_TEMPLATE_VAR_RE.match(text)
        if m_var:
            text = text[m_var.end():] or "/"
            had_scheme = True

    text = text.split("#", 1)[0].split("?", 1)[0]
    if not text:
        return None
    if not text.startswith("/"):
        if not had_scheme:
            return None
        text = "/" + text

    # Chặn đường dẫn tệp tĩnh (.json, .png, .js, ...)
    lower = text.lower()
    if any(lower.endswith(ext) for ext in LOCAL_FILE_EXTS):
        return None

    raw_segs = [s for s in text.split("/") if s]
    if not raw_segs:
        return None  # từ chối root `/` quá rộng
    if any(s in (".", "..") for s in raw_segs):
        return None

    norm_segs = [_normalize_segment(s) for s in raw_segs]
    # Từ chối mẫu quá rộng không có đoạn tĩnh nào (`/{}`, `/{}/{}`, ...)
    if all(s == "{}" for s in norm_segs):
        return None

    return "/" + "/".join(norm_segs)


def canonicalize_route(method: str | None, raw_path: str) -> CanonicalRoute | None:
    """Chuẩn hoá `(method, raw_path)` thành `CanonicalRoute(method, path, '__route__<M>__<path>')`."""
    canon_path = canonicalize_path(raw_path)
    if canon_path is None:
        return None
    m = (method or "ANY").strip().upper()
    if m == "ALL" or m not in CANON_METHODS:
        m = "ANY"
    return CanonicalRoute(method=m, path=canon_path, key=f"__route__{m}__{canon_path}")


def join_route_prefix(prefix: str | None, sub: str | None) -> str:
    """Ghép prefix controller/router với đường dẫn con của handler (`@Controller('api/orders')` + `@Get(':id')`)."""
    p = (prefix or "").strip().strip("'\"`")
    s = (sub or "").strip().strip("'\"`")
    if s.startswith(("http://", "https://")):
        return s
    parts: list[str] = []
    for piece in (p, s):
        cleaned = piece.strip("/")
        if cleaned:
            parts.append(cleaned)
    return "/" + "/".join(parts) if parts else "/"
