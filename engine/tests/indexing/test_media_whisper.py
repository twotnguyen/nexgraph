"""CH-15, 1D, CH-04 & CH-06: Kiểm thử media `.avi`/`.m4v`, mồi `god_nodes` Whisper, chọn model `small` INT8,
tìm model cục bộ, `top_k_edges=12` và truyền `force`/`workers`/`whisper_model` qua `JobManager`."""
from __future__ import annotations

import shutil
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

import graphify.transcribe as gt
from nexgraph_engine.indexing.docs import media
from nexgraph_engine.indexing.index.discovery import MEDIA_EXTS, discover
from nexgraph_engine.pipeline.runner import FULL_STEPS, INCREMENTAL_STEPS


def _write_model(directory: Path, *, vocab: str = "vocabulary.txt", fill: bytes = b"ct2-int8-weights") -> Path:
    """Ghi đủ bộ tệp faster-whisper cần để engine coi thư mục là model cục bộ hợp lệ."""
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "model.bin").write_bytes(fill)
    (directory / "config.json").write_text('{"model_type": "whisper"}', encoding="utf-8")
    (directory / "tokenizer.json").write_text('{"tokenizer": "fake"}', encoding="utf-8")
    (directory / vocab).write_text("hello\n", encoding="utf-8")
    return directory


def test_media_exts_include_avi_and_m4v_and_discovered(tmp_path: Path):
    assert ".avi" in media.MEDIA_EXTS and ".m4v" in media.MEDIA_EXTS
    assert media.MEDIA_EXTS == MEDIA_EXTS

    (tmp_path / "demo.avi").write_bytes(b"RIFF")
    (tmp_path / "clip.m4v").write_bytes(b"\x00\x00\x00\x18ftyp")
    found = {f.rel_path: f.language for f in discover(tmp_path, include_media=True)}
    assert found == {"demo.avi": "media", "clip.m4v": "media"}


