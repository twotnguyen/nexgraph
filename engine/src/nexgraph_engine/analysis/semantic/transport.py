"""Hai đường gọi model (thuần `urllib`, 0 SDK ngoài, chặn redirect + SSRF).

- Đường B (`DirectTransport`): 3 adapter REST chuẩn thuần `urllib`:
  1. `openai_compat` (`/chat/completions` — OpenAI, Ollama, LM Studio, OpenRouter, DeepSeek, Groq, Azure OpenAI)
  2. `anthropic` (`/v1/messages` — header `x-api-key`, `anthropic-version`, khối ảnh base64)
  3. `gemini` (`generateContent` — header `x-goog-api-key`, khối ảnh `inline_data`)
  Kèm sổ theo dõi token & chi phí ước tính cục bộ opt-in (`.nexgraph/cost.json`) có bảng đơn giá cấu hình được.
- Đường A (`LlmQueue`): engine xếp khối vào hàng đợi; main kéo khối, gọi model bằng tài khoản app, rồi gửi kết quả.
"""
from __future__ import annotations

import json
import os
import queue
import re
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections import deque
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from nexgraph_engine.adapters.graphify.llm import (
    _LLM_JSON_MAX_BYTES,
    _openai_max_tokens_kwarg,
    _resolve_temperature,
    provider_base_url_ok,
)

from nexgraph_engine.analysis.semantic.chunks import Chunk
from nexgraph_engine.analysis.semantic.url_guard import validate_loopback_url, validate_provider_url

ProviderKind = Literal["openai_compat", "anthropic", "gemini"]
PROVIDERS: tuple[str, ...] = ("openai_compat", "anthropic", "gemini")
ANTHROPIC_API_VERSION = "2023-06-01"
_GEMINI_MODEL_RE = re.compile(r"^[A-Za-z0-9._:-]{1,200}$")

# Bảng đơn giá mặc định (USD / 1 triệu token: (input_per_1m, output_per_1m)).
# Model cục bộ (Ollama/LM Studio) hoặc không có trong bảng mặc định tính 0.0 USD.
DEFAULT_UNIT_PRICES: dict[str, tuple[float, float]] = {
    "gpt-4o": (2.50, 10.00),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-4.1": (2.00, 8.00),
    "gpt-4.1-mini": (0.40, 1.60),
    "gpt-4.1-nano": (0.10, 0.40),
    "o3-mini": (1.10, 4.40),
    "claude-opus-4": (15.00, 75.00),
    "claude-sonnet-4": (3.00, 15.00),
    "claude-3-7-sonnet": (3.00, 15.00),
    "claude-3-5-sonnet": (3.00, 15.00),
    "claude-3-5-haiku": (0.80, 4.00),
    "gemini-2.5-pro": (1.25, 10.00),
    "gemini-2.5-flash": (0.15, 0.60),
    "gemini-2.0-flash": (0.10, 0.40),
    "deepseek-chat": (0.27, 1.10),
    "deepseek-reasoner": (0.55, 2.19),
}


