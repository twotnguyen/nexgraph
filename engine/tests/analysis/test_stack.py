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


def test_build_tech_stack_go_modules_matched_including_subpackages(tmp_path: Path, index_project) -> None:
    """Import Go (lưu dạng `go_pkg_<slug>`) khớp module trong go.mod, kể cả gói con."""
    root = tmp_path / "go_api"
    _write(
        root,
        "go.mod",
        (
            "module example.com/api\n\ngo 1.22\n\nrequire (\n"
            "\tgithub.com/gin-gonic/gin v1.10.0\n"
            "\tgolang.org/x/crypto v0.32.0\n"
            "\tgithub.com/unused/thing v1.0.0\n"
            "\tgithub.com/bytedance/sonic v1.12.0 // indirect\n"
            ")\n"
        ),
    )
    _write(
        root,
        "main.go",
        (
            "package main\n\nimport (\n"
            '\t"github.com/gin-gonic/gin"\n'
            '\t"golang.org/x/crypto/bcrypt"\n'
            ")\n\n"
            "func main() {\n\tr := gin.Default()\n\t_, _ = bcrypt.GenerateFromPassword(nil, 10)\n\t_ = r\n}\n"
        ),
    )
    store, _, _ = index_project(root)
    res = build_tech_stack(store, root)
    counts = {d["name"]: d["import_files_count"] for d in res["dependencies"] if d["ecosystem"] == "go"}
    assert counts == {"github.com/gin-gonic/gin": 1, "golang.org/x/crypto": 1, "github.com/unused/thing": 0}


def test_build_tech_stack_bundler_and_composer_usage_is_untracked_not_unused(tmp_path: Path, index_project) -> None:
    """Gem (Bundler.require) và gói Composer (namespace PSR-4) không suy ra được từ import ⇒ không báo "không dùng"."""
    root = tmp_path / "rails_app"
    _write(root, "Gemfile", "source 'https://rubygems.org'\ngem 'rails', '~> 8.0'\ngem 'devise'\n")
    _write(root, "composer.json", '{"require": {"laravel/framework": "^11.0"}}')
    _write(root, "app/models/user.rb", "class User < ApplicationRecord\n  devise :database_authenticatable\nend\n")
    store, _, _ = index_project(root)
    res = build_tech_stack(store, root)
    deps = {d["name"]: d for d in res["dependencies"]}
    for name in ("rails", "devise", "laravel/framework"):
        assert deps[name]["unused_declared"] is False
        assert deps[name]["usage_tracked"] is False
    assert res["stats"]["unused_count"] == 0


def test_build_tech_stack_maven_dependency_used_via_group_package(tmp_path: Path, index_project) -> None:
    """Import Java theo package (`org.springframework.boot.…`) tính cho dependency cùng groupId; driver JDBC thì không."""
    root = tmp_path / "spring_app"
    _write(
        root,
        "pom.xml",
        (
            '<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion>'
            "<groupId>com.demo</groupId><artifactId>app</artifactId><version>1</version><dependencies>"
            "<dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>"
            "<dependency><groupId>org.mapstruct</groupId><artifactId>mapstruct</artifactId><version>1.6</version></dependency>"
            "<dependency><groupId>org.postgresql</groupId><artifactId>postgresql</artifactId></dependency>"
            "</dependencies></project>"
        ),
    )
    _write(
        root,
        "src/main/java/com/demo/App.java",
        (
            "package com.demo;\n\nimport org.springframework.boot.SpringApplication;\nimport org.mapstruct.Mapper;\n\n"
            "public class App {\n  public static void main(String[] a) { SpringApplication.run(App.class, a); }\n}\n"
        ),
    )
    store, _, _ = index_project(root)
    res = build_tech_stack(store, root)
    counts = {d["name"]: d["import_files_count"] for d in res["dependencies"] if d["ecosystem"] == "maven"}
    assert counts["org.springframework.boot:spring-boot-starter-web"] >= 1
    assert counts["org.mapstruct:mapstruct"] >= 1
    assert counts["org.postgresql:postgresql"] == 0


