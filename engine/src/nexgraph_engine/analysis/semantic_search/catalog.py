"""Danh mục model embedding cục bộ (H2): model MIT, ONNX INT8, dưới 150 MB, ghim SHA-256 từng tệp."""
from __future__ import annotations

import hashlib
import os
from dataclasses import dataclass
from pathlib import Path

MODEL_DIR_ENV = "NEXGRAPH_EMBEDDING_MODELS_DIR"


@dataclass(frozen=True)
class ModelFile:
    name: str
    sha256: str
    bytes: int
    url: str


@dataclass(frozen=True)
class EmbeddingModelDef:
    id: str
    ten: str
    license: str
    license_url: str
    source_url: str
    revision: str
    dim: int
    max_tokens: int
    query_prefix: str
    passage_prefix: str
    files: tuple[ModelFile, ...]

    @property
    def size_bytes(self) -> int:
        return sum(item.bytes for item in self.files)


# Nguồn gốc: intfloat/multilingual-e5-small (MIT) — https://huggingface.co/intfloat/multilingual-e5-small
# Bản ONNX INT8 quantized do Xenova chuyển từ cùng trọng số (giấy phép gốc MIT); ghim revision + SHA-256.
_XENOVA_REV = "761b726dd34fb83930e26aab4e9ac3899aa1fa78"
_XENOVA_BASE = f"https://huggingface.co/Xenova/multilingual-e5-small/resolve/{_XENOVA_REV}"

DEFAULT_MODEL = EmbeddingModelDef(
    id="multilingual-e5-small",
    ten="multilingual-e5-small INT8 (384 chiều, đa ngôn ngữ)",
    license="MIT",
    license_url="https://huggingface.co/intfloat/multilingual-e5-small",
    source_url="https://huggingface.co/Xenova/multilingual-e5-small",
    revision=_XENOVA_REV,
    dim=384,
    max_tokens=256,
    query_prefix="query: ",
    passage_prefix="passage: ",
    files=(
        ModelFile("model.onnx", "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193", 118308185, f"{_XENOVA_BASE}/onnx/model_quantized.onnx"),
        ModelFile("tokenizer.json", "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39", 17082730, f"{_XENOVA_BASE}/tokenizer.json"),
        ModelFile("config.json", "cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1", 658, f"{_XENOVA_BASE}/config.json"),
    ),
)

EMBEDDING_MODELS: tuple[EmbeddingModelDef, ...] = (DEFAULT_MODEL,)
ALLOWED_DOWNLOAD_HOSTS = frozenset({"huggingface.co", "cdn-lfs.huggingface.co", "cdn-lfs-us-1.huggingface.co", "cdn-lfs-eu-1.huggingface.co", "hf.co"})

_verified: dict[tuple[str, int, int, str], bool] = {}


def find_model(model_id: str | None = None) -> EmbeddingModelDef:
    wanted = model_id or DEFAULT_MODEL.id
    for model in EMBEDDING_MODELS:
        if model.id == wanted:
            return model
    raise ValueError(f"Không có model embedding {wanted!r}")


def models_root(data_dir: Path | None = None, env: dict[str, str] | None = None) -> Path:
    values = os.environ if env is None else env
    raw = (values.get(MODEL_DIR_ENV) or "").strip()
    if raw:
        return Path(raw).expanduser()
    if data_dir is not None:
        return Path(data_dir) / "models" / "embeddings"
    user_data = (values.get("NEXGRAPH_USER_DATA_DIR") or "").strip()
    if user_data:
        return Path(user_data) / "models" / "embeddings"
    engine_data = (values.get("NEXGRAPH_DATA_DIR") or "").strip()
    if engine_data:
        return Path(engine_data) / "models" / "embeddings"
    return Path.home() / ".nexgraph" / "models" / "embeddings"


def model_dir_for(model: EmbeddingModelDef, root: Path) -> Path:
    return Path(root) / model.id


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def missing_or_bad_files(model: EmbeddingModelDef, directory: Path) -> list[str]:
    """Tên tệp thiếu/sai kích thước/sai SHA-256 (rỗng = model đầy đủ và đã kiểm hash)."""
    bad: list[str] = []
    for item in model.files:
        path = Path(directory) / item.name
        try:
            stat = path.lstat()
        except OSError:
            bad.append(f"{item.name} (thiếu)")
            continue
        if path.is_symlink() or not path.is_file():
            bad.append(f"{item.name} (không phải tệp thường)")
            continue
        if stat.st_size != item.bytes:
            bad.append(f"{item.name} (sai kích thước)")
            continue
        cache_key = (str(path), stat.st_mtime_ns, stat.st_size, item.sha256)
        verified = _verified.get(cache_key)
        if verified is None:
            try:
                verified = _sha256(path) == item.sha256
            except OSError:
                verified = False
            _verified[cache_key] = verified
        if not verified:
            bad.append(f"{item.name} (sai sha256)")
    return bad


def model_status(model: EmbeddingModelDef, root: Path) -> dict:
    directory = model_dir_for(model, root)
    bad = missing_or_bad_files(model, directory)
    installed = not bad
    return {
        "id": model.id,
        "ten": model.ten,
        "license": model.license,
        "license_url": model.license_url,
        "source_url": model.source_url,
        "dim": model.dim,
        "size_bytes": model.size_bytes,
        "sha256": model.files[0].sha256,
        "installed": installed,
        "verified": installed,
        "path": str(directory) if installed else None,
        "files": [{"name": item.name, "bytes": item.bytes, "sha256": item.sha256} for item in model.files],
    }
