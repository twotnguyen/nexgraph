"""Kiểm thử W1.1 Clean-room: bộ chuẩn `retrieval_eval_v1.json` và script `tools/eval/eval_retrieval.py`."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
EVAL_SCRIPT = REPO_ROOT / "tools" / "eval" / "eval_retrieval.py"
DATASET_PATH = REPO_ROOT / "tools" / "eval" / "datasets" / "retrieval_eval_v1.json"


def _load_eval_module():
    spec = importlib.util.spec_from_file_location("eval_retrieval", EVAL_SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_dataset_schema_splits_and_hygiene():
    raw_text = DATASET_PATH.read_text(encoding="utf-8")
    assert "/Users/" not in raw_text and "C:\\Users\\" not in raw_text
    data = json.loads(raw_text)
    queries = data["queries"]
    assert 40 <= len(queries) <= 60

    ids = [q["id"] for q in queries]
    assert len(ids) == len(set(ids)), "ID câu hỏi bị trùng"

    dev = [q for q in queries if q["split"] == "dev"]
    holdout = [q for q in queries if q["split"] == "holdout"]
    assert len(dev) + len(holdout) == len(queries)
    assert abs(len(dev) / len(queries) - 0.75) < 1e-6
    assert abs(len(holdout) / len(queries) - 0.25) < 1e-6

    sb = [q for q in queries if q["query_type"] == "symbol_bearing"]
    sf = [q for q in queries if q["query_type"] == "symbol_free"]
    assert len(sb) == len(sf) and len(sb) + len(sf) == len(queries)

    fixtures_root = REPO_ROOT / data["fixtures_root"]
    for q in queries:
        fx_dir = fixtures_root / q["fixture"]
        assert fx_dir.is_dir(), f"Thiếu fixture {fx_dir}"
        assert q["expected_files"] and q["expected_symbols"]
        for rel in q["expected_files"]:
            assert (fx_dir / rel).is_file(), f"Tệp đáp án không tồn tại: {fx_dir / rel}"


def test_ir_metrics_and_paired_bootstrap_math():
    mod = _load_eval_module()

    assert mod.recall_at_k(["a", "b", "c"], {"a", "c", "d"}, k=2) == 1 / 3
    assert mod.recall_at_k(["a", "b", "c"], {"a", "c"}, k=5) == 1.0
    assert mod.precision_at_k(["a", "b", "c", "d", "e"], {"a", "c"}, k=5) == 0.4
    assert mod.reciprocal_rank(["x", "y", "a"], {"a", "b"}) == 1 / 3
    assert mod.reciprocal_rank(["x", "y"], {"a"}) == 0.0
    assert mod.ndcg_at_k(["a", "b"], {"a", "b"}, k=5) == 1.0
    assert 0.0 < mod.ndcg_at_k(["x", "a"], {"a"}, k=5) < 1.0

    # Paired bootstrap tất định theo seed và phát hiện khác biệt có ý nghĩa thống kê.
    base = [0.2] * 20
    better = [0.8] * 20
    s1 = mod.paired_bootstrap_pvalue(base, better, n_resamples=500, seed=42)
    s2 = mod.paired_bootstrap_pvalue(base, better, n_resamples=500, seed=42)
    assert s1 == s2
    assert s1["mean_delta"] > 0.5 and s1["ci_low"] > 0.0 and s1["p_value"] < 0.01

    same = mod.paired_bootstrap_pvalue(base, base, n_resamples=500, seed=42)
    assert same["mean_delta"] == 0.0 and same["p_value"] == 1.0


def test_eval_retrieval_end_to_end_on_holdout():
    mod = _load_eval_module()
    report = mod.evaluate_dataset(
        DATASET_PATH,
        strategies=("baseline", "explore"),
        split="holdout",
        k=5,
        seed=42,
        n_resamples=200,
    )
    assert report["query_count"] == 12
    for strat in ("baseline", "explore"):
        ov = report["strategies"][strat]["overall"]
        assert 0.0 <= ov["file_recall"] <= 1.0
        assert 0.0 <= ov["file_ndcg"] <= 1.0
        assert 0.0 <= ov["symbol_mrr"] <= 1.0
    assert "file_ndcg" in report["comparison"]
    assert 0.0 <= report["comparison"]["file_ndcg"]["p_value"] <= 1.0


def test_semantic_project_dataset_keyword_only(tmp_path):
    """H2: dataset dạng `projects` (dự án thật/bản sao) chạy được keyword mà không cần model; metric file đúng."""
    mod = _load_eval_module()
    dataset = tmp_path / "semantic.json"
    dataset.write_text(json.dumps({
        "version": "semantic-1",
        "projects": [{"id": "bookstore", "root": str(REPO_ROOT / "engine/tests/fixtures/bookstore_app")}],
        "queries": [
            {"id": "q1", "project": "bookstore", "split": "dev", "query_type": "semantic",
             "query": "AuthService login", "expected_files": ["lib/services/auth_service.dart"], "expected_symbols": []},
            {"id": "q2", "project": "bookstore", "split": "holdout", "query_type": "semantic",
             "query": "router initialLocation", "expected_files": ["lib/router.dart"], "expected_symbols": []},
        ],
    }, ensure_ascii=False), encoding="utf-8")
    report = mod.evaluate_semantic_dataset(dataset, strategies=("keyword",), k=5, n_resamples=50)
    assert report["query_count"] == 2 and report["k"] == 5
    keyword = report["strategies"]["keyword"]
    assert keyword["overall"]["file_recall"] == 1.0
    assert keyword["by_split"]["dev"]["file_recall"] == 1.0
    assert report["comparison"] == {}
    assert report["projects"]["bookstore"]["embed_seconds"] == 0.0