def test_build_tech_stack_default_payload_unchanged_without_sections(tmp_path: Path, index_project) -> None:
    root = tmp_path / "default_compat"
    _write(root, "package.json", json.dumps({"name": "compat", "dependencies": {"express": "^4.18.0"}}))
    _write(root, "src/index.ts", "import express from 'express';\nexport const app = express();\n")
    store, _, _ = index_project(root)
    res = build_tech_stack(store, root)
    assert set(res.keys()) == {
        "manifests",
        "dependencies",
        "categories_breakdown",
        "radar",
        "stats",
        "confidence",
        "evidence",
    }
    assert "usage_details" not in res
    assert "deprecations" not in res


def test_build_tech_stack_usage_sections_and_deprecations(tmp_path: Path, index_project) -> None:
    root = tmp_path / "e06_usage"
    _write(
        root,
        "package.json",
        json.dumps({
            "name": "@acme/web",
            "dependencies": {
                "pkg-p": "^1.0.0",
                "pkg-r": "^1.0.0",
                "pkg-t": "^1.0.0",
                "moment": "^2.30.1",
            },
            "optionalDependencies": {
                "nose": "",
            },
        }),
    )
    _write(
        root,
        "package-lock.json",
        json.dumps({
            "lockfileVersion": 3,
            "packages": {
                "node_modules/pkg-p": {"version": "1.0.0"},
                "node_modules/pkg-q": {"version": "2.1.0"},
                "node_modules/pkg-r": {"version": "1.2.0"},
                "node_modules/pkg-t": {"version": "3.0.0"},
                "node_modules/moment": {"version": "2.30.1"},
            },
        }),
    )
    # P: direct import; R: re-export via barrel; T: dynamic import; Q: lockfile-only
    _write(root, "src/direct.ts", "import { p } from 'pkg-p';\nimport moment from 'moment';\nexport const x = [p, moment];\n")
    _write(root, "src/barrel.ts", "export { rHelper } from 'pkg-r';\n")
    _write(root, "src/consumer.ts", "import { rHelper } from './barrel';\nexport const y = rHelper();\n")
    _write(root, "src/dyn.ts", "export async function loadT() {\n  const mod = 'pkg-t';\n  return await import(mod);\n}\n")
    _write(root, "secret/hidden.ts", "import moment from 'moment';\nexport const hiddenDate = moment();\n")

    # Manifest without version for deprecated `nose`: must NOT emit deprecation notice without version source
    _write(root, "sub/build.gradle.kts", 'dependencies {\n  implementation("com.example:lib:1.0") {\n    capabilities { requireCapability("com.example:cap") }\n  }\n}\n')

    store, _, _ = index_project(root)
    res = build_tech_stack(
        store,
        root,
        keep_file=lambda rel: not rel.startswith("secret/"),
        sections=["usage", "deprecations"],
    )

    by_name = {u["name"]: u for u in res["usage_details"]}
    assert by_name["pkg-p"]["usage_kind"] == "direct_import"
    assert any(s["file"] == "src/direct.ts" for s in by_name["pkg-p"]["import_sites"])

    assert by_name["pkg-q"]["usage_kind"] == "lockfile_only"
    assert by_name["pkg-q"]["lockfile_only_note"]

    assert by_name["pkg-r"]["usage_kind"] == "re_export"
    assert by_name["pkg-r"]["reexport_chains"]

    assert by_name["pkg-t"]["usage_kind"] == "dynamic_import"
    assert any(s["file"] == "src/dyn.ts" for s in by_name["pkg-t"]["import_sites"])

    # Deprecations: moment has version -> reported (and secret/hidden.ts excluded); nose has no version -> omitted
    dep_pkgs = {d["package_name"] for d in res["deprecations"]}
    assert "moment" in dep_pkgs
    assert "nose" not in dep_pkgs
    moment_notice = next(d for d in res["deprecations"] if d["package_name"] == "moment")
    assert moment_notice["version_source"]
    assert all(c["file"] != "secret/hidden.ts" for c in moment_notice["affected_callers"])
