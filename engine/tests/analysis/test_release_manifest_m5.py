"""Kiểm thử Release Manifests, Source Maps & ASAR Inspector (M5 / G047 / E09)."""
from __future__ import annotations

import base64
import json
import os
import struct
import threading
import zipfile
from pathlib import Path

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.stack.analyzer import build_tech_stack
from nexgraph_engine.analysis.stack.release_manifest import (
    ReleaseLimits,
    inspect_asar_file,
    inspect_release_manifests,
)


def _write(root: Path, rel: str, text: str) -> Path:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
    return p


def _build_asar_bytes(files_spec: dict[str, bytes | dict]) -> bytes:
    """Tạo nhị phân ASAR hợp lệ (Chromium Pickle + JSON header + payload)."""
    payload_parts: list[bytes] = []
    current_offset = 0

    def walk(spec: dict[str, bytes | dict]) -> dict[str, dict]:
        nonlocal current_offset
        out: dict[str, dict] = {}
        for name, val in spec.items():
            if isinstance(val, dict):
                out[name] = {"files": walk(val)}
            else:
                out[name] = {"size": len(val), "offset": str(current_offset)}
                payload_parts.append(val)
                current_offset += len(val)
        return out

    header_obj = {"files": walk(files_spec)}
    json_bytes = json.dumps(header_obj, separators=(",", ":")).encode("utf-8")
    pad_len = (-len(json_bytes)) % 4
    aligned_json = json_bytes + (b"\x00" * pad_len)
    header_payload_size = 4 + len(aligned_json)
    header_pickle_size = 4 + header_payload_size
    prefix = struct.pack("<IIII", 4, header_pickle_size, header_payload_size, len(json_bytes))
    return prefix + aligned_json + b"".join(payload_parts)


def test_bundle_same_basename_is_distinct_and_sources_content_redacted(tmp_path: Path, index_project) -> None:
    root = tmp_path / "bundles_proj"
    _write(root, "package.json", json.dumps({"name": "bundles-app", "version": "2.1.0"}))
    _write(root, "src/web.ts", "export const webReady = true;\n")
    _write(root, "dist/web/app.js", "console.log('web');\n//# sourceMappingURL=app.js.map\n")
    _write(
        root,
        "dist/web/app.js.map",
        json.dumps({
            "version": 3,
            "file": "app.js",
            "sources": ["../../src/web.ts"],
            "sourcesContent": ["SUPER_SECRET_INLINE_CODE"],
            "mappings": "AAAA",
        }),
    )
    _write(root, "dist/admin/app.js", "console.log('admin');\n")

    store, _, _ = index_project(root)

    # Mặc định không truyền sections: giữ nguyên payload gốc của tech_stack.
    default_res = build_tech_stack(store, root)
    assert "release_manifest" not in default_res

    res = build_tech_stack(store, root, sections=["release_manifest"])
    rm = res["release_manifest"]
    assert rm["redacted_sources_content"] is True
    assert rm["cancelled"] is False

    dump = json.dumps(rm)
    assert "SUPER_SECRET_INLINE_CODE" not in dump
    assert "sourcesContent" not in dump

    by_path = {e["bundle_path"]: e for e in rm["entries"]}
    assert "dist/web/app.js" in by_path
    assert "dist/admin/app.js" in by_path
    assert by_path["dist/web/app.js"]["status"] == "mapped"
    assert by_path["dist/web/app.js"]["source_files"] == ["src/web.ts"]
    assert by_path["dist/admin/app.js"]["status"] == "unmapped"
    assert by_path["dist/admin/app.js"]["source_files"] == []
    assert by_path["package.json"]["status"] == "declared_only"
    assert rm["unmapped_count"] == 1


