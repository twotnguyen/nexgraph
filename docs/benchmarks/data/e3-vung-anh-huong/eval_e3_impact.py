#!/usr/bin/env python3
"""Script tái lập thực nghiệm E3: đo độ đúng Vùng ảnh hưởng (Impact Analysis) của NexGraph.

Cách chạy (từ thư mục gốc repo `nexgraph/`, dùng môi trường `uv` của bộ phân tích NexGraph, KHÔNG đặt NEXGRAPH_PIPELINE):
    env -u PYTHONPATH -u NEXGRAPH_PIPELINE uv run --project engine --locked \
        python docs/benchmarks/data/e3-vung-anh-huong/eval_e3_impact.py \
        --repos-dir /path/to/eval-repos

Khi cập nhật `bo-de-va-dap-an-nhap.json`, chỉ cần chạy lại lệnh trên (có thể thêm `--out ket-qua-chinh-thuc.json`
hoặc truyền `--repo-map <tên>=<đường-dẫn>` cho từng kho mã) để tái lập toàn bộ số liệu Precision / Recall / F1.

Quy tắc cô lập:
- Không ghi `.nexgraph/` hay sửa bất kỳ tệp nào trong kho mã gốc.
- Xuất từng dự án bằng `git archive <commit>` (hoặc sao chép bản chụp sạch `snapshot_copy` với kho không có `.git`) vào
  thư mục tạm (`--scratch`), chạy `TestClient(create_app(...))` nội tiến trình (không để sót daemon), và dọn sạch thư
  mục tạm trong khối `finally`.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.indexing.index.pipeline_state import built_pipeline
from nexgraph_engine.interfaces.api.app import create_app
from nexgraph_engine.storage.store.graph_store import GraphStore

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_GROUND_TRUTH = SCRIPT_DIR / "bo-de-14-ca.json"
DEFAULT_OUT = SCRIPT_DIR / "ket-qua-so-bo.json"
DEFAULT_SCRATCH = Path(tempfile.gettempdir()) / "nexgraph-e3-scratch"
NEXGRAPH_REPO = Path(os.environ.get("NEXGRAPH_REPO", str(SCRIPT_DIR.parents[3])))
TOKEN = "e" * 40
HEADERS = {"Authorization": f"Bearer {TOKEN}"}
GIT_ENV = {
    **os.environ,
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_CONFIG_SYSTEM": os.devnull,
    "GIT_OPTIONAL_LOCKS": "0",
}


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def git_run(cwd: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-c", "user.name=e3-eval", "-c", "user.email=e3@nexgraph.local", "-c", "commit.gpgsign=false", *args],
        cwd=cwd,
        env=GIT_ENV,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    if proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} thất bại tại {cwd}: {proc.stderr.strip()}")
    return proc.stdout.strip()


def prepare_repo(repo: Path, commit: str | None, dst: Path, *, source_mode: str = "git_archive") -> None:
    if dst.exists():
        shutil.rmtree(dst)
    dst.mkdir(parents=True, exist_ok=True)
    if source_mode == "snapshot_copy" or not commit or not (repo / ".git").exists():
        ignore = shutil.ignore_patterns(
            ".git", ".nexgraph", "graphify-out", "build", ".dart_tool", "node_modules", "__pycache__", "*.pdf"
        )
        shutil.copytree(repo, dst, dirs_exist_ok=True, ignore=ignore)
    else:
        p1 = subprocess.Popen(["git", "-C", str(repo), "archive", commit], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        p2 = subprocess.Popen(["tar", "-x", "-C", str(dst)], stdin=p1.stdout, stderr=subprocess.PIPE)
        assert p1.stdout is not None
        p1.stdout.close()
        _, err2 = p2.communicate()
        _, err1 = p1.communicate()
        if p1.returncode != 0 or p2.returncode != 0:
            raise RuntimeError(
                f"git archive thất bại cho {repo}@{commit}: rc1={p1.returncode} ({err1.decode(errors='replace')}), "
                f"rc2={p2.returncode} ({err2.decode(errors='replace')})"
            )
    git_run(dst, "init", "-q", "-b", "main")
    git_run(dst, "add", "-A")
    git_run(dst, "commit", "-qm", "base", "--no-verify")


def wait_job(client: TestClient, job_id: str, timeout: float = 600.0) -> dict:
    deadline = time.time() + timeout
    while True:
        resp = client.get(f"/v1/jobs/{job_id}", headers=HEADERS)
        resp.raise_for_status()
        state = resp.json()
        if state["state"] in ("done", "error", "cancelled") or time.time() > deadline:
            return state
        time.sleep(0.05)


def apply_single_line_edit(repo_root: Path, rel_path: str, edit: dict) -> None:
    file_path = repo_root / rel_path
    lines = file_path.read_text(encoding="utf-8").splitlines(keepends=True)
    idx = int(edit["line"]) - 1
    if idx < 0 or idx >= len(lines):
        raise ValueError(f"{rel_path}: dòng {edit['line']} nằm ngoài phạm vi 1..{len(lines)}")
    current = lines[idx]
    newline = "\r\n" if current.endswith("\r\n") else ("\n" if current.endswith("\n") else "")
    bare = current[:-len(newline)] if newline else current
    if bare != edit["old_text"]:
        raise ValueError(
            f"{rel_path}:{edit['line']} không khớp old_text.\n"
            f"  Kỳ vọng: {edit['old_text']!r}\n"
            f"  Thực tế: {bare!r}"
        )
    lines[idx] = edit["new_text"] + newline
    file_path.write_text("".join(lines), encoding="utf-8")


def prf1(tp: int, fp: int, fn: int) -> dict:
    p = tp / (tp + fp) if (tp + fp) > 0 else None
    r = tp / (tp + fn) if (tp + fn) > 0 else None
    f1 = (2 * tp) / (2 * tp + fp + fn) if (2 * tp + fp + fn) > 0 else None
    return {
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "precision": round(p, 4) if p is not None else None,
        "recall": round(r, 4) if r is not None else None,
        "f1": round(f1, 4) if f1 is not None else None,
    }


def score_set(expected: set[str], actual: set[str]) -> dict:
    tp_items = sorted(expected & actual)
    fp_items = sorted(actual - expected)
    fn_items = sorted(expected - actual)
    return {
        **prf1(len(tp_items), len(fp_items), len(fn_items)),
        "expected_count": len(expected),
        "actual_count": len(actual),
        "tp_items": tp_items,
        "fp_items": fp_items,
        "fn_items": fn_items,
    }


def aggregate_metric(case_results: list[dict], metric_key: str) -> dict:
    tp = sum(c["scores"][metric_key]["tp"] for c in case_results)
    fp = sum(c["scores"][metric_key]["fp"] for c in case_results)
    fn = sum(c["scores"][metric_key]["fn"] for c in case_results)
    micro = prf1(tp, fp, fn)
    supported = [c["scores"][metric_key]["f1"] for c in case_results if c["scores"][metric_key]["expected_count"] > 0]
    macro_f1 = round(sum(f for f in supported if f is not None) / len(supported), 4) if supported else None
    exact_matches = sum(
        1 for c in case_results if c["scores"][metric_key]["fp"] == 0 and c["scores"][metric_key]["fn"] == 0
    )
    return {
        "micro": micro,
        "macro_f1_supported": macro_f1,
        "supported_cases": len(supported),
        "exact_match_cases": exact_matches,
        "total_cases": len(case_results),
    }


def summarize_group(case_results: list[dict]) -> dict:
    metrics = [
        "changed_nodes",
        "impacted_symbols",
        "impacted_files",
        "impacted_all",
        "test_files",
        "test_gaps",
    ]
    out = {m: aggregate_metric(case_results, m) for m in metrics}
    # Độ đúng nhị phân cho test_gap (có gap hay không có gap)
    gap_tp = gap_fp = gap_fn = gap_tn = 0
    for c in case_results:
        exp_gap = bool(c["expected"]["test_gaps"])
        act_gap = bool(c["actual"]["test_gaps"])
        if exp_gap and act_gap:
            gap_tp += 1
        elif not exp_gap and act_gap:
            gap_fp += 1
        elif exp_gap and not act_gap:
            gap_fn += 1
        else:
            gap_tn += 1
    out["test_gap_binary"] = {
        "tp": gap_tp,
        "fp": gap_fp,
        "fn": gap_fn,
        "tn": gap_tn,
        "accuracy": round((gap_tp + gap_tn) / len(case_results), 4) if case_results else None,
        **{k: v for k, v in prf1(gap_tp, gap_fp, gap_fn).items() if k in ("precision", "recall", "f1")},
    }
    # Recall tách riêng theo 1-hop và 2-hop cho impacted_symbols
    hop1_tp = hop1_tot = hop2_tp = hop2_tot = 0
    for c in case_results:
        hop1_tp += c["hop_recall"]["hop1_found"]
        hop1_tot += c["hop_recall"]["hop1_expected"]
        hop2_tp += c["hop_recall"]["hop2_found"]
        hop2_tot += c["hop_recall"]["hop2_expected"]
    out["impacted_symbols_by_hop"] = {
        "hop1_found": hop1_tp,
        "hop1_expected": hop1_tot,
        "hop1_recall": round(hop1_tp / hop1_tot, 4) if hop1_tot else None,
        "hop2_found": hop2_tp,
        "hop2_expected": hop2_tot,
        "hop2_recall": round(hop2_tp / hop2_tot, 4) if hop2_tot else None,
    }
    # Test mức symbol cho các ca có expected_test_symbols (Python)
    py_sym_cases = [c for c in case_results if c["expected"]["test_symbols"]]
    if py_sym_cases:
        out["test_symbols_python_only"] = aggregate_metric(py_sym_cases, "test_symbols")
    return out


def detect_pipeline_used(repo_root: Path) -> str | None:
    db_path = repo_root / ".nexgraph" / "graph.db"
    if not db_path.is_file():
        return None
    conn = open_graph_db(db_path)
    try:
        return built_pipeline(GraphStore(conn), repo_root)
    finally:
        conn.close()


def evaluate_case(client: TestClient, pid: str, repo_root: Path, case: dict) -> dict:
    rel_file = case["file"]
    apply_single_line_edit(repo_root, rel_file, case["edit"])
    t0 = time.perf_counter()
    resp = client.get(f"/v1/projects/{pid}/changes", params={"refresh": "true"}, headers=HEADERS)
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    resp.raise_for_status()
    body = resp.json()

    # Hoàn tác sạch và đồng bộ lại đồ thị cho ca tiếp theo
    git_run(repo_root, "checkout", "--", rel_file)
    ref_resp = client.post(f"/v1/projects/{pid}/refresh", headers=HEADERS)
    ref_resp.raise_for_status()
    clean_resp = client.get(f"/v1/projects/{pid}/changes", params={"refresh": "false"}, headers=HEADERS)
    clean_resp.raise_for_status()
    clean_body = clean_resp.json()
    if clean_body.get("changed_files"):
        raise RuntimeError(f"Hoàn tác sau ca {case['id']} chưa sạch: {clean_body['changed_files']}")

    # Trích xuất tập dự đoán từ API
    actual_changed = {n["id"] for n in body["changed_nodes"]}
    actual_impacted_symbols = {i["node"]["id"] for i in body["impacted"] if i["node"]["kind"] != "file"}
    actual_impacted_files = {i["node"]["file"] for i in body["impacted"] if i["node"]["kind"] == "file" and i["node"].get("file")}
    actual_impacted_all = {i["node"]["id"] for i in body["impacted"]}
    actual_test_files = {t["file"] for t in body["tests"] if t.get("file")}
    actual_test_symbols = {t["id"] for t in body["tests"] if t["kind"] != "file"}
    actual_test_gaps = {n["id"] for n in body["test_gaps"]}

    # Tập đáp án kỳ vọng từ bo-de-va-dap-an-nhap.json
    exp_changed = {x["id"] for x in case["expected_changed_nodes"]}
    exp_impacted_symbols = {x["id"] for x in case["expected_impacted_symbols"]}
    exp_impacted_files = set(case["expected_impacted_files"])
    exp_impacted_all = exp_impacted_symbols | {f"{p}#file" for p in exp_impacted_files}
    exp_test_files = set(case["expected_test_files"])
    exp_test_symbols = set(case.get("expected_test_symbols", []))
    exp_test_gaps = set(case["expected_test_gaps"])

    hop1_expected = {x["id"] for x in case["expected_impacted_symbols"] if x["hops"] == 1}
    hop2_expected = {x["id"] for x in case["expected_impacted_symbols"] if x["hops"] == 2}

    scores = {
        "changed_nodes": score_set(exp_changed, actual_changed),
        "impacted_symbols": score_set(exp_impacted_symbols, actual_impacted_symbols),
        "impacted_files": score_set(exp_impacted_files, actual_impacted_files),
        "impacted_all": score_set(exp_impacted_all, actual_impacted_all),
        "test_files": score_set(exp_test_files, actual_test_files),
        "test_symbols": score_set(exp_test_symbols, actual_test_symbols),
        "test_gaps": score_set(exp_test_gaps, actual_test_gaps),
    }

    return {
        "id": case["id"],
        "repo": case["repo"],
        "report_alias": case["report_alias"],
        "commit": case["commit"],
        "language": case["language"],
        "category": case["category"],
        "file": rel_file,
        "edit_line": case["edit"]["line"],
        "reviewer_status": case.get("reviewer_status", "pending_user_review"),
        "changes_elapsed_ms": elapsed_ms,
        "api_base": body.get("base"),
        "api_truncated": body.get("truncated", False),
        "expected": {
            "changed_nodes": sorted(exp_changed),
            "impacted_symbols": sorted(exp_impacted_symbols),
            "impacted_files": sorted(exp_impacted_files),
            "impacted_all": sorted(exp_impacted_all),
            "test_files": sorted(exp_test_files),
            "test_symbols": sorted(exp_test_symbols),
            "test_gaps": sorted(exp_test_gaps),
        },
        "actual": {
            "changed_nodes": [
                {
                    "id": n["id"],
                    "kind": n["kind"],
                    "qualified_name": n["qualified_name"],
                    "file": n["file"],
                    "line_start": n["line_start"],
                    "line_end": n["line_end"],
                }
                for n in body["changed_nodes"]
            ],
            "impacted": [
                {
                    "id": i["node"]["id"],
                    "kind": i["node"]["kind"],
                    "qualified_name": i["node"]["qualified_name"],
                    "file": i["node"]["file"],
                    "score": i["score"],
                    "hops": i["hops"],
                }
                for i in body["impacted"]
            ],
            "tests": [
                {
                    "id": t["id"],
                    "kind": t["kind"],
                    "qualified_name": t["qualified_name"],
                    "file": t["file"],
                }
                for t in body["tests"]
            ],
            "test_gaps": [
                {
                    "id": g["id"],
                    "kind": g["kind"],
                    "qualified_name": g["qualified_name"],
                    "file": g["file"],
                }
                for g in body["test_gaps"]
            ],
        },
        "hop_recall": {
            "hop1_expected": len(hop1_expected),
            "hop1_found": len(hop1_expected & actual_impacted_symbols),
            "hop1_missing": sorted(hop1_expected - actual_impacted_symbols),
            "hop2_expected": len(hop2_expected),
            "hop2_found": len(hop2_expected & actual_impacted_symbols),
            "hop2_missing": sorted(hop2_expected - actual_impacted_symbols),
        },
        "scores": scores,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Chạy đo E3 (độ đúng Vùng ảnh hưởng) trên bộ đề và đáp án.")
    parser.add_argument("--ground-truth", type=Path, default=DEFAULT_GROUND_TRUTH, help="Tệp JSON bộ đề & đáp án")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="Tệp JSON kết quả đầu ra")
    parser.add_argument("--scratch", type=Path, default=DEFAULT_SCRATCH, help="Thư mục tạm chứa bản sao git archive")
    parser.add_argument("--repos-dir", type=Path, default=None, help="Thư mục chứa các kho mã đánh giá theo tên kho (hoặc đặt biến môi trường E3_REPOS_DIR)")
    parser.add_argument("--repo-map", action="append", default=[], help="Ánh xạ tường minh dạng <tên-kho>=<đường-dẫn> (có thể truyền nhiều lần)")
    parser.add_argument("--keep-scratch", action="store_true", help="Giữ lại thư mục tạm sau khi chạy (mặc định xoá)")
    parser.add_argument("--cases", type=str, default="", help="Lọc danh sách mã ca cách nhau dấu phẩy (vd E3-01,E3-02)")
    args = parser.parse_args()

    repo_overrides: dict[str, Path] = {}
    for item in args.repo_map:
        if "=" not in item:
            raise SystemExit(f"--repo-map không hợp lệ (cần dạng tên=đường-dẫn): {item}")
        k, v = item.split("=", 1)
        repo_overrides[k.strip()] = Path(v.strip()).expanduser().resolve()
    repos_dir = args.repos_dir or (Path(os.environ["E3_REPOS_DIR"]) if os.environ.get("E3_REPOS_DIR") else None)

    gt_path: Path = args.ground_truth.resolve()
    gt = json.loads(gt_path.read_text(encoding="utf-8"))
    gt_sha = sha256_file(gt_path)

    selected_ids = {s.strip() for s in args.cases.split(",") if s.strip()}
    cases = [c for c in gt["cases"] if not selected_ids or c["id"] in selected_ids]
    if not cases:
        raise SystemExit("Không có ca nào khớp bộ lọc --cases.")

    # Gom nhóm theo kho mã để chỉ archive & index một lần cho mỗi kho
    by_repo: dict[str, list[dict]] = {}
    for c in cases:
        by_repo.setdefault(c["repo"], []).append(c)

    nexgraph_commit = git_run(NEXGRAPH_REPO, "rev-parse", "HEAD") if (NEXGRAPH_REPO / ".git").exists() else None
    scratch_root: Path = args.scratch.resolve()
    if scratch_root.exists():
        shutil.rmtree(scratch_root)
    scratch_root.mkdir(parents=True, exist_ok=True)

    repo_meta: dict[str, dict] = {}
    results_by_id: dict[str, dict] = {}

    try:
        for repo_key, repo_cases in by_repo.items():
            info = gt["repositories"][repo_key]
            if repo_key in repo_overrides:
                repo_src = repo_overrides[repo_key]
            elif repos_dir is not None:
                repo_src = (repos_dir / repo_key).expanduser().resolve()
            elif info.get("repo_path"):
                repo_src = Path(info["repo_path"]).expanduser()
                if not repo_src.is_absolute():
                    repo_src = (gt_path.parent / repo_src).resolve()
            else:
                raise SystemExit(
                    f"Chưa cấu hình đường dẫn cho kho mã '{repo_key}'. "
                    f"Hãy truyền --repos-dir <thư-mục> hoặc --repo-map {repo_key}=<đường-dẫn>."
                )
            if not repo_src.exists():
                raise SystemExit(
                    f"Không tìm thấy kho mã '{repo_key}' tại {repo_src}. "
                    f"Hãy truyền --repos-dir <thư-mục> hoặc --repo-map {repo_key}=<đường-dẫn>."
                )
            commit = info.get("commit")
            source_mode = info.get("source_mode", "git_archive" if commit else "snapshot_copy")
            work_dir = scratch_root / repo_key
            repo_copy = work_dir / "repo"
            data_dir = work_dir / "data"
            data_dir.mkdir(parents=True, exist_ok=True)

            label = commit[:10] if commit else source_mode
            print(f"[E3] Xuất bản sao sạch {repo_key} @ {label} ...", flush=True)
            prepare_repo(repo_src, commit, repo_copy, source_mode=source_mode)

            app = create_app(TOKEN, {"testserver"}, data_dir=data_dir)
            with TestClient(app) as client:
                open_resp = client.post("/v1/projects", json={"path": str(repo_copy)}, headers=HEADERS)
                open_resp.raise_for_status()
                pid = open_resp.json()["project_id"]

                t_idx = time.perf_counter()
                idx_resp = client.post(f"/v1/projects/{pid}/index", headers=HEADERS)
                idx_resp.raise_for_status()
                job_id = idx_resp.json()["job_id"]
                job_state = wait_job(client, job_id)
                index_s = round(time.perf_counter() - t_idx, 3)
                if job_state["state"] != "done":
                    raise RuntimeError(f"Lập chỉ mục {repo_key} thất bại: {job_state}")

                stats_resp = client.get(f"/v1/projects/{pid}/stats", headers=HEADERS)
                stats_resp.raise_for_status()
                stats = stats_resp.json()
                pipeline_used = detect_pipeline_used(repo_copy)

                repo_meta[repo_key] = {
                    "report_alias": info["report_alias"],
                    "commit": commit,
                    "pipeline_used": pipeline_used,
                    "index_s": index_s,
                    "files": stats.get("files"),
                    "nodes_total": sum(stats.get("nodes_by_kind", {}).values()),
                    "edges_total": sum(stats.get("edges_by_type", {}).values()),
                    "stale_after_index": stats.get("stale"),
                }
                print(
                    f"[E3] {repo_key}: pipeline={pipeline_used}, index={index_s}s, "
                    f"files={stats.get('files')}, stale={stats.get('stale')}",
                    flush=True,
                )

                for case in repo_cases:
                    res = evaluate_case(client, pid, repo_copy, case)
                    results_by_id[case["id"]] = res
                    sc = res["scores"]
                    print(
                        f"  - {case['id']} ({case['language']:10s}): "
                        f"changed F1={sc['changed_nodes']['f1']} | "
                        f"sym F1={sc['impacted_symbols']['f1']} (tp={sc['impacted_symbols']['tp']}/fp={sc['impacted_symbols']['fp']}/fn={sc['impacted_symbols']['fn']}) | "
                        f"files F1={sc['impacted_files']['f1']} | "
                        f"tests F1={sc['test_files']['f1']} | "
                        f"gap_exp={len(res['expected']['test_gaps'])} gap_act={len(res['actual']['test_gaps'])} "
                        f"[{res['changes_elapsed_ms']} ms]",
                        flush=True,
                    )
    finally:
        if not args.keep_scratch and scratch_root.exists():
            shutil.rmtree(scratch_root)

    ordered_results = [results_by_id[c["id"]] for c in cases]
    by_lang: dict[str, list[dict]] = {}
    for r in ordered_results:
        by_lang.setdefault(r["language"], []).append(r)

    overall_group = summarize_group(ordered_results)
    summary_payload: dict = {"overall": overall_group}
    if len(ordered_results) == 14 and ordered_results[0]["id"] == "E3-01" and ordered_results[10]["id"] == "E3-11":
        summary_payload["overall_14"] = overall_group
        summary_payload["overall_10_original"] = summarize_group(ordered_results[:10])
        summary_payload["overall_4_new_dart_csharp"] = summarize_group(ordered_results[10:])
    summary_payload["by_language"] = {lang: summarize_group(items) for lang, items in sorted(by_lang.items())}

    payload = {
        "schema_version": "e3-impact-result-v2",
        "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "reviewer_status": gt.get("reviewer_status", "pending_user_review"),
        "notice": (
            "Kết quả đo sơ bộ dựa trên đáp án nháp chưa qua duyệt độc lập của Nguyễn Ngọc Tình; "
            "chỉ đưa vào Chương 3 sau khi Tình duyệt/cập nhật bộ đề và chạy lại eval_e3_impact.py."
            if gt.get("reviewer_status") != "approved"
            else "Kết quả chính thức sau khi Nguyễn Ngọc Tình đã duyệt đáp án."
        ),
        "environment": {
            "nexgraph_commit": nexgraph_commit,
            "nexgraph_pipeline_env": os.environ.get("NEXGRAPH_PIPELINE"),
            "python": platform.python_version(),
            "platform": platform.platform(),
            "machine": platform.machine(),
            "ground_truth_file": str(gt_path.name),
            "ground_truth_sha256": gt_sha,
        },
        "repositories_indexed": repo_meta,
        "summary": summary_payload,
        "cases": ordered_results,
    }

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"\n[E3] Đã ghi kết quả tới {args.out}")
    ov = payload["summary"]["overall"]
    for key in ("changed_nodes", "impacted_symbols", "impacted_files", "impacted_all", "test_files", "test_gaps"):
        m = ov[key]["micro"]
        print(
            f"  OVERALL {key:18s}: tp={m['tp']:2d} fp={m['fp']:2d} fn={m['fn']:2d} | "
            f"P={m['precision']} R={m['recall']} F1={m['f1']} | macro-F1={ov[key]['macro_f1_supported']}"
        )
    gb = ov["test_gap_binary"]
    print(
        f"  OVERALL test_gap_binary   : tp={gb['tp']} fp={gb['fp']} fn={gb['fn']} tn={gb['tn']} | "
        f"acc={gb['accuracy']} P={gb['precision']} R={gb['recall']} F1={gb['f1']}"
    )
    hr = ov["impacted_symbols_by_hop"]
    print(
        f"  OVERALL impacted_by_hop   : 1-hop={hr['hop1_found']}/{hr['hop1_expected']} (R={hr['hop1_recall']}) | "
        f"2-hop={hr['hop2_found']}/{hr['hop2_expected']} (R={hr['hop2_recall']})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
