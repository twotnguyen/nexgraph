<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="design/logo/nexgraph-logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="design/logo/nexgraph-logo-light.svg">
  <img alt="NexGraph — Connecting Code. Revealing Knowledge." src="design/logo/nexgraph-logo-light.svg" width="420">
</picture>

<h3>Connecting Code. Revealing Knowledge.</h3>

<p>
  <strong>Local-first desktop codebase intelligence</strong> — turn any source repository into an interactive SQLite knowledge graph with 16 architecture &amp; analysis views, an 11-mode offline Database Workbench, an integrated Monaco IDE, and a security-gated AI assistant (<strong>Nex</strong>) powered by MCP.
</p>

<p>
  <a href="https://github.com/twotnguyen/nexgraph/actions/workflows/ci.yml"><img src="https://github.com/twotnguyen/nexgraph/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/twotnguyen/nexgraph/releases"><img src="https://img.shields.io/github/v/release/twotnguyen/nexgraph?include_prereleases&label=release&color=4a6cff" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-1fc7b6.svg" alt="Apache-2.0 License"></a>
  <img src="https://img.shields.io/badge/platforms-Windows%20x64%20%7C%20macOS%20arm64-6c5ce7.svg" alt="Platforms">
  <img src="https://img.shields.io/badge/MCP-47%20Tools%20%C2%B7%206%20Resources-c04df2.svg" alt="MCP Server">
  <img src="https://img.shields.io/badge/telemetry-none-22c55e.svg" alt="Zero Telemetry">
</p>

<p>
  <strong>English</strong> · <a href="README.vi.md">Tiếng Việt</a>
</p>

<p>
  <a href="#why-nexgraph">Why NexGraph</a> ·
  <a href="#key-features">Features</a> ·
  <a href="#showcase">Showcase</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#security--privacy">Security</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#mcp-integration">MCP</a> ·
  <a href="#documentation">Docs</a>
</p>

<br>

<img src="docs/assets/hero-knowledge-graph.png" alt="NexGraph Desktop — Interactive offline knowledge graph with 2,737 nodes, 6,179 edges, and 10 Leiden communities" width="100%">

