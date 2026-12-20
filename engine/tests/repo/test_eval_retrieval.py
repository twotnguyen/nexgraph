"""Kiểm thử W1.1 Clean-room: bộ chuẩn `retrieval_eval_v1.json` và script `tools/eval/eval_retrieval.py`."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
EVAL_SCRIPT = REPO_ROOT / "tools" / "eval" / "eval_retrieval.py"
DATASET_PATH = REPO_ROOT / "tools" / "eval" / "datasets" / "retrieval_eval_v1.json"
METRICS = (
    "file_recall", "file_precision", "file_mrr", "file_ndcg",
    "symbol_recall", "symbol_precision", "symbol_mrr", "symbol_ndcg",
)


def _load_eval_module():
    spec = importlib.util.spec_from_file_location("eval_retrieval", EVAL_SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _write_ir_dataset(tmp_path, name, queries):
    dataset = tmp_path / name
    dataset.write_text(json.dumps({
        "version": "eval-2q",
        "fixtures_root": "engine/tests/fixtures",
        "queries": queries,
    }, ensure_ascii=False), encoding="utf-8")
    return dataset


def _write_project_dataset(tmp_path, queries):
    dataset = tmp_path / "projects.json"
    dataset.write_text(json.dumps({
        "version": "semantic-1",
        "projects": [{"id": "bookstore", "root": str(REPO_ROOT / "engine/tests/fixtures/bookstore_app")}],
        "queries": queries,
    }, ensure_ascii=False), encoding="utf-8")
    return dataset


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


def test_ir_metrics_without_labels_are_unmeasured():
    """G001 Bước 05: câu không nhãn → `None` (chưa đo), không phải 1.0/0.0; ca có nhãn giữ nguyên điểm."""
    mod = _load_eval_module()
    assert mod.recall_at_k(["a", "b"], set(), k=5) is None
    assert mod.precision_at_k(["a", "b"], set(), k=5) is None
    assert mod.reciprocal_rank(["a", "b"], set()) is None
    assert mod.ndcg_at_k(["a", "b"], set(), k=5) is None
    # Có nhãn nhưng không trúng → 0.0 (đo được); trúng hạng đầu → 1.0.
    assert mod.recall_at_k([], {"a"}, k=5) == 0.0
    assert mod.precision_at_k([], {"a"}, k=5) == 0.0
    assert mod.reciprocal_rank([], {"a"}) == 0.0
    assert mod.ndcg_at_k([], {"a"}, k=5) == 0.0
    assert mod.recall_at_k(["a"], {"a"}, k=5) == 1.0
    assert mod.ndcg_at_k(["a"], {"a"}, k=5) == 1.0
    assert mod.precision_at_k(["a"], {"a"}, k=5) == 0.2


def test_paired_bootstrap_without_measured_pairs_is_unmeasured():
    mod = _load_eval_module()
    empty = mod.paired_bootstrap_pvalue([], [], n_resamples=50, seed=42)
    assert empty["n"] == 0
    assert empty["mean_delta"] is None and empty["ci_low"] is None
    assert empty["ci_high"] is None and empty["p_value"] is None
    one = mod.paired_bootstrap_pvalue([1.0], [1.0], n_resamples=50, seed=42)
    assert one["n"] == 1 and one["mean_delta"] == 0.0 and one["p_value"] == 1.0


def test_two_query_dataset_excludes_unlabelled_from_scores_and_denominators(tmp_path):
    """G001 Bước 05: một câu đích đúng hạng đầu + một câu không nhãn → mẫu số mỗi metric = 1, điểm ca có nhãn giữ 1.0."""
    mod = _load_eval_module()
    dataset = _write_ir_dataset(tmp_path, "two_queries.json", [
        {"id": "labelled-top1", "fixture": "py_mini", "split": "dev", "query_type": "symbol_bearing",
         "query": "local other", "expected_files": ["main.py"], "expected_symbols": ["local", "other"]},
        {"id": "unlabelled", "fixture": "py_mini", "split": "holdout", "query_type": "symbol_free",
         "query": "local other", "expected_files": [], "expected_symbols": []},
    ])
    report = mod.evaluate_dataset(dataset, strategies=("baseline", "explore"), split="all", k=5, n_resamples=50)
    assert report["query_count"] == 2

    for strat in ("baseline", "explore"):
        data = report["strategies"][strat]
        ov = data["overall"]
        # (a)+(b): bỏ câu không nhãn khỏi trung bình; câu có nhãn đạt đích hạng đầu giữ nguyên điểm.
        assert ov["file_recall"] == 1.0
        assert ov["file_precision"] == 0.2
        assert ov["file_mrr"] == 1.0
        assert ov["file_ndcg"] == 1.0
        assert ov["symbol_recall"] == 1.0
        assert ov["symbol_precision"] == 0.4
        assert ov["symbol_mrr"] == 1.0
        assert ov["symbol_ndcg"] == 1.0
        den = data["denominators"]["overall"]
        for metric in METRICS:
            assert den[metric] == 1, f"{metric} phải có mẫu số 1 (chỉ tính câu có nhãn)"
        rows = {row["id"]: row for row in report["per_query"][strat]}
        for metric in METRICS:
            assert rows["unlabelled"][metric] is None, f"câu không nhãn: {metric} phải là chưa đo"
            assert rows["labelled-top1"][metric] is not None
        # Nhóm chỉ gồm câu không nhãn → chưa đo, mẫu số 0 (không bịa 1.0/0.0).
        holdout = data["by_split"]["holdout"]
        assert data["denominators"]["by_split"]["holdout"] == {metric: 0 for metric in METRICS}
        assert data["denominators"]["by_split"]["dev"] == {metric: 1 for metric in METRICS}
        for metric in METRICS:
            assert holdout[metric] is None
            assert data["by_query_type"]["symbol_free"][metric] is None
            assert data["denominators"]["by_query_type"]["symbol_free"][metric] == 0
            assert data["denominators"]["by_query_type"]["symbol_bearing"][metric] == 1
        assert data["by_split"]["dev"]["file_precision"] == 0.2
        assert data["by_split"]["dev"]["symbol_ndcg"] == 1.0

    # Comparison chỉ ghép cặp trên câu đo được cho từng metric: n=1, không kéo câu không nhãn vào kiểm định.
    assert set(report["comparison"]) == set(METRICS)
    for metric in METRICS:
        stats = report["comparison"][metric]
        assert stats["n"] == 1
        assert stats["mean_delta"] == 0.0 and stats["p_value"] == 1.0


def test_unlabelled_query_does_not_lift_labelled_scores(tmp_path):
    """Ca có nhãn trượt hết (0.0, nhãn cố ý không khớp được) không bị câu không nhãn kéo lên 0.5 ở recall/NDCG."""
    mod = _load_eval_module()
    dataset = _write_ir_dataset(tmp_path, "miss_plus_unlabelled.json", [
        {"id": "labelled-miss", "fixture": "py_mini", "split": "dev", "query_type": "symbol_free",
         "query": "local other", "expected_files": ["__missing__.py"], "expected_symbols": ["__missing_symbol__"]},
        {"id": "unlabelled", "fixture": "py_mini", "split": "holdout", "query_type": "symbol_free",
         "query": "local other", "expected_files": [], "expected_symbols": []},
    ])
    report = mod.evaluate_dataset(dataset, strategies=("baseline",), split="all", k=5, n_resamples=20)
    data = report["strategies"]["baseline"]
    for metric in METRICS:
        assert data["overall"][metric] == 0.0, f"{metric} phải giữ 0.0 của ca có nhãn"
        assert data["denominators"]["overall"][metric] == 1
    assert report["comparison"] == {}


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
    for strat in ("baseline", "explore"):
        assert report["strategies"][strat]["denominators"]["overall"] == {metric: 12 for metric in METRICS}
    for metric in METRICS:
        assert report["comparison"][metric]["n"] == 12


def test_semantic_project_dataset_keyword_only(tmp_path):
    """H2: dataset dạng `projects` (dự án thật/bản sao) chạy được keyword mà không cần model; metric file đúng."""
    mod = _load_eval_module()
    dataset = _write_project_dataset(tmp_path, [
        {"id": "q1", "project": "bookstore", "split": "dev", "query_type": "semantic",
         "query": "AuthService login", "expected_files": ["lib/services/auth_service.dart"], "expected_symbols": []},
        {"id": "q2", "project": "bookstore", "split": "holdout", "query_type": "semantic",
         "query": "router initialLocation", "expected_files": ["lib/router.dart"], "expected_symbols": []},
    ])
    report = mod.evaluate_semantic_dataset(dataset, strategies=("keyword",), k=5, n_resamples=50)
    assert report["query_count"] == 2 and report["k"] == 5
    keyword = report["strategies"]["keyword"]
    assert keyword["overall"]["file_recall"] == 1.0
    assert keyword["by_split"]["dev"]["file_recall"] == 1.0
    # expected_symbols rỗng → symbol chưa đo (None, mẫu số 0); file vẫn đo được với mẫu số 2.
    for metric in ("symbol_recall", "symbol_precision", "symbol_mrr", "symbol_ndcg"):
        assert keyword["overall"][metric] is None
        assert keyword["denominators"]["overall"][metric] == 0
    for metric in ("file_recall", "file_precision", "file_mrr", "file_ndcg"):
        assert keyword["denominators"]["overall"][metric] == 2
    assert keyword["denominators"]["by_split"]["dev"]["file_recall"] == 1
    assert keyword["denominators"]["by_split"]["holdout"]["file_recall"] == 1
    assert keyword["denominators"]["by_project"]["bookstore"]["symbol_recall"] == 0
    assert report["comparison"] == {}
    assert report["projects"]["bookstore"]["embed_seconds"] == 0.0


def test_cli_text_and_json_report_unmeasured_and_denominators(tmp_path, capsys):
    """CLI vẫn xuất JSON hợp lệ; text ghi 'chưa đo' và mẫu số thay vì in số bịa."""
    mod = _load_eval_module()
    dataset = _write_ir_dataset(tmp_path, "cli_symbols_unlabelled.json", [
        {"id": "file-only-1", "fixture": "py_mini", "split": "dev", "query_type": "symbol_free",
         "query": "local other", "expected_files": ["main.py"], "expected_symbols": []},
        {"id": "file-only-2", "fixture": "py_mini", "split": "holdout", "query_type": "symbol_free",
         "query": "entry point launching application execution", "expected_files": ["main.py"], "expected_symbols": []},
    ])
    common = ["--dataset", str(dataset), "--compare", "baseline", "explore", "--k", "5", "--resamples", "20"]
    assert mod.main([*common, "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    baseline = payload["strategies"]["baseline"]
    assert baseline["overall"]["file_recall"] == 0.5  # trung bình ca đúng 1.0 và ca trượt 0.0
    assert baseline["overall"]["symbol_recall"] is None
    assert baseline["denominators"]["overall"]["file_recall"] == 2
    assert baseline["denominators"]["overall"]["symbol_recall"] == 0
    assert payload["comparison"]["file_recall"]["n"] == 2
    assert payload["comparison"]["symbol_recall"]["n"] == 0
    assert payload["comparison"]["symbol_recall"]["p_value"] is None

    assert mod.main(common) == 0
    text = capsys.readouterr().out
    assert "chưa đo" in text
    assert "mẫu số: file 2/2, symbol 0/2" in text
    assert "symbol_recall: chưa đo (n=0" in text
    assert "file_recall: delta=+0.0000" in text and "(n=2)" in text