class ChunkError(Exception):
    """Một khối hỏng (model lỗi, JSON hỏng, thiếu trường). Job vẫn chạy tiếp các khối khác."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # urllib chép cả header Authorization/x-api-key sang host mới khi chuyển hướng: không cho key đi tiếp.
    def redirect_request(self, *args, **kwargs):
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def check_base_url(base_url: str) -> str:
    url = base_url.strip().rstrip("/")
    if not url or not provider_base_url_ok(url, "direct", warn=False):
        raise ValueError("base_url phải là http(s)://")
    return validate_provider_url(url)


def check_loopback_base_url(base_url: str) -> str:
    url = base_url.strip().rstrip("/")
    if not url or not provider_base_url_ok(url, "direct", warn=False):
        raise ValueError("base_url phải là http(s)://")
    return validate_loopback_url(url)


def _normalize_gemini_model(model: str) -> str:
    cleaned = model.strip()
    if cleaned.startswith("models/"):
        cleaned = cleaned[len("models/"):]
    if not cleaned or ".." in cleaned or not _GEMINI_MODEL_RE.fullmatch(cleaned):
        raise ValueError("Tên model Gemini không hợp lệ")
    return cleaned


def _normalize_price_table(
    overrides: Mapping[str, Any] | None,
) -> dict[str, tuple[float, float]]:
    table = dict(DEFAULT_UNIT_PRICES)
    if not overrides:
        return table
    for name, raw in overrides.items():
        if not isinstance(name, str) or not name.strip():
            continue
        key = name.strip().lower()
        if isinstance(raw, (tuple, list)) and len(raw) == 2:
            try:
                inp, out = float(raw[0]), float(raw[1])
            except (TypeError, ValueError):
                continue
        elif isinstance(raw, Mapping):
            try:
                inp = float(raw.get("input_per_1m", raw.get("input", 0.0)))
                out = float(raw.get("output_per_1m", raw.get("output", 0.0)))
            except (TypeError, ValueError):
                continue
        else:
            continue
        if inp >= 0.0 and out >= 0.0:
            table[key] = (inp, out)
    return table


def lookup_unit_price(
    model: str,
    price_table: Mapping[str, Any] | None = None,
) -> tuple[float, float]:
    """Tra đơn giá `(input_per_1m, output_per_1m)` USD cho `model`; khớp chính xác rồi khớp tiền tố dài nhất."""
    table = _normalize_price_table(price_table)
    key = model.strip().lower()
    if key.startswith("models/"):
        key = key[len("models/"):]
    key_candidates: tuple[str, ...]
    if "/" in key and key not in table:
        # Hỗ trợ định dạng OpenRouter `provider/model` nếu chưa khai báo đầy đủ.
        bare = key.rsplit("/", 1)[-1]
        if bare in table:
            return table[bare]
        key_candidates = (key, bare)
    else:
        key_candidates = (key,)
    for candidate in key_candidates:
        if candidate in table:
            return table[candidate]
    best_match: tuple[int, tuple[float, float]] | None = None
    for candidate in key_candidates:
        for prefix, pair in table.items():
            if (
                candidate.startswith(prefix)
                and (len(candidate) == len(prefix) or candidate[len(prefix)] in ("-", ":", ".", "@"))
                and (best_match is None or len(prefix) > best_match[0])
            ):
                best_match = (len(prefix), pair)
    return best_match[1] if best_match is not None else (0.0, 0.0)


def estimate_cost_usd(
    model: str,
    input_tokens: int,
    output_tokens: int,
    *,
    price_table: Mapping[str, Any] | None = None,
) -> float:
    """Ước tính chi phí USD theo số token và bảng đơn giá cấu hình được."""
    inp_rate, out_rate = lookup_unit_price(model, price_table)
    in_tok = max(0, int(input_tokens))
    out_tok = max(0, int(output_tokens))
    return round((in_tok * inp_rate + out_tok * out_rate) / 1_000_000.0, 8)


def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def record_cost_ledger(
    cost_path: Path,
    *,
    provider: str,
    model: str,
    input_tokens: int,
    output_tokens: int,
    target: str = "",
    files: int = 0,
    price_table: Mapping[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Ghi nối số liệu token và chi phí ước tính vào sổ cục bộ opt-in (`.nexgraph/cost.json`).

    - Không ghi API key hay URL bí mật.
    - Từ chối ghi qua symlink; giữ nguyên tệp cũ nếu JSON hiện có bị hỏng (không ghi đè mất dữ liệu người dùng).
    """
    path = Path(cost_path)
    if path.is_symlink():
        return None
    ledger: dict[str, Any] = {
        "version": 1,
        "total_input_tokens": 0,
        "total_output_tokens": 0,
        "total_estimated_cost_usd": 0.0,
        "unit_prices": {},
        "runs": [],
    }
    if path.exists():
        try:
            existing = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(existing, dict):
                return None
            runs = existing.get("runs", [])
            tot_in = existing.get("total_input_tokens", 0)
            tot_out = existing.get("total_output_tokens", 0)
            tot_cost = existing.get("total_estimated_cost_usd", 0.0)
            if (
                not isinstance(runs, list)
                or type(tot_in) is not int
                or type(tot_out) is not int
                or not isinstance(tot_cost, (int, float))
                or isinstance(tot_cost, bool)
            ):
                return None
            unit_prices = existing.get("unit_prices")
            ledger = {
                **existing,
                "version": existing.get("version", 1),
                "total_input_tokens": tot_in,
                "total_output_tokens": tot_out,
                "total_estimated_cost_usd": float(tot_cost),
                "unit_prices": unit_prices if isinstance(unit_prices, dict) else {},
                "runs": list(runs),
            }
        except (OSError, ValueError):
            return None

    # Kết hợp bảng đơn giá lưu trong tệp (nếu người dùng tuỳ chỉnh) và `price_table` truyền vào.
    merged_prices: dict[str, Any] = {}
    if isinstance(ledger.get("unit_prices"), dict):
        merged_prices.update(ledger["unit_prices"])
    if price_table:
        merged_prices.update(price_table)

    in_tok = max(0, int(input_tokens))
    out_tok = max(0, int(output_tokens))
    run_cost = estimate_cost_usd(model, in_tok, out_tok, price_table=merged_prices)
    ledger["runs"].append({
        "date": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "provider": provider,
        "model": model,
        "target": target,
        "input_tokens": in_tok,
        "output_tokens": out_tok,
        "estimated_cost_usd": run_cost,
        "files": max(0, int(files)),
    })
    ledger["total_input_tokens"] += in_tok
    ledger["total_output_tokens"] += out_tok
    ledger["total_estimated_cost_usd"] = round(float(ledger["total_estimated_cost_usd"]) + run_cost, 8)
    try:
        _write_json_atomic(path, ledger)
    except OSError:
        return None
    return ledger