<sub><i>Offline interactive knowledge graph (<code>nxpage://</code>, zero external CDNs) rendered inside NexGraph Desktop alongside the File Explorer and Nex AI dock.</i></sub>

</div>

---

## Why NexGraph?

Understanding an unfamiliar or fast-growing codebase usually means jumping across hundreds of files, guessing what breaks when you touch a schema or service, and burning massive token budgets feeding raw files to an LLM.

**NexGraph** solves this **100% locally on your machine**:

- **Local-First & Zero Telemetry:** Indexing, SQLite graph queries, architecture diagrams, C4 projections, ERD/DFD database views, flow tracing, and impact analysis all run offline on your machine — no cloud upload required, and every non-AI feature works without any AI account.
- **Deterministic Structure Before AI:** Tree-sitter, SCIP, and SQL/ORM parsers extract verifiable symbols, call edges, HTTP routes, and foreign-key constraints into SQLite (`Graph v14`) with explicit confidence badges (`EXTRACTED`, `INFERRED`, `AMBIGUOUS`, `AI`).
- **One Unified Workbench:** Explore architecture, inspect 11 database views, trace execution flows, review Git history/deltas, edit code in Monaco with LSP/DAP/Terminal, and collaborate with AI in a single synchronized workspace.
- **Grounded, Security-Gated AI & Open MCP:** Query your codebase through **47 MCP tools** (48 with `--global` multi-repo mode) from the bundled **Nex** assistant (OpenCode 2.6.7) or connect external agents (Claude Code, Cursor, VS Code, Codex CLI, Gemini CLI, OpenCode).

---

## Key Features

### 1. 16 Unified Analysis Views (`ViewShell`)

All analytical tabs share a consistent 3-layer UX (**Summary → Detail → Evidence**), cross-linking directly into source lines, and support pinning/reordering/hiding:

| Category | Views & Capabilities |
|---|---|
| **Architecture & Overview** | **Overview** (8 KPIs, offline 5-dimension Architecture Health score, cross-layer feature map), **Architecture** (ELK block diagrams with live Git diff overlay, Pattern Comparison, Coupling DSM Matrix, Architecture Rules & baselines), **C4 Architecture** (Context, Container, Sequence, Deployment projections) |
| **Graphs, Maps & Diagrams** | **Diagrams (`nxpage://`)** (0-CDN interactive Force/Fermat graph, Community Tree, Call Flows, offline Wiki, Diagram Plan & Compare), **Map** (Sigma WebGL2 map, 2D & **3D 9-layer Atlas** with `.webm` video export), **Code-as-a-Graph** (3-column Focus mode + bi-directional Nex anchors), **Global Multi-Repo View** (unified WebGL2 graph & Cross-Repo Contracts) |
| **API, Stack & Runtime** | **API Catalog** (endpoints, handlers, middleware, DTOs, DB tables, cross-service channels, HAR/Playwright observed diff), **Tech Stack** (dependencies, licenses, Tech Radar, Release Manifest), **Infrastructure & Config** (containers, pipelines, env vars, security notes), **UI Screens** (screen storyboard, navigation graph, design tokens) |
| **Flows, History & Quality** | **Flows** (execution flow explorer, step-by-step `FlowPlayer`, runtime trace import, taint slices), **History** (commit timeline, hotspots, bus factor, change coupling, **3-column Architecture Delta**, bi-temporal memory, lessons), **Report** (token reduction metrics, dead code, AST clones, doc drift, 20 export options incl. 7 offline formats + I04 Quality Gate & HTML/DOCX/PDF bundles), **Study** (guided onboarding paths & investigation notebook), **Upgrades** (4-axis upgrade health & advisor), **Pull Requests** (GitHub PR triage, conflict matrix & diff tour) |

### 2. Offline Database Workbench (11 Modes — Zero Live DB Needed)

Extracts schemas statically from SQL DDL (PostgreSQL, MySQL, SQLite, SQL Server, Oracle) and ORM models (Prisma, TypeORM, SQLAlchemy, Django, Mongoose, EF Core, Hibernate/JPA, GORM, Eloquent, ActiveRecord, Diesel/SeaORM, Drift) — **without connecting to a running database**:

- **Visual Modeling:** Physical ERD, Conceptual ERD (Crow's Foot & Chen notation with inline relation label editor), UML Class diagram, Dependency graph.
- **Impact & Data Flow:** **Delete Cascade Tree** (`CASCADE` / `RESTRICT` / `SET NULL` + soft-delete `deleted_at` detection), **CRUD Matrix**, **Access Flow Sequence**, **DFD (Levels 0, 1, 2)** with interactive editor, **Data Dictionary**.
- **Auditing & Export:** **10-rule Schema Diagnostics** with generated SQL/ORM fixes, **DB↔Code E04** (columns, transactions, dynamic SQL inspection), and **9 export formats** (Mermaid, DBML, SQL, Graphviz DOT, JSON, PNG, SVG, Markdown, Word `.docx`).

### 3. Integrated Desktop IDE & File Viewers

- **Monaco Editor (`0.57.0`)**: Built-in LSP (`typescript-language-server`, `pyright`), inline Git Blame, Bookmarks, Split Editor, MultiBuffer, Vim mode, and **Semantic Twin (`0-LLM`)** — a deterministic side-by-side Vietnamese/English code walkthrough synced line-by-line with source.
- **Development Tools**: Integrated Terminal (`xterm.js` + `node-pty` + Task Picker), Git workbench (stage/unstage, diff with impact-at-cursor, stash, worktrees, merge conflict resolver), DAP Debugger (`js-debug`, `debugpy` + Traceback Investigation), **Rule Studio (`ast-grep`)**, **4-Layer Change Verification**, opt-in **LAN Collaboration (Yjs)**, and declarative JSON Extensions.
- **Rich Built-in Viewers**: Markdown (with offline Mermaid), Images (SVG/PNG/WebP/etc.), Tabular data (CSV/TSV), and **Read-Only External SQLite Viewer** (`PRAGMA trusted_schema = OFF`).
- **Personalization**: 10 built-in themes (6 dark + 4 light), 4 base keymaps (NexGraph, VS Code, JetBrains, Sublime Text), 182 Command Palette actions, and bilingual UI (**English** / **Vietnamese**).

### 4. AI Assistant Nex & Multi-Language Coverage

- **Bundled Sidecar (`OpenCode 2.6.7`, SHA-256 pinned):** Runs isolated in `<userData>/nex/` with NexGraph's MCP server (`--file-guard strict`, `SourcePolicy`). Supports OpenCode free tier out of the box, OS-encrypted API keys (OpenAI, Anthropic, Google, OpenRouter, OpenCode Console), OAuth, local **Ollama**, and custom HTTPS OpenAI-compatible endpoints — plus offline voice drafts (`faster-whisper` small INT8).
- **Anti-Hallucination & Verification UI:** Live clickable `file:line` citation pills, automated **Claim Verification Drawer** (flagging supported vs. contradicting/unsupported claims), and an **8-layer Context Ring** showing exact token allocation.
- **Safe Modes:** **Ask** and **Plan** are strictly read-only (including the 3-layer isolated `nexgraph_reader` subagent). **Edit** requires explicit diff approval (`ApprovalGate`) with **per-hunk rollback** (`CheckpointStore`, preserving `CRLF`/`BOM` and verifying file hashes against TOCTOU).

<details>
<summary><strong>Supported Languages (~40 via Tree-sitter, SCIP &amp; Hybrid Pipeline)</strong></summary>

| Tier | Languages | Capabilities |
|---|---|---|
| **Core Hybrid Pipeline** | TypeScript, JavaScript, Python, C#, Dart (Flutter) | Full AST symbol/call/type resolution, direct SQLite graph writer, HTTP routes, ORM/SQL schemas, UI screens, flows, impact, taint & structural delta |
| **M5 Deep Resolvers** | Java, Kotlin, Go, PHP, Swift, Ruby, Rust | Dedicated HTTP route extractors, ORM/DB schema extractors, UI navigation resolvers, and manifest/lockfile analysis |
| **Extended (~40 total)** | C, C++, Scala, Groovy, Lua, Zig, Elixir, Objective-C, Julia, OCaml, Common Lisp, Fortran, Verilog, Bash, PowerShell, SQL, HCL/Terraform, Solidity, VB.NET, Markdown, YAML, JSON, Robot Framework, PDF/DOCX/XLSX docs | Tree-sitter & Graphify-compatible extraction, community detection (Leiden/Louvain), FTS5 search, and cross-file documentation linking |

</details>

---

## Showcase

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/showcase-overview.png" alt="Project Overview &amp; Cross-Layer Feature Explorer">
      <p align="center"><sub><b>Project Overview &amp; Cross-Layer Features</b> — Offline Architecture Health score, index coverage, language mix, and feature-to-DB tracing.</sub></p>
    </td>
    <td width="50%">
      <img src="docs/assets/showcase-arch-delta.png" alt="3-Column Architecture Delta">
      <p align="center"><sub><b>3-Column Architecture Delta</b> — Compare any two Git refs (<code>Before | Changes | After</code>) to catch newly introduced dependency cycles &amp; symbol drift in ~1.5s.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/showcase-database-cascade.png" alt="Offline Database Workbench — Delete Cascade Tree">
      <p align="center"><sub><b>Offline Database Workbench (11 Modes)</b> — Static delete cascade analysis (<code>CASCADE</code> / <code>RESTRICT</code> / <code>SET NULL</code> + soft-delete detection) without a live DB connection.</sub></p>
    </td>
    <td width="50%">
      <img src="docs/assets/showcase-nex-ai.png" alt="Monaco IDE &amp; Nex AI Assistant with Claim Verification">
      <p align="center"><sub><b>Monaco IDE &amp; Grounded AI (Nex)</b> — Clickable <code>file:line</code> citations, automated Claim Verification Drawer, and 8-layer token transparency.</sub></p>
    </td>
  </tr>
</table>

---

## Architecture

NexGraph enforces strict module boundaries automatically in CI (`pnpm rules:strict`) with zero circular dependencies across a **3-tier Desktop app** and a **6-layer Python Engine**:

```mermaid
flowchart LR
    User["Developer"]
    ExtAI["External AI Agents (Claude Code, Cursor, VS Code, Codex, Gemini)"]
    Repo[("Local Repositories & Git")]

    subgraph Desktop["NexGraph Desktop (Electron + React + Monaco)"]
        Renderer["Renderer (React 19, TypeScript, Vite)<br/>16 ViewShell Tabs · Monaco IDE · xterm.js · nxpage:// Webview · Nex UI"]
        Main["Electron Main & Preload (IPC Security Boundary)<br/>project-fs (O_NOFOLLOW) · safeStorage · nxpage:// (0-CDN) · ApprovalGate<br/>LSP · DAP · node-pty · Git CLI · LAN Collab (Yjs)"]
        Renderer <-->|"Typed Preload IPC"| Main
    end

    subgraph Sidecar["Isolated AI Runtime (Optional)"]
        Nex["Nex Sidecar (OpenCode 2.6.7, SHA-256 pinned)<br/>127.0.0.1 Basic Auth · nexgraph-shell-env · nexgraph-subagent-guard"]
    end

    subgraph Engine["nexgraph-engine (Python 3.12 · 6 Unidirectional Layers)"]
        API["FastAPI /v1 (127.0.0.1 + Bearer + Host Guard)"]
        MCP["FastMCP (47 Tools · 48 --global · 6 Resources)"]
        Core["Hybrid Pipeline (Tree-sitter + SCIP + M5 Resolvers)<br/>Analysis (Arch, C4, DB, Flows, Impact, History, Export)"]
        DB[("SQLite (PRAGMA trusted_schema = OFF)<br/>Graph v14 · App v9 · Global v2 · Semantic v2")]
        API --> Core --> DB
        MCP --> Core
    end

    User --> Renderer
    Main <-->|"HTTP Bearer / SSE"| API
    Main <-->|"HTTP Basic / SSE + ApprovalGate"| Nex
    Nex -->|"MCP stdio (--file-guard strict)"| MCP
    ExtAI <-->|"MCP stdio / Streamable HTTP (X-API-Key)"| MCP
    Main <--> Repo
    Core -->|"Read-only source & Git"| Repo
```

See [docs/architecture.md](docs/architecture.md), [docs/data-model.md](docs/data-model.md), and [docs/module-boundaries.md](docs/module-boundaries.md) for deep technical specifications.

---

## Security & Privacy

| Layer | Built-in Guarantee |
|---|---|
| **Zero Telemetry** | No analytics, tracking, or background cloud sync. Code only leaves your machine when you explicitly send a prompt to a configured external AI provider. |
| **SQLite Hardening** | Every connection enforces `PRAGMA trusted_schema = OFF` and `PRAGMA foreign_keys = ON`, rejects symlinked DB/WAL paths, and validates project UUIDs & hashes from untrusted repos. |
| **Filesystem & TOCTOU** | All file access passes through `resolveInside` / `isProtectedRel` (`O_NOFOLLOW`), blocking `.env*`, `.git/hooks/*`, credential files, and dangling symlinks; edits verify inode/hash and preserve `LF`/`CRLF`/`BOM`. |
| **Offline `nxpage://` CSP** | Embedded graph pages bundle `vis-network`, `d3`, and `mermaid` locally under `_libs/` with strict Content-Security-Policy headers blocking all external CDNs and network calls. |
| **AI Sandbox & Secrets** | API keys are encrypted via OS `safeStorage` (Windows DPAPI / macOS Keychain). Shell execution (`allowCommands`) is **off by default**, requires per-command approval, and scrubs injected secrets via `nexgraph-shell-env.js`. |
| **Clean Apache-2.0 Supply Chain** | Enforced in CI (`check-licenses.mjs`), including a custom LGPL-only FFmpeg/PyAV build pipeline (`build-av-lgpl.mjs`) with zero GPL/AGPL/SSPL dependencies. |

---

## Quick Start

### Option 1 — Download Prebuilt Installer

Download the latest signed/packaged release for **Windows x64 (`.exe`)** or **macOS arm64 (`.dmg`)** from **[GitHub Releases](https://github.com/twotnguyen/nexgraph/releases)**.

### Option 2 — Run from Source

**Prerequisites:**
- **Git**
- **Node.js** `>= 22.19.0` (Node.js 24 recommended)
- **pnpm** `11.24.0`
- **uv** (manages Python `3.12` and engine dependencies automatically)

```bash
git clone https://github.com/twotnguyen/nexgraph.git
cd nexgraph
pnpm run setup:dev
pnpm dev
```

Once the status bar shows **Engine: ready**, click **Open folder…** (or drag and drop a repository) to index and explore. All graph, architecture, database, and IDE tools work immediately with no AI setup required.

> **Troubleshooting & Packaging:** See [docs/install-notes.md](docs/install-notes.md) for Windows Application Control notes, PyInstaller + Whisper offline model packaging, and LGPL PyAV builds.

---

## MCP Integration

NexGraph ships an MCP server (**47 tools** per project, **48** with `--global`, **1** mega-tool with `--compact-tools`, and **6** `nexgraph://` resources) that lets external AI coding assistants query your SQLite knowledge graph instead of scanning raw files.

Inside the app, open **Project Overview → AI Assistant Integrations** to auto-detect and configure **Claude Code, Cursor, VS Code, Codex CLI, Gemini CLI, OpenCode**, and 15+ other agents in one click — or configure stdio manually:

```json
{
  "mcpServers": {
    "nexgraph": {
      "command": "nexgraph-engine",
      "args": [
        "mcp",
        "--project", "/path/to/your-repo",
        "--data-dir", "/path/to/nexgraph-data"
      ]
    }
  }
}
```

Use `--global --data-dir /path/to/nexgraph-data` to expose cross-repository queries, or enable **MCP over HTTP (`127.0.0.1` + `X-API-Key`)** directly from the Project Overview screen. See [docs/install-notes.md](docs/install-notes.md) and [docs/ai-workbench.md](docs/ai-workbench.md).

---

## Development & Testing

```bash
# Fast diff-aware test lane during active development
pnpm test:quick

# Full local verification suite (Engine pytest + SQLite constraints + Desktop Vitest + typecheck + lint + rules + licenses)
pnpm test:full

# Individual quality gates
pnpm typecheck                       # TypeScript strict check (node, web, test)
pnpm lint                            # Ruff + Mypy (Python) & Biome --error-on-warnings (TS)
pnpm rules:strict                    # import-linter (6 Engine layers) + dependency-cruiser (3 Desktop layers)
node tools/ci/check-licenses.mjs     # License compliance check (0 AGPL/GPL/SSPL/PolyForm)

# Engine tests & SQLite schema constraint suite directly
uv run --project engine --locked pytest engine/tests -q -n auto
uv run --project engine --locked python -X utf8 design/database/kiem_thu.py

# Playwright Electron E2E tests
pnpm --dir apps/desktop e2e --grep @critical
```

> On Windows PowerShell 5.1, unset `PYTHONPATH` / `PYTHONHOME` (`$env:PYTHONPATH = $null; $env:PYTHONHOME = $null`) if multiple Python installations exist. See [docs/testing.md](docs/testing.md).

---

## Repository Structure

| Path | Description |
|---|---|
| [`engine/`](engine/) | Python 3.12 · FastAPI · SQLite **Graph v14** (27 tables/FTS), **App v9** (12 tables), **Global v2** (2 tables), **Semantic v2** · Hybrid Tree-sitter/SCIP/M5 pipeline · 11-mode Database analyzer · FastMCP server (47 tools · 48 `--global` · 6 resources) |
| [`apps/desktop/`](apps/desktop/) | Electron 44 · React 19 · Vite · Monaco 0.57 · 16 `ViewShell` views · LSP/DAP/Git/Terminal/LAN Collab/Extensions · Offline `nxpage://` viewer · Nex sidecar (OpenCode 2.6.7) |
| [`packages/contracts/`](packages/contracts/) | Shared TypeScript IPC & domain contracts across Main, Preload, and Renderer |
| [`design/`](design/) | SQLite schema specifications, constraint test suite (`kiem_thu.py`), ERD/UML diagrams, and vector logos |
| [`tools/`](tools/) | Module boundary rules, license auditor, LGPL PyAV builder, diff-aware test runner, eval datasets, and CI action |
| [`examples/`](examples/) | Sample declarative JSON extension ([`examples/extension-sample/`](examples/extension-sample/)) |
| [`docs/`](docs/) | Core technical architecture, data model, AI security, testing, installation, and release documentation |

---

## Documentation

| Document | Scope |
|---|---|
| [Architecture & Data Flow](docs/architecture.md) | 3-tier Electron + 6-layer Python Engine, `ViewShell`, F16 dev tools, and Nex sidecar isolation |
| [SQLite Data Model](docs/data-model.md) | Graph v14, App v9, Global v2, Semantic v2 schemas, atomic publication, and DB security |
| [Module Boundaries](docs/module-boundaries.md) | Automated `import-linter` and `dependency-cruiser` layering contracts |
| [AI Workbench (Nex)](docs/ai-workbench.md) | Providers, consent model, read-only guards, `ApprovalGate`, per-hunk rollback, and shell env scrubbing |
| [Install, MCP & Git Hooks](docs/install-notes.md) | Dev setup, PyInstaller/Whisper/LGPL-PyAV packaging, external MCP agent setup, and Git hooks |
| [Testing & CI](docs/testing.md) | Fast/full lanes, Playwright `@critical` E2E tiers, and GitHub Actions workflow behavior |
| [Release Runbook](docs/release/runbook.md) | Version tagging, cross-OS signing/packaging, and release verification |

---

## Contributing & Acknowledgments

Contributions, bug reports, and feature discussions are welcome via [GitHub Issues](https://github.com/twotnguyen/nexgraph/issues) and Pull Requests. Before opening a PR, please run `pnpm test:full` to ensure all tests, typechecks, linters, module-boundary rules, and license checks pass.

NexGraph builds on and acknowledges the open-source community — including [Graphify](engine/third_party/graphify/UPSTREAM.md), [Monaco Editor](https://github.com/microsoft/monaco-editor), [OpenCode](https://github.com/anomalyco/opencode), [Tree-sitter](https://tree-sitter.github.io/), [ELK (`elkjs`)](https://github.com/kieler/elkjs), [Sigma.js](https://www.sigmajs.org/), [React Flow](https://reactflow.dev/), and other projects credited in [NOTICE](NOTICE) and [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

---

## License

Licensed under the **Apache License, Version 2.0**.

See [LICENSE](LICENSE), [NOTICE](NOTICE), [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md), [LICENSES/EPL-2.0.txt](LICENSES/EPL-2.0.txt), and [LICENSES/MPL-2.0.txt](LICENSES/MPL-2.0.txt).
