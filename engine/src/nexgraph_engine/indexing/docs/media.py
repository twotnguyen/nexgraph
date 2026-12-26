"""Chép lời audio/video trên máy bằng faster-whisper (INT8, mặc định `small`) và dò công cụ ngoài."""
from __future__ import annotations

import inspect
import os
import shutil
import sys
import threading
from collections.abc import Sequence
from importlib.util import find_spec
from pathlib import Path
from typing import TYPE_CHECKING

from nexgraph_engine.adapters.graphify.ingest import transcribe as gt
from nexgraph_engine.core.ids import is_valid_sha256

if TYPE_CHECKING:
    from nexgraph_engine.storage.store.graph_store import GraphStore

MISSING_WHISPER = "Cần cài faster-whisper để chép lời"

# CH-15 / 1D: bổ sung đủ 10 định dạng audio/video (gồm `.avi`, `.m4v`), khớp `graphify.transcribe`.
MEDIA_EXTS = frozenset({".mp3", ".wav", ".m4a", ".ogg", ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"})

DEFAULT_WHISPER_MODEL = "small"
SUPPORTED_WHISPER_MODELS: tuple[str, ...] = ("tiny", "base", "small", "medium", "large-v3")
WHISPER_MODEL_ENV = "GRAPHIFY_WHISPER_MODEL"
WHISPER_PROMPT_ENV = "GRAPHIFY_WHISPER_PROMPT"
WHISPER_MODELS_DIR_ENV = "NEXGRAPH_WHISPER_MODELS_DIR"
WHISPER_ALLOW_DOWNLOAD_ENV = "NEXGRAPH_WHISPER_ALLOW_DOWNLOAD"
# Thư mục model đóng sẵn do launcher Electron truyền vào (<resources>/models/whisper); đứng sau
# các thư mục người dùng tải để model người dùng luôn thắng bản đóng sẵn.
WHISPER_DIR_ENV = "NEXGRAPH_WHISPER_DIR"
# faster-whisper cần đủ bộ tệp này (và một trong hai tệp từ vựng) mới nạp được model cục bộ.
WHISPER_REQUIRED_FILES = ("model.bin", "config.json", "tokenizer.json")
WHISPER_VOCAB_FILES = ("vocabulary.txt", "vocabulary.json")
_NON_CODE_KINDS = ("file", "directory", "repository", "document", "concept")


class TranscriptCancelled(Exception):
    """Người dùng huỷ job giữa lúc đang chép lời một tệp; bản dở không được lưu."""


def has_whisper() -> bool:
    return find_spec("faster_whisper") is not None


def has_gws() -> bool:
    """Google Workspace CLI: cần để xuất lối tắt .gdoc/.gsheet/.gslides (W6)."""
    return shutil.which("gws") is not None


def _default_model_dirs() -> list[Path]:
    """Danh sách thư mục tìm model Whisper cục bộ, theo thứ tự ưu tiên.

    Model người dùng tải (`<userData>/models/whisper`, `<dataDir>/models/whisper`) thắng model đóng sẵn.
    `NEXGRAPH_WHISPER_DIR` do launcher Electron truyền vào (trỏ `<resources>/models/whisper`) đứng sau
    các thư mục người dùng nhưng trước các đường dò theo vị trí gói PyInstaller.
    """
    dirs: list[Path] = []
    raw = (os.environ.get(WHISPER_MODELS_DIR_ENV) or "").strip()
    if raw:
        dirs.append(Path(raw))
    for env_key in ("NEXGRAPH_USER_DATA_DIR", "NEXGRAPH_DATA_DIR"):
        raw = (os.environ.get(env_key) or "").strip()
        if raw:
            base = Path(raw)
            dirs.append(base / "models" / "whisper")
            dirs.append(base / "models")
    raw = (os.environ.get(WHISPER_DIR_ENV) or "").strip()
    if raw:
        dirs.append(Path(raw))
    # Thư mục đóng gói trong bản phát hành (PyInstaller `_MEIPASS` hoặc `resources/models/whisper`).
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        dirs.append(Path(meipass) / "resources" / "models" / "whisper")
        dirs.append(Path(meipass) / "models" / "whisper")
    pkg_root = Path(__file__).resolve().parents[3]
    dirs.append(pkg_root / "resources" / "models" / "whisper")
    dirs.append(pkg_root.parent / "resources" / "models" / "whisper")
    return dirs


def _has_complete_whisper_model(model_dir: Path) -> bool:
    """Đủ bộ tệp faster-whisper cần để nạp model cục bộ, bỏ qua symlink không an toàn."""
    if model_dir.is_symlink() or not model_dir.is_dir():
        return False
    for name in WHISPER_REQUIRED_FILES:
        path = model_dir / name
        if not path.is_file() or path.is_symlink():
            return False
    return any(
        (model_dir / name).is_file() and not (model_dir / name).is_symlink()
        for name in WHISPER_VOCAB_FILES
    )


def _find_local_whisper_model(model_name: str, model_dirs: Sequence[Path] | None = None) -> Path | None:
    """Tìm thư mục model CTranslate2 INT8 cục bộ (đủ bộ tệp), bỏ qua symlink không an toàn."""
    search_dirs: list[Path] = []
    if model_dirs:
        search_dirs.extend(Path(d) for d in model_dirs)
    search_dirs.extend(_default_model_dirs())
    candidate_names = (
        model_name,
        f"faster-whisper-{model_name}",
        f"whisper-{model_name}-int8",
        f"{model_name}-int8",
    )
    seen: set[Path] = set()
    for base in search_dirs:
        if base in seen or base.is_symlink() or not base.is_dir():
            continue
        seen.add(base)
        for name in candidate_names:
            cand = base / name
            if _has_complete_whisper_model(cand):
                return cand.resolve()
    return None


def resolve_whisper_model(
    whisper_model: str | None = None,
    *,
    model_dirs: Sequence[Path] | None = None,
) -> str:
    """Chọn model Whisper INT8 (mặc định `small`), ưu tiên bản đóng sẵn / `<userData>/models/`.

    Thứ tự ưu tiên: tham số `whisper_model` → biến môi trường `GRAPHIFY_WHISPER_MODEL` → mặc định `small`.
    Trả về đường dẫn thư mục model cục bộ nếu đã tải/đóng sẵn, ngược lại trả tên model chuẩn.
    """
    raw = (whisper_model or "").strip() or (os.environ.get(WHISPER_MODEL_ENV) or "").strip() or DEFAULT_WHISPER_MODEL
    if raw not in SUPPORTED_WHISPER_MODELS:
        # Cho phép truyền thẳng đường dẫn thư mục model cục bộ hợp lệ (không symlink)
        explicit = Path(raw)
        if _has_complete_whisper_model(explicit):
            return str(explicit.resolve())
        supported = ", ".join(SUPPORTED_WHISPER_MODELS)
        raise ValueError(f"Model Whisper không được hỗ trợ: {raw!r} (hỗ trợ: {supported})")
    local = _find_local_whisper_model(raw, model_dirs=model_dirs)
    return str(local) if local is not None else raw


def build_god_nodes_prompt(god_nodes: Sequence[str | dict] | None) -> str:
    """Mồi từ vựng từ các nút trung tâm (`god_nodes`) giúp Whisper nhận đúng tên lớp/hàm kỹ thuật (CH-15)."""
    override = (os.environ.get(WHISPER_PROMPT_ENV) or "").strip()
    if override:
        return override
    if not god_nodes:
        return gt._FALLBACK_PROMPT
    terms: list[str] = []
    seen: set[str] = set()
    for item in god_nodes:
        raw = item.get("label", "") if isinstance(item, dict) else str(item)
        cleaned = raw.strip().removesuffix("()")
        if len(cleaned) < 2:
            continue
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            terms.append(cleaned)
        if len(terms) >= 12:
            break
    if not terms:
        return gt._FALLBACK_PROMPT
    topics = ", ".join(terms)
    return f"Technical discussion about {topics}. Use proper punctuation and paragraph breaks."


def top_god_node_labels(store: GraphStore, *, limit: int = 10) -> list[str]:
    """Lấy tối đa `limit` nhãn ký hiệu mã có bậc cao nhất trong đồ thị để mồi từ vựng Whisper."""
    placeholders = ",".join("?" for _ in _NON_CODE_KINDS)
    rows = store.conn.execute(
        f"SELECT n.nhan, count(c.ma_canh) AS deg"
        f" FROM nut n"
        f" LEFT JOIN canh c ON c.ma_nut_nguon = n.ma_nut OR c.ma_nut_dich = n.ma_nut"
        f" WHERE n.loai_nut NOT IN ({placeholders})"
        f" GROUP BY n.ma_nut"
        f" ORDER BY deg DESC, n.id_nut ASC"
        f" LIMIT ?",
        (*_NON_CODE_KINDS, max(1, limit)),
    ).fetchall()
    return [str(r[0]) for r in rows if r[0]]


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
            "psycopg": find_spec("psycopg") is not None or find_spec("pg8000") is not None}  # nguồn PostgreSQL (W11/1D)


def _accepts_kwarg(target: object, name: str) -> bool:
    """Kiểm tra lớp hoặc phương thức có nhận tham số từ khóa `name` (hoặc `**kwargs`) không."""
    try:
        params = inspect.signature(target).parameters  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False
    return name in params or any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())