def test_inline_data_source_map_offline_and_external_url_blocked(tmp_path: Path) -> None:
    root = tmp_path / "inline_map_proj"
    _write(root, "src/inline.ts", "export const x = 42;\n")
    inline_map = json.dumps({
        "version": 3,
        "sources": ["../src/inline.ts", "../../../etc/passwd", "/etc/shadow"],
        "sourcesContent": ["LEAK_INLINE_SECRET", "ROOT_PASSWD", "SHADOW"],
        "mappings": "AAAA",
    }).encode("utf-8")
    b64 = base64.b64encode(inline_map).decode("ascii")
    _write(
        root,
        "dist/inline.js",
        f"export const x = 42;\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,{b64}\n",
    )
    _write(root, "dist/remote.js", "export const y = 1;\n//# sourceMappingURL=https://evil.example.com/app.js.map\n")
    _write(root, "dist/traversal.js", "export const z = 2;\n//# sourceMappingURL=../../outside.map\n")

    rm = inspect_release_manifests(root)
    assert rm["redacted_sources_content"] is True
    dump = json.dumps(rm)
    assert "LEAK_INLINE_SECRET" not in dump
    assert "/etc/passwd" not in dump
    assert "/etc/shadow" not in dump

    by_path = {e["bundle_path"]: e for e in rm["entries"]}
    assert by_path["dist/inline.js"]["status"] == "mapped"
    assert by_path["dist/inline.js"]["source_files"] == ["src/inline.ts"]
    assert by_path["dist/remote.js"]["status"] == "unmapped"
    assert "không fetch mạng" in (by_path["dist/remote.js"]["warning"] or "")
    assert by_path["dist/traversal.js"]["status"] == "unreadable"


def test_oci_index_and_manifest_artifact_type_and_subject(tmp_path: Path) -> None:
    root = tmp_path / "oci_proj"
    _write(root, "src/app.py", "print('ok')\n")
    _write(
        root,
        "oci/index.json",
        json.dumps({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "artifactType": "application/vnd.nexgraph.bundle+json",
            "subject": {
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "digest": "sha256:abcdef0123456789",
                "size": 1024,
            },
            "annotations": {
                "org.opencontainers.image.title": "demo-service",
                "org.opencontainers.image.version": "3.0.1",
                "org.opencontainers.image.source": "src/app.py",
            },
            "manifests": [
                {
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": "sha256:11112222",
                    "size": 512,
                }
            ],
        }),
    )

    rm = inspect_release_manifests(root)
    oci_entry = next(e for e in rm["entries"] if e["bundle_path"] == "oci/index.json")
    assert oci_entry["format"] == "oci"
    assert oci_entry["package_name"] == "demo-service"
    assert oci_entry["version"] == "3.0.1"
    assert oci_entry["status"] == "mapped"
    assert oci_entry["source_files"] == ["src/app.py"]
    assert oci_entry["metadata"]["artifact_type"] == "application/vnd.nexgraph.bundle+json"
    assert oci_entry["metadata"]["subject"]["digest"] == "sha256:abcdef0123456789"


def test_gradle_capabilities_and_cap(tmp_path: Path) -> None:
    root = tmp_path / "gradle_proj"
    _write(
        root,
        "app/build.gradle.kts",
        (
            'dependencies {\n'
            '  implementation("com.example:core:1.0.0") {\n'
            '    capabilities { requireCapability("com.example:fast-crypto") }\n'
            '  }\n'
            '}\n'
        ),
    )
    _write(
        root,
        "libs/demo.module",
        json.dumps({
            "formatVersion": "1.1",
            "component": {"group": "com.example", "module": "demo", "version": "1.4.0"},
            "variants": [
                {
                    "name": "apiElements",
                    "capabilities": [
                        {"group": "com.example", "name": "cap-a", "version": "1.4.0"},
                        {"group": "com.example", "name": "cap-b"},
                        {"group": "com.example", "name": "cap-c"},
                    ],
                    "dependencies": [
                        {
                            "group": "org.slf4j",
                            "module": "slf4j-api",
                            "requestedCapabilities": [{"group": "org.slf4j", "name": "slf4j-log4j12"}],
                        }
                    ],
                    "files": [{"name": "demo.jar", "url": "../outside.jar"}],
                }
            ],
        }),
    )

    rm = inspect_release_manifests(root, limits=ReleaseLimits(max_gradle_capabilities=2))
    by_path = {e["bundle_path"]: e for e in rm["entries"]}
    assert by_path["app/build.gradle.kts"]["format"] == "gradle"
    assert by_path["app/build.gradle.kts"]["metadata"]["capabilities"] == ["com.example:fast-crypto"]

    mod = by_path["libs/demo.module"]
    assert mod["package_name"] == "com.example:demo"
    assert mod["version"] == "1.4.0"
    assert len(mod["metadata"]["capabilities"]) == 2
    assert "Vượt trần" in (mod["warning"] or "") or "Cắt Gradle capabilities" in (mod["warning"] or "")


