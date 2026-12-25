"""Bộ đo hồi quy truy hồi mã nguồn cho NexGraph (W1.1 + G040 — clean-room 100% Apache-2.0).

Chạy từ gốc kho `nexgraph/`:
    env -u PYTHONPATH uv run --project engine --locked python tools/eval/eval_retrieval.py --compare baseline explore --json

Tính các chỉ số IR kinh điển ở hai mức (file-level và symbol-level):
- Recall@k
- Precision@k
- MRR (Mean Reciprocal Rank)
- NDCG@k (binary relevance)
và kiểm định ý nghĩa thống kê Paired Bootstrap hai phía (p-value + khoảng tin cậy 95%)
khi so sánh hai chiến lược (`baseline` vs `explore` / `explore_tuned` / `hybrid` / `hybrid_tuned`).

Quy ước "chưa đo" & "không bỏ lỗi im lặng" (G040):
- Câu không có nhãn cho một mức (`expected_files` / `expected_symbols` rỗng) -> metric mức đó là `None` (JSON `null`).
- Câu gặp `timeout` hoặc `error` -> lưu hàng báo lỗi riêng, metric là `None`, loại khỏi `paired_queries`,
  công bố rõ trong `denominators.summary` (`total_queries`, `labeled_queries`, `paired_queries`,
  `excluded_missing_label`, `error_queries`, `timeout_queries`).
- Tuning mới (`explore_tuned`, `hybrid_tuned`, `rwr_tuned`) chỉ được `tuning_approved=True` khi không tụt
  MRR/Recall@k trên `holdout` và thắng có ý nghĩa thống kê trên `holdout`; ngược lại gắn
  `tuning_approved=False` với `deferral_reason` bắt đầu bằng `Hoãn có điều kiện`.
"""
from __future__ import annotations

import argparse
from contextlib import closing
import json
import math
import os
from pathlib import Path
import shutil
import tempfile
import threading
import time
from typing import Any

from nexgraph_engine.analysis.query.context import build_context
from nexgraph_engine.analysis.query.contracts import search_json
from nexgraph_engine.analysis.query.eval_summary import (
    EVAL_SUMMARY_VERSION,
    METRIC_KEYS,
    build_eval_summary_payload,
    compute_denominator_summary,
    paired_bootstrap_ci,
    validate_source_split,
)
from nexgraph_engine.analysis.query.explore import clear_session, explore
from nexgraph_engine.analysis.query.rwr import rank_with_rwr, use_rwr_tuning
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL, model_dir_for, model_status, models_root
from nexgraph_engine.analysis.semantic_search.encoder import get_encoder
from nexgraph_engine.analysis.semantic_search.index import (
    embed_project,
    open_vectors_db,
    set_config,
    vectors_db_path,
)
from nexgraph_engine.analysis.semantic_search.search import use_search_tuning
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DATASET = Path(__file__).resolve().parent / "datasets" / "retrieval_eval_v1.json"
M5_DATASET = Path(__file__).resolve().parent / "datasets" / "retrieval_eval_m5_v1.json"

FIXTURE_STRATEGIES = ("baseline", "explore", "explore_tuned", "rwr_baseline", "rwr_tuned")
PROJECT_STRATEGIES = ("keyword", "semantic", "hybrid", "hybrid_tuned", "baseline", "explore", "explore_tuned", "rwr_baseline", "rwr_tuned")


# ── Chỉ số IR chuẩn (clean-room, toán học kinh điển) ─────────────────────────


def recall_at_k(retrieved: list[str], relevant: set[str], k: int = 5) -> float | None:
    if not relevant:
        return None  # chưa đo: câu không có nhãn
    top = set(retrieved[: max(1, k)])
    return len(top & relevant) / len(relevant)


def precision_at_k(retrieved: list[str], relevant: set[str], k: int = 5) -> float | None:
    if not relevant:
        return None  # chưa đo: câu không có nhãn
    cutoff = max(1, k)
    top = retrieved[:cutoff]
    if not top:
        return 0.0
    hits = sum(1 for item in top if item in relevant)
    return hits / cutoff


def reciprocal_rank(retrieved: list[str], relevant: set[str]) -> float | None:
    if not relevant:
        return None  # chưa đo: câu không có nhãn
    for rank, item in enumerate(retrieved, start=1):
        if item in relevant:
            return 1.0 / rank
    return 0.0


