"""Kiểm thử trích xuất Design Tokens tĩnh cho Goal G046 (E08) — Mốc 5."""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.screens import list_screens
from nexgraph_engine.analysis.screens.design_tokens import MAX_ALIAS_DEPTH, extract_design_tokens
from nexgraph_engine.core.ids import node_id
from nexgraph_engine.core.schema.enums import NodeKind, Origin
from nexgraph_engine.storage.store.models import Node


def _write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_token_override_has_scope_and_fallback(tmp_path: Path) -> None:
    root = tmp_path / "css_scopes"
    _write(
        root,
        "src/styles/variables.css",
        (
            ":root {\n"
            "  --brand: #123456;\n"
            "  --btn-bg: var(--brand);\n"
            "  --btn-fallback: var(--missing-token, #998877);\n"
            "}\n"
            ".dark {\n"
            "  --brand: #abcdef;\n"
            "  --btn-bg: var(--brand);\n"
            "}\n"
            ".light .btn {\n"
            "  background: var(--brand);\n"
            "}\n"
            ".dark .btn {\n"
            "  background: var(--brand);\n"
            "}\n"
        ),
    )
    _write(
        root,
        "src/styles/ambiguous.css",
        (
            ".theme-a { --mode-accent: #111111; }\n"
            ".theme-b { --mode-accent: #222222; }\n"
            ".card { --card-accent: var(--mode-accent); }\n"
        ),
    )
    _write(
        root,
        "src/components/PrimaryButton.tsx",
        (
            "export function PrimaryButton() {\n"
            "  return <button style={{ color: 'var(--brand, #000000)' }}>Save</button>;\n"
            "}\n"
        ),
    )

    res = extract_design_tokens(None, root)
    assert res["cycles_stopped"] == 0
    assert res["external_imports_blocked"] == 0
    assert res["truncated"] is False

    by_name = {t["name"]: t for t in res["tokens"]}
    brand = by_name["--brand"]
    assert brand["kind"] == "color"
    assert brand["overridden_in_scopes"] == [".dark"]
    assert brand["safe_preview_value"] == "#123456"

    by_scope = {d["scope_selector"]: d for d in brand["declarations"]}
    assert by_scope[":root"]["resolved_value"] == "#123456"
    assert by_scope[".dark"]["resolved_value"] == "#abcdef"
    assert by_scope[":root"]["line"] != by_scope[".dark"]["line"]
    assert len(brand["usages"]) >= 3
    assert any(u["component"] == "PrimaryButton" and u.get("fallback") == "#000000" for u in brand["usages"])

    btn_bg = by_name["--btn-bg"]
    btn_by_scope = {d["scope_selector"]: d for d in btn_bg["declarations"]}
    assert btn_by_scope[":root"]["is_alias"] is True
    assert btn_by_scope[":root"]["resolved_value"] == "#123456"
    assert btn_by_scope[".dark"]["resolved_value"] == "#abcdef"

    btn_fb = by_name["--btn-fallback"]
    assert btn_fb["declarations"][0]["is_alias"] is True
    assert btn_fb["declarations"][0]["resolved_value"] == "#998877"
    assert btn_fb["declarations"][0]["confidence"] == "INFERRED"

    # Cascade động mơ hồ không đoán bừa
    card_accent = by_name["--card-accent"]
    assert card_accent["declarations"][0]["resolved_value"] is None
    assert card_accent["declarations"][0]["confidence"] == "AMBIGUOUS"


def test_cyclic_alias_detection_and_max_depth(tmp_path: Path) -> None:
    root = tmp_path / "cyclic_css"
    deep_chain = "\n".join(
        f"  --d{i}: var(--d{i + 1});" for i in range(MAX_ALIAS_DEPTH + 4)
    )
    _write(
        root,
        "src/cycles.css",
        (
            ":root {\n"
            "  --a: var(--b);\n"
            "  --b: var(--a);\n"
            "  --x: var(--y);\n"
            "  --y: var(--z);\n"
            "  --z: var(--x);\n"
            f"{deep_chain}\n"
            f"  --d{MAX_ALIAS_DEPTH + 4}: #101010;\n"
            "}\n"
        ),
    )

    res = extract_design_tokens(None, root)
    assert res["cycles_stopped"] >= 2

    by_name = {t["name"]: t for t in res["tokens"]}
    for tok in ("--a", "--b", "--x", "--y", "--z"):
        decl = by_name[tok]["declarations"][0]
        assert decl["cycle_detected"] is True
        assert decl["cycle_reason"] is not None
        assert "cyclic_alias" in decl["cycle_reason"]
        assert decl["resolved_value"] is None
        assert by_name[tok]["safe_preview_value"] is None

    deep_decl = by_name["--d0"]["declarations"][0]
    assert deep_decl["cycle_detected"] is True
    assert "max_depth_exceeded" in (deep_decl["cycle_reason"] or "")