def test_whisper_model_defaults_to_small_int8_and_resolves_local_dir(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("GRAPHIFY_WHISPER_MODEL", raising=False)
    monkeypatch.delenv("NEXGRAPH_WHISPER_MODELS_DIR", raising=False)
    monkeypatch.delenv("NEXGRAPH_USER_DATA_DIR", raising=False)
    monkeypatch.delenv("NEXGRAPH_DATA_DIR", raising=False)

    assert media.resolve_whisper_model() == "small"
    for name in ("tiny", "base", "small", "medium", "large-v3"):
        assert media.resolve_whisper_model(name) == name

    with pytest.raises(ValueError, match="không được hỗ trợ"):
        media.resolve_whisper_model("nonexistent-model")

    # Tìm model cục bộ trong `<userData>/models/whisper/small/model.bin`
    local_dir = tmp_path / "models" / "whisper" / "small"
    _write_model(local_dir)
    resolved = media.resolve_whisper_model("small", model_dirs=[tmp_path / "models" / "whisper"])
    assert Path(resolved) == local_dir.resolve()


def test_whisper_model_dir_priority_user_beats_bundled_env_dir(tmp_path: Path, monkeypatch):
    """Thứ tự ưu tiên: user models > NEXGRAPH_WHISPER_DIR (bundled từ launcher) > không có model."""
    monkeypatch.delenv("GRAPHIFY_WHISPER_MODEL", raising=False)
    monkeypatch.delenv("NEXGRAPH_WHISPER_MODELS_DIR", raising=False)
    monkeypatch.delenv("NEXGRAPH_DATA_DIR", raising=False)
    user_root = tmp_path / "user"
    bundled_root = tmp_path / "Resources" / "models" / "whisper"
    user_dir = _write_model(user_root / "models" / "whisper" / "small", fill=b"user-model")
    bundled_dir = _write_model(bundled_root / "small", fill=b"bundled-model")
    monkeypatch.setenv("NEXGRAPH_USER_DATA_DIR", str(user_root))
    monkeypatch.setenv("NEXGRAPH_WHISPER_DIR", str(bundled_root))

    # Model người dùng tải thắng model đóng sẵn mà launcher truyền qua NEXGRAPH_WHISPER_DIR.
    assert Path(media.resolve_whisper_model("small")) == user_dir.resolve()
    # Bản người dùng thiếu một tệp không được coi là đã cài -> rơi về bản đóng sẵn.
    (user_dir / "config.json").unlink()
    assert Path(media.resolve_whisper_model("small")) == bundled_dir.resolve()
    # Không còn model người dùng hợp lệ -> bản đóng sẵn.
    shutil.rmtree(user_root / "models" / "whisper")
    assert Path(media.resolve_whisper_model("small")) == bundled_dir.resolve()
    # Bản đóng sẵn thiếu tệp từ vựng -> không nhận là model cục bộ, trả tên model để faster-whisper tự tải.
    (bundled_dir / "vocabulary.txt").unlink()
    assert media.resolve_whisper_model("small") == "small"


def test_whisper_model_dir_priority_default_dirs_order(tmp_path: Path, monkeypatch):
    """_default_model_dirs xếp thư mục người dùng trước NEXGRAPH_WHISPER_DIR (bundled) và bỏ qua bản thiếu tệp."""
    monkeypatch.setenv("NEXGRAPH_USER_DATA_DIR", str(tmp_path / "user"))
    monkeypatch.setenv("NEXGRAPH_WHISPER_DIR", str(tmp_path / "bundled"))
    monkeypatch.delenv("NEXGRAPH_WHISPER_MODELS_DIR", raising=False)
    monkeypatch.delenv("NEXGRAPH_DATA_DIR", raising=False)
    dirs = media._default_model_dirs()
    user_dir = tmp_path / "user" / "models" / "whisper"
    bundled_dir = tmp_path / "bundled"
    assert dirs.index(user_dir) < dirs.index(bundled_dir)

    # vocabulary.json cũng đủ bộ (large-v3), và đường dẫn tường minh phải đủ tệp.
    alt = _write_model(tmp_path / "alt" / "small", vocab="vocabulary.json")
    assert Path(media.resolve_whisper_model(str(alt))) == alt.resolve()
    (alt / "tokenizer.json").unlink()
    with pytest.raises(ValueError, match="không được hỗ trợ"):
        media.resolve_whisper_model(str(alt))


def test_whisper_prompt_primed_with_god_nodes_and_passed_to_model(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("GRAPHIFY_WHISPER_MODEL", raising=False)
    monkeypatch.delenv("GRAPHIFY_WHISPER_PROMPT", raising=False)
    recorded: list[tuple[str, str, str, str | None]] = []

    class FakeModel:
        def __init__(self, name, device, compute_type):
            self.name = name
            self.device = device
            self.compute_type = compute_type

        def transcribe(self, path, beam_size, initial_prompt=None):
            recorded.append((self.name, self.device, self.compute_type, initial_prompt))
            return iter([SimpleNamespace(text="AuthService handles OrderProcessor")]), SimpleNamespace(language="en")

    monkeypatch.setattr(gt, "_get_whisper", lambda: FakeModel)

    clip = tmp_path / "meeting.m4v"
    clip.write_bytes(b"\x00\x00\x00\x18ftyp")
    text = media.transcript_for(
        clip,
        "c" * 64,
        tmp_path / "tr",
        whisper_model="base",
        god_nodes=["AuthService()", "OrderProcessor", "PaymentGateway"],
    )
    assert "AuthService" in text
    assert len(recorded) == 1
    model_ref, device, compute_type, prompt = recorded[0]
    assert model_ref == "base" and device == "cpu" and compute_type == "int8"
    assert prompt is not None and "AuthService" in prompt and "OrderProcessor" in prompt and "PaymentGateway" in prompt


def test_runner_ch04_top_k_edges_12_and_no_sync_html_in_incremental():
    tree_step = next(s for s in FULL_STEPS if s.name == "tree")
    assert "--top-k-edges" in tree_step.args and "12" in tree_step.args
    assert all(s.name != "html" for s in INCREMENTAL_STEPS)


def test_job_manager_ch06_forwards_force_workers_and_whisper_model(api, tmp_path: Path, monkeypatch):
    monkeypatch.setenv("NEXGRAPH_PIPELINE", "graphify")
    root = tmp_path / "ch06_proj"
    root.mkdir()
    (root / "main.py").write_text("def greet():\n    return 'hi'\n", encoding="utf-8")

    captured: dict[str, object] = {}
    import nexgraph_engine.pipeline.job as job_mod

    def fake_run_index_pipeline(store, path, *, exclude=None, on_event, cancel, out_dir=None,
                                stage_out=None, force=False, workers=None, whisper_model=None,
                                include_globs=None):
        captured["force"] = force
        captured["workers"] = workers
        captured["whisper_model"] = whisper_model
        captured["include_globs"] = include_globs
        from nexgraph_engine.pipeline.legacy_indexer import ProgressEvent
        on_event(ProgressEvent("done", 1, 1))
        return {
            "pipeline": "graphify", "fallback_reason": None,
            "files": 1, "nodes": 1, "edges": 0, "communities": 0, "tested_by": 0,
            "seconds": 0.01, "import_seconds": 0.01,
            "files_skipped": 0, "skipped": {}, "workers_effective": workers or 1,
            "fallback_serial": False, "parallel_files": 0, "serial_files": 0,
            "unreadable_paths": [], "unreadable_count": 0,
            "vendor_warnings": [], "vendor_file_errors": [],
        }

    monkeypatch.setattr(job_mod, "run_index_pipeline", fake_run_index_pipeline)
    pid = api.open(root)["project_id"]
    r = api.post(
        f"/v1/projects/{pid}/index",
        json={"force": True, "workers": 4, "whisper_model": "small", "graphify_compat": True},
    )
    assert r.status_code == 202, r.text
    job_id = r.json()["job_id"]
    for _ in range(200):
        job = api.get(f"/v1/jobs/{job_id}").json()
        if job["state"] in ("done", "error", "cancelled"):
            break
        time.sleep(0.02)
    assert job["state"] == "done", job
    assert captured == {"force": True, "workers": 4, "whisper_model": "small", "include_globs": None}


def test_index_route_rejects_arbitrary_whisper_model_paths(api, tmp_path: Path):
    root = tmp_path / "whisper_sec"
    root.mkdir()
    (root / "main.py").write_text("def ok():\n    return 1\n", encoding="utf-8")
    pid = api.open(root)["project_id"]
    for bad in ("/tmp/evil-model", "../../etc/passwd", "custom_model"):
        r = api.post(f"/v1/projects/{pid}/index", json={"whisper_model": bad})
        assert r.status_code == 400 and r.json()["error"]["code"] == "bad_param", (bad, r.status_code, r.text)
