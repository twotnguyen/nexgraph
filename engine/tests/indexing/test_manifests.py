"""Kiểm thử bộ quét manifest & lockfile dùng chung (`indexing/sources/manifests.py`)."""
from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path

from nexgraph_engine.indexing.sources.manifests import (
    MAX_MANIFEST_BYTES,
    ManifestScanResult,
    scan_manifests,
)


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def test_scan_npm_python_manifests_and_keep_file(tmp_path: Path) -> None:
    root = tmp_path / "repo"
    _write(
        root,
        "package.json",
        json.dumps(
            {
                "name": "web-app",
                "version": "1.2.0",
                "license": "MIT",
                "workspaces": ["apps/*"],
                "bin": {"web-cli": "./bin/cli.js"},
                "dependencies": {"express": "^4.19.0", "zod": "^3.23.0"},
                "devDependencies": {"vitest": "^2.0.0", "@types/express": "^4.17.21"},
            }
        ),
    )
    _write(
        root,
        "apps/api/pyproject.toml",
        (
            '[project]\n'
            'name = "api"\n'
            'version = "0.1.0"\n'
            'license = "Apache-2.0"\n'
            'dependencies = ["fastapi>=0.115.0", "pydantic[email]>=2.0"]\n'
            '[project.optional-dependencies]\n'
            'dev = ["pytest>=8.0"]\n'
        ),
    )
    _write(
        root,
        "apps/worker/requirements.txt",
        "# worker deps\ncelery>=5.4.0\nredis==5.0.1 ; python_version >= '3.10'\n-r base.txt\n",
    )

    res = scan_manifests(root)
    assert isinstance(res, ManifestScanResult)
    assert set(res.ecosystems) == {"npm", "pypi"}
    assert len(res.manifests) == 3

    pkg = next(m for m in res.manifests if m.path == "package.json")
    assert pkg.is_monorepo is True
    assert pkg.has_cli is True
    assert pkg.license == "MIT"

    deps = {(d.manifest_file, d.name): d for d in res.dependencies}
    assert deps[("package.json", "express")].is_dev is False
    assert deps[("package.json", "vitest")].is_dev is True
    assert deps[("apps/api/pyproject.toml", "fastapi")].version == ">=0.115.0"
    assert deps[("apps/api/pyproject.toml", "pydantic")].is_dev is False
    assert deps[("apps/api/pyproject.toml", "pytest")].is_dev is True
    assert deps[("apps/worker/requirements.txt", "celery")].version == ">=5.4.0"
    assert deps[("apps/worker/requirements.txt", "redis")].version == "==5.0.1"

    filtered = scan_manifests(root, keep_file=lambda rel: not rel.startswith("apps/worker/"))
    assert all(m.path != "apps/worker/requirements.txt" for m in filtered.manifests)
    assert all(d.manifest_file != "apps/worker/requirements.txt" for d in filtered.dependencies)