def test_cargo_lock_and_registry_index(tmp_path: Path) -> None:
    root = tmp_path / "cargo_proj"
    _write(
        root,
        "Cargo.lock",
        (
            "version = 3\n\n"
            "[[package]]\n"
            'name = "serde"\n'
            'version = "1.0.210"\n'
            'source = "registry+https://github.com/rust-lang/crates.io-index"\n\n'
            "[[package]]\n"
            'name = "evil_local"\n'
            'version = "0.1.0"\n'
            'source = "path+../../outside"\n'
        ),
    )
    _write(
        root,
        "registry-index/serde.cargo-index",
        (
            '{"name":"serde","vers":"1.0.200","deps":[],"yanked":true}\n'
            '{"name":"serde","vers":"1.0.210","deps":[],"yanked":false}\n'
        ),
    )

    rm = inspect_release_manifests(root)
    by_path = {e["bundle_path"]: e for e in rm["entries"]}
    lock = by_path["Cargo.lock"]
    assert lock["format"] == "cargo"
    assert lock["metadata"]["packages_count"] == 2
    assert "registry+https://github.com/rust-lang/crates.io-index" in lock["metadata"]["registries"]
    assert lock["warning"] is not None

    idx = by_path["registry-index/serde.cargo-index"]
    assert idx["format"] == "cargo"
    assert idx["package_name"] == "serde"
    assert idx["version"] == "1.0.210"
    assert "yanked:1" in idx["metadata"]["registries"]


def test_python_wheel_pep600_tags_preserve_spelling_and_block_traversal(tmp_path: Path) -> None:
    root = tmp_path / "wheel_proj"
    _write(root, "pkg_mod/__init__.py", "VERSION = '1.0'\n")

    whl_path = root / "dist" / "demo_pkg-1.2.3-cp312-cp312-manylinux_2_17_x86_64.whl"
    whl_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(whl_path, "w") as zf:
        zf.writestr(
            "demo_pkg-1.2.3.dist-info/WHEEL",
            "Wheel-Version: 1.0\nGenerator: hatchling\nRoot-Is-Purelib: false\n"
            "Tag: cp312-cp312-manylinux_2_17_x86_64\n"
            "Tag: cp312-cp312-macosx_11_0_arm64\n",
        )
        zf.writestr(
            "demo_pkg-1.2.3.dist-info/METADATA",
            "Metadata-Version: 2.1\nName: Demo_Pkg\nVersion: 1.2.3\nRequires-Dist: httpx>=0.27\n\nBody\n",
        )
        zf.writestr(
            "demo_pkg-1.2.3.dist-info/RECORD",
            "pkg_mod/__init__.py,sha256=abc,15\n../outside.py,sha256=def,10\n",
        )

    # Wheel bẫy traversal ngay ở tên entry ZIP
    bad_whl = root / "dist" / "bad-1.0.0-py3-none-any.whl"
    with zipfile.ZipFile(bad_whl, "w") as zf:
        zf.writestr("../../evil.py", "print('x')\n")

    rm = inspect_release_manifests(root)
    by_path = {e["bundle_path"]: e for e in rm["entries"]}
    good = by_path["dist/demo_pkg-1.2.3-cp312-cp312-manylinux_2_17_x86_64.whl"]
    assert good["format"] == "python_wheel"
    assert good["package_name"] == "Demo_Pkg"
    assert good["version"] == "1.2.3"
    # Giữ chính tả gốc của PEP 600 tag
    assert good["metadata"]["tags"] == [
        "cp312-cp312-manylinux_2_17_x86_64",
        "cp312-cp312-macosx_11_0_arm64",
    ]
    assert "pkg_mod/__init__.py" in good["source_files"]
    assert "../outside.py" not in good["source_files"]
    assert good["status"] == "unreadable"  # Vì RECORD chứa path traversal bị chặn fail-closed

    bad = by_path["dist/bad-1.0.0-py3-none-any.whl"]
    assert bad["status"] == "unreadable"
    assert "traversal" in (bad["warning"] or "").lower()