def first_hit_rank(retrieved: list[str], relevant: set[str]) -> int | None:
    if not relevant:
        return None
    for rank, item in enumerate(retrieved, start=1):
        if item in relevant:
            return rank
    return None


def ndcg_at_k(retrieved: list[str], relevant: set[str], k: int = 5) -> float | None:
    if not relevant:
        return None  # chưa đo: câu không có nhãn
    cutoff = max(1, k)
    dcg = 0.0
    seen: set[str] = set()
    for idx, item in enumerate(retrieved[:cutoff], start=1):
        if item in relevant and item not in seen:
            dcg += 1.0 / math.log2(idx + 1)
            seen.add(item)
    ideal_hits = min(len(relevant), cutoff)
    idcg = sum(1.0 / math.log2(idx + 1) for idx in range(1, ideal_hits + 1))
    return (dcg / idcg) if idcg > 0 else 0.0


def paired_bootstrap_pvalue(
    baseline_scores: list[float],
    candidate_scores: list[float],
    *,
    n_resamples: int = 2000,
    seed: int = 42,
) -> dict[str, Any]:
    """Kiểm định Paired Bootstrap hai phía trên hiệu từng cặp d_i = candidate_i - baseline_i."""
    res = paired_bootstrap_ci(
        baseline_scores,
        candidate_scores,
        n_resamples=n_resamples,
        seed=seed,
    )
    return {
        "n": res["n"],
        "mean_delta": res["mean_delta"],
        "ci_low": res["ci_low"],
        "ci_high": res["ci_high"],
        "p_value": res["p_value"],
    }


# ── Chạy truy hồi trên fixture & dự án ────────────────────────────────────────


def _dedup_preserve(items: list[str]) -> list[str]:
    return list(dict.fromkeys(x for x in items if x))


def _extract_rankings(result: dict[str, Any]) -> tuple[list[str], list[str]]:
    """Rút danh sách tệp và tên ký hiệu theo thứ tự xếp hạng từ kết quả `build_context` / `explore`."""
    files: list[str] = []
    symbols: list[str] = []
    for entry in (*(result.get("items") or []), *(result.get("pointers") or [])):
        node = entry.get("node") or {}
        if node.get("file"):
            files.append(str(node["file"]).replace("\\", "/"))
        label = str(node.get("label") or "").strip()
        if label:
            symbols.append(label)
            if label.endswith("()"):
                symbols.append(label[:-2])
        qname = str(node.get("qualified_name") or "").strip()
        if "::" in qname:
            tail = qname.split("::", 1)[1]
            symbols.append(tail)
            if "." in tail:
                symbols.append(tail.rsplit(".", 1)[-1])
    return _dedup_preserve(files), _dedup_preserve(symbols)


def _extract_top_hit_ids(result: dict[str, Any], limit: int = 5) -> list[str]:
    ids: list[str] = []
    for entry in (*(result.get("items") or []), *(result.get("pointers") or [])):
        node = entry.get("node") or {}
        nid = node.get("id")
        if isinstance(nid, str) and nid and nid not in ids:
            ids.append(nid)
            if len(ids) >= limit:
                break
    return ids


def _index_fixture(src_dir: Path, work_dir: Path) -> tuple[Path, Path]:
    project_dir = work_dir / src_dir.name
    shutil.copytree(src_dir, project_dir, ignore=shutil.ignore_patterns("__pycache__", ".nexgraph", "*.pyc"))
    db_path = project_dir / ".nexgraph" / "graph.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with closing(open_graph_db(db_path)) as conn:
        store = GraphStore(conn)
        store.init_project(project_dir.name, False)
        res = Indexer(
            store,
            project_dir,
            on_progress=lambda _ev: None,
            cancel=threading.Event(),
            include_docs=True,
            workers=1,
        ).run()
        if res.state != "hoan_tat":
            raise RuntimeError(f"Không lập chỉ mục được fixture {src_dir}: {res.state}")
    return project_dir, db_path


