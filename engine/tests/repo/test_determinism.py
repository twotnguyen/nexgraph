"""W1.2: Khóa tính tất định đồ thị (`compute_schema_hash`, `compute_snapshot_hash`, `loai_con = rule_id`)."""
from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from pathlib import Path

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.hash import compute_schema_hash, compute_snapshot_hash
from nexgraph_engine.indexing.graphify_import.mapping import RELATION, relation_to_edge
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


def _make_polyglot_fixture(root: Path) -> None:
    (root / "src").mkdir(parents=True, exist_ok=True)
    (root / "tests").mkdir(parents=True, exist_ok=True)
    (root / "src" / "math_util.py").write_text(
        "class Calculator:\n"
        "    def add(self, a: int, b: int) -> int:\n"
        "        return a + b\n\n"
        "def double(x: int) -> int:\n"
        "    calc = Calculator()\n"
        "    return calc.add(x, x)\n",
        encoding="utf-8",
    )
    (root / "src" / "service.py").write_text(
        "from src.math_util import Calculator, double\n\n"
        "def run_job(n: int) -> int:\n"
        "    c = Calculator()\n"
        "    return c.add(double(n), 1)\n",
        encoding="utf-8",
    )
    (root / "tests" / "test_service.py").write_text(
        "from src.service import run_job\n\n"
        "def test_run_job():\n"
        "    assert run_job(3) == 7\n",
        encoding="utf-8",
    )


def _index_once(root: Path, db_path: Path) -> str:
    conn = open_graph_db(db_path)
    try:
        store = GraphStore(conn)
        store.init_project("det-demo", has_git=False)
        res = Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"
        return compute_snapshot_hash(conn)
    finally:
        conn.close()


def test_schema_hash_is_stable_sha256():
    h1 = compute_schema_hash()
    h2 = compute_schema_hash()
    assert h1 == h2
    assert len(h1) == 64
    assert all(ch in "0123456789abcdef" for ch in h1)


def test_snapshot_hash_deterministic_across_consecutive_runs_and_mtime_changes(tmp_path: Path):
    root = tmp_path / "proj"
    _make_polyglot_fixture(root)

    first = _index_once(root, tmp_path / "run1.db")

    # Đổi mtime tệp và chờ mốc thời gian khác nhau -> `snapshot_hash` vẫn phải khớp từng byte.
    future = time.time() + 3600
    for p in root.rglob("*.py"):
        os.utime(p, (future, future))

    second = _index_once(root, tmp_path / "run2.db")
    assert first == second
    assert len(first) == 64


def test_snapshot_hash_deterministic_across_different_pythonhashseed(tmp_path: Path):
    root = tmp_path / "proj"
    _make_polyglot_fixture(root)

    script = (
        "import sys, threading\n"
        "from pathlib import Path\n"
        "from nexgraph_engine.core.schema.db import open_graph_db\n"
        "from nexgraph_engine.core.schema.hash import compute_snapshot_hash\n"
        "from nexgraph_engine.pipeline.legacy_indexer import Indexer\n"
        "from nexgraph_engine.storage.store.graph_store import GraphStore\n"
        "root, db = Path(sys.argv[1]), Path(sys.argv[2])\n"
        "conn = open_graph_db(db)\n"
        "store = GraphStore(conn)\n"
        "store.init_project('seed-test', has_git=False)\n"
        "res = Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event()).run()\n"
        "assert res.state == 'hoan_tat'\n"
        "print(compute_snapshot_hash(conn))\n"
        "conn.close()\n"
    )
    hashes: list[str] = []
    for idx, seed in enumerate(("0", "42", "9999")):
        env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
        env["PYTHONHASHSEED"] = seed
        proc = subprocess.run(
            [sys.executable, "-c", script, str(root), str(tmp_path / f"seed_{idx}.db")],
            capture_output=True, text=True, env=env, check=True, timeout=60,
        )
        hashes.append(proc.stdout.strip())
    assert len(set(hashes)) == 1, f"snapshot_hash lệch giữa các PYTHONHASHSEED: {hashes}"


def test_snapshot_hash_detects_real_graph_change(tmp_path: Path):
    root = tmp_path / "proj"
    _make_polyglot_fixture(root)
    before = _index_once(root, tmp_path / "before.db")

    with (root / "src" / "service.py").open("a", encoding="utf-8") as fh:
        fh.write("\ndef extra_fn() -> int:\n    return 42\n")
    after = _index_once(root, tmp_path / "after.db")
    assert before != after


def test_explicit_rule_id_provenance_on_resolved_edges_and_graphify_mapping(tmp_path: Path):
    root = tmp_path / "proj"
    _make_polyglot_fixture(root)
    conn = open_graph_db(tmp_path / "prov.db")
    try:
        store = GraphStore(conn)
        store.init_project("prov", has_git=False)
        res = Indexer(store, root, on_progress=lambda e: None, cancel=threading.Event()).run()
        assert res.state == "hoan_tat"

        resolver_subtypes = {
            (r[0], r[1])
            for r in conn.execute(
                "SELECT loai_canh, loai_con FROM canh WHERE nguon_goc = 'resolver'"
            )
        }
        assert resolver_subtypes
        # Mọi cạnh do resolver sinh ra đều có `loai_con` tường minh (không rỗng) và <= 50 ký tự.
        for etype, sub in resolver_subtypes:
            assert sub is not None and len(sub) <= 50, (etype, sub)
        assert ("TESTED_BY", "tested_by.direct") in resolver_subtypes
        assert any(etype == "CALLS" and sub.startswith("calls.") for etype, sub in resolver_subtypes)
    finally:
        conn.close()

    # Kiểm tra bảng ánh xạ Graphify luôn gán `rule_id` tường minh <= 50 ký tự.
    for rel, (_etype, rule_id) in RELATION.items():
        assert rule_id.startswith("graphify.") and len(rule_id) <= 50, (rel, rule_id)
    _et, fallback_rule = relation_to_edge("custom_rel")
    assert fallback_rule == "graphify.custom_rel"
