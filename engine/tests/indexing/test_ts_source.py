"""Tiền xử lý Tree-sitter dùng chung cho resolver route (`indexing/routes/ts_source.py`)."""
from __future__ import annotations

from nexgraph_engine.indexing.routes.lang_go import extract_go_server_routes
from nexgraph_engine.indexing.routes.lang_jvm import extract_jvm_server_routes
from nexgraph_engine.indexing.routes.lang_rust import extract_rust_server_routes
from nexgraph_engine.indexing.routes.ts_source import analyze_source, strip_comments


def test_strip_comments_keeps_strings_lines_and_length() -> None:
    src = 'package m\n// r.GET("/a", h)\nvar s = "http://x//y" /* r.GET("/b", h)\nmore */\n'
    clean = strip_comments(src, "go")
    assert len(clean) == len(src)
    assert clean.count("\n") == src.count("\n")
    assert '"http://x//y"' in clean
    assert "/a" not in clean and "/b" not in clean


def test_non_ascii_offsets_and_in_string() -> None:
    src = 'val tên = "Xin chào @GetMapping"\n// chú thích\nval x = 1\n'
    view = analyze_source(src, "kotlin")
    assert "chú thích" not in view.clean
    assert view.clean.endswith("val x = 1\n")
    assert view.in_string(src.index("@GetMapping"))
    assert not view.in_string(src.index("val x"))


def test_unknown_language_returns_text_unchanged() -> None:
    assert strip_comments("// x", "cobol") == "// x"


def test_go_routes_in_comments_are_ignored() -> None:
    src = (
        'package main\nimport "github.com/gin-gonic/gin"\n'
        "func main() {\n  r := gin.Default()\n"
        '  // r.GET("/old", oldHandler)\n'
        '  /* r.POST("/legacy", legacy) */\n'
        '  r.GET("/users", listUsers)\n}\n'
    )
    paths = {m.canon_path for m in extract_go_server_routes(src)}
    assert paths == {"/users"}


def test_spring_commented_out_mapping_is_not_a_route() -> None:
    src = (
        "@RestController\n@RequestMapping(\"/api\")\nclass UserController {\n"
        "    // @GetMapping(\"/old\")\n"
        "    /*\n     * @PostMapping(\"/legacy\")\n     */\n"
        "    @GetMapping(\"/users\")\n    public List<User> list() { return null; }\n}\n"
    )
    paths = {m.canon_path for m in extract_jvm_server_routes(src, "java")}
    assert paths == {"/api/users"}


def test_rust_block_comment_route_ignored() -> None:
    src = (
        "use axum::{routing::get, Router};\n"
        "fn app() -> Router {\n"
        "    Router::new()\n"
        '        /* .route("/old", get(old)) */\n'
        '        .route("/health", get(health))\n'
        "}\n"
    )
    paths = {m.canon_path for m in extract_rust_server_routes("src/main.rs", src)}
    assert paths == {"/health"}
