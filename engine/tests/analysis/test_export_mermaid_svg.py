"""Wave 3 W3.3 tests: Deterministic Mermaid (.mmd) and Deterministic SVG Emitter + offline geometry CI gate."""
from __future__ import annotations

import re

from nexgraph_engine.analysis.arch.builder import ArchView, Block, Link
from nexgraph_engine.analysis.export.mermaid_arch import (
    MAX_MERMAID_EDGES,
    MAX_MERMAID_SOURCE_LENGTH,
    format_mermaid_error_one_line,
    render_mermaid_arch,
    render_mermaid_markdown,
    validate_mermaid_diagram,
)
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


def test_mermaid_bounds_validation_and_one_line_error():
    # 1. Architecture emitter enforces maxEdges <= 500 & maxSourceLength <= 50_000
    many_blocks = [Block(f"dir:b_{i}", f"b_{i}", "directory", 1, 1, True) for i in range(40)]
    many_links = [
        Link(f"dir:b_{i}", f"dir:b_{j}", 1, {"CALLS": 1})
        for i in range(40)
        for j in range(i + 1, 40)
    ]
    assert len(many_links) > MAX_MERMAID_EDGES
    mmd = render_mermaid_arch(ArchView(parent=None, blocks=many_blocks, links=many_links), "Huge Repo", lang="vi")
    assert len(mmd) <= MAX_MERMAID_SOURCE_LENGTH
    res = validate_mermaid_diagram(mmd)
    assert res.valid is True
    assert res.edge_count <= MAX_MERMAID_EDGES

    # 2. Validation rejects >500 edges, >50_000 chars, external URLs, and unallowlisted click IDs
    too_many_edges = "flowchart TD\n" + "\n".join(f"  A{i} --> B{i}" for i in range(MAX_MERMAID_EDGES + 1))
    r_edges = validate_mermaid_diagram(too_many_edges)
    assert r_edges.valid is False
    assert r_edges.short_message and "\n" not in r_edges.short_message
    assert r_edges.line == MAX_MERMAID_EDGES + 2

    r_len = validate_mermaid_diagram("flowchart TD\n  A[ok]\n" + "x" * MAX_MERMAID_SOURCE_LENGTH)
    assert r_len.valid is False
    assert r_len.allowed_location == "line 1:1"

    r_click = validate_mermaid_diagram("flowchart TD\n  A --> B\n  click C\n", allowed_node_ids={"A", "B"})
    assert r_click.valid is False
    assert r_click.line == 3
    assert "3:1" in (r_click.short_message or "")

    r_ok = validate_mermaid_diagram("flowchart TD\n  A[Label is not path] --> B\n  click A\n", allowed_node_ids={"A", "B"})
    assert r_ok.valid is True

    # 3. 1-line error formatter strips HTML tags and keeps line:col
    short, ln, col = format_mermaid_error_one_line("<script>bad</script>\nParse error on line 4, column 9\nExpecting 'EOF'")
    assert "\n" not in short
    assert "<script>" not in short
    assert (ln, col) == (4, 9)
    assert "4:9" in short


def test_deterministic_svg_vietnamese_extended_glyphs_and_layout_options():
    from nexgraph_engine.analysis.export.svg_deterministic import (
        has_vietnamese_extended,
        inspect_svg_geometry,
        measure_text_width_px,
    )

    vi_label = "Xử lý đơn hàng trực tuyến Ắ Ặ Ự Ở Ệ"
    assert has_vietnamese_extended(vi_label) is True
    assert measure_text_width_px(vi_label, 13.0, bold=True) > measure_text_width_px("A" * 10, 13.0, bold=True)

    view = ArchView(
        parent=None,
        blocks=[
            Block("fn:a", "Khởi tạo", "function", 1, 2, False),
            Block("fn:b", vi_label, "function", 1, 4, False),
        ],
        links=[Link("fn:a", "fn:b", 2, {"CALLS": 2})],
    )
    for density in ("compact", "normal", "spacious"):
        for direction in ("TD", "LR"):
            svg = render_deterministic_svg(
                view,
                "Cửa hàng Việt",
                lang="vi",
                density=density,  # type: ignore[arg-type]
                direction=direction,  # type: ignore[arg-type]
                font_size=14,
                label_limit=48,
            )
            assert vi_label in svg
            report = inspect_svg_geometry(svg)
            assert report["errors"] == []
            assert report["clipped_labels"] == []
            assert report["overlapping_pairs"] == []
            assert report["external_urls"] == []

    # Cổng hình học phát hiện được SVG có hai hộp đè nhau và chữ tiếng Việt tràn hộp
    bad_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="t d" width="400" height="200">'
        '<title id="t">T</title><desc id="d">D</desc>'
        '<g class="ng-block" data-node-id="a" data-impl="a.py:1">'
        '<rect class="ng-block-rect" x="20" y="20" width="120" height="72"/>'
        f'<text x="32" y="56" font-size="14" font-weight="600">{vi_label}</text>'
        "</g>"
        '<g class="ng-block" data-node-id="b" data-impl="b.py:1">'
        '<rect class="ng-block-rect" x="80" y="40" width="120" height="72"/>'
        '<text x="92" y="76" font-size="13">OK</text>'
        "</g></svg>"
    )
    bad_report = inspect_svg_geometry(bad_svg)
    assert len(bad_report["overlapping_pairs"]) == 1
    assert len(bad_report["clipped_labels"]) == 1
    assert bad_report["clipped_labels"][0]["vietnamese_extended"] is True


def test_svg_geometry_blocks_shadowrootmode_entity_xss_and_invalid_dimensions():
    from nexgraph_engine.analysis.export.svg_deterministic import inspect_svg_geometry

    # 1. Light-DOM <template shadowrootmode="open"> bị chặn
    shadow_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="t d" width="300px" height="200px">'
        '<title id="t">T</title><desc id="d">D</desc>'
        '<foreignObject><template shadowrootmode="open"><span>x</span></template></foreignObject>'
        "</svg>"
    )
    r_shadow = inspect_svg_geometry(shadow_svg)
    assert r_shadow["width"] == 300 and r_shadow["height"] == 200
    assert r_shadow["external_urls"]
    assert any("shadowrootmode" in e for e in r_shadow["errors"])

    # 2. Entity-encoded inline XSS (&#x3C;script, &#x6a;avascript:) bị giải mã và chặn
    entity_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="t d" width="300" height="200">'
        '<title id="t">T</title><desc id="d">D</desc>'
        '<text x="20" y="40">&#x3C;script&#x3E;alert(1)&#x3C;/script&#x3E;</text>'
        '<a href="&#x6a;avascript:alert(1)"><text x="20" y="80">Click</text></a>'
        "</svg>"
    )
    r_ent = inspect_svg_geometry(entity_svg)
    assert len(r_ent["external_urls"]) >= 2
    assert r_ent["errors"]

    # 3. Kích thước không phải số (width="100%", height="auto") không bị nuốt thành 0 mà báo lỗi rõ ràng
    pct_svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="t d" width="100%" height="auto">'
        '<title id="t">T</title><desc id="d">D</desc>'
        "</svg>"
    )
    r_pct = inspect_svg_geometry(pct_svg)
    assert any("invalid_svg_dimensions" in e for e in r_pct["errors"])
    assert any("width='100%'" in e for e in r_pct["errors"])
    assert any("height='auto'" in e for e in r_pct["errors"])