def test_blocks_external_imports_css_injection_and_source_policy(tmp_path: Path) -> None:
    root = tmp_path / "security_css"
    _write(
        root,
        "src/theme.css",
        (
            '@import url("https://evil.example.com/payload.css");\n'
            '@import "http://cdn.example.com/font.css";\n'
            '@import "//protocol-relative.example.com/x.css";\n'
            '@import "../../outside-project/secret.css";\n'
            ":root {\n"
            "  --safe-accent: #224466;\n"
            "  --xss-js: url(javascript:alert(1));\n"
            "  --xss-script: <script>alert(1)</script>;\n"
            "  --xss-expr: expression(alert(document.cookie));\n"
            "  --xss-alias: var(--xss-js);\n"
            "}\n"
        ),
    )
    _write(root, ".env", "--secret-token: #deadbe;\n")
    _write(root, "src/secret.css", ":root { --hidden-secret: #cafeba; }\n")
    _write(root, ".gitignore", ".env\nsrc/secret.css\n")

    policy = SourcePolicy(root)
    res = extract_design_tokens(None, root, keep_file=policy.allows)

    assert res["external_imports_blocked"] == 4
    by_name = {t["name"]: t for t in res["tokens"]}

    assert "--hidden-secret" not in by_name
    assert "--secret-token" not in by_name
    assert by_name["--safe-accent"]["safe_preview_value"] == "#224466"

    for bad_tok in ("--xss-js", "--xss-script", "--xss-expr", "--xss-alias"):
        entry = by_name[bad_tok]
        assert entry["safe_preview_value"] is None
        decl = entry["declarations"][0]
        assert decl["resolved_value"] is None
        assert decl.get("injection_warning") is True
        assert decl["confidence"] == "AMBIGUOUS"

    warn_kinds = {w["kind"] for w in res["warnings"]}
    assert {"blocked_import", "unsafe_css_value"} <= warn_kinds


def test_tailwind_config_static_extraction_without_execution(tmp_path: Path) -> None:
    root = tmp_path / "tailwind_app"
    pwn_marker = tmp_path / "should_not_exist.txt"
    _write(
        root,
        "tailwind.config.ts",
        (
            f"// require('fs').writeFileSync('{pwn_marker.as_posix()}', 'pwned');\n"
            "const sideEffect = (() => { /* never executed */ return 'noop'; })();\n"
            "export default {\n"
            "  theme: {\n"
            "    spacing: {\n"
            "      sm: '8px',\n"
            "      md: '16px',\n"
            "    },\n"
            "    extend: {\n"
            "      colors: {\n"
            "        brand: {\n"
            "          500: '#3b82f6',\n"
            "          900: '#1e3a8a',\n"
            "        },\n"
            "      },\n"
            "      borderRadius: {\n"
            "        card: '12px',\n"
            "      },\n"
            "      fontSize: {\n"
            "        hero: ['2.5rem', { lineHeight: '3rem' }],\n"
            "      },\n"
            "    },\n"
            "  },\n"
            "};\n"
        ),
    )
    _write(
        root,
        "src/HeroCard.tsx",
        (
            "export function HeroCard() {\n"
            "  return <div className='bg-brand-500 text-hero rounded-card'>Hi</div>;\n"
            "}\n"
        ),
    )

    res = extract_design_tokens(None, root)
    assert not pwn_marker.exists()

    by_name = {t["name"]: t for t in res["tokens"]}
    assert by_name["colors.brand.500"]["kind"] == "color"
    assert by_name["colors.brand.500"]["safe_preview_value"] == "#3b82f6"
    assert by_name["colors.brand.500"]["declarations"][0]["scope_selector"] == "tailwind:theme.extend"
    assert any(u["component"] == "HeroCard" for u in by_name["colors.brand.500"]["usages"])

    assert by_name["spacing.sm"]["kind"] == "spacing"
    assert by_name["borderRadius.card"]["kind"] == "radius"
    assert by_name["fontSize.hero"]["kind"] == "font_size"
    assert by_name["fontSize.hero"]["safe_preview_value"] == "2.5rem"