def test_asar_valid_nested_traversal_truncated_and_cancellation(tmp_path: Path) -> None:
    root = tmp_path / "asar_proj"
    nested_bytes = _build_asar_bytes({"sub": {"index.js": b"console.log('sub');"}})
    top_bytes = _build_asar_bytes({
        "package.json": b'{"name":"electron-demo","version":"0.9.0"}',
        "app": {"main.js": b"console.log('main');"},
        "plugins": {"sub.asar": nested_bytes},
    })
    asar_path = root / "release" / "app.asar"
    asar_path.parent.mkdir(parents=True, exist_ok=True)
    asar_path.write_bytes(top_bytes)

    # 1. ASAR hợp lệ kèm nested ASAR
    res_ok = inspect_asar_file(root, "release/app.asar")
    assert res_ok["format"] == "asar"
    assert res_ok["status"] == "mapped"
    assert res_ok["package_name"] == "electron-demo"
    assert res_ok["version"] == "0.9.0"
    assert "app/main.js" in res_ok["source_files"]
    assert "plugins/sub.asar!/sub/index.js" in res_ok["source_files"]
    assert res_ok["metadata"]["nested_asars"] == ["plugins/sub.asar"]

    # 2. Nested ASAR vượt trần độ sâu (max_asar_depth=0)
    res_depth = inspect_asar_file(root, "release/app.asar", limits=ReleaseLimits(max_asar_depth=0))
    assert res_depth["status"] == "exceeds_limit"

    # 3. ASAR header vượt trần kích thước
    res_hdr = inspect_asar_file(root, "release/app.asar", limits=ReleaseLimits(max_asar_header_bytes=32))
    assert res_hdr["status"] == "exceeds_limit"

    # 4. ASAR traversal entry (`../evil.js`)
    trav_bytes = _build_asar_bytes({"../evil.js": b"alert(1)"})
    (root / "release" / "trav.asar").write_bytes(trav_bytes)
    res_trav = inspect_asar_file(root, "release/trav.asar")
    assert res_trav["status"] == "unreadable"
    assert "traversal" in (res_trav["warning"] or "").lower()

    # 5. ASAR cắt cụt
    (root / "release" / "trunc.asar").write_bytes(top_bytes[:24])
    res_trunc = inspect_asar_file(root, "release/trunc.asar")
    assert res_trunc["status"] == "unreadable"

    # 6. Cancellation qua callback / cancel_event trong quá trình đọc nested ASAR
    cancel_ev = threading.Event()
    calls = 0

    def cancel_midway() -> bool:
        nonlocal calls
        calls += 1
        if calls >= 3:
            cancel_ev.set()
            return True
        return False

    rm_cancelled = inspect_release_manifests(root, cancel_event=cancel_ev, is_cancelled=cancel_midway)
    assert rm_cancelled["cancelled"] is True
    assert rm_cancelled["redacted_sources_content"] is True


def test_source_policy_symlink_and_byte_limit_enforcement(tmp_path: Path) -> None:
    root = tmp_path / "policy_proj"
    _write(root, ".gitignore", "secret/\n")
    _write(root, ".env", "API_KEY=DO_NOT_LEAK\n")
    _write(root, "src/public.ts", "export const ok = 1;\n")
    _write(root, "secret/hidden.ts", "export const secretVal = 2;\n")
    _write(root, "dist/app.js", "console.log(1);\n//# sourceMappingURL=app.js.map\n")
    _write(
        root,
        "dist/app.js.map",
        json.dumps({
            "version": 3,
            "sources": ["../src/public.ts", "../secret/hidden.ts", "../.env"],
            "sourcesContent": ["a", "b", "c"],
        }),
    )
    _write(root, "secret/leak.js", "console.log('secret');\n")
    _write(root, "dist/huge.js", "x" * 2048)

    outside = tmp_path / "outside.js"
    outside.write_text("console.log('outside');\n", encoding="utf-8")
    sym = root / "dist" / "sym.js"
    try:
        os.symlink(outside, sym)
        has_symlink = True
    except (OSError, NotImplementedError):
        has_symlink = False

    policy = SourcePolicy(root)
    rm = inspect_release_manifests(
        root,
        keep_file=policy.allows,
        source_policy=policy,
        limits=ReleaseLimits(max_file_bytes=512),
    )

    by_path = {e["bundle_path"]: e for e in rm["entries"]}
    assert "secret/leak.js" not in by_path
    assert ".env" not in by_path
    assert by_path["dist/app.js"]["source_files"] == ["src/public.ts"]
    assert "secret/hidden.ts" not in json.dumps(rm)
    assert "DO_NOT_LEAK" not in json.dumps(rm)
    assert by_path["dist/huge.js"]["status"] == "exceeds_limit"
    if has_symlink:
        assert by_path["dist/sym.js"]["status"] == "unreadable"


