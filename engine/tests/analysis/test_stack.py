"""Kiểm thử phân tích Tech Stack & Phụ thuộc (`analysis/stack/analyzer.py`)."""
from __future__ import annotations

import json
from pathlib import Path

from nexgraph_engine.analysis.stack.analyzer import VALID_CATEGORIES, build_tech_stack


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_build_tech_stack_categories_imports_unused_and_radar(tmp_path: Path, index_project) -> None:
    root = tmp_path / "fullstack"
    _write(
        root,
        "package.json",
        json.dumps(
            {
                "name": "fullstack",
                "version": "1.0.0",
                "dependencies": {
                    "express": "^4.19.0",
                    "prisma": "^5.15.0",
                    "react": "^18.3.0",
                    "zustand": "^4.5.0",
                    "jsonwebtoken": "^9.0.0",
                    "openai": "^4.50.0",
                    "@opentelemetry/api": "^1.9.0",
                    "axios": "^1.7.0",
                    "moment": "^2.30.1",
                },
                "devDependencies": {
                    "vitest": "^2.0.0",
                    "typescript": "^5.5.0",
                    "@types/express": "^4.17.21",
                },
            }
        ),
    )
    _write(
        root,
        "package-lock.json",
        json.dumps(
            {
                "lockfileVersion": 3,
                "packages": {
                    "node_modules/express": {"version": "4.19.2", "license": "MIT"},
                    "node_modules/zustand": {"version": "4.5.2", "license": "MIT"},
                },
            }
        ),
    )
    _write(
        root,
        "src/server.ts",
        (
            "import express from 'express';\n"
            "import jwt from 'jsonwebtoken';\n"
            "import { trace } from '@opentelemetry/api';\n"
            "export function boot() { return [express, jwt, trace]; }\n"
        ),
    )
    _write(
        root,
        "src/routes.ts",
        (
            "import express from 'express';\n"
            "import OpenAI from 'openai';\n"
            "export function makeRouter() { return [express, OpenAI]; }\n"
        ),
    )
    _write(
        root,
        "src/store.ts",
        (
            "import { create } from 'zustand';\n"
            "import React from 'react';\n"
            "export const useAppStore = create(() => ({ ok: Boolean(React) }));\n"
        ),
    )
    _write(
        root,
        "src/secret_caller.ts",
        (
            "import OpenAI from 'openai';\n"
            "export const client = new OpenAI();\n"
        ),
    )

    store, _, _ = index_project(root)
    result = build_tech_stack(store, root)

    assert len(result["manifests"]) == 1
    deps = {d["name"]: d for d in result["dependencies"]}

    assert deps["express"]["category"] == "web"
    assert deps["prisma"]["category"] == "orm_db"
    assert deps["react"]["category"] == "ui"
    assert deps["zustand"]["category"] == "state"
    assert deps["vitest"]["category"] == "test"
    assert deps["typescript"]["category"] == "build_cli"
    assert deps["jsonwebtoken"]["category"] == "security_auth"
    assert deps["openai"]["category"] == "ai_ml"
    assert deps["@opentelemetry/api"]["category"] == "observability"

    assert all(d["category"] in VALID_CATEGORIES for d in result["dependencies"])
    assert deps["express"]["resolved_version"] == "4.19.2"
    assert deps["express"]["license"] == "MIT"
    assert deps["express"]["import_files_count"] == 2
    assert deps["express"]["unused_declared"] is False
    assert deps["express"]["radar_ring"] == "Adopt"

    assert deps["zustand"]["import_files_count"] == 1
    assert deps["zustand"]["unused_declared"] is False
    assert deps["zustand"]["radar_ring"] == "Trial"

    assert deps["axios"]["import_files_count"] == 0
    assert deps["axios"]["unused_declared"] is True
    assert deps["axios"]["radar_ring"] == "Assess"

    assert deps["moment"]["radar_ring"] == "Hold"

    # Dev deps, @types/* and CLI/ORM tooling like prisma/vitest/typescript are not flagged as unused runtime libs
    assert deps["vitest"]["unused_declared"] is False
    assert deps["typescript"]["unused_declared"] is False
    assert deps["@types/express"]["unused_declared"] is False

    stats = result["stats"]
    assert stats["total_deps"] == 12
    assert stats["runtime_deps"] == 9
    assert stats["dev_deps"] == 3
    assert stats["manifests_count"] == 1
    assert stats["ecosystems"] == ["npm"]
    assert stats["unused_count"] >= 2  # axios & moment

    assert set(result["radar"].keys()) == {"Adopt", "Trial", "Assess", "Hold"}
    assert sum(result["categories_breakdown"].values()) == stats["total_deps"]
    assert isinstance(result["evidence"], list) and len(result["evidence"]) >= 1

    # keep_file must filter importing files out of import_files_count and evidence
    filtered = build_tech_stack(
        store,
        root,
        keep_file=lambda rel: rel != "src/secret_caller.ts",
    )
    f_deps = {d["name"]: d for d in filtered["dependencies"]}
    assert deps["openai"]["import_files_count"] == 2
    assert f_deps["openai"]["import_files_count"] == 1
    assert "src/secret_caller.ts" not in f_deps["openai"]["importing_files"]
    assert all(ev["file"] != "src/secret_caller.ts" for ev in filtered["evidence"])