def test_flutter_themedata_colorscheme_texttheme_and_aliases(tmp_path: Path) -> None:
    root = tmp_path / "flutter_theme"
    _write(
        root,
        "lib/theme/app_theme.dart",
        (
            "import 'package:flutter/material.dart';\n"
            "class AppSpacing {\n"
            "  static const double md = 16.0;\n"
            "}\n"
            "class AppTheme {\n"
            "  static const Color primaryBrand = Color(0xFF1DB954);\n"
            "  static ThemeData get darkTheme {\n"
            "    return ThemeData(\n"
            "      brightness: Brightness.dark,\n"
            "      primaryColor: primaryBrand,\n"
            "      colorScheme: const ColorScheme.dark(\n"
            "        primary: primaryBrand,\n"
            "        surface: Color(0xFF181818),\n"
            "      ),\n"
            "      textTheme: const TextTheme(\n"
            "        headlineLarge: TextStyle(fontSize: 32, color: Colors.white),\n"
            "      ),\n"
            "    );\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "lib/screens/home_screen.dart",
        (
            "class HomeScreen extends StatelessWidget {\n"
            "  Widget build(BuildContext context) {\n"
            "    final c = Theme.of(context).colorScheme.primary;\n"
            "    return Container(padding: EdgeInsets.all(AppSpacing.md), color: c);\n"
            "  }\n"
            "}\n"
        ),
    )

    res = extract_design_tokens(None, root)
    by_name = {t["name"]: t for t in res["tokens"]}

    assert by_name["AppTheme.primaryBrand"]["kind"] == "color"
    assert by_name["AppTheme.primaryBrand"]["safe_preview_value"] == "#1DB954"

    td_primary = by_name["ThemeData.primaryColor"]
    assert td_primary["declarations"][0]["is_alias"] is True
    assert td_primary["declarations"][0]["resolved_value"] == "#1DB954"
    assert td_primary["safe_preview_value"] == "#1DB954"

    cs_primary = by_name["ColorScheme.primary"]
    assert cs_primary["declarations"][0]["resolved_value"] == "#1DB954"
    assert any(u["component"] == "HomeScreen" for u in cs_primary["usages"])

    assert by_name["ColorScheme.surface"]["safe_preview_value"] == "#181818"
    assert by_name["TextTheme.headlineLarge.fontSize"]["kind"] == "font_size"
    assert by_name["TextTheme.headlineLarge.fontSize"]["safe_preview_value"] == "32"
    assert by_name["AppSpacing.md"]["kind"] == "spacing"
    assert any(u["component"] == "HomeScreen" for u in by_name["AppSpacing.md"]["usages"])


def test_list_screens_sections_design_tokens_toggle(tmp_path: Path, index_project) -> None:
    root = tmp_path / "screens_with_tokens"
    _write(root, "src/styles.css", ":root { --accent: #ff5500; }\n")
    _write(root, "src/secret.css", ":root { --secret-var: #000000; }\n")
    _write(root, ".gitignore", "src/secret.css\n")
    _write(
        root,
        "src/HomeScreen.tsx",
        "export function HomeScreen() { return <div style={{ color: 'var(--accent)' }}>Home</div>; }\n",
    )

    store, _, _ = index_project(root)
    scr_id = node_id("src/HomeScreen.tsx", "HomeScreen", NodeKind.SCREEN)
    store.add_nodes([
        Node(
            id=scr_id,
            kind=NodeKind.SCREEN,
            label="HomeScreen",
            qualified_name="HomeScreen",
            file="src/HomeScreen.tsx",
            line_start=1,
            line_end=1,
            origin=Origin.RESOLVER,
            signature="route=/",
        )
    ])
    store.commit()

    default_res = list_screens(store, root)
    assert "design_tokens" not in default_res

    policy = SourcePolicy(root)
    with_tokens = list_screens(store, root, keep_file=policy.allows, sections=["design_tokens"])
    assert "design_tokens" in with_tokens
    dt = with_tokens["design_tokens"]
    names = {t["name"] for t in dt["tokens"]}
    assert "--accent" in names
    assert "--secret-var" not in names


def test_tokens_css_stylesheet_allowed_while_secret_files_blocked(tmp_path: Path) -> None:
    root = tmp_path / "stylesheet_tokens_policy"
    _write(root, "src/tokens.css", ":root { --surface-base: #fafafa; }\n")
    _write(root, "src/design-tokens.scss", ":root { --brand-primary: #123456; }\n")
    _write(root, "secrets/tokens.css", ":root { --leaked-dir-token: #111111; }\n")
    _write(root, "src/secret_tokens.css", ":root { --leaked-secret-css: #222222; }\n")
    _write(root, "src/secret_design_tokens.css", ":root { --leaked-secret-design: #333333; }\n")
    _write(root, "src/api_token.txt", "TOKEN=should-not-leak\n")
    _write(root, "src/oauth_token.json", '{"access_token": "should-not-leak"}\n')
    _write(root, "src/tokens.json", '{"token": "should-not-leak"}\n')
    _write(root, ".env", "SECRET=should-not-leak\n")

    policy = SourcePolicy(root)
    assert policy.allows("src/tokens.css") is True
    assert policy.allows("src/design-tokens.scss") is True
    assert policy.allows("secrets/tokens.css") is False
    assert policy.allows("src/secret_tokens.css") is False
    assert policy.allows("src/secret_design_tokens.css") is False
    assert policy.allows("src/api_token.txt") is False
    assert policy.allows("src/oauth_token.json") is False
    assert policy.allows("src/tokens.json") is False
    assert policy.allows(".env") is False

    res = extract_design_tokens(None, root, keep_file=policy.allows)
    names = {t["name"] for t in res["tokens"]}
    assert "--surface-base" in names
    assert "--brand-primary" in names
    assert "--leaked-dir-token" not in names
    assert "--leaked-secret-css" not in names
    assert "--leaked-secret-design" not in names


def test_smoke_tailwind_editorial_studio_design_tokens(tmp_path: Path) -> None:
    repo = tmp_path / "studio_photobooth"
    _write(
        repo,
        "tailwind.config.js",
        (
            "module.exports = {\n"
            "  theme: {\n"
            "    extend: {\n"
            "      colors: { studio: { 950: '#070707' } },\n"
            "      fontFamily: { editorial: ['Georgia', 'serif'] },\n"
            "      letterSpacing: { widestx2: '0.25em' },\n"
            "    },\n"
            "  },\n"
            "};\n"
        ),
    )

    policy = SourcePolicy(repo)
    res = extract_design_tokens(None, repo, keep_file=policy.allows)
    assert res["external_imports_blocked"] == 0
    assert res["cycles_stopped"] == 0

    by_name = {t["name"]: t for t in res["tokens"]}
    assert "colors.studio.950" in by_name
    assert by_name["colors.studio.950"]["kind"] == "color"
    assert by_name["colors.studio.950"]["safe_preview_value"] == "#070707"
    assert "fontFamily.editorial" in by_name
    assert "letterSpacing.widestx2" in by_name


def test_smoke_flutter_music_app_design_tokens(tmp_path: Path) -> None:
    repo = tmp_path / "flutter_music_app"
    _write(
        repo,
        "lib/theme/app_theme.dart",
        (
            "import 'package:flutter/material.dart';\n"
            "class AppSpacing { static const double m = 16.0; }\n"
            "class AppRadius { static const double full = 999.0; }\n"
            "class AppTheme {\n"
            "  static const Color primary = Color(0xFF1DB954);\n"
            "  static ThemeData get darkTheme => ThemeData(\n"
            "    primaryColor: primary,\n"
            "    colorScheme: const ColorScheme.dark(surface: Color(0xFF181818)),\n"
            "    textTheme: const TextTheme(headlineLarge: TextStyle(fontSize: 32)),\n"
            "  );\n"
            "}\n"
        ),
    )

    policy = SourcePolicy(repo)
    res = extract_design_tokens(None, repo, keep_file=policy.allows)
    assert res["external_imports_blocked"] == 0
    assert res["cycles_stopped"] == 0

    by_name = {t["name"]: t for t in res["tokens"]}
    assert "AppTheme.primary" in by_name
    assert by_name["AppTheme.primary"]["safe_preview_value"] == "#1DB954"
    assert "ThemeData.primaryColor" in by_name
    assert by_name["ThemeData.primaryColor"]["declarations"][0]["resolved_value"] == "#1DB954"
    assert "ColorScheme.surface" in by_name
    assert by_name["ColorScheme.surface"]["safe_preview_value"] == "#181818"
    assert "TextTheme.headlineLarge.fontSize" in by_name
    assert by_name["TextTheme.headlineLarge.fontSize"]["safe_preview_value"] == "32"
    assert "AppSpacing.m" in by_name
    assert "AppRadius.full" in by_name
