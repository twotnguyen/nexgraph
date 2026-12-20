"""Bộ đo hồi quy truy hồi mã nguồn cho NexGraph (W1.1 — clean-room 100% Apache-2.0).

Chạy từ gốc kho `nexgraph/`:
    env -u PYTHONPATH uv run --project engine --locked python tools/eval/eval_retrieval.py --compare baseline explore --json

Tính các chỉ số IR kinh điển ở hai mức (file-level và symbol-level):
- Recall@k
- Precision@k
- MRR (Mean Reciprocal Rank)
- NDCG@k (binary relevance)
và kiểm định ý nghĩa thống kê Paired Bootstrap hai phía (p-value + khoảng tin cậy 95%)
khi so sánh hai chiến lược (`baseline` = `build_context` vs `explore` = `explore()` RRF+RWR).

Quy ước "chưa đo": câu không có nhãn cho một mức (expected_files / expected_symbols rỗng) thì metric
mức đó là `None` (JSON `null`), không tính là 1.0/0.0. `_agg` chỉ lấy trung bình trên các câu đo được và
trả `None` khi mẫu số 0; báo cáo công bố mẫu số từng metric trong `strategies[*].denominators`
(`overall`, `by_split`, `by_query_type`, `by_project`) và số cặp đo được `n` trong `comparison[*]`
(`n=0` → các thống kê kiểm định là `None`, không bịa p-value).
"""
from __future__ import annotations

import argparse
from contextlib import closing
import json
import math
import os
from pathlib import Path
import random
import shutil
import tempfile
import threading
import time
from typing import Any

from nexgraph_engine.analysis.query.context import build_context
from nexgraph_engine.analysis.query.explore import clear_session, explore
from nexgraph_engine.analysis.query.contracts import search_json
from nexgraph_engine.analysis.semantic_search.catalog import DEFAULT_MODEL, model_dir_for, model_status, models_root
from nexgraph_engine.analysis.semantic_search.encoder import get_encoder
from nexgraph_engine.analysis.semantic_search.index import (
    embed_project,
    open_vectors_db,
    set_config,
    vectors_db_path,
)
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DATASET = Path(__file__).resolve().parent / "datasets" / "retrieval_eval_v1.json"


# ── Chỉ số IR chuẩn (clean-room, toán học kinh điển) ─────────────────────────


METRIC_KEYS = (
    "file_recall", "file_precision", "file_mrr", "file_ndcg",
    "symbol_recall", "symbol_precision", "symbol_mrr", "symbol_ndcg",
)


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
    """Kiểm định Paired Bootstrap hai phía trên hiệu từng cặp d_i = candidate_i - baseline_i.

    Chỉ nhận các cặp đo được; n=0 → các thống kê là `None` (chưa đo), không bịa p-value.
    """
    if len(baseline_scores) != len(candidate_scores):
        raise ValueError("Hai mảng điểm phải có cùng số phần tử")
    n = len(baseline_scores)
    if n == 0:
        return {"n": 0, "mean_delta": None, "ci_low": None, "ci_high": None, "p_value": None}

    diffs = [c - b for b, c in zip(baseline_scores, candidate_scores, strict=True)]
    obs_mean = sum(diffs) / n
    centered = [d - obs_mean for d in diffs]

    rng = random.Random(seed)
    boot_means: list[float] = []
    extreme = 0
    abs_obs = abs(obs_mean)
    for _ in range(max(1, n_resamples)):
        sample_idx = [rng.randrange(n) for _ in range(n)]
        sample_mean = sum(diffs[i] for i in sample_idx) / n
        boot_means.append(sample_mean)
        null_mean = sum(centered[i] for i in sample_idx) / n
        if abs(null_mean) >= abs_obs - 1e-12:
            extreme += 1

    boot_means.sort()
    lo_idx = max(0, int(0.025 * len(boot_means)))
    hi_idx = min(len(boot_means) - 1, int(0.975 * len(boot_means)))
    p_value = (extreme + 1) / (max(1, n_resamples) + 1)
    return {
        "n": n,
        "mean_delta": round(obs_mean, 6),
        "ci_low": round(boot_means[lo_idx], 6),
        "ci_high": round(boot_means[hi_idx], 6),
        "p_value": round(min(1.0, p_value), 6),
    }