def _run_rwr_strategy(store: GraphStore, query: str, *, tuning: str) -> dict[str, Any]:
    seeds = search_json(store, query, None, 10, mode="keyword", any_terms=True)
    seed_ids = [str(item["node"]["id"]) for item in seeds if (item.get("node") or {}).get("id")]
    if not seed_ids:
        return {"items": []}
    ranked = rank_with_rwr(store, seed_ids, tuning=tuning)
    items: list[dict[str, Any]] = []
    for nid, score in ranked[:15]:
        node = store.get_node(nid)
        if node is None:
            continue
        items.append({
            "node": {
                "id": node.id,
                "file": node.file,
                "label": node.label,
                "qualified_name": node.qualified_name,
            },
            "score": score,
        })
    return {"items": items}


def _run_strategy(
    strategy: str,
    store: GraphStore,
    root: Path,
    query: str,
    *,
    k: int = 5,
    data_dir: Path | None = None,
    project_id: str | None = None,
) -> dict[str, Any]:
    if strategy == "baseline":
        return build_context(store, root, query, budget=4000, redact_documents=True)
    if strategy == "explore":
        clear_session()
        with use_rwr_tuning("baseline"), use_search_tuning("baseline"):
            return explore(store, root, query, budget=6000, use_rwr=True, redact_documents=True)
    if strategy == "explore_tuned":
        clear_session()
        with use_rwr_tuning("m5_tuned"), use_search_tuning("m5_tuned"):
            return explore(store, root, query, budget=6000, use_rwr=True, redact_documents=True)
    if strategy == "rwr_baseline":
        return _run_rwr_strategy(store, query, tuning="baseline")
    if strategy == "rwr_tuned":
        return _run_rwr_strategy(store, query, tuning="m5_tuned")
    if strategy in ("keyword", "semantic", "hybrid"):
        if strategy != "keyword" and data_dir is None:
            raise ValueError(f"Chiến lược {strategy} cần thư mục vector data_dir")
        hits = search_json(
            store,
            query,
            None,
            k,
            mode=strategy,
            data_dir=data_dir,
            project_id=project_id,
            any_terms=(strategy == "keyword"),
        )
        return {"items": hits}
    if strategy == "hybrid_tuned":
        if data_dir is None:
            raise ValueError("Chiến lược hybrid_tuned cần thư mục vector data_dir")
        with use_search_tuning("m5_tuned"):
            hits = search_json(
                store,
                query,
                None,
                k,
                mode="hybrid",
                data_dir=data_dir,
                project_id=project_id,
                any_terms=False,
            )
        return {"items": hits}
    raise ValueError(f"Chiến lược không hỗ trợ: {strategy}")


def _run_strategy_timed(
    strategy: str,
    store: GraphStore,
    root: Path,
    query: str,
    *,
    k: int = 5,
    data_dir: Path | None = None,
    project_id: str | None = None,
) -> dict[str, Any]:
    if strategy not in PROJECT_STRATEGIES:
        raise ValueError(f"Chiến lược không hỗ trợ: {strategy}")
    started = time.perf_counter()
    try:
        result = _run_strategy(
            strategy,
            store,
            root,
            query,
            k=k,
            data_dir=data_dir,
            project_id=project_id,
        )
        latency_ms = round((time.perf_counter() - started) * 1000.0, 3)
        raw_tokens = result.get("tokens")
        tokens = int(raw_tokens) if isinstance(raw_tokens, int) and not isinstance(raw_tokens, bool) else None
        ret_files, ret_syms = _extract_rankings(result)
        return {
            "status": "ok",
            "error_detail": None,
            "latency_ms": latency_ms,
            "tokens": tokens,
            "retrieved_files": ret_files,
            "retrieved_symbols": ret_syms,
            "top_hit_ids": _extract_top_hit_ids(result),
        }
    except TimeoutError as exc:
        return {
            "status": "timeout",
            "error_detail": str(exc) or "Timeout khi truy hồi",
            "latency_ms": round((time.perf_counter() - started) * 1000.0, 3),
            "tokens": 0,
            "retrieved_files": [],
            "retrieved_symbols": [],
            "top_hit_ids": [],
        }
    except Exception as exc:
        return {
            "status": "error",
            "error_detail": f"{type(exc).__name__}: {exc}",
            "latency_ms": round((time.perf_counter() - started) * 1000.0, 3),
            "tokens": 0,
            "retrieved_files": [],
            "retrieved_symbols": [],
            "top_hit_ids": [],
        }