def test_build_tech_stack_python_aliases_and_empty_graph(tmp_path: Path, index_project) -> None:
    root = tmp_path / "py_svc"
    _write(
        root,
        "pyproject.toml",
        '[project]\nname = "py-svc"\ndependencies = ["PyYAML>=6.0", "fastapi>=0.115", "httpx>=0.27"]\n',
    )
    _write(
        root,
        "app.py",
        "import yaml\nfrom fastapi import FastAPI\napp = FastAPI()\n",
    )

    store, _, _ = index_project(root)
    res = build_tech_stack(store, root)
    deps = {d["name"]: d for d in res["dependencies"]}

    assert deps["PyYAML"]["import_files_count"] == 1
    assert deps["PyYAML"]["unused_declared"] is False
    assert deps["fastapi"]["import_files_count"] == 1
    assert deps["fastapi"]["category"] == "web"
    assert deps["httpx"]["import_files_count"] == 0
    assert deps["httpx"]["unused_declared"] is True
    assert deps["httpx"]["radar_ring"] == "Assess"



def test_build_tech_stack_rust_crates_counted_from_source_paths(tmp_path: Path, index_project) -> None:
    """Crate Rust được đếm qua `crate::…`/`extern crate` (extractor chỉ giữ đoạn cuối của `use`)."""
    root = tmp_path / "rust_cli"
    _write(
        root,
        "Cargo.toml",
        (
            '[package]\nname = "rust_cli"\nversion = "0.1.0"\n\n'
            '[dependencies]\nanyhow = "1"\nserde-json = "1"\nlazy_static = "1"\nunused-crate = "1"\n'
        ),
    )
    _write(
        root,
        "src/main.rs",
        (
            "#[macro_use]\nextern crate lazy_static;\n"
            "use anyhow::{Context, Result};\n\n"
            "fn main() -> Result<()> {\n"
            "    let v: serde_json::Value = serde_json::from_str(\"{}\").context(\"parse\")?;\n"
            "    // my_anyhow::nope không phải crate anyhow\n"
            "    println!(\"{v}\");\n"
            "    Ok(())\n"
            "}\n"
        ),
    )
    store, _, _ = index_project(root)
    res = build_tech_stack(store, root)
    counts = {d["name"]: d["import_files_count"] for d in res["dependencies"] if d["ecosystem"] == "cargo"}
    assert counts["anyhow"] == 1
    assert counts["serde-json"] == 1
    assert counts["lazy_static"] == 1
    assert counts["unused-crate"] == 0
    assert res["stats"]["ecosystems"] == ["cargo"]