# ── Chạy truy hồi trên fixture ───────────────────────────────────────────────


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


def _run_strategy(strategy: str, store: GraphStore, root: Path, query: str) -> dict[str, Any]:
    if strategy == "baseline":
        try:
            return build_context(store, root, query, budget=4000, redact_documents=True)
        except ValueError:
            return {"items": []}
    if strategy == "explore":
        clear_session()
        try:
            return explore(store, root, query, budget=6000, use_rwr=True, redact_documents=True)
        except ValueError:
            return {"items": [], "pointers": []}
    raise ValueError(f"Chiến lược không hỗ trợ: {strategy}")


def _agg(rows: list[dict[str, Any]]) -> dict[str, float | None]:
    """Trung bình từng metric trên các câu đo được; metric không có câu nào đo được → None (chưa đo)."""
    out: dict[str, float | None] = {}
    for key in METRIC_KEYS:
        values = [row[key] for row in rows if row[key] is not None]
        out[key] = round(sum(values) / len(values), 4) if values else None
    return out


def _denominators(rows: list[dict[str, Any]]) -> dict[str, int]:
    """Mẫu số từng metric = số câu đo được (có nhãn), có thể nhỏ hơn tổng số câu hỏi."""
    return {key: sum(1 for row in rows if row[key] is not None) for key in METRIC_KEYS}


def evaluate_dataset(
    dataset_path: Path = DEFAULT_DATASET,
    *,
    strategies: tuple[str, ...] = ("baseline", "explore"),
    split: str = "all",
    k: int = 5,
    seed: int = 42,
    n_resamples: int = 2000,
    repo_root: Path = REPO_ROOT,
) -> dict[str, Any]:
    raw = json.loads(dataset_path.read_text(encoding="utf-8"))
    fixtures_root = repo_root / raw.get("fixtures_root", "engine/tests/fixtures")
    queries = [q for q in raw["queries"] if split == "all" or q["split"] == split]
    if not queries:
        raise ValueError(f"Không có câu hỏi nào cho split={split!r}")

    fixture_names = sorted({q["fixture"] for q in queries})
    per_strategy: dict[str, list[dict[str, Any]]] = {s: [] for s in strategies}

    with tempfile.TemporaryDirectory(prefix="nexgraph-eval-") as tmp:
        tmp_path = Path(tmp)
        indexed: dict[str, tuple[Path, Path]] = {}
        for idx, fname in enumerate(fixture_names):
            src = fixtures_root / fname
            indexed[fname] = _index_fixture(src, tmp_path / f"fx_{idx}")

        for strat in strategies:
            for q in queries:
                root, db_path = indexed[q["fixture"]]
                with closing(open_graph_db(db_path, read_only=True)) as conn:
                    store = GraphStore(conn)
                    result = _run_strategy(strat, store, root, q["query"])
                ret_files, ret_syms = _extract_rankings(result)
                exp_files = set(q["expected_files"])
                exp_syms = set(q["expected_symbols"])
                per_strategy[strat].append({
                    "id": q["id"],
                    "split": q["split"],
                    "query_type": q["query_type"],
                    "file_recall": recall_at_k(ret_files, exp_files, k),
                    "file_precision": precision_at_k(ret_files, exp_files, k),
                    "file_mrr": reciprocal_rank(ret_files, exp_files),
                    "file_ndcg": ndcg_at_k(ret_files, exp_files, k),
                    "symbol_recall": recall_at_k(ret_syms, exp_syms, k),
                    "symbol_precision": precision_at_k(ret_syms, exp_syms, k),
                    "symbol_mrr": reciprocal_rank(ret_syms, exp_syms),
                    "symbol_ndcg": ndcg_at_k(ret_syms, exp_syms, k),
                })

    summary: dict[str, Any] = {}
    for strat, rows in per_strategy.items():
        summary[strat] = {
            "overall": _agg(rows),
            "by_split": {
                sp: _agg([r for r in rows if r["split"] == sp])
                for sp in ("dev", "holdout")
                if any(r["split"] == sp for r in rows)
            },
            "by_query_type": {
                qt: _agg([r for r in rows if r["query_type"] == qt])
                for qt in ("symbol_bearing", "symbol_free")
                if any(r["query_type"] == qt for r in rows)
            },
            "denominators": {
                "overall": _denominators(rows),
                "by_split": {
                    sp: _denominators([r for r in rows if r["split"] == sp])
                    for sp in ("dev", "holdout")
                    if any(r["split"] == sp for r in rows)
                },
                "by_query_type": {
                    qt: _denominators([r for r in rows if r["query_type"] == qt])
                    for qt in ("symbol_bearing", "symbol_free")
                    if any(r["query_type"] == qt for r in rows)
                },
            },
        }

    comparison: dict[str, Any] = {}
    if len(strategies) >= 2:
        base_name, cand_name = strategies[0], strategies[1]
        base_rows, cand_rows = per_strategy[base_name], per_strategy[cand_name]
        for metric in METRIC_KEYS:
            # Chỉ ghép cặp câu đo được ở cả hai chiến lược cho đúng metric đó.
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

    return {
        "dataset": str(dataset_path.name),
        "k": k,
        "split": split,
        "query_count": len(queries),
        "strategies": summary,
        "comparison": comparison,
        "per_query": per_strategy,
    }


