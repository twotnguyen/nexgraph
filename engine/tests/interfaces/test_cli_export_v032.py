"""Wave 3: CLI mỏng `nexgraph export` hỗ trợ format mermaid/svg_deterministic."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from nexgraph_engine.interfaces.cli import thin_main


def _index_project(tmp_path: Path, capsys) -> Path:
    root = tmp_path / "demo_app"
    root.mkdir()
    (root / "main.py").write_text(
        "from util import helper\n\n\ndef main():\n    return helper()\n", encoding="utf-8")
    (root / "util.py").write_text("def helper():\n    return 1\n", encoding="utf-8")
    code = thin_main(["index", str(root), "--json"])
    captured = capsys.readouterr()
    assert code == 0, captured.err
    assert json.loads(captured.out)["status"] == "ok"
    return root


@pytest.mark.parametrize("fmt,suffix,needle", [
    ("mermaid", ".mmd", "flowchart"),
    ("svg_deterministic", ".svg", "<svg"),
])
def test_thin_cli_export_v032_formats(tmp_path, capsys, fmt, suffix, needle):
    root = _index_project(tmp_path, capsys)
    out_dir = tmp_path / "out"
    code = thin_main(["export", fmt, "--project", str(root), "--output", str(out_dir), "--json"])
    captured = capsys.readouterr()
    assert code == 0, captured.err
    payload = json.loads(captured.out)
    assert payload["status"] == "ok" and payload["format"] == fmt
    assert payload["truncated"] is False and payload["collapsed_edges"] == 0
    files = [Path(f) for f in payload["files"]]
    assert len(files) == 1 and files[0].is_file()
    assert files[0].suffix == suffix and files[0].name.endswith(f"-architecture{suffix}")
    assert needle in files[0].read_text(encoding="utf-8")
