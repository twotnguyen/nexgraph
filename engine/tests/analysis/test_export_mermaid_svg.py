"""Wave 3 W3.3 tests: Deterministic Mermaid (.mmd) and Deterministic SVG Emitter + offline geometry CI gate."""
from __future__ import annotations

import re

from nexgraph_engine.analysis.arch.builder import ArchView, Block, Link
from nexgraph_engine.analysis.export.mermaid_arch import render_mermaid_arch, render_mermaid_markdown
from nexgraph_engine.analysis.export.svg_deterministic import render_deterministic_svg, verify_svg_geometry


def _sample_view(n_blocks: int = 6, with_cycle: bool = True) -> ArchView:
    blocks = [
        Block(
            id=f"dir:mod_{i}",
            label=f"Module [{i}] <unsafe> \"quote\" & more" if i == 0 else f"module_{i}",
            kind="package" if i < 2 else ("community" if i == 2 else "directory"),
            size=i + 1,
            symbols=(i + 1) * 4,
            drillable=True,
        )
        for i in range(n_blocks)
    ]
    links = [
        Link("dir:mod_0", "dir:mod_1", 5, {"IMPORTS": 3, "CALLS": 2}),
        Link("dir:mod_1", "dir:mod_2", 3, {"CALLS": 3}),
        Link("dir:mod_0", "dir:mod_3", 2, {"IMPORTS": 2}),
        Link("dir:mod_2", "dir:mod_4", 4, {"CALLS": 4}),
        Link("dir:mod_3", "dir:mod_5", 1, {"IMPORTS": 1}),
    ]
    if with_cycle:
        links.append(Link("dir:mod_2", "dir:mod_0", 1, {"IMPORTS": 1}))
    return ArchView(parent=None, blocks=blocks, links=links, commit_sha="a" * 40)


def test_mermaid_arch_strict_syntax_escaping_and_determinism():
    view = _sample_view(6)
    mmd1 = render_mermaid_arch(view, "Acme <App>", lang="vi")
    mmd2 = render_mermaid_arch(view, "Acme <App>", lang="vi")
    assert mmd1 == mmd2
    assert "flowchart TD" in mmd1
    # Strict mode safety: zero raw HTML tags, zero click handlers, zero unescaped quotes inside labels
    assert "<unsafe>" not in mmd1
    assert "<script>" not in mmd1
    assert "click " not in mmd1
    # Node IDs are strictly alphanumeric `n0..n5`
    node_defs = re.findall(r"^\s+(n\d+)\[", mmd1, re.M)
    assert node_defs == [f"n{i}" for i in range(6)]
    assert 'n0 -->|"3 IMPORTS, 2 CALLS"| n1' in mmd1

    md = render_mermaid_markdown(view, "Acme App", lang="en")
    assert "```mermaid\n" in md
    assert "| Block | Kind | Files | Symbols |" in md


def test_deterministic_svg_geometry_a11y_offline_and_budget_ledger():
    # 1. Normal + cyclic 6-block architecture
    view = _sample_view(6, with_cycle=True)
    svg1 = render_deterministic_svg(view, "NexGraph Demo", lang="vi")
    svg2 = render_deterministic_svg(view, "NexGraph Demo", lang="vi")
    assert svg1 == svg2  # Byte-for-byte deterministic
    assert verify_svg_geometry(svg1) == []
    assert 'role="img"' in svg1
    assert 'aria-labelledby="nexgraph-demo-title nexgraph-demo-desc"' in svg1
    assert 'data-node-id="dir:mod_0"' in svg1
    assert 'data-impl="mod_0:1"' in svg1

    # 2. Overflow (> 12 blocks) collapses into explicit fidelity ledger "+N mục" with 0 geometry errors
    big_blocks = [
        Block(f"dir:pkg_{i}", f"pkg_{i}", "directory", 2, 6, True)
        for i in range(16)
    ]
    big_links = [Link(f"dir:pkg_{i}", f"dir:pkg_{i + 1}", 2, {"IMPORTS": 2}) for i in range(15)]
    big_view = ArchView(parent=None, blocks=big_blocks, links=big_links)
    big_svg = render_deterministic_svg(big_view, "Large Repo", lang="vi", max_blocks=12)
    assert "+5 mục" in big_svg
    assert verify_svg_geometry(big_svg) == []


def test_export_api_supports_mermaid_and_svg_deterministic(api, copy_fixture, tmp_path):
    root = copy_fixture("py_mini")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    out_dir = tmp_path / "out"
    out_dir.mkdir()

    r_mmd = api.post(
        f"/v1/projects/{pid}/export",
        json={"format": "mermaid", "out_dir": str(out_dir), "lang": "vi"},
    )
    assert r_mmd.status_code == 200
    mmd_file = r_mmd.json()["files"][0]
    assert mmd_file.endswith("-architecture.mmd")
    mmd_text = (out_dir / mmd_file.rsplit("/", 1)[-1]).read_text(encoding="utf-8")
    assert "flowchart TD" in mmd_text

    r_svg = api.post(
        f"/v1/projects/{pid}/export",
        json={"format": "svg_deterministic", "out_dir": str(out_dir), "lang": "vi"},
    )
    assert r_svg.status_code == 200
    svg_file = r_svg.json()["files"][0]
    assert svg_file.endswith("-architecture.svg")
    svg_text = (out_dir / svg_file.rsplit("/", 1)[-1]).read_text(encoding="utf-8")
    assert verify_svg_geometry(svg_text) == []


def test_export_api_static_site(api, copy_fixture, tmp_path):
    root = copy_fixture("py_mini")
    pid = api.open(root)["project_id"]
    assert api.index(pid)["state"] == "done"

    out_dir = tmp_path / "out"
    out_dir.mkdir()
    r = api.post(
        f"/v1/projects/{pid}/export",
        json={"format": "static_site", "out_dir": str(out_dir), "lang": "vi"},
    )
    assert r.status_code == 200, r.text
    site = out_dir / r.json()["files"][0].rsplit("/", 1)[-1]
    assert site.is_dir() and site.name.endswith("-site")

    index_html = (site / "index.html").read_text(encoding="utf-8")
    assert 'href="wiki/index.html"' in index_html
    assert 'href="graph.html"' in index_html
    assert "-callflow.html" in index_html
    assert "http://" not in index_html and "https://" not in index_html

    wiki_index = site / "wiki" / "index.html"
    assert wiki_index.is_file() and (site / "wiki" / "index.md").is_file()
    assert "<html" in wiki_index.read_text(encoding="utf-8")
    assert (site / "graph.html").is_file()
    assert any(p.name.endswith("-callflow.html") for p in site.iterdir())
