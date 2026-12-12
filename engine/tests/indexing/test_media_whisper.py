"""CH-15, 1D, CH-04 & CH-06: Kiểm thử media `.avi`/`.m4v`, mồi `god_nodes` Whisper, chọn model `small` INT8,
tìm model cục bộ, `top_k_edges=12` và truyền `force`/`workers`/`whisper_model` qua `JobManager`."""
from __future__ import annotations

import time
from pathlib import Path
from types import SimpleNamespace

import pytest

import graphify.transcribe as gt
from nexgraph_engine.indexing.docs import media
from nexgraph_engine.indexing.index.discovery import MEDIA_EXTS, discover
from nexgraph_engine.pipeline.runner import FULL_STEPS, INCREMENTAL_STEPS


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
    local_dir.mkdir(parents=True)
    (local_dir / "model.bin").write_bytes(b"ct2-int8-weights")
    resolved = media.resolve_whisper_model("small", model_dirs=[tmp_path / "models" / "whisper"])
    assert Path(resolved) == local_dir.resolve()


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
                                stage_out=None, force=False, workers=None, whisper_model=None):
        captured["force"] = force
        captured["workers"] = workers
        captured["whisper_model"] = whisper_model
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
    assert captured == {"force": True, "workers": 4, "whisper_model": "small"}


def test_index_route_rejects_arbitrary_whisper_model_paths(api, tmp_path: Path):
    root = tmp_path / "whisper_sec"
    root.mkdir()
    (root / "main.py").write_text("def ok():\n    return 1\n", encoding="utf-8")
    pid = api.open(root)["project_id"]
    for bad in ("/tmp/evil-model", "../../etc/passwd", "custom_model"):
        r = api.post(f"/v1/projects/{pid}/index", json={"whisper_model": bad})
        assert r.status_code == 400 and r.json()["error"]["code"] == "bad_param", (bad, r.status_code, r.text)