def test_scan_all_twelve_manifest_formats(tmp_path: Path) -> None:
    root = tmp_path / "Dự án đa ngôn ngữ"
    _write(root, "package.json", json.dumps({"name": "js", "dependencies": {"react": "^18.3.0"}}))
    _write(root, "pyproject.toml", '[project]\nname = "py"\ndependencies = ["httpx>=0.27"]\n')
    _write(root, "requirements-dev.txt", "ruff>=0.6.0\n")
    _write(
        root,
        "pubspec.yaml",
        "name: mobile_app\nversion: 1.0.0\ndependencies:\n  flutter:\n    sdk: flutter\n  flutter_bloc: ^8.1.0\ndev_dependencies:\n  flutter_test:\n    sdk: flutter\n",
    )
    _write(
        root,
        "App.csproj",
        (
            '<Project Sdk="Microsoft.NET.Sdk.Web">\n'
            '  <PropertyGroup><Version>2.0.0</Version><OutputType>Exe</OutputType></PropertyGroup>\n'
            '  <ItemGroup>\n'
            '    <PackageReference Include="Microsoft.EntityFrameworkCore" Version="8.0.0" />\n'
            '    <PackageReference Include="xunit" Version="2.7.0" PrivateAssets="all" />\n'
            '  </ItemGroup>\n'
            '</Project>\n'
        ),
    )
    _write(
        root,
        "pom.xml",
        (
            '<project xmlns="http://maven.apache.org/POM/4.0.0">\n'
            '  <groupId>com.acme</groupId><artifactId>demo</artifactId><version>1.0.0</version>\n'
            '  <properties><spring.version>3.3.0</spring.version></properties>\n'
            '  <dependencies>\n'
            '    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId><version>${spring.version}</version></dependency>\n'
            '    <dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.10.0</version><scope>test</scope></dependency>\n'
            '  </dependencies>\n'
            '</project>\n'
        ),
    )
    _write(
        root,
        "build.gradle.kts",
        (
            'dependencies {\n'
            '    implementation("io.ktor:ktor-server-core:2.3.12")\n'
            '    testImplementation("org.jetbrains.kotlin:kotlin-test:2.0.0")\n'
            '}\n'
        ),
    )
    _write(
        root,
        "go.mod",
        (
            "module example.com/svc\n\ngo 1.22\n\n"
            "require (\n"
            "\tgithub.com/gin-gonic/gin v1.10.0\n"
            "\tgithub.com/bytedance/sonic v1.12.0 // indirect\n"
            ")\n"
            "require github.com/stretchr/testify v1.9.0\n"
            "require golang.org/x/net v0.30.0 // indirect\n"
        ),
    )
    _write(
        root,
        "composer.json",
        json.dumps(
            {
                "name": "acme/php-api",
                "license": "MIT",
                "require": {"php": "^8.2", "laravel/framework": "^11.0"},
                "require-dev": {"phpunit/phpunit": "^11.0"},
            }
        ),
    )
    _write(
        root,
        "Gemfile",
        (
            "source 'https://rubygems.org'\n"
            "gem 'rails', '~> 7.1'\n"
            "group :development, :test do\n"
            "  gem 'rspec-rails', '~> 6.1'\n"
            "end\n"
        ),
    )
    _write(
        root,
        "Cargo.toml",
        (
            '[package]\nname = "rust-svc"\nversion = "0.2.0"\nlicense = "Apache-2.0"\n\n'
            '[dependencies]\naxum = "0.7"\n\n'
            '[dev-dependencies]\ntokio-test = "0.4"\n'
        ),
    )
    _write(
        root,
        "Package.swift",
        (
            '// swift-tools-version:5.9\n'
            'import PackageDescription\n'
            'let package = Package(\n'
            '  name: "SwiftSvc",\n'
            '  dependencies: [\n'
            '    .package(url: "https://github.com/vapor/vapor.git", from: "4.99.0"),\n'
            '  ]\n'
            ')\n'
        ),
    )

    res = scan_manifests(root)
    assert set(res.ecosystems) == {
        "npm", "pypi", "pub", "nuget", "maven", "gradle",
        "go", "composer", "rubygems", "cargo", "swift",
    }
    by_key = {(d.ecosystem, d.name): d for d in res.dependencies}
    assert by_key[("npm", "react")].version == "^18.3.0"
    assert by_key[("pypi", "httpx")].version == ">=0.27"
    assert by_key[("pypi", "ruff")].is_dev is True
    assert by_key[("pub", "flutter_bloc")].version == "^8.1.0"
    assert by_key[("pub", "flutter_test")].is_dev is True
    assert by_key[("nuget", "Microsoft.EntityFrameworkCore")].version == "8.0.0"
    assert by_key[("nuget", "xunit")].is_dev is True
    assert by_key[("maven", "org.springframework.boot:spring-boot-starter-web")].version == "3.3.0"
    assert by_key[("maven", "org.junit.jupiter:junit-jupiter")].is_dev is True
    assert by_key[("gradle", "io.ktor:ktor-server-core")].version == "2.3.12"
    assert by_key[("gradle", "org.jetbrains.kotlin:kotlin-test")].is_dev is True
    assert by_key[("go", "github.com/gin-gonic/gin")].version == "v1.10.0"
    assert ("go", "github.com/bytedance/sonic") not in by_key  # `// indirect` là dep bắc cầu
    assert ("go", "golang.org/x/net") not in by_key
    assert by_key[("composer", "laravel/framework")].version == "^11.0"
    assert by_key[("composer", "phpunit/phpunit")].is_dev is True
    assert "php" not in {d.name for d in res.dependencies if d.ecosystem == "composer"}
    assert by_key[("rubygems", "rails")].is_dev is False
    assert by_key[("rubygems", "rspec-rails")].is_dev is True
    assert by_key[("cargo", "axum")].is_dev is False
    assert by_key[("cargo", "tokio-test")].is_dev is True
    assert by_key[("swift", "vapor")].version == "4.99.0"

    as_dict = res.to_dict()
    assert json.loads(json.dumps(as_dict))["ecosystems"] == list(res.ecosystems)