def _agg(rows: list[dict[str, Any]]) -> dict[str, float | None]:
    """Trung bình từng metric trên các câu đo được; metric không có câu nào đo được -> None (chưa đo)."""
    out: dict[str, float | None] = {}
    for key in METRIC_KEYS:
        values = [row[key] for row in rows if row[key] is not None]
        out[key] = round(sum(values) / len(values), 4) if values else None
    return out


def _denominators(rows: list[dict[str, Any]]) -> dict[str, int]:
    """Mẫu số từng metric = số câu đo được (có nhãn và không lỗi/timeout)."""
    return {key: sum(1 for row in rows if row[key] is not None) for key in METRIC_KEYS}


def _score_query_row(q: dict[str, Any], outcome: dict[str, Any], *, k: int) -> dict[str, Any]:
    exp_files = set(q.get("expected_files") or [])
    exp_syms = set(q.get("expected_symbols") or [])
    raw_status = str(outcome.get("status") or "ok")
    if raw_status in ("timeout", "error"):
        row_status = raw_status
        ret_files: list[str] = []
        ret_syms: list[str] = []
        metrics = dict.fromkeys(METRIC_KEYS, None)
        first_rank = None
    else:
        ret_files = list(outcome.get("retrieved_files") or [])
        ret_syms = list(outcome.get("retrieved_symbols") or [])
        row_status = "missing_label" if (not exp_files and not exp_syms) else "ok"
        metrics = {
            "file_recall": recall_at_k(ret_files, exp_files, k),
            "file_precision": precision_at_k(ret_files, exp_files, k),
            "file_mrr": reciprocal_rank(ret_files, exp_files),
            "file_ndcg": ndcg_at_k(ret_files, exp_files, k),
            "symbol_recall": recall_at_k(ret_syms, exp_syms, k),
            "symbol_precision": precision_at_k(ret_syms, exp_syms, k),
            "symbol_mrr": reciprocal_rank(ret_syms, exp_syms),
            "symbol_ndcg": ndcg_at_k(ret_syms, exp_syms, k),
        }
        first_rank = first_hit_rank(ret_files, exp_files)

    row: dict[str, Any] = {
        "id": q["id"],
        "split": q.get("split", "dev"),
        "query_type": q.get("query_type", "symbol_bearing"),
        "query": q.get("query", ""),
        "status": row_status,
        "error_detail": outcome.get("error_detail"),
        "latency_ms": outcome.get("latency_ms"),
        "tokens": outcome.get("tokens"),
        "first_file_rank": first_rank,
        "top_hit_ids": list(outcome.get("top_hit_ids") or [])[:5],
        **metrics,
    }
    if q.get("project"):
        row["project"] = q["project"]
    if q.get("source"):
        row["source"] = q["source"]
    return row


