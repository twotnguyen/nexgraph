"""C-01: Test cho tools/ci/check-licenses.mjs (chặn AGPL/GPL không có exception/SSPL/PolyForm)."""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = REPO_ROOT / "tools" / "ci" / "check-licenses.mjs"
NODE = shutil.which("node") or "node"

pytestmark = pytest.mark.skipif(
    shutil.which("node") is None, reason="cần Node.js để chạy tools/ci/check-licenses.mjs"
)


def _make_tree(
    root: Path,
    *,
    py_packages: list[tuple[str, str, str]],
    npm_packages: list[tuple[str, str, str]],
    dev_only_py: list[tuple[str, str, str]] = (),
) -> Path:
    """Dựng cây repo giả lập tối thiểu với engine/.venv, engine/uv.lock và apps/desktop/node_modules."""
    site = root / "engine" / ".venv" / "lib" / "python3.12" / "site-packages"
    site.mkdir(parents=True)

    lock_lines = [
        "version = 1",
        "",
        "[[package]]",
        'name = "nexgraph-engine"',
        'version = "0.2.0"',
        "dependencies = [",
    ]
    for name, _, _ in py_packages:
        lock_lines.append(f'    {{ name = "{name}" }},')
    lock_lines.append("]")
    lock_lines.append("")

    for name, version, metadata in (*py_packages, *dev_only_py):
        dist = site / f"{name.replace('-', '_')}-{version}.dist-info"
        dist.mkdir(parents=True)
        (dist / "METADATA").write_text(
            f"Metadata-Version: 2.4\nName: {name}\nVersion: {version}\n{metadata}\n",
            encoding="utf-8",
        )
        lock_lines.extend([
            "[[package]]",
            f'name = "{name}"',
            f'version = "{version}"',
            "",
        ])

    (root / "engine" / "uv.lock").write_text("\n".join(lock_lines), encoding="utf-8")

    desktop = root / "apps" / "desktop"
    nm = desktop / "node_modules"
    nm.mkdir(parents=True)
    deps = {}
    for name, version, lic in npm_packages:
        deps[name] = version
        pkg_dir = nm / name
        pkg_dir.mkdir(parents=True, exist_ok=True)
        (pkg_dir / "package.json").write_text(
            json.dumps({"name": name, "version": version, "license": lic}),
            encoding="utf-8",
        )
    (desktop / "package.json").write_text(
        json.dumps({"name": "@nexgraph/desktop", "version": "0.2.0", "dependencies": deps}),
        encoding="utf-8",
    )
    return root


def _run(root: Path, *extra: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [NODE, str(SCRIPT), "--root", str(root), *extra],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )


def test_allows_permissive_mpl_dual_and_gpl_with_exception(tmp_path: Path):
    mpl_full_header = (
        "License: Mozilla Public License Version 2.0\n"
        "        ==================================\n"
        "        1. Definitions\n"
        "        1.1. Contributor means each individual or legal entity.\n"
        "        1.12. Secondary License means GNU General Public License or GNU Affero General Public License"
    )
    tree = _make_tree(
        tmp_path,
        py_packages=[
            ("good-mit", "1.0.0", "License-Expression: MIT"),
            ("good-mpl", "1.1.1", "Classifier: License :: OSI Approved :: Mozilla Public License 2.0 (MPL 2.0)"),
            ("good-mpl-full", "1.0.0", mpl_full_header),
            ("good-dual", "2.0.0", "License-Expression: Apache-2.0 OR BSD-3-Clause"),
            ("good-gpl-exc", "1.0.0", "License-Expression: GPL-2.0-only WITH Classpath-exception-2.0"),
            ("good-lgpl", "1.0.0", "License-Expression: LGPL-2.1-only"),
        ],
        dev_only_py=[
            ("dev-pyinstaller", "6.0.0", "License: GPLv2-or-later with a special exception"),
            ("dev-only-gpl", "1.0.0", "License-Expression: GPL-3.0-only"),
        ],
        npm_packages=[
            ("elkjs", "0.12.0", "EPL-2.0 OR GPL-3.0-or-later"),
            ("dompurify", "3.4.0", "(MPL-2.0 OR Apache-2.0)"),
            ("mit-pkg", "1.0.0", "MIT"),
        ],
    )
    proc = _run(tree, "--json")
    assert proc.returncode == 0, proc.stderr + proc.stdout
    data = json.loads(proc.stdout)
    assert data["ok"] is True
    assert data["pythonCount"] == 6
    assert data["desktopCount"] == 3
    assert data["violations"] == []


