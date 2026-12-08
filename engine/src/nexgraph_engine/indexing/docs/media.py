"""Chép lời audio/video trên máy bằng faster-whisper (không đóng gói, spec F10 §4.5) và dò công cụ ngoài."""
from __future__ import annotations

import shutil
import threading
from importlib.util import find_spec
from pathlib import Path

from nexgraph_engine.adapters.graphify.ingest import transcribe as gt
from nexgraph_engine.core.ids import is_valid_sha256

MISSING_WHISPER = "Cần cài faster-whisper để chép lời"


class TranscriptCancelled(Exception):
    """Người dùng huỷ job giữa lúc đang chép lời một tệp; bản dở không được lưu."""


def has_whisper() -> bool:
    return find_spec("faster_whisper") is not None


def has_gws() -> bool:
    """Google Workspace CLI: cần để xuất lối tắt .gdoc/.gsheet/.gslides (W6)."""
    return shutil.which("gws") is not None


def _transcript_path(out_dir: Path, sha: str) -> Path:
    if not is_valid_sha256(sha):
        raise ValueError(f"Mã băm sha256 không hợp lệ: {sha!r}")
    base = Path(out_dir).resolve()
    cached = base / f"{sha}.txt"
    if cached.is_symlink():
        raise ValueError(f"Từ chối bản chép lời symlink: {cached}")
    return cached


def google_text(path: Path, sha: str, out_dir: Path) -> str:
    """Chữ của lối tắt Google Workspace, xuất bằng `gws` qua graphify và lưu theo mã băm như bản chép lời."""
    from tempfile import TemporaryDirectory

    from nexgraph_engine.adapters.graphify.extract import xlsx_to_markdown
    from nexgraph_engine.adapters.graphify.ingest import convert_google_workspace_file
    cached = _transcript_path(out_dir, sha)
    if cached.is_file():
        return cached.read_text(encoding="utf-8")
    with TemporaryDirectory(prefix="nexgraph-gws-") as tmp:
        md = convert_google_workspace_file(Path(path), Path(tmp), xlsx_to_markdown=xlsx_to_markdown)
        if md is None:
            raise RuntimeError("gws không xuất được nội dung")
        text = md.read_text(encoding="utf-8")
    cached.parent.mkdir(parents=True, exist_ok=True)
    cached.write_text(text, encoding="utf-8")
    return text


def tools_available() -> dict[str, bool]:
    return {"ffmpeg": shutil.which("ffmpeg") is not None, "faster_whisper": has_whisper(),
            "git": shutil.which("git") is not None, "gh": shutil.which("gh") is not None,
            "yt_dlp": find_spec("yt_dlp") is not None, "gws": has_gws(),
            "psycopg": find_spec("psycopg") is not None}  # nguồn PostgreSQL (W11)


def transcript_for(path: Path, sha: str, out_dir: Path, *, cancel: threading.Event | None = None) -> str:
    """Bản chép lời lưu theo mã băm tệp trong thư mục dữ liệu app (không ghi vào project, không trùng tên giữa thư mục)."""
    cached = _transcript_path(out_dir, sha)
    if cached.is_file():
        return cached.read_text(encoding="utf-8")
    # Không gọi gt.transcribe(): nó cache theo tên tệp và print ra stdout.
    model = gt._get_whisper()(gt._model_name(), device="cpu", compute_type="int8")
    segments, _ = model.transcribe(str(path), beam_size=5, initial_prompt=gt._FALLBACK_PROMPT)
    lines: list[str] = []
    for seg in segments:  # segments là generator: chép lời diễn ra trong vòng lặp này, nên kiểm tra huỷ ở đây
        if cancel is not None and cancel.is_set():
            raise TranscriptCancelled(str(path))
        if seg.text.strip():
            lines.append(seg.text.strip())
    text = "\n".join(lines)
    cached.parent.mkdir(parents=True, exist_ok=True)
    cached.write_text(text, encoding="utf-8")
    return text