def _build_strategy_summary(
    per_strategy: dict[str, list[dict[str, Any]]],
    *,
    strategies: tuple[str, ...],
    project_ids: list[str] | None = None,
) -> dict[str, Any]:
    base_rows = per_strategy[strategies[0]] if len(strategies) >= 2 else None
    cand_rows = per_strategy[strategies[1]] if len(strategies) >= 2 else None

    def _paired_flags_for(subset_indices: list[int]) -> list[bool] | None:
        if base_rows is None or cand_rows is None:
            return None
        return [
            base_rows[idx].get("file_recall") is not None
            and cand_rows[idx].get("file_recall") is not None
            and base_rows[idx].get("status") == "ok"
            and cand_rows[idx].get("status") == "ok"
            for idx in subset_indices
        ]

    summary: dict[str, Any] = {}
    for strat, rows in per_strategy.items():
        all_idx = list(range(len(rows)))
        by_split_agg = {
            sp: _agg([r for r in rows if r["split"] == sp])
            for sp in ("dev", "holdout")
            if any(r["split"] == sp for r in rows)
        }
        by_split_den = {
            sp: _denominators([r for r in rows if r["split"] == sp])
            for sp in ("dev", "holdout")
            if any(r["split"] == sp for r in rows)
        }
        by_qt_agg = {
            qt: _agg([r for r in rows if r["query_type"] == qt])
            for qt in ("symbol_bearing", "symbol_free", "semantic")
            if any(r["query_type"] == qt for r in rows)
        }
        by_qt_den = {
            qt: _denominators([r for r in rows if r["query_type"] == qt])
            for qt in ("symbol_bearing", "symbol_free", "semantic")
            if any(r["query_type"] == qt for r in rows)
        }
        den_block: dict[str, Any] = {
            "overall": _denominators(rows),
            "by_split": by_split_den,
            "by_query_type": by_qt_den,
            "summary": {
                "overall": compute_denominator_summary(rows, paired_flags=_paired_flags_for(all_idx)),
                "by_split": {
                    sp: compute_denominator_summary(
                        [rows[idx] for idx in all_idx if rows[idx]["split"] == sp],
                        paired_flags=_paired_flags_for([idx for idx in all_idx if rows[idx]["split"] == sp]),
                    )
                    for sp in by_split_den
                },
            },
        }
        entry: dict[str, Any] = {
            "overall": _agg(rows),
            "by_split": by_split_agg,
            "by_query_type": by_qt_agg,
            "denominators": den_block,
        }
        if project_ids:
            entry["by_project"] = {
                pid: _agg([r for r in rows if r.get("project") == pid])
                for pid in project_ids
                if any(r.get("project") == pid for r in rows)
            }
            den_block["by_project"] = {
                pid: _denominators([r for r in rows if r.get("project") == pid])
                for pid in project_ids
                if any(r.get("project") == pid for r in rows)
            }
        summary[strat] = entry
    return summary