@pytest.mark.parametrize(
    "bad_metadata",
    [
        "License-Expression: AGPL-3.0-only",
        "License-Expression: MIT AND AGPL-3.0-or-later",
        "Classifier: License :: OSI Approved :: GNU Affero General Public License v3",
        "License-Expression: GPL-3.0-only",
        "License-Expression: GPL-2.0-or-later",
        "License-Expression: SSPL-1.0",
        "License-Expression: PolyForm-Noncommercial-1.0.0",
    ],
)
def test_blocks_disallowed_python_licenses(tmp_path: Path, bad_metadata: str):
    tree = _make_tree(
        tmp_path,
        py_packages=[
            ("ok-pkg", "1.0.0", "License-Expression: MIT"),
            ("bad-pkg", "0.11.0", bad_metadata),
        ],
        npm_packages=[("ok-js", "1.0.0", "MIT")],
    )
    proc = _run(tree, "--json")
    assert proc.returncode == 1
    data = json.loads(proc.stdout)
    assert data["ok"] is False
    assert [v["name"] for v in data["violations"]] == ["bad-pkg"]


@pytest.mark.parametrize(
    "bad_license",
    [
        "AGPL-3.0-only",
        "GPL-3.0-only",
        "GPL-2.0-or-later",
        "SSPL-1.0",
        "PolyForm-Shield-1.0.0",
        "MIT AND GPL-3.0-only",
    ],
)
def test_blocks_disallowed_desktop_licenses(tmp_path: Path, bad_license: str):
    tree = _make_tree(
        tmp_path,
        py_packages=[("ok-pkg", "1.0.0", "License-Expression: MIT")],
        npm_packages=[
            ("ok-js", "1.0.0", "MIT"),
            ("bad-js", "1.2.3", bad_license),
        ],
    )
    proc = _run(tree, "--json")
    assert proc.returncode == 1
    data = json.loads(proc.stdout)
    assert data["ok"] is False
    assert [v["name"] for v in data["violations"]] == ["bad-js"]


def test_real_repo_passes_license_check():
    extra = [] if (REPO_ROOT / "apps" / "desktop" / "node_modules").exists() else ["--skip-desktop"]
    proc = _run(REPO_ROOT, "--json", *extra)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    data = json.loads(proc.stdout)
    assert data["ok"] is True
    assert data["pythonCount"] >= 80
    assert data["violations"] == []


def test_includes_packaged_media_extra_in_python_runtime(tmp_path: Path):
    """H1: faster-whisper (extra media đóng kèm binary engine) phải nằm trong tập runtime được quét giấy phép."""
    lock = tmp_path / "uv.lock"
    lock.write_text(
        'version = 1\n\n'
        '[[package]]\nname = "nexgraph-engine"\nversion = "1.0.0"\ndependencies = [\n    { name = "base-pkg" },\n]\n\n'
        '[package.optional-dependencies]\nmedia = [\n    { name = "faster-whisper" },\n]\n\n'
        '[[package]]\nname = "base-pkg"\nversion = "1.0.0"\n\n'
        '[[package]]\nname = "faster-whisper"\nversion = "1.2.1"\ndependencies = [\n    { name = "ctranslate2" },\n]\n\n'
        '[[package]]\nname = "ctranslate2"\nversion = "4.9.0"\n\n'
        '[[package]]\nname = "dev-only-gpl"\nversion = "1.0.0"\n',
        encoding="utf-8",
    )
    code = (
        "const m = await import(" + json.dumps(SCRIPT.as_uri()) + ");"
        "const names = [...m.resolvePythonRuntimeNames(" + json.dumps(str(lock)) + ")];"
        "console.log(JSON.stringify(names));"
    )
    proc = subprocess.run([NODE, "--input-type=module", "-e", code], capture_output=True, text=True, encoding="utf-8", check=False)
    assert proc.returncode == 0, proc.stderr + proc.stdout
    names = set(json.loads(proc.stdout))
    assert {"base-pkg", "faster-whisper", "ctranslate2"} <= names
    assert "dev-only-gpl" not in names