def test_release_manifest_timeout_sets_timed_out_and_warning(tmp_path: Path, monkeypatch) -> None:
    import nexgraph_engine.analysis.stack.release_manifest as rm_mod

    root = tmp_path / "timeout_proj"
    _write(root, "package.json", json.dumps({"name": "timeout-app", "version": "1.0.0"}))
    _write(root, "dist/a.js", "console.log('a');\n")
    _write(root, "dist/b.js", "console.log('b');\n")

    ticks = iter([100.0, 100.1, 105.0, 105.0, 105.0])
    monkeypatch.setattr(rm_mod.time, "monotonic", lambda: next(ticks, 105.0))

    rm = inspect_release_manifests(root, limits=ReleaseLimits(max_seconds=1.0))
    assert rm["cancelled"] is False
    assert rm["timed_out"] is True
    assert rm["redacted_sources_content"] is True
    assert rm["warning"] and "thời gian" in rm["warning"].lower()


def test_dist_info_wheel_exceeds_limit_sets_status(tmp_path: Path) -> None:
    root = tmp_path / "dist_info_limit_proj"
    wheel_txt = (
        "Wheel-Version: 1.0\n"
        "Generator: hatchling\n"
        "Root-Is-Purelib: false\n"
        "Tag: cp312-cp312-manylinux_2_17_x86_64\n"
    )
    _write(root, "site/meta_big-1.0.0.dist-info/WHEEL", wheel_txt)
    _write(root, "site/meta_big-1.0.0.dist-info/METADATA", "Name: meta-big\nVersion: 1.0.0\n\n" + ("X" * 1024))
    _write(root, "site/meta_big-1.0.0.dist-info/RECORD", "meta_big/__init__.py,sha256=abc,10\n")

    _write(root, "site/rec_big-1.0.0.dist-info/WHEEL", wheel_txt)
    _write(root, "site/rec_big-1.0.0.dist-info/METADATA", "Name: rec-big\nVersion: 1.0.0\n")
    _write(root, "site/rec_big-1.0.0.dist-info/RECORD", "\n".join(f"rec_big/m{i}.py,sha256=abc,10" for i in range(60)))

    rm = inspect_release_manifests(root, limits=ReleaseLimits(max_file_bytes=256))
    by_path = {e["bundle_path"]: e for e in rm["entries"]}

    meta_entry = by_path["site/meta_big-1.0.0.dist-info/WHEEL"]
    assert meta_entry["status"] == "exceeds_limit"
    assert meta_entry["warning"] and "256" in meta_entry["warning"]

    rec_entry = by_path["site/rec_big-1.0.0.dist-info/WHEEL"]
    assert rec_entry["status"] == "exceeds_limit"
    assert rec_entry["warning"] and "256" in rec_entry["warning"]
    assert rm["unreadable_count"] == 2


def test_frontend_postcss_and_tailwind_configs_not_treated_as_release_bundles(tmp_path: Path) -> None:
    root = tmp_path / "frontend_studio_sim"
    _write(root, "package.json", json.dumps({"name": "studio-web-app", "version": "1.0.0"}))
    _write(root, "postcss.config.js", "module.exports = { plugins: { tailwindcss: {} } };\n")
    _write(root, "tailwind.config.js", "module.exports = { content: ['./src/**/*.tsx'] };\n")

    policy = SourcePolicy(root)
    rm = inspect_release_manifests(root, keep_file=policy.allows, source_policy=policy)
    assert rm["cancelled"] is False
    assert rm["redacted_sources_content"] is True
    assert rm["unreadable_count"] == 0
    assert rm["unmapped_count"] == 0
    by_path = {e["bundle_path"]: e for e in rm["entries"]}
    assert "package.json" in by_path
    assert by_path["package.json"]["package_name"] == "studio-web-app"
    assert by_path["package.json"]["status"] == "declared_only"
    assert "postcss.config.js" not in by_path
    assert "tailwind.config.js" not in by_path