class DirectTransport:
    def __init__(
        self,
        base_url: str,
        api_key: str,
        model: str,
        *,
        provider: ProviderKind = "openai_compat",
        timeout: float = 600.0,
        cost_ledger_path: Path | None = None,
        price_table: Mapping[str, Any] | None = None,
        auto_record_cost: bool = True,
        cost_target: str = "",
        require_loopback: bool = False,
    ) -> None:
        if provider not in PROVIDERS:
            raise ValueError(f"Provider không được hỗ trợ: {provider!r}; cho phép: {', '.join(PROVIDERS)}")
        self.require_loopback = bool(require_loopback)
        self.base_url = check_loopback_base_url(base_url) if self.require_loopback else check_base_url(base_url)
        self.provider: ProviderKind = provider
        self.model = _normalize_gemini_model(model) if provider == "gemini" else model
        self.timeout = timeout
        self._api_key = api_key
        self.cost_ledger_path = Path(cost_ledger_path) if cost_ledger_path is not None else None
        self.price_table = dict(price_table) if price_table is not None else None
        self.auto_record_cost = auto_record_cost
        self.cost_target = cost_target
        self._ledger_lock = threading.Lock()

    def __repr__(self) -> str:  # không để key lọt vào traceback/log
        return f"DirectTransport(provider={self.provider!r}, base_url={self.base_url!r}, model={self.model!r})"

    def _post_json(self, url: str, body: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
        if self.require_loopback:
            check_loopback_base_url(url)
        request = urllib.request.Request(
            url,
            data=json.dumps(body).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with _OPENER.open(request, timeout=self.timeout) as response:
                raw = response.read(_LLM_JSON_MAX_BYTES + 1)
        except urllib.error.HTTPError as exc:
            raise ChunkError(f"Model trả về HTTP {exc.code}") from None
        except (urllib.error.URLError, OSError) as exc:
            raise ChunkError(f"Không gọi được model ({type(exc).__name__})") from None
        if len(raw) > _LLM_JSON_MAX_BYTES:
            raise ChunkError("Phản hồi của model quá lớn")
        try:
            data = json.loads(raw)
        except (ValueError, TypeError, RecursionError, MemoryError):
            raise ChunkError("Phản hồi của model không phải JSON hợp lệ") from None
        if not isinstance(data, dict):
            raise ChunkError("Phản hồi của model không phải đối tượng JSON")
        return data

    def _complete_openai_compat(self, chunk: Chunk) -> tuple[str, int, int]:
        content: str | list[dict[str, Any]] = chunk.user
        if chunk.images:
            content = [
                {"type": "text", "text": chunk.user},
                *(
                    {"type": "image_url", "image_url": {"url": f"data:{t};base64,{b}", "detail": "auto"}}
                    for b, t in zip(chunk.images, chunk.image_types, strict=True)
                ),
            ]
        body: dict[str, Any] = {
            "model": self.model,
            "stream": False,
            "messages": [{"role": "system", "content": chunk.system}, {"role": "user", "content": content}],
            **_openai_max_tokens_kwarg("openai", chunk.max_output_tokens),
        }
        temperature = _resolve_temperature(0, self.model)
        if temperature is not None:
            body["temperature"] = temperature
        headers = {"Content-Type": "application/json"}
        if self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        endpoint = self.base_url if self.base_url.endswith("/chat/completions") else f"{self.base_url}/chat/completions"
        data = self._post_json(endpoint, body, headers)
        try:
            raw_content = data["choices"][0]["message"]["content"]
            if isinstance(raw_content, list):
                text = "".join(
                    part["text"]
                    for part in raw_content
                    if isinstance(part, dict) and isinstance(part.get("text"), str)
                )
            else:
                text = str(raw_content or "")
        except (KeyError, IndexError, TypeError):
            raise ChunkError("Phản hồi của model không đúng định dạng OpenAI") from None
        raw_usage = data.get("usage")
        usage: dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
        return text, int(usage.get("prompt_tokens") or 0), int(usage.get("completion_tokens") or 0)

    def _complete_anthropic(self, chunk: Chunk) -> tuple[str, int, int]:
        content: str | list[dict[str, Any]] = chunk.user
        if chunk.images:
            content = [
                *(
                    {
                        "type": "image",
                        "source": {"type": "base64", "media_type": media_type, "data": b64},
                    }
                    for b64, media_type in zip(chunk.images, chunk.image_types, strict=True)
                ),
                {"type": "text", "text": chunk.user},
            ]
        body: dict[str, Any] = {
            "model": self.model,
            "max_tokens": chunk.max_output_tokens,
            "messages": [{"role": "user", "content": content}],
        }
        if chunk.system:
            body["system"] = chunk.system
        temperature = _resolve_temperature(0, self.model)
        if temperature is not None:
            body["temperature"] = temperature
        headers = {
            "Content-Type": "application/json",
            "anthropic-version": ANTHROPIC_API_VERSION,
        }
        if self._api_key:
            headers["x-api-key"] = self._api_key
        if self.base_url.endswith("/messages"):
            endpoint = self.base_url
        elif self.base_url.endswith("/v1"):
            endpoint = f"{self.base_url}/messages"
        else:
            endpoint = f"{self.base_url}/v1/messages"
        data = self._post_json(endpoint, body, headers)
        blocks = data.get("content")
        if not isinstance(blocks, list):
            raise ChunkError("Phản hồi của model không đúng định dạng Anthropic")
        text = "".join(
            block["text"]
            for block in blocks
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
        )
        raw_usage = data.get("usage")
        usage: dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
        input_tokens = (
            int(usage.get("input_tokens") or 0)
            + int(usage.get("cache_read_input_tokens") or 0)
            + int(usage.get("cache_creation_input_tokens") or 0)
        )
        output_tokens = int(usage.get("output_tokens") or 0)
        return text, input_tokens, output_tokens

    def _complete_gemini(self, chunk: Chunk) -> tuple[str, int, int]:
        parts: list[dict[str, Any]] = [{"text": chunk.user}]
        for b64, media_type in zip(chunk.images, chunk.image_types, strict=True):
            parts.append({"inline_data": {"mime_type": media_type, "data": b64}})
        gen_config: dict[str, Any] = {"maxOutputTokens": chunk.max_output_tokens}
        temperature = _resolve_temperature(0, self.model)
        if temperature is not None:
            gen_config["temperature"] = temperature
        body: dict[str, Any] = {
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": gen_config,
        }
        if chunk.system:
            body["systemInstruction"] = {"parts": [{"text": chunk.system}]}
        headers = {"Content-Type": "application/json"}
        if self._api_key:
            # Gửi key qua header chuẩn `x-goog-api-key`, tuyệt đối không gắn vào query string URL.
            headers["x-goog-api-key"] = self._api_key
        if self.base_url.endswith(":generateContent"):
            endpoint = self.base_url
        else:
            model_seg = urllib.parse.quote(self.model, safe="._:-")
            if self.base_url.endswith(("/v1beta", "/v1")):
                endpoint = f"{self.base_url}/models/{model_seg}:generateContent"
            else:
                endpoint = f"{self.base_url}/v1beta/models/{model_seg}:generateContent"
        data = self._post_json(endpoint, body, headers)
        try:
            candidates = data["candidates"]
            if not isinstance(candidates, list) or not candidates:
                raise KeyError("candidates")
            res_parts = candidates[0]["content"]["parts"]
            if not isinstance(res_parts, list):
                raise TypeError("parts")
            text = "".join(
                part["text"]
                for part in res_parts
                if isinstance(part, dict) and isinstance(part.get("text"), str)
            )
        except (KeyError, IndexError, TypeError):
            raise ChunkError("Phản hồi của model không đúng định dạng Gemini") from None
        raw_usage = data.get("usageMetadata")
        usage: dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
        return text, int(usage.get("promptTokenCount") or 0), int(usage.get("candidatesTokenCount") or 0)

    def record_usage(
        self,
        input_tokens: int,
        output_tokens: int,
        *,
        target: str | None = None,
        files: int = 0,
    ) -> dict[str, Any] | None:
        """Ghi token + chi phí ước tính vào `.nexgraph/cost.json` nếu opt-in đã bật."""
        if self.cost_ledger_path is None:
            return None
        with self._ledger_lock:
            return record_cost_ledger(
                self.cost_ledger_path,
                provider=self.provider,
                model=self.model,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                target=self.cost_target if target is None else target,
                files=files,
                price_table=self.price_table,
            )

    def complete(self, chunk: Chunk) -> tuple[str, int, int]:
        """Trả (text, input_tokens, output_tokens). Lỗi mạng/HTTP thành ChunkError không chứa key."""
        if self.provider == "anthropic":
            text, in_tok, out_tok = self._complete_anthropic(chunk)
        elif self.provider == "gemini":
            text, in_tok, out_tok = self._complete_gemini(chunk)
        else:
            text, in_tok, out_tok = self._complete_openai_compat(chunk)
        if self.auto_record_cost and self.cost_ledger_path is not None:
            self.record_usage(in_tok, out_tok, files=len(chunk.files))
        return text, in_tok, out_tok


class LlmQueue:
    """Hàng đợi khối của một job đường A. Engine `offer` rồi `wait`; main gọi `next` và `answer` qua HTTP."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pending: deque[Chunk] = deque()
        self._open: set[str] = set()  # đã xếp hàng, chưa có kết quả
        self._answers: queue.Queue[tuple[str, str | None, str | None]] = queue.Queue()
        self.closed = False

    def offer(self, chunks: list[Chunk]) -> None:
        with self._lock:
            self._pending.extend(chunks)
            self._open.update(c.id for c in chunks)

    def next(self) -> Chunk | None:
        with self._lock:
            return None if self.closed or not self._pending else self._pending.popleft()

    def answer(self, chunk_id: str, text: str | None, error: str | None) -> str:
        """'ok' | 'closed' | 'unknown' (không có hoặc đã trả lời)."""
        with self._lock:
            if self.closed:
                return "closed"
            if chunk_id not in self._open:
                return "unknown"
            self._open.discard(chunk_id)
            self._pending = deque(c for c in self._pending if c.id != chunk_id)
        self._answers.put((chunk_id, text, error))
        return "ok"

    def wait(self, timeout: float) -> tuple[str, str | None, str | None] | None:
        try:
            return self._answers.get(timeout=timeout)
        except queue.Empty:
            return None

    def close(self) -> None:
        with self._lock:
            self.closed = True
            self._pending.clear()