def test_lockfiles_resolve_versions_and_licenses(tmp_path: Path) -> None:
    root = tmp_path / "locked"
    _write(root, "package.json", json.dumps({"dependencies": {"express": "^4.18.0"}}))
    _write(
        root,
        "package-lock.json",
        json.dumps(
            {
                "lockfileVersion": 3,
                "packages": {
                    "": {"name": "app"},
                    "node_modules/express": {"version": "4.19.2", "license": "MIT"},
                },
            }
        ),
    )
    _write(root, "pnpm-app/package.json", json.dumps({"dependencies": {"@nestjs/core": "^10.0.0"}}))
    _write(
        root,
        "pnpm-app/pnpm-lock.yaml",
        "lockfileVersion: '9.0'\npackages:\n  '@nestjs/core@10.3.10':\n    resolution: {integrity: sha512-abc}\n",
    )
    _write(root, "py-uv/pyproject.toml", '[project]\nname = "u"\ndependencies = ["FastAPI>=0.110"]\n')
    _write(root, "py-uv/uv.lock", 'version = 1\n[[package]]\nname = "fastapi"\nversion = "0.115.2"\n')
    _write(root, "py-poetry/pyproject.toml", '[tool.poetry]\nname = "p"\n[tool.poetry.dependencies]\npython = "^3.12"\nhttpx = "^0.27"\n')
    _write(root, "py-poetry/poetry.lock", '[[package]]\nname = "httpx"\nversion = "0.27.2"\n')
    _write(root, "Cargo.toml", '[package]\nname = "c"\nversion = "0.1.0"\n[dependencies]\nserde = "1.0"\n')
    _write(root, "Cargo.lock", '[[package]]\nname = "serde"\nversion = "1.0.210"\n')
    _write(root, "go.mod", "module example.com/m\ngo 1.22\nrequire github.com/gin-gonic/gin v1.10.0\n")
    _write(root, "go.sum", "github.com/gin-gonic/gin v1.10.1 h1:abc=\n")
    _write(root, "composer.json", json.dumps({"require": {"monolog/monolog": "^3.0"}}))
    _write(
        root,
        "composer.lock",
        json.dumps({"packages": [{"name": "monolog/monolog", "version": "3.7.0", "license": ["MIT"]}]}),
    )
    _write(root, "Gemfile", "gem 'puma', '~> 6.0'\n")
    _write(root, "Gemfile.lock", "GEM\n  specs:\n    puma (6.4.2)\n")
    _write(root, "pubspec.yaml", "name: dart_app\ndependencies:\n  dio: ^5.0.0\n")
    _write(root, "pubspec.lock", "packages:\n  dio:\n    version: \"5.7.0\"\n")

    res = scan_manifests(root)
    by_pair = {(d.manifest_file, d.name): d for d in res.dependencies}
    assert by_pair[("package.json", "express")].resolved_version == "4.19.2"
    assert by_pair[("package.json", "express")].license == "MIT"
    assert by_pair[("pnpm-app/package.json", "@nestjs/core")].resolved_version == "10.3.10"
    assert by_pair[("py-uv/pyproject.toml", "FastAPI")].resolved_version == "0.115.2"
    assert by_pair[("py-poetry/pyproject.toml", "httpx")].resolved_version == "0.27.2"
    assert by_pair[("Cargo.toml", "serde")].resolved_version == "1.0.210"
    assert by_pair[("go.mod", "github.com/gin-gonic/gin")].resolved_version == "v1.10.1"
    assert by_pair[("composer.json", "monolog/monolog")].resolved_version == "3.7.0"
    assert by_pair[("composer.json", "monolog/monolog")].license == "MIT"
    assert by_pair[("Gemfile", "puma")].resolved_version == "6.4.2"
    assert by_pair[("pubspec.yaml", "dio")].resolved_version == "5.7.0"


def test_rejects_symlinks_xml_bombs_and_oversized_manifests(tmp_path: Path) -> None:
    root = tmp_path / "sec"
    outside = tmp_path / "outside.json"
    outside.write_text(json.dumps({"dependencies": {"evil": "1.0.0"}}), encoding="utf-8")
    root.mkdir(parents=True, exist_ok=True)
    _write(root, "ok/package.json", json.dumps({"dependencies": {"safe-pkg": "1.0.0"}}))
    _write(
        root,
        "pom.xml",
        '<!DOCTYPE lolz [<!ENTITY lol "lol">]><project><artifactId>&lol;</artifactId></project>',
    )
    _write(root, "huge/requirements.txt", "a==1.0\n" * (MAX_MANIFEST_BYTES // 6 + 50))

    with contextlib.suppress(OSError, NotImplementedError):
        os.symlink(outside, root / "package.json")

    res = scan_manifests(root)
    names = {d.name for d in res.dependencies}
    assert "safe-pkg" in names
    assert "evil" not in names
    assert "a" not in names
    assert all(m.path != "pom.xml" for m in res.manifests)