def transcript_for(
    path: Path,
    sha: str,
    out_dir: Path,
    *,
    cancel: threading.Event | None = None,
    whisper_model: str | None = None,
    god_nodes: Sequence[str | dict] | None = None,
    model_dirs: Sequence[Path] | None = None,
    allow_download: bool = False,
) -> str:
    """Bản chép lời lưu theo mã băm tệp trong thư mục dữ liệu app (không ghi vào project, không trùng tên giữa thư mục)."""
    if cancel is not None and cancel.is_set():
        raise TranscriptCancelled(str(path))
    cached = _transcript_path(out_dir, sha)
    if cached.is_file():
        return cached.read_text(encoding="utf-8")
    # Không gọi gt.transcribe(): nó cache theo tên tệp và print ra stdout.
    model_ref = resolve_whisper_model(whisper_model, model_dirs=model_dirs)
    if cancel is not None and cancel.is_set():
        raise TranscriptCancelled(str(path))
    initial_prompt = build_god_nodes_prompt(god_nodes)
    eff_allow_download = allow_download or (
        os.environ.get(WHISPER_ALLOW_DOWNLOAD_ENV, "").strip().lower() in ("1", "true", "yes")
    )
    whisper_cls = gt._get_whisper()
    kwargs: dict[str, object] = {"device": "cpu", "compute_type": "int8"}
    if _accepts_kwarg(whisper_cls, "local_files_only"):
        kwargs["local_files_only"] = not eff_allow_download
    model = whisper_cls(model_ref, **kwargs)
    if cancel is not None and cancel.is_set():
        raise TranscriptCancelled(str(path))
    transcribe_kwargs: dict[str, object] = {"beam_size": 5, "initial_prompt": initial_prompt}
    if _accepts_kwarg(model.transcribe, "vad_filter") and find_spec("onnxruntime") is not None:
        transcribe_kwargs["vad_filter"] = True
    segments, _ = model.transcribe(str(path), **transcribe_kwargs)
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