def evaluate_semantic_dataset(
    dataset_path: Path = DEFAULT_DATASET,
    *,
    strategies: tuple[str, ...] = ("keyword", "hybrid"),
    k: int = 10,
    seed: int = 42,
    n_resamples: int = 2000,
    models_dir: Path | None = None,
) -> dict[str, Any]:
    """Đánh giá keyword/semantic/hybrid trên các dự án thật được khai báo trong dataset (`projects`).

    Mỗi dự án được chép vào thư mục tạm, lập chỉ mục rồi nhúng model thật (nếu có chiến lược không phải keyword).
    ``root_env`` của từng dự án đọc đường dẫn từ biến môi trường để không đưa đường dẫn cá nhân vào repo.
    """
    if not strategies or any(strategy not in ("keyword", "semantic", "hybrid") for strategy in strategies):
        raise ValueError(f"Chiến lược tìm kiếm không hợp lệ: {strategies}")
    raw = json.loads(dataset_path.read_text(encoding="utf-8"))
    queries = raw["queries"]
    projects = raw["projects"]
    saved_env = os.environ.get("NEXGRAPH_EMBEDDING_MODELS_DIR")
    if models_dir is not None:
        os.environ["NEXGRAPH_EMBEDDING_MODELS_DIR"] = str(models_dir)
    need_model = any(strategy != "keyword" for strategy in strategies)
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
                env_name = project.get("root_env")
                raw_root = os.environ.get(env_name, "") if env_name else str(project.get("root", ""))
                if not raw_root:
                    raise ValueError(f"Thiếu biến môi trường {env_name} cho dự án {project['id']}")
                source = Path(raw_root).expanduser().resolve()
                if not source.is_dir():
                    raise ValueError(f"Không thấy thư mục dự án {project['id']}: {source}")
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
            per_strategy: dict[str, list[dict[str, Any]]] = {strategy: [] for strategy in strategies}
            for query in queries:
                project = prepared[query["project"]]
                with closing(open_graph_db(project["graph_db"], read_only=True)) as conn:
                    store = GraphStore(conn)
                    for strategy in strategies:
                        hits = search_json(store, query["query"], None, k, mode=strategy,
                                           data_dir=data_dir, project_id=project["project_id"],
                                           any_terms=(strategy == "keyword"))
                        ret_files, ret_syms = _extract_rankings({"items": hits})
                        exp_files = set(query["expected_files"])
                        exp_syms = set(query.get("expected_symbols") or [])
                        per_strategy[strategy].append({
                            "id": query["id"], "project": query["project"], "split": query.get("split", "all"),
                            "query_type": query.get("query_type", "semantic"),
                            "file_recall": recall_at_k(ret_files, exp_files, k),
                            "file_precision": precision_at_k(ret_files, exp_files, k),
                            "file_mrr": reciprocal_rank(ret_files, exp_files),
                            "file_ndcg": ndcg_at_k(ret_files, exp_files, k),
                            "symbol_recall": recall_at_k(ret_syms, exp_syms, k),
                            "symbol_precision": precision_at_k(ret_syms, exp_syms, k),
                            "symbol_mrr": reciprocal_rank(ret_syms, exp_syms),
                            "symbol_ndcg": ndcg_at_k(ret_syms, exp_syms, k),
                        })

        summary: dict[str, Any] = {}
        for strategy, rows in per_strategy.items():
            summary[strategy] = {
                "overall": _agg(rows),
                "by_split": {sp: _agg([r for r in rows if r["split"] == sp]) for sp in ("dev", "holdout")
                             if any(r["split"] == sp for r in rows)},
                "by_project": {proj: _agg([r for r in rows if r["project"] == proj]) for proj in prepared
                               if any(r["project"] == proj for r in rows)},
                "denominators": {
                    "overall": _denominators(rows),
                    "by_split": {sp: _denominators([r for r in rows if r["split"] == sp])
                                 for sp in ("dev", "holdout") if any(r["split"] == sp for r in rows)},
                    "by_project": {proj: _denominators([r for r in rows if r["project"] == proj])
                                   for proj in prepared if any(r["project"] == proj for r in rows)},
                },
            }
        comparison: dict[str, Any] = {}
        if len(strategies) >= 2:
            base_rows, cand_rows = per_strategy[strategies[0]], per_strategy[strategies[1]]
            for metric in METRIC_KEYS:
                # Chỉ ghép cặp câu đo được ở cả hai chiến lược cho đúng metric đó.
                pairs = [
                    (base_row[metric], cand_row[metric])
                    for base_row, cand_row in zip(base_rows, cand_rows, strict=True)
                    if base_row[metric] is not None and cand_row[metric] is not None
                ]
                comparison[metric] = paired_bootstrap_pvalue(
                    [base for base, _ in pairs], [cand for _, cand in pairs],
                    n_resamples=n_resamples, seed=seed)
        return {
            "dataset": dataset_path.name, "k": k, "query_count": len(queries),
            "strategies": summary, "comparison": comparison, "per_query": per_strategy,
            "projects": {pid: {key: (str(value) if isinstance(value, Path) else value)
                                for key, value in info.items() if key != "vectors"}
                         for pid, info in prepared.items()},
        }
    finally:
        if models_dir is not None:
            if saved_env is None:
                os.environ.pop("NEXGRAPH_EMBEDDING_MODELS_DIR", None)
            else:
                os.environ["NEXGRAPH_EMBEDDING_MODELS_DIR"] = saved_env


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Đánh giá hồi quy truy hồi NexGraph (W1.1)")
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET)
    parser.add_argument("--strategy", default=None)
    parser.add_argument("--compare", nargs=2, metavar=("BASE", "CAND"), default=None)
    parser.add_argument("--split", choices=("all", "dev", "holdout"), default="all")
    parser.add_argument("--k", type=int, default=5)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--resamples", type=int, default=2000)
    parser.add_argument("--json", dest="as_json", action="store_true")
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument("--models-dir", type=Path, default=None,
                        help="Thư mục chứa model embedding (mặc định NEXGRAPH_EMBEDDING_MODELS_DIR)")
    args = parser.parse_args(argv)

    raw = json.loads(args.dataset.read_text(encoding="utf-8"))
    if "projects" in raw:
        if args.compare:
            strategies = (args.compare[0], args.compare[1])
        elif args.strategy:
            strategies = (args.strategy,)
        else:
            strategies = ("keyword", "hybrid")
        report = evaluate_semantic_dataset(
            args.dataset, strategies=strategies, k=args.k, seed=args.seed,
            n_resamples=args.resamples, models_dir=args.models_dir)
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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