def score_paired_results(
    queries: list[dict[str, Any]],
    per_strategy_outcomes: dict[str, list[dict[str, Any]]],
    *,
    strategies: tuple[str, ...],
    dataset_name: str = "synthetic",
    split: str = "all",
    k: int = 5,
    seed: int = 42,
    n_resamples: int = 2000,
    revision: str | None = None,
    model_version: str | None = None,
    created_at: int | None = None,
    project_ids: list[str] | None = None,
    source_split_check: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Chấm điểm tổng hợp từ kết quả từng câu hỏi đã chạy (dùng chung cho fixture, project & test tổng hợp)."""
    per_strategy: dict[str, list[dict[str, Any]]] = {strat: [] for strat in strategies}
    for strat in strategies:
        outcomes = per_strategy_outcomes[strat]
        if len(outcomes) != len(queries):
            raise ValueError(f"Số kết quả cho {strat} ({len(outcomes)}) khác số câu hỏi ({len(queries)})")
        for q, outcome in zip(queries, outcomes, strict=True):
            per_strategy[strat].append(_score_query_row(q, outcome, k=k))

    summary = _build_strategy_summary(per_strategy, strategies=strategies, project_ids=project_ids)
    comparison: dict[str, Any] = {}
    if len(strategies) >= 2:
        base_rows, cand_rows = per_strategy[strategies[0]], per_strategy[strategies[1]]
        for metric in METRIC_KEYS:
            pairs = [
                (base_row[metric], cand_row[metric])
                for base_row, cand_row in zip(base_rows, cand_rows, strict=True)
                if base_row[metric] is not None and cand_row[metric] is not None
            ]
            comparison[metric] = paired_bootstrap_pvalue(
                [base for base, _ in pairs],
                [cand for _, cand in pairs],
                n_resamples=n_resamples,
                seed=seed,
            )

    eval_summary = build_eval_summary_payload(
        per_strategy,
        strategies=strategies,
        k=k,
        revision=revision,
        model_version=model_version,
        created_at=created_at,
        seed=seed,
        n_resamples=n_resamples,
    )
    report: dict[str, Any] = {
        "version": EVAL_SUMMARY_VERSION,
        "dataset": dataset_name,
        "k": k,
        "split": split,
        "seed": seed,
        "query_count": len(queries),
        "strategies": summary,
        "comparison": comparison,
        "per_query": per_strategy,
        "eval_summary": eval_summary,
        "tuning_approved": eval_summary["tuning_approved"],
        "deferral_reason": eval_summary["deferral_reason"],
    }
    if source_split_check is not None:
        report["source_split_check"] = source_split_check
    return report


def evaluate_dataset(
    dataset_path: Path = DEFAULT_DATASET,
    *,
    strategies: tuple[str, ...] = ("baseline", "explore"),
    split: str = "all",
    k: int = 5,
    seed: int = 42,
    n_resamples: int = 2000,
    repo_root: Path = REPO_ROOT,
    enforce_source_split: bool = False,
    min_per_split: int = 20,
) -> dict[str, Any]:
    raw = json.loads(dataset_path.read_text(encoding="utf-8"))
    all_queries = list(raw["queries"])
    split_check: dict[str, Any] | None = None
    if enforce_source_split or raw.get("split_policy") == "source_disjoint":
        split_check = validate_source_split(all_queries, min_per_split=min_per_split)

    queries = [q for q in all_queries if split == "all" or q["split"] == split]
    if not queries:
        raise ValueError(f"Không có câu hỏi nào cho split={split!r}")

    fixture_names = sorted({q["fixture"] for q in queries})
    per_outcomes: dict[str, list[dict[str, Any]]] = {s: [] for s in strategies}

    with tempfile.TemporaryDirectory(prefix="nexgraph-eval-") as tmp:
        tmp_path = Path(tmp)
        indexed: dict[str, tuple[Path, Path]] = {}
        for idx, fname in enumerate(fixture_names):
            src = repo_root / raw.get("fixtures_root", "engine/tests/fixtures") / fname
            indexed[fname] = _index_fixture(src, tmp_path / f"fx_{idx}")

        for strat in strategies:
            for q in queries:
                root, db_path = indexed[q["fixture"]]
                with closing(open_graph_db(db_path, read_only=True)) as conn:
                    store = GraphStore(conn)
                    per_outcomes[strat].append(
                        _run_strategy_timed(strat, store, root, q["query"], k=k)
                    )

    return score_paired_results(
        queries,
        per_outcomes,
        strategies=strategies,
        dataset_name=str(dataset_path.name),
        split=split,
        k=k,
        seed=seed,
        n_resamples=n_resamples,
        source_split_check=split_check,
    )


def _resolve_project_source(
    project: dict[str, Any],
    *,
    repo_root: Path,
    projects_root: Path | None,
) -> Path:
    if project.get("fixture"):
        source = (repo_root / "engine/tests/fixtures" / str(project["fixture"])).resolve()
        if not source.is_dir():
            raise ValueError(f"Không thấy fixture {project['fixture']}: {source}")
        return source
    if projects_root is not None:
        candidate = (projects_root / str(project["id"])).resolve()
        if candidate.is_dir():
            return candidate
    env_name = project.get("root_env")
    raw_root = os.environ.get(env_name, "") if env_name else str(project.get("root", ""))
    if not raw_root:
        hint = f"biến môi trường {env_name} hoặc --projects-root" if env_name else "đường dẫn root"
        raise ValueError(f"Thiếu {hint} cho dự án {project['id']}")
    source = Path(raw_root).expanduser().resolve()
    if not source.is_dir():
        raise ValueError(f"Không thấy thư mục dự án {project['id']}: {source}")
    return source


def evaluate_semantic_dataset(
    dataset_path: Path = DEFAULT_DATASET,
    *,
    strategies: tuple[str, ...] = ("keyword", "hybrid"),
    split: str = "all",
    k: int = 10,
    seed: int = 42,
    n_resamples: int = 2000,
    models_dir: Path | None = None,
    projects_root: Path | None = None,
    repo_root: Path = REPO_ROOT,
    enforce_source_split: bool = False,
    min_per_split: int = 20,
) -> dict[str, Any]:
    """Đánh giá keyword/semantic/hybrid/baseline/explore trên các dự án/fixture khai báo trong dataset."""
    if not strategies or any(strategy not in PROJECT_STRATEGIES for strategy in strategies):
        raise ValueError(f"Chiến lược tìm kiếm không hợp lệ: {strategies}")
    raw = json.loads(dataset_path.read_text(encoding="utf-8"))
    all_queries = list(raw["queries"])
    split_check: dict[str, Any] | None = None
    if enforce_source_split or raw.get("split_policy") == "source_disjoint":
        split_check = validate_source_split(all_queries, min_per_split=min_per_split)

    queries = [q for q in all_queries if split == "all" or q.get("split", "all") == split]
    if not queries:
        raise ValueError(f"Không có câu hỏi nào cho split={split!r}")

    projects = raw["projects"]
    saved_env = os.environ.get("NEXGRAPH_EMBEDDING_MODELS_DIR")
    if models_dir is not None:
        os.environ["NEXGRAPH_EMBEDDING_MODELS_DIR"] = str(models_dir)
    need_model = any(strategy in ("semantic", "hybrid", "hybrid_tuned") for strategy in strategies)
    try:
        if need_model and not model_status(DEFAULT_MODEL, models_root())["installed"]:
            raise ValueError(
                f"Chưa tải model {DEFAULT_MODEL.id} tại {models_root()}; hãy tải model hoặc truyền --models-dir"
            )
        used = {query["project"] for query in queries}
        with tempfile.TemporaryDirectory(prefix="nexgraph-semantic-eval-") as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "data"
            prepared: dict[str, dict[str, Any]] = {}
            for project in projects:
                if project["id"] not in used:
                    continue
                source = _resolve_project_source(project, repo_root=repo_root, projects_root=projects_root)
                dest = tmp_path / "projects" / project["id"]
                shutil.copytree(source, dest, ignore=shutil.ignore_patterns(
                    ".git", ".nexgraph", "node_modules", ".venv", "__pycache__", ".dart_tool", "build", "dist"))
                graph_db = dest / ".nexgraph" / "graph.db"
                graph_db.parent.mkdir(parents=True, exist_ok=True)
                with closing(open_graph_db(graph_db)) as conn:
                    store = GraphStore(conn)
                    store.init_project(dest.name, has_git=False)
                    result = Indexer(store, dest, on_progress=lambda _ev: None, cancel=threading.Event(), workers=1).run()
                    if result.state != "hoan_tat":
                        raise RuntimeError(f"Không lập chỉ mục được dự án {project['id']}: {result.state}")
                    pid = store.project_id() or ""
                vectors = vectors_db_path(data_dir, pid)
                embed_seconds = 0.0
                if need_model:
                    with closing(open_vectors_db(vectors, create=True)) as vconn:
                        set_config(vconn, "bat", "1")
                        set_config(vconn, "mo_hinh", DEFAULT_MODEL.id)
                        vconn.commit()
                    encoder = get_encoder(DEFAULT_MODEL, model_dir_for(DEFAULT_MODEL, models_root()))
                    started = time.perf_counter()
                    embedded = embed_project(graph_db, dest, vectors, encoder, DEFAULT_MODEL)
                    embed_seconds = round(time.perf_counter() - started, 3)
                else:
                    embedded = {"total": 0, "embedded": 0}
                prepared[project["id"]] = {
                    "root": dest, "graph_db": graph_db, "project_id": pid, "vectors": vectors,
                    "embed_seconds": embed_seconds, "indexed_nodes": embedded["total"],
                    "embedded": embedded["embedded"],
                }

            per_outcomes: dict[str, list[dict[str, Any]]] = {strategy: [] for strategy in strategies}
            for strategy in strategies:
                for query in queries:
                    project = prepared[query["project"]]
                    with closing(open_graph_db(project["graph_db"], read_only=True)) as conn:
                        store = GraphStore(conn)
                        per_outcomes[strategy].append(
                            _run_strategy_timed(
                                strategy,
                                store,
                                project["root"],
                                query["query"],
                                k=k,
                                data_dir=data_dir,
                                project_id=project["project_id"],
                            )
                        )

        report = score_paired_results(
            queries,
            per_outcomes,
            strategies=strategies,
            dataset_name=dataset_path.name,
            split=split,
            k=k,
            seed=seed,
            n_resamples=n_resamples,
            model_version=(DEFAULT_MODEL.id if need_model else None),
            project_ids=list(prepared),
            source_split_check=split_check,
        )
        report["projects"] = {
            pid: {
                key: (str(value) if isinstance(value, Path) else value)
                for key, value in info.items()
                if key != "vectors"
            }
            for pid, info in prepared.items()
        }
        return report
    finally:
        if models_dir is not None:
            if saved_env is None:
                os.environ.pop("NEXGRAPH_EMBEDDING_MODELS_DIR", None)
            else:
                os.environ["NEXGRAPH_EMBEDDING_MODELS_DIR"] = saved_env


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Đánh giá hồi quy truy hồi NexGraph (W1.1 + G040)")
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET)
    parser.add_argument("--strategy", default=None)
    parser.add_argument("--compare", nargs=2, metavar=("BASE", "CAND"), default=None)
    parser.add_argument("--split", choices=("all", "dev", "holdout"), default="all")
    parser.add_argument("--k", type=int, default=5)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--resamples", type=int, default=2000)
    parser.add_argument("--enforce-source-split", action="store_true")
    parser.add_argument("--min-per-split", type=int, default=20)
    parser.add_argument("--projects-root", type=Path, default=None,
                        help="Thư mục gốc chứa các dự án eval bên ngoài (không lưu vào repo)")
    parser.add_argument("--json", dest="as_json", action="store_true")
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--models-dir", type=Path, default=None,
                        help="Thư mục chứa model embedding (mặc định NEXGRAPH_EMBEDDING_MODELS_DIR)")
    args = parser.parse_args(argv)

    raw = json.loads(args.dataset.read_text(encoding="utf-8"))
    strategies: tuple[str, ...]
    if "projects" in raw:
        if args.compare:
            strategies = (args.compare[0], args.compare[1])
        elif args.strategy:
            strategies = (args.strategy,)
        else:
            strategies = ("keyword", "hybrid")
        report = evaluate_semantic_dataset(
            args.dataset,
            strategies=strategies,
            split=args.split,
            k=args.k,
            seed=args.seed,
            n_resamples=args.resamples,
            models_dir=args.models_dir,
            projects_root=args.projects_root,
            enforce_source_split=args.enforce_source_split,
            min_per_split=args.min_per_split,
        )
    else:
        if args.compare:
            strategies = (args.compare[0], args.compare[1])
        elif args.strategy:
            strategies = (args.strategy,)
        else:
            strategies = ("baseline", "explore")
        report = evaluate_dataset(
            args.dataset,
            strategies=strategies,
            split=args.split,
            k=args.k,
            seed=args.seed,
            n_resamples=args.resamples,
            enforce_source_split=args.enforce_source_split,
            min_per_split=args.min_per_split,
        )
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if args.as_json:
        print(json.dumps({k: v for k, v in report.items() if k != "per_query"}, ensure_ascii=False, indent=2))
    else:
        def _fmt(value: float | None) -> str:
            return "chưa đo" if value is None else f"{value:.3f}"

        print(f"Dataset: {report['dataset']} (queries={report['query_count']}, split={report.get('split', 'all')}, k={report['k']})")
        for pid, info in report.get("projects", {}).items():
            print(f"  [project {pid}] nodes={info['indexed_nodes']} embedded={info['embedded']} embed_seconds={info['embed_seconds']}")
        for name, data in report["strategies"].items():
            ov = data["overall"]
            den = data["denominators"]["overall"]
            print(
                f"  [{name}] file R@{report['k']}={_fmt(ov['file_recall'])} P@{report['k']}={_fmt(ov['file_precision'])} "
                f"MRR={_fmt(ov['file_mrr'])} NDCG@{report['k']}={_fmt(ov['file_ndcg'])} | "
                f"sym R@{report['k']}={_fmt(ov['symbol_recall'])} NDCG@{report['k']}={_fmt(ov['symbol_ndcg'])} "
                f"(mẫu số: file {den['file_recall']}/{report['query_count']}, symbol {den['symbol_recall']}/{report['query_count']})"
            )
        if report["comparison"]:
            print("Paired bootstrap (cand - base):")
            for metric, stats in report["comparison"].items():
                if stats["n"] == 0:
                    print(f"  {metric}: chưa đo (n=0, không đủ cặp đo được để kiểm định)")
                    continue
                print(
                    f"  {metric}: delta={stats['mean_delta']:+.4f} "
                    f"95%CI=[{stats['ci_low']:+.4f}, {stats['ci_high']:+.4f}] p={stats['p_value']:.4f} (n={stats['n']})"
                )
        if report.get("deferral_reason"):
            print(f"Tuning gate: {report['deferral_reason']}")
        elif report.get("tuning_approved"):
            print("Tuning gate: Đạt ngưỡng holdout (tuning_approved=True)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
