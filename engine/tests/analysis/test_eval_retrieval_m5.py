"""Kiểm thử M5 cho Goal G040 (D08): tách nguồn dev/holdout, bootstrap 95% CI, từ chối tuning tụt holdout, ranh giới eval_summary."""
from __future__ import annotations

import ast
import importlib.util
import json
import math
from pathlib import Path

import pytest

from nexgraph_engine.analysis.query import eval_summary, rwr
from nexgraph_engine.analysis.query.source_policy import SourcePolicy
from nexgraph_engine.analysis.semantic_search import search as semantic_search
from nexgraph_engine.core.schema.enums import NodeKind
from nexgraph_engine.storage.store.models import Node

REPO_ROOT = Path(__file__).resolve().parents[3]
EVAL_SCRIPT = REPO_ROOT / "tools" / "eval" / "eval_retrieval.py"
M5_DATASET = REPO_ROOT / "tools" / "eval" / "datasets" / "retrieval_eval_m5_v1.json"
EVAL_SUMMARY_PATH = (
    REPO_ROOT / "engine" / "src" / "nexgraph_engine" / "analysis" / "query" / "eval_summary.py"
)


def _load_eval_module():
    spec = importlib.util.spec_from_file_location("eval_retrieval_m5", EVAL_SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_eval_summary_does_not_import_tools_eval():
    tree = ast.parse(EVAL_SUMMARY_PATH.read_text(encoding="utf-8"))
    imported: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.append(node.module)
    for mod in imported:
        assert not mod.startswith("tools"), f"eval_summary.py không được import {mod}"


def test_m5_dataset_source_disjoint_and_min_split_size():
    raw_bytes = M5_DATASET.read_bytes()
    assert b"\r\n" not in raw_bytes, "Dataset JSON phải giữ LF"
    raw_text = raw_bytes.decode("utf-8")
    assert "/Users/" not in raw_text and "C:\\Users\\" not in raw_text

    data = json.loads(raw_text)
    queries = data["queries"]
    dev = [q for q in queries if q["split"] == "dev"]
    holdout = [q for q in queries if q["split"] == "holdout"]
    assert len(dev) >= 20
    assert len(holdout) >= 20

    check = eval_summary.validate_source_split(
        queries,
        min_per_split=20,
        required_sources=("flow_app", "markitdown", "online_courses-backend-nestjs"),
    )
    assert check["valid"] is True
    assert check["leaked_files"] == []
    assert check["leaked_units"] == []
    assert check["leaked_queries"] == []

    # Rò chéo tệp giữa dev và holdout phải bị chặn.
    leaked = [dict(q) for q in queries]
    leaked[-1] = {**leaked[-1], "source": dev[0]["source"], "expected_files": list(dev[0]["expected_files"])}
    with pytest.raises(ValueError, match="Rò chéo"):
        eval_summary.validate_source_split(leaked, min_per_split=20)

    # Thiếu số lượng tối thiểu >= 20 câu/split phải bị từ chối.
    with pytest.raises(ValueError, match="tối thiểu 20"):
        eval_summary.validate_source_split(queries[:10], min_per_split=20)


def test_paired_retrieval_excludes_missing_and_reports_timeout_deterministically():
    mod = _load_eval_module()
    # Dữ liệu mẫu G040 Bước 02: Q1 ([A,B] vs [B,A]), Q2 thiếu nhãn, Q3 timeout một phía.
    queries = [
        {
            "id": "Q1",
            "split": "holdout",
            "query_type": "symbol_bearing",
            "query": "alpha beta",
            "expected_files": ["A"],
            "expected_symbols": ["symA"],
        },
        {
            "id": "Q2",
            "split": "holdout",
            "query_type": "symbol_free",
            "query": "missing labels query",
            "expected_files": [],
            "expected_symbols": [],
        },
        {
            "id": "Q3",
            "split": "holdout",
            "query_type": "symbol_bearing",
            "query": "timeout query",
            "expected_files": ["C"],
            "expected_symbols": ["symC"],
        },
    ]
    outcomes = {
        "baseline": [
            {"status": "ok", "latency_ms": 10.0, "tokens": 100, "retrieved_files": ["A", "B"], "retrieved_symbols": ["symA"], "top_hit_ids": ["A#file"]},
            {"status": "ok", "latency_ms": 8.0, "tokens": 50, "retrieved_files": ["X"], "retrieved_symbols": [], "top_hit_ids": ["X#file"]},
            {"status": "ok", "latency_ms": 12.0, "tokens": 80, "retrieved_files": ["C"], "retrieved_symbols": ["symC"], "top_hit_ids": ["C#file"]},
        ],
        "candidate": [
            {"status": "ok", "latency_ms": 11.0, "tokens": 100, "retrieved_files": ["B", "A"], "retrieved_symbols": ["symA"], "top_hit_ids": ["B#file"]},
            {"status": "ok", "latency_ms": 9.0, "tokens": 50, "retrieved_files": ["X"], "retrieved_symbols": [], "top_hit_ids": ["X#file"]},
            {"status": "timeout", "error_detail": "Timeout sau 2000ms", "latency_ms": 2000.0, "tokens": 0, "retrieved_files": [], "retrieved_symbols": [], "top_hit_ids": []},
        ],
    }

    # Đối chiếu phép tính tay Q1 ở k=1 và k=2.
    assert mod.recall_at_k(["A", "B"], {"A"}, k=1) == 1.0
    assert mod.recall_at_k(["B", "A"], {"A"}, k=1) == 0.0
    assert mod.ndcg_at_k(["A", "B"], {"A"}, k=2) == 1.0
    assert mod.ndcg_at_k(["B", "A"], {"A"}, k=2) == pytest.approx(1.0 / math.log2(3), abs=1e-6)

    rep1 = mod.score_paired_results(queries, outcomes, strategies=("baseline", "candidate"), k=2, seed=42, n_resamples=300, created_at=1000)
    rep2 = mod.score_paired_results(queries, outcomes, strategies=("baseline", "candidate"), k=2, seed=42, n_resamples=300, created_at=1000)
    assert rep1["comparison"] == rep2["comparison"]
    assert rep1["eval_summary"] == rep2["eval_summary"]

    cand_den = rep1["strategies"]["candidate"]["denominators"]["summary"]["overall"]
    assert cand_den["total_queries"] == 3
    assert cand_den["paired_queries"] == 1
    assert cand_den["excluded_missing_label"] == 1
    assert cand_den["timeout_queries"] == 1
    assert cand_den["error_queries"] == 0

    # Q2 & Q3 không kéo tụt trung bình Q1 của candidate: NDCG@2 giữ ~0.6309.
    assert rep1["strategies"]["baseline"]["overall"]["file_ndcg"] == 1.0
    assert rep1["strategies"]["candidate"]["overall"]["file_ndcg"] == pytest.approx(1.0 / math.log2(3), abs=1e-3)
    assert rep1["comparison"]["file_ndcg"]["n"] == 1

    # Q3 timeout vẫn có dòng báo trạng thái trong eval_summary.comparisons.
    ho_regs = {r["query_id"]: r for r in rep1["eval_summary"]["comparisons"][0]["regressed_queries"]}
    assert ho_regs["Q1"]["status"] == "regressed"
    assert ho_regs["Q2"]["status"] == "missing_label"
    assert ho_regs["Q3"]["status"] == "timeout"
    assert "Timeout" in (ho_regs["Q3"]["error_detail"] or "")

    # Tuned candidate làm tụt MRR/NDCG trên holdout -> bị từ chối rõ ràng.
    assert rep1["tuning_approved"] is False
    assert (rep1["deferral_reason"] or "").startswith("Hoãn có điều kiện")


def test_tuning_gate_rejects_holdout_regression_and_non_significant_gain():
    # 1. Tụt MRR trên holdout -> Hoãn có điều kiện.
    ok, reason = eval_summary.evaluate_tuning_gate(
        {"file_mrr": 0.80, "file_recall": 0.85, "file_ndcg": 0.82},
        {"file_mrr": 0.75, "file_recall": 0.90, "file_ndcg": 0.84},
        {"file_mrr": {"n": 20, "mean_delta": -0.05, "ci_low": -0.09, "p_value": 0.01}},
        baseline_name="baseline",
        candidate_name="explore_tuned",
    )
    assert ok is False and reason is not None and "Hoãn có điều kiện" in reason and "MRR" in reason

    # 2. Tụt Recall@k trên holdout -> Hoãn có điều kiện.
    ok_rec, reason_rec = eval_summary.evaluate_tuning_gate(
        {"file_mrr": 0.80, "file_recall": 0.85, "file_ndcg": 0.82},
        {"file_mrr": 0.82, "file_recall": 0.80, "file_ndcg": 0.83},
        {"file_mrr": {"n": 20, "mean_delta": 0.02, "ci_low": 0.005, "p_value": 0.02}},
        baseline_name="baseline",
        candidate_name="explore_tuned",
    )
    assert ok_rec is False and reason_rec is not None and "Hoãn có điều kiện" in reason_rec and "Recall" in reason_rec

    # 3. Không tụt nhưng chưa thắng thống kê (p >= 0.05 hoặc CI cắt 0) -> Hoãn có điều kiện.
    ok_ns, reason_ns = eval_summary.evaluate_tuning_gate(
        {"file_mrr": 0.80, "file_recall": 0.85, "file_ndcg": 0.82},
        {"file_mrr": 0.81, "file_recall": 0.86, "file_ndcg": 0.83},
        {"file_mrr": {"n": 20, "mean_delta": 0.01, "ci_low": -0.01, "p_value": 0.25}},
        baseline_name="baseline",
        candidate_name="hybrid_tuned",
    )
    assert ok_ns is False and reason_ns is not None and "Hoãn có điều kiện" in reason_ns

    # 4. Không tụt MRR/Recall@5 và thắng thống kê rõ ràng trên holdout -> duyệt.
    ok_win, reason_win = eval_summary.evaluate_tuning_gate(
        {"file_mrr": 0.70, "file_recall": 0.75, "file_ndcg": 0.72},
        {"file_mrr": 0.88, "file_recall": 0.90, "file_ndcg": 0.89},
        {"file_mrr": {"n": 24, "mean_delta": 0.18, "ci_low": 0.08, "p_value": 0.001}},
        baseline_name="baseline",
        candidate_name="explore_tuned",
    )
    assert ok_win is True and reason_win is None

    # Mặc định semantic search giữ baseline; RWR/explore đã vượt cổng kiểm chứng mù G040 (holdout p < 0.05).
    assert semantic_search.DEFAULT_SEARCH_TUNING == "baseline"
    assert semantic_search.TUNING_APPROVED is False
    assert rwr.DEFAULT_RWR_TUNING == "m5_tuned"
    assert rwr.TUNING_APPROVED is True


def test_rwr_and_search_tuning_profiles_preserve_defaults(index_project, fixtures_dir):
    store, _, _ = index_project(fixtures_dir / "flow_app")
    base_rank = rwr.rank_with_rwr(store, ["service.py::login_user#function"])
    assert base_rank

    # Cutoff cao lọc bớt đuôi điểm thấp khi bật tường minh; ngoài context mặc định trở lại m5_tuned đã duyệt.
    cut_rank = rwr.rank_with_rwr(store, ["service.py::login_user#function"], min_score_cutoff=0.2)
    assert len(cut_rank) <= len(base_rank)
    with rwr.use_rwr_tuning("baseline"):
        assert rwr.get_rwr_tuning_profile()["profile"] == "baseline"
    assert rwr.get_rwr_tuning_profile()["profile"] == "m5_tuned"
    assert rwr.rank_with_rwr(store, ["service.py::login_user#function"]) == base_rank

    # search.py: baseline vs m5_tuned / score_cutoff.
    na = Node(id="a", kind=NodeKind.FUNCTION, label="auth_login", qualified_name="auth_login", file="a.py", line_start=1, line_end=2)
    nb = Node(id="b", kind=NodeKind.FUNCTION, label="helper", qualified_name="helper", file="b.py", line_start=1, line_end=2)
    base_hyb = semantic_search.merge_hybrid([(na, 1.0), (nb, 0.2)], [(nb, 0.3)], 1.0, 5, query="auth login")
    assert len(base_hyb) == 2
    cut_hyb = semantic_search.merge_hybrid([(na, 1.0), (nb, 0.2)], [(nb, 0.3)], 1.0, 5, query="auth login", score_cutoff=0.04)
    assert len(cut_hyb) <= len(base_hyb)
    with semantic_search.use_search_tuning("m5_tuned"):
        assert semantic_search.get_search_tuning_profile()["profile"] == "m5_tuned"
    assert semantic_search.get_search_tuning_profile()["profile"] == "baseline"


def test_offline_cli_compare_with_20_plus_per_split_and_timeout_handling(tmp_path, capsys):
    mod = _load_eval_module()
    # Dựng dataset 100% offline từ fixture nội bộ với 20 dev + 20 holdout, không trùng tệp giữa dev và holdout.
    dev_specs = [
        ("bookstore_app", "lib/services/auth_service.dart", ["AuthService", "login"]),
        ("bookstore_app", "lib/screens/login_screen.dart", ["LoginScreen", "build"]),
        ("bookstore_app", "lib/services/api_client.dart", ["ApiClient", "post"]),
        ("bookstore_app", "lib/widgets/primary_button.dart", ["PrimaryButton", "build"]),
        ("bookstore_app", "lib/router.dart", ["initialLocation"]),
        ("flow_app", "app.py", ["books", "main"]),
        ("flow_app", "repo.py", ["all_books", "save_session"]),
        ("graphify_import_app", "app.py", ["Greeter", "hello"]),
        ("py_mini", "util.py", ["helper"]),
        ("mixed_corpus/raw", "build.py", ["build_from_json", "build"]),
    ]
    ho_specs = [
        ("bookstore_app", "lib/main.dart", ["MyApp", "main"]),
        ("bookstore_app", "lib/models/user.dart", ["User"]),
        ("flow_app", "service.py", ["login_user", "check_password"]),
        ("graphify_import_app", "util.ts", ["Counter", "increment"]),
        ("graphify_import_app", "main.ts", ["run"]),
        ("py_mini", "main.py", ["local", "other"]),
        ("mixed_corpus/raw", "analyze.py", ["god_nodes", "surprising_connections"]),
        ("mixed_corpus/raw", "cluster.py", ["cluster"]),
        ("docs_app", "lib/auth.py", ["AuthService", "login"]),
        ("polyglot", "app.py", ["App"]),
    ]

    queries: list[dict[str, object]] = []
    for split_name, specs in (("dev", dev_specs), ("holdout", ho_specs)):
        for rep in range(2):
            for idx, (fx, rel_file, syms) in enumerate(specs):
                qtype = "symbol_bearing" if rep == 0 else "symbol_free"
                qtext = f"{fx} {' '.join(syms)}" if rep == 0 else f"{split_name} lookup {fx} {Path(rel_file).stem} {idx}"
                queries.append({
                    "id": f"{split_name}-{rep}-{idx}",
                    "source": fx,
                    "fixture": fx,
                    "source_unit": f"{fx}/{rel_file}",
                    "split": split_name,
                    "query_type": qtype,
                    "query": qtext,
                    "expected_files": [rel_file],
                    "expected_symbols": syms,
                })

    ds_path = tmp_path / "offline_m5_40.json"
    ds_path.write_text(json.dumps({
        "version": "m5.v1",
        "split_policy": "source_disjoint",
        "fixtures_root": "engine/tests/fixtures",
        "queries": queries,
    }, ensure_ascii=False), encoding="utf-8")

    rc = mod.main([
        "--dataset", str(ds_path),
        "--compare", "baseline", "explore",
        "--enforce-source-split",
        "--k", "5",
        "--seed", "42",
        "--resamples", "100",
        "--json",
    ])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["version"] == "m5.v1"
    assert payload["query_count"] == 40
    assert payload["source_split_check"]["dev_count"] == 20
    assert payload["source_split_check"]["holdout_count"] == 20
    summary = payload["eval_summary"]
    assert len(summary["splits"]) == 4  # (dev, holdout) x (baseline, explore)
    for sp_row in summary["splits"]:
        assert sp_row["denominators"]["total_queries"] == 20
        assert sp_row["denominators"]["error_queries"] == 0
        assert sp_row["denominators"]["timeout_queries"] == 0
    assert isinstance(payload["tuning_approved"], bool)


def test_eval_summary_load_report_validation_and_source_policy(tmp_path):
    bad_ver = tmp_path / "bad_ver.json"
    bad_ver.write_text(json.dumps({"version": "0.1", "splits": []}), encoding="utf-8")
    with pytest.raises(eval_summary.EvalReportError, match="Phiên bản"):
        eval_summary.load_eval_report(bad_ver)

    report_file = tmp_path / "report.json"
    report_file.write_text(json.dumps({
        "version": "m5.v1",
        "revision": "abc123",
        "created_at": 1700000000,
        "k_values": [5],
        "splits": [],
        "comparisons": [{
            "baseline": "baseline",
            "candidate": "explore",
            "split": "holdout",
            "regressed_queries": [{
                "query_id": "q1",
                "question": "secret query",
                "split": "holdout",
                "status": "regressed",
                "top_hit_ids": [".env::API_KEY#variable", "src/app.py::main#function"],
            }],
        }],
        "tuning_approved": False,
        "deferral_reason": "Hoãn có điều kiện: test",
    }, ensure_ascii=False), encoding="utf-8")

    policy = SourcePolicy(tmp_path, [])
    loaded = eval_summary.load_eval_report(report_file, source=policy)
    hits = loaded["comparisons"][0]["regressed_queries"][0]["top_hit_ids"]
    assert hits == ["src/app.py::main#function"]


def test_run_strategy_value_error_reports_error_not_zero_score(index_project, fixtures_dir, monkeypatch):
    mod = _load_eval_module()
    root = fixtures_dir / "flow_app"
    store, _, _ = index_project(root)

    # Truy vấn không có từ hợp lệ ("???") gây ValueError ở baseline/explore/explore_tuned:
    # Phải ghi nhận status='error' + error_detail rõ ràng, KHÔNG trả {"items": []} tính điểm 0.0.
    for strategy in ("baseline", "explore", "explore_tuned"):
        outcome = mod._run_strategy_timed(strategy, store, root, "???", k=5)
        assert outcome["status"] == "error", f"{strategy} phải trả error thay vì nuốt ValueError"
        assert outcome["error_detail"] and "ValueError" in outcome["error_detail"]

    # Với _run_rwr_strategy khi gặp ValueError (vd từ search_json/rank_with_rwr) cũng phải trả error, không nuốt.
    def _boom(*_args, **_kwargs):
        raise ValueError("lỗi tham số rwr giả lập")

    monkeypatch.setattr(mod, "search_json", _boom)
    for strategy in ("rwr_baseline", "rwr_tuned"):
        outcome = mod._run_strategy_timed(strategy, store, root, "login_user", k=5)
        assert outcome["status"] == "error", f"{strategy} phải trả error thay vì nuốt ValueError"
        assert outcome["error_detail"] and "ValueError" in outcome["error_detail"]

    report = mod.score_paired_results(
        [{
            "id": "bad-q",
            "split": "holdout",
            "query_type": "symbol_free",
            "query": "???",
            "expected_files": ["app.py"],
            "expected_symbols": ["login"],
        }],
        {
            "baseline": [mod._run_strategy_timed("baseline", store, root, "???", k=5)],
            "explore": [mod._run_strategy_timed("explore", store, root, "???", k=5)],
        },
        strategies=("baseline", "explore"),
        k=5,
        n_resamples=20,
    )
    for strat in ("baseline", "explore"):
        assert report["strategies"][strat]["overall"]["file_recall"] is None
        den = report["strategies"][strat]["denominators"]["summary"]["overall"]
        assert den["error_queries"] == 1
        assert den["paired_queries"] == 0


def test_eval_summary_rejects_missing_denominators_and_normalizes_partial(tmp_path):
    # Thiếu `denominators` trong split -> fail-closed EvalReportError (không lọt xuống UI gây crash).
    missing_den = tmp_path / "missing_den.json"
    missing_den.write_text(json.dumps({
        "version": "m5.v1",
        "k_values": [5],
        "splits": [{
            "split": "holdout",
            "method": "explore",
            "recall_at_k": {"5": 0.8},
            "ndcg_at_k": {"5": 0.7},
            "mrr": 0.75,
        }],
    }), encoding="utf-8")
    with pytest.raises(eval_summary.EvalReportError, match="denominators"):
        eval_summary.load_eval_report(missing_den)

    # `denominators` thiếu trường bắt buộc `total_queries` -> fail-closed EvalReportError.
    bad_den = tmp_path / "bad_den.json"
    bad_den.write_text(json.dumps({
        "version": "m5.v1",
        "k_values": [5],
        "splits": [{
            "split": "holdout",
            "method": "explore",
            "recall_at_k": {"5": 0.8},
            "ndcg_at_k": {"5": 0.7},
            "mrr": 0.75,
            "denominators": {"labeled_queries": 1},
        }],
    }), encoding="utf-8")
    with pytest.raises(eval_summary.EvalReportError, match="total_queries"):
        eval_summary.load_eval_report(bad_den)

    # `denominators` đủ 3 trường bắt buộc, thiếu 3 counter phụ -> chuẩn hóa về 0 an toàn cho UI.
    partial_den = tmp_path / "partial_den.json"
    partial_den.write_text(json.dumps({
        "version": "m5.v1",
        "splits": [{
            "split": "holdout",
            "method": "explore",
            "recall_at_k": {"5": 0.8},
            "ndcg_at_k": {"5": 0.7},
            "mrr": 0.75,
            "denominators": {
                "total_queries": 10,
                "labeled_queries": 8,
                "paired_queries": 8,
            },
        }],
    }), encoding="utf-8")
    loaded = eval_summary.load_eval_report(partial_den)
    assert loaded["k_values"] == [5]
    assert loaded["tuning_approved"] is False
    assert loaded["splits"][0]["denominators"] == {
        "total_queries": 10,
        "labeled_queries": 8,
        "paired_queries": 8,
        "excluded_missing_label": 0,
        "error_queries": 0,
        "timeout_queries": 0,
    }
