"""Kiểm thử bộ thu thập tín hiệu, Health Score 4 trục và Baseline Suggestions 3 cấp (`analysis/advisor/`)."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from nexgraph_engine.analysis.advisor import (
    InvalidScopeError,
    UnknownScopeError,
    collect_advisor_signals,
)
from nexgraph_engine.analysis.query.source_policy import SourcePolicy


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _build_rich_project_with_issues(root: Path) -> None:
    """Dự án thật có đủ tín hiệu cho cả 3 cấp: DB issues, cycles, god node, layer violation, hotspot, deep flow, isolated, test gap."""
    # Clean Architecture nhưng có vi phạm domain -> infrastructure + vòng import giữa services.
    _write(
        root,
        "src/domain/order.py",
        "from src.infrastructure.pg_repo import PgRepo\n"
        "class OrderEntity:\n"
        "    def persist_badly(self):\n"
        "        return PgRepo().save(self)\n",
    )
    _write(
        root,
        "src/domain/ports.py",
        "class OrderPort:\n"
        "    def save(self, order):\n"
        "        pass\n",
    )
    _write(
        root,
        "src/infrastructure/pg_repo.py",
        "from src.domain.ports import OrderPort\n"
        "class PgRepo(OrderPort):\n"
        "    def save(self, order):\n"
        "        return order\n",
    )

    # Import cycle giữa 2 tệp application.
    _write(
        root,
        "src/application/cycle_a.py",
        "from src.application.cycle_b import helper_b\n"
        "def helper_a(x):\n"
        "    return helper_b(x)\n",
    )
    _write(
        root,
        "src/application/cycle_b.py",
        "from src.application.cycle_a import helper_a\n"
        "def helper_b(x):\n"
        "    return helper_a(x)\n",
    )

    # God node có >= 8 caller/callee + hàm quá dài (>= 80 dòng) + ký hiệu cô lập.
    callees = "\n".join(f"def sub_step_{i}(v):\n    return v + {i}\n" for i in range(10))
    call_body = "\n".join(f"    total += sub_step_{i}(total)" for i in range(10))
    filler = "\n".join(f"    total += {i % 3}" for i in range(85))
    _write(
        root,
        "src/application/hub_service.py",
        f"{callees}\n"
        f"def mega_orchestrator(seed):\n"
        f"    total = seed\n"
        f"{call_body}\n"
        f"{filler}\n"
        f"    return total\n\n"
        f"def completely_unused_helper():\n"
        f"    return 42\n",
    )

    # Luồng gọi sâu >= 5 bậc từ main entrypoint.
    _write(
        root,
        "src/presentation/app_main.py",
        "from src.application.hub_service import mega_orchestrator\n"
        "def step_5(v): return mega_orchestrator(v)\n"
        "def step_4(v): return step_5(v)\n"
        "def step_3(v): return step_4(v)\n"
        "def step_2(v): return step_3(v)\n"
        "def step_1(v): return step_2(v)\n"
        "def main():\n"
        "    return step_1(1)\n",
    )

    # Database schema với: missing_fk_index, missing_primary_key, deep_cascade_chain (2 bậc), unused_table, fk_cycle.
    _write(
        root,
        "db/schema.sql",
        """
        CREATE TABLE public.accounts (
            id uuid PRIMARY KEY,
            email text NOT NULL
        );
        CREATE TABLE public.orders (
            id uuid PRIMARY KEY,
            account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE
        );
        CREATE TABLE public.order_items (
            id uuid PRIMARY KEY,
            order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE
        );
        CREATE TABLE public.audit_logs (
            message text NOT NULL
        );
        CREATE TABLE public.node_a (
            id int PRIMARY KEY,
            b_id int REFERENCES public.node_b(id)
        );
        CREATE TABLE public.node_b (
            id int PRIMARY KEY,
            a_id int REFERENCES public.node_a(id)
        );
        """,
    )


def test_health_score_and_all_three_tiers_with_db_vi_and_en(
    tmp_path: Path, index_project, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Đảm bảo tuyệt đối không gọi `report_json()` hay `_benchmark()`.
    import nexgraph_engine.analysis.report.build as report_build

    def _boom(*_args, **_kwargs):
        raise AssertionError("Advisor không được gọi report_json() hoặc _benchmark()")

    monkeypatch.setattr(report_build, "report_json", _boom)
    monkeypatch.setattr(report_build, "_benchmark", _boom)

    root = tmp_path / "rich_db_app"
    _build_rich_project_with_issues(root)
    store, _, _ = index_project(root)
    # Ghi nhận thêm 1 lỗi parse để kiểm quy tắc Tier 1 `parse_errors` và commit SHA.
    store.add_file_error("src/domain/order.py", "parse_partial", "simulated syntax warning")
    sha = "a" * 40
    store.set_last_run_commit(sha)
    store.commit()

    vi = collect_advisor_signals(store, root, project_id="proj-1", scope="all", lang="vi")
    en = collect_advisor_signals(store, root, project_id="proj-1", scope="all", lang="en")

    assert vi["project_id"] == "proj-1"
    assert vi["scope"] == "all"
    assert vi["lang"] == "vi"
    assert en["lang"] == "en"
    assert vi["index_commit"] == sha
    assert vi["indexed_at"] is not None

    # Điểm số và chỉ số nhất quán giữa `vi` và `en`, có điểm database != None.
    assert vi["health"] == en["health"]
    health = vi["health"]
    assert 0 <= health["overall_score"] <= 100
    for axis in ("architecture", "modularity", "database", "testing"):
        val = health["axes"][axis]
        assert isinstance(val, int) and 0 <= val <= 100, f"Axis {axis} invalid: {val}"

    metrics = health["metrics"]
    assert metrics["cycles"] >= 1
    assert metrics["god_nodes"] >= 1
    assert metrics["isolated_nodes"] >= 1
    assert metrics["layer_violations"] >= 1
    assert metrics["test_gaps"] >= 1
    assert metrics["db_issues"] >= 4

    # Đủ gợi ý nền ở cả 3 cấp độ.
    vi_sugs = vi["baseline_suggestions"]
    en_sugs = en["baseline_suggestions"]
    assert [s["id"] for s in vi_sugs] == [s["id"] for s in en_sugs]
    tiers = {s["tier"] for s in vi_sugs}
    assert tiers == {1, 2, 3}

    ids = {s["id"] for s in vi_sugs}
    assert "rule:t1:parse_errors" in ids
    assert "rule:t1:test_gaps" in ids
    assert "rule:t1:isolated_nodes" in ids
    assert "rule:t1:db_missing_fk_index" in ids
    assert "rule:t1:db_missing_pk" in ids
    assert "rule:t2:import_cycles" in ids
    assert "rule:t2:god_nodes" in ids
    assert "rule:t2:layer_violations" in ids
    assert "rule:t2:db_deep_cascade" in ids
    assert "rule:t2:db_fk_cycles" in ids
    assert "rule:t2:oversized_hotspots" in ids
    assert "rule:t3:arch_boundaries" in ids
    assert "rule:t3:decouple_flows" in ids
    assert "rule:t3:schema_evolution" in ids

    for s_vi, s_en in zip(vi_sugs, en_sugs, strict=True):
        assert s_vi["source"] == "graph_rule"
        assert s_vi["status"] == "open"
        assert s_vi["steps"] and s_en["steps"]
        assert s_vi["title"] != s_en["title"]
        assert s_vi["problem"] != s_en["problem"]
        assert all(ev["verified"] is True for ev in s_vi["evidence"])

    # Context summary gọn và chứa db_summary.
    ctx = vi["context_summary"]
    assert ctx["db_summary"] is not None
    assert ctx["stats"]["db_tables"] >= 6
    assert len(json.dumps(ctx, ensure_ascii=False)) < 30_000


def test_project_without_db_sets_database_axis_none_and_scores_higher_when_clean(
    tmp_path: Path, index_project
) -> None:
    root = tmp_path / "clean_no_db"
    _write(
        root,
        "src/math_ops.py",
        "def add(a: int, b: int) -> int:\n    return a + b\n\n"
        "def multiply(a: int, b: int) -> int:\n    return add(a, 0) * b\n",
    )
    _write(
        root,
        "tests/test_math_ops.py",
        "from src.math_ops import add, multiply\n"
        "def test_add():\n    assert add(1, 2) == 3\n\n"
        "def test_multiply():\n    assert multiply(2, 3) == 6\n",
    )

    store, _, _ = index_project(root)
    res = collect_advisor_signals(store, root, scope="all", lang="en")

    assert res["health"]["axes"]["database"] is None
    assert res["health"]["metrics"]["db_issues"] == 0
    assert res["health"]["metrics"]["cycles"] == 0
    assert res["health"]["axes"]["testing"] >= 80
    assert res["health"]["overall_score"] >= 80
    assert res["context_summary"]["db_summary"] is None
    assert res["signals"]["db_status"] == "empty"


def test_scope_filtering_dir_and_community_and_validation(tmp_path: Path, index_project) -> None:
    root = tmp_path / "scoped_app"
    _write(
        root,
        "src/clean/calc.py",
        "def inc(x):\n    return x + 1\n\n"
        "def main():\n    return inc(1)\n",
    )
    _write(
        root,
        "src/clean/test_calc.py",
        "from src.clean.calc import inc, main\n"
        "def test_inc():\n    assert inc(1) == 2 and main() == 2\n",
    )
    _write(
        root,
        "src/messy/a.py",
        "from src.messy.b import fb\ndef fa(): return fb()\ndef orphan_messy(): return 0\n",
    )
    _write(
        root,
        "src/messy/b.py",
        "from src.messy.a import fa\ndef fb(): return fa()\n",
    )
    _write(
        root,
        "db/messy.sql",
        "CREATE TABLE public.messy_tbl (title text);\n",
    )

    store, _, _ = index_project(root)

    clean_res = collect_advisor_signals(store, root, scope="dir:src/clean", lang="en")
    assert clean_res["scope"] == "dir:src/clean"
    assert clean_res["health"]["axes"]["database"] is None
    assert clean_res["health"]["metrics"]["cycles"] == 0
    clean_dump = json.dumps(clean_res, ensure_ascii=False)
    assert "src/messy" not in clean_dump
    assert "orphan_messy" not in clean_dump
    assert "messy_tbl" not in clean_dump

    messy_res = collect_advisor_signals(store, root, scope="dir:src/messy", lang="en")
    assert messy_res["health"]["metrics"]["cycles"] >= 1
    assert messy_res["health"]["metrics"]["isolated_nodes"] >= 1
    assert "src/clean" not in json.dumps(messy_res, ensure_ascii=False)

    # Kiểm phạm vi `com:<id>` nếu đồ thị có cộng đồng.
    comm_row = store.conn.execute("SELECT ma_khoi FROM khoi_kien_truc ORDER BY ma_khoi LIMIT 1").fetchone()
    assert comm_row is not None
    cid = int(comm_row[0])
    com_res = collect_advisor_signals(store, root, scope=f"com:{cid}", lang="vi")
    assert com_res["scope"] == f"com:{cid}"
    assert 0 <= com_res["health"]["overall_score"] <= 100

    # Lỗi tham số scope.
    with pytest.raises(InvalidScopeError):
        collect_advisor_signals(store, root, scope="dir:../outside")
    with pytest.raises(InvalidScopeError):
        collect_advisor_signals(store, root, scope="invalid:123")
    with pytest.raises(InvalidScopeError):
        collect_advisor_signals(store, root, scope="com:not_a_number")
    with pytest.raises(UnknownScopeError):
        collect_advisor_signals(store, root, scope="com:999999")


def test_keep_file_strictly_excludes_protected_files_nodes_cycles_and_tables(
    tmp_path: Path, index_project
) -> None:
    root = tmp_path / "policy_advisor"
    _write(
        root,
        "src/public_app.py",
        "from secrets.vault import secret_cycle\n"
        "def public_entry():\n"
        "    return secret_cycle()\n",
    )
    filler = "\n".join(f"    v += {i}" for i in range(90))
    _write(
        root,
        "secrets/vault.py",
        "from src.public_app import public_entry\n"
        "def secret_cycle():\n"
        "    v = 0\n"
        f"{filler}\n"
        "    return public_entry() + v\n\n"
        "def secret_orphan():\n"
        "    return 'top-secret'\n",
    )
    _write(
        root,
        "db/public.sql",
        "CREATE TABLE public.products (id uuid PRIMARY KEY);\n",
    )
    _write(
        root,
        "db/private_billing.sql",
        "CREATE TABLE billing.secret_cards (pan text, product_id uuid REFERENCES public.products(id));\n",
    )

    store, _, _ = index_project(root)
    store.add_file_error("secrets/vault.py", "parse_partial", "secret parse err")
    store.commit()

    # Thêm .gitignore sau khi index để kiểm SourcePolicy lọc động.
    _write(root, ".gitignore", "secrets/\ndb/private_billing.sql\n")
    policy = SourcePolicy(root, store.last_exclude())

    # Không có keep_file: thấy đầy đủ vấn đề.
    full = collect_advisor_signals(store, root, lang="en")
    assert full["health"]["metrics"]["cycles"] >= 1
    assert "secret_cards" in json.dumps(full, ensure_ascii=False)

    # Có keep_file: tuyệt đối không lọt bất kỳ tệp/ký hiệu/bảng/chu trình nào của vùng chặn!
    safe = collect_advisor_signals(store, root, lang="en", keep_file=policy.allows)
    safe_text = json.dumps(safe, ensure_ascii=False)
    for forbidden in ("secrets/vault.py", "secret_cycle", "secret_orphan", "private_billing", "secret_cards", "billing.secret_cards"):
        assert forbidden not in safe_text
    assert safe["health"]["metrics"]["cycles"] == 0
    assert safe["signals"]["parse_errors"]["total"] == 0
    assert safe["signals"]["db_stats"]["tables"] == 1
