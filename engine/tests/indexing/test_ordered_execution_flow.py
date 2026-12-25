"""W3.4 — Kiểm thử Ordered Execution Flow (thu_tu_goi + nhan_dieu_khien) clean-room cho Python, TS, Dart, C#."""
from __future__ import annotations

import threading
from pathlib import Path

from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.core.schema.enums import EdgeType
from nexgraph_engine.indexing.index.call_order import extract_call_sites
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.pipeline.legacy_refresh import refresh_project
from nexgraph_engine.storage.store.graph_store import GraphStore
from nexgraph_engine.storage.store.json_v1 import edge_json


def _write(root: Path, rel: str, content: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")


def _index_fresh(root: Path, db_path: Path) -> GraphStore:
    conn = open_graph_db(db_path)
    store = GraphStore(conn)
    store.init_project(root.name, False)
    res = Indexer(store, root, on_progress=lambda _e: None, cancel=threading.Event()).run()
    assert res.state == "hoan_tat", res
    return store


def _calls_for(store: GraphStore, caller_id: str) -> list[tuple[str, int | None, str | None]]:
    rows = store.conn.execute(
        "SELECT nd.nhan, c.thu_tu_goi, c.nhan_dieu_khien"
        " FROM canh c"
        " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
        " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
        " WHERE ns.id_nut = ? AND c.loai_canh = 'CALLS'"
        " ORDER BY c.thu_tu_goi ASC, c.dong_bang_chung ASC, c.ma_canh ASC",
        (caller_id,),
    ).fetchall()
    return [(str(r[0]).removesuffix("()"), r[1], r[2]) for r in rows]


def test_python_ordered_execution_flow_all_labels_and_cross_file(tmp_path: Path) -> None:
    root = tmp_path / "py_proj"
    _write(
        root,
        "helpers.py",
        "async def fetch_remote():\n"
        "    return 1\n"
        "\n"
        "async def send_item(x):\n"
        "    return x\n"
        "\n"
        "def log_fallback():\n"
        "    return 0\n",
    )
    _write(
        root,
        "app.py",
        "from helpers import fetch_remote, send_item, log_fallback\n"
        "\n"
        "def check_ready():\n"
        "    return True\n"
        "\n"
        "def step_plain():\n"
        "    return 1\n"
        "\n"
        "def inner_arg():\n"
        "    return 2\n"
        "\n"
        "async def outer_wait(v):\n"
        "    return v\n"
        "\n"
        "def step_maybe():\n"
        "    return 3\n"
        "\n"
        "def load_items():\n"
        "    return [1, 2]\n"
        "\n"
        "def step_loop(x):\n"
        "    return x\n"
        "\n"
        "def step_maybe_loop(x):\n"
        "    return x\n"
        "\n"
        "def step_while():\n"
        "    return 4\n"
        "\n"
        "def step_try():\n"
        "    return 5\n"
        "\n"
        "def step_match():\n"
        "    return 6\n"
        "\n"
        "def step_ternary():\n"
        "    return 7\n"
        "\n"
        "async def run(ok, mode):\n"
        "    step_plain()\n"
        "    await fetch_remote()\n"
        "    await outer_wait(inner_arg())\n"
        "    if check_ready():\n"
        "        step_maybe()\n"
        "    for x in load_items():\n"
        "        step_loop(x)\n"
        "        await send_item(x)\n"
        "        if x:\n"
        "            step_maybe_loop(x)\n"
        "    while ok:\n"
        "        step_while()\n"
        "        break\n"
        "    try:\n"
        "        step_try()\n"
        "    except Exception:\n"
        "        log_fallback()\n"
        "    match mode:\n"
        "        case 1:\n"
        "            step_match()\n"
        "    return step_ternary() if ok else 0\n",
    )

    store = _index_fresh(root, tmp_path / "py.db")
    try:
        calls = _calls_for(store, "app.py::run#function")
        expected = [
            ("step_plain", 0, None),
            ("fetch_remote", 1, "await"),
            ("outer_wait", 2, "await"),
            ("inner_arg", 3, None),
            ("check_ready", 4, None),
            ("step_maybe", 5, "maybe"),
            ("load_items", 6, None),
            ("step_loop", 7, "loop"),
            ("send_item", 8, "await_loop"),
            ("step_maybe_loop", 9, "maybe_loop"),
            ("step_while", 10, "loop"),
            ("step_try", 11, "maybe"),
            ("log_fallback", 12, "maybe"),
            ("step_match", 13, "maybe"),
            ("step_ternary", 14, "maybe"),
        ]
        assert calls == expected

        # Kiểm tra round-trip qua GraphStore.neighbors() và json_v1.edge_json()
        hood = store.neighbors("app.py::run#function", types={EdgeType.CALLS}, direction="out")
        by_target = {e.edge.target.split("::")[-1].split("#")[0]: edge_json(e) for e in hood.edges}
        assert by_target["step_plain"]["call_order"] == 0
        assert by_target["step_plain"]["control_label"] is None
        assert by_target["fetch_remote"]["call_order"] == 1
        assert by_target["fetch_remote"]["control_label"] == "await"
        assert by_target["send_item"]["call_order"] == 8
        assert by_target["send_item"]["control_label"] == "await_loop"
        assert by_target["step_maybe_loop"]["call_order"] == 9
        assert by_target["step_maybe_loop"]["control_label"] == "maybe_loop"
    finally:
        store.conn.close()


def test_typescript_ordered_execution_flow_all_labels_and_same_line(tmp_path: Path) -> None:
    root = tmp_path / "ts_proj"
    _write(
        root,
        "remote.ts",
        "export async function fetchData() { return 1; }\n"
        "export async function pushItem(x: number) { return x; }\n",
    )
    _write(
        root,
        "main.ts",
        "import { fetchData, pushItem } from './remote';\n"
        "function stepPlain() {}\n"
        "function stepIf() {}\n"
        "function stepLoop(x: number) { return x; }\n"
        "function stepMaybeLoop(x: number) { return x; }\n"
        "function stepDo() {}\n"
        "function stepTry() {}\n"
        "function stepCatch() {}\n"
        "function stepSwitch() {}\n"
        "function stepTernary() { return 1; }\n"
        "\n"
        "export async function orchestrate(items: number[], ok: boolean, mode: number) {\n"
        "  stepPlain();\n"
        "  await fetchData();\n"
        "  if (ok) { stepIf(); }\n"
        "  for (const x of items) { stepLoop(x); await pushItem(x); if (x > 0) { stepMaybeLoop(x); } }\n"
        "  do { stepDo(); } while (false);\n"
        "  try { stepTry(); } catch { stepCatch(); }\n"
        "  switch (mode) { case 1: stepSwitch(); break; }\n"
        "  return ok ? stepTernary() : 0;\n"
        "}\n",
    )

    store = _index_fresh(root, tmp_path / "ts.db")
    try:
        calls = _calls_for(store, "main.ts::orchestrate#function")
        expected = [
            ("stepPlain", 0, None),
            ("fetchData", 1, "await"),
            ("stepIf", 2, "maybe"),
            ("stepLoop", 3, "loop"),
            ("pushItem", 4, "await_loop"),
            ("stepMaybeLoop", 5, "maybe_loop"),
            ("stepDo", 6, "loop"),
            ("stepTry", 7, "maybe"),
            ("stepCatch", 8, "maybe"),
            ("stepSwitch", 9, "maybe"),
            ("stepTernary", 10, "maybe"),
        ]
        assert calls == expected
    finally:
        store.conn.close()


def test_dart_ordered_execution_flow_all_labels_and_cascades(tmp_path: Path) -> None:
    root = tmp_path / "dart_proj"
    _write(root, "pubspec.yaml", "name: demo_flow\n")
    _write(
        root,
        "lib/repo.dart",
        "class Repo {\n"
        "  void ping() {}\n"
        "  Future<void> fetch() async {}\n"
        "  void log() {}\n"
        "  void load() {}\n"
        "  Future<void> sync(int x) async {}\n"
        "  void audit(int x) {}\n"
        "  void poll() {}\n"
        "  void recover() {}\n"
        "}\n",
    )
    _write(
        root,
        "lib/service.dart",
        "import 'repo.dart';\n"
        "\n"
        "class FlowService {\n"
        "  final Repo repo;\n"
        "  FlowService(this.repo);\n"
        "\n"
        "  Future<void> run(List<int> items, bool ok) async {\n"
        "    repo.ping();\n"
        "    await repo.fetch();\n"
        "    if (ok) { repo..load()..log(); }\n"
        "    for (final x in items) {\n"
        "      repo.poll();\n"
        "      await repo.sync(x);\n"
        "      if (x > 0) { repo.audit(x); }\n"
        "    }\n"
        "    try {\n"
        "      repo.recover();\n"
        "    } catch (_) {}\n"
        "  }\n"
        "}\n",
    )

    store = _index_fresh(root, tmp_path / "dart.db")
    try:
        calls = _calls_for(store, "lib/service.dart::FlowService.run#method")
        expected = [
            ("ping", 0, None),
            ("fetch", 1, "await"),
            ("load", 2, "maybe"),
            ("log", 3, "maybe"),
            ("poll", 4, "loop"),
            ("sync", 5, "await_loop"),
            ("audit", 6, "maybe_loop"),
            ("recover", 7, "maybe"),
        ]
        assert calls == expected
    finally:
        store.conn.close()


def test_csharp_ordered_execution_flow_all_labels(tmp_path: Path) -> None:
    root = tmp_path / "cs_proj"
    _write(
        root,
        "Svc.cs",
        "using System.Threading.Tasks;\n"
        "class Svc {\n"
        "    void StepPlain() {}\n"
        "    Task StepAwait() => Task.CompletedTask;\n"
        "    void StepIf() {}\n"
        "    void StepLoop() {}\n"
        "    Task StepAwaitLoop() => Task.CompletedTask;\n"
        "    void StepMaybeLoop() {}\n"
        "    void StepTry() {}\n"
        "    async Task Run(int[] items, bool ok) {\n"
        "        StepPlain();\n"
        "        await StepAwait();\n"
        "        if (ok) { StepIf(); }\n"
        "        foreach (var x in items) {\n"
        "            StepLoop();\n"
        "            await StepAwaitLoop();\n"
        "            if (x > 0) { StepMaybeLoop(); }\n"
        "        }\n"
        "        try { StepTry(); } catch {}\n"
        "    }\n"
        "}\n",
    )

    store = _index_fresh(root, tmp_path / "cs.db")
    try:
        calls = _calls_for(store, "Svc.cs::Svc.Run#method")
        expected = [
            ("StepPlain", 0, None),
            ("StepAwait", 1, "await"),
            ("StepIf", 2, "maybe"),
            ("StepLoop", 3, "loop"),
            ("StepAwaitLoop", 4, "await_loop"),
            ("StepMaybeLoop", 5, "maybe_loop"),
            ("StepTry", 6, "maybe"),
        ]
        assert calls == expected
    finally:
        store.conn.close()


def test_nested_function_does_not_inherit_outer_control_flow(tmp_path: Path) -> None:
    root = tmp_path / "nested_proj"
    _write(
        root,
        "nested.py",
        "def leaf():\n"
        "    return 1\n"
        "\n"
        "def outer(ok):\n"
        "    if ok:\n"
        "        def inner():\n"
        "            return leaf()\n"
        "        return inner()\n"
        "    return 0\n",
    )
    store = _index_fresh(root, tmp_path / "nested.db")
    try:
        assert _calls_for(store, "nested.py::outer#function") == [("inner", 0, "maybe")]
        assert _calls_for(store, "nested.py::inner#function") == [("leaf", 0, None)]
    finally:
        store.conn.close()


def test_unsupported_grammar_graceful_fallback_none(tmp_path: Path) -> None:
    assert extract_call_sites("go", b"package main\nfunc main() { helper() }\n", rel_path="main.go") is None
    root = tmp_path / "go_proj"
    _write(root, "main.go", "package main\nfunc helper() int { return 1 }\nfunc main() { _ = helper() }\n")
    store = _index_fresh(root, tmp_path / "go.db")
    try:
        calls = _calls_for(store, "main.go::main#function")
        assert calls == [("helper", None, None)]
    finally:
        store.conn.close()


def test_incremental_refresh_updates_call_order_and_matches_fresh_rebuild(tmp_path: Path) -> None:
    root = tmp_path / "refresh_proj"
    _write(
        root,
        "caller.py",
        "from target import newly_added\n"
        "\n"
        "def first_step():\n"
        "    return 1\n"
        "\n"
        "def last_step():\n"
        "    return 2\n"
        "\n"
        "async def run(items):\n"
        "    first_step()\n"
        "    for x in items:\n"
        "        await newly_added(x)\n"
        "    last_step()\n",
    )
    _write(root, "target.py", "def placeholder():\n    return 0\n")

    store = _index_fresh(root, tmp_path / "inc.db")
    try:
        # Ban đầu `newly_added` chưa tồn tại nên chỉ có 2 lời gọi (0, 1).
        assert _calls_for(store, "caller.py::run#function") == [
            ("first_step", 0, None),
            ("last_step", 1, None),
        ]

        # 1. Thêm `newly_added` ở tệp đích mà KHÔNG sửa `caller.py`:
        #    refresh tăng dần phải nối lại tham chiếu và cập nhật thứ tự `caller.py` thành 0, 1, 2!
        _write(root, "target.py", "async def newly_added(x):\n    return x\n")
        res1 = refresh_project(store, root)
        assert res1.changed == 1
        assert _calls_for(store, "caller.py::run#function") == [
            ("first_step", 0, None),
            ("newly_added", 1, "await_loop"),
            ("last_step", 2, None),
        ]

        # 2. Đổi cấu trúc trong `caller.py` (đảo thứ tự và bọc `last_step` trong `if`):
        _write(
            root,
            "caller.py",
            "from target import newly_added\n"
            "\n"
            "def first_step():\n"
            "    return 1\n"
            "\n"
            "def last_step():\n"
            "    return 2\n"
            "\n"
            "async def run(items, ok):\n"
            "    if ok:\n"
            "        last_step()\n"
            "    await newly_added(items)\n"
            "    for _ in items:\n"
            "        first_step()\n",
        )
        res2 = refresh_project(store, root)
        assert res2.changed == 1
        refreshed_calls = _calls_for(store, "caller.py::run#function")
        assert refreshed_calls == [
            ("last_step", 0, "maybe"),
            ("newly_added", 1, "await"),
            ("first_step", 2, "loop"),
        ]

        # So khớp 100% với lập chỉ mục tươi từ đầu
        fresh = _index_fresh(root, tmp_path / "fresh.db")
        try:
            assert _calls_for(fresh, "caller.py::run#function") == refreshed_calls
        finally:
            fresh.conn.close()
    finally:
        store.conn.close()


def test_js_tsx_and_dart_incremental_refresh(tmp_path: Path) -> None:
    # 1. JavaScript (.js) + TSX (.tsx)
    js_root = tmp_path / "js_proj"
    _write(
        js_root,
        "worker.js",
        "function a() {}\n"
        "async function b() {}\n"
        "function c() {}\n"
        "async function run(list, flag) {\n"
        "  a();\n"
        "  for (const item of list) { await b(item); }\n"
        "  if (flag) { c(); }\n"
        "}\n",
    )
    _write(
        js_root,
        "App.tsx",
        "function renderRow() { return null; }\n"
        "export function App({ ok }: { ok: boolean }) {\n"
        "  if (ok) { renderRow(); }\n"
        "  return <div />;\n"
        "}\n",
    )
    js_store = _index_fresh(js_root, tmp_path / "js.db")
    try:
        assert _calls_for(js_store, "worker.js::run#function") == [
            ("a", 0, None),
            ("b", 1, "await_loop"),
            ("c", 2, "maybe"),
        ]
        assert _calls_for(js_store, "App.tsx::App#function") == [("renderRow", 0, "maybe")]
    finally:
        js_store.conn.close()

    # 2. Dart incremental refresh
    dart_root = tmp_path / "dart_inc"
    _write(dart_root, "pubspec.yaml", "name: dart_inc\n")
    _write(
        dart_root,
        "lib/app.dart",
        "void alpha() {}\n"
        "Future<void> beta() async {}\n"
        "Future<void> entry(bool ok) async {\n"
        "  alpha();\n"
        "  await beta();\n"
        "}\n",
    )
    dstore = _index_fresh(dart_root, tmp_path / "dart_inc.db")
    try:
        assert _calls_for(dstore, "lib/app.dart::entry#function") == [
            ("alpha", 0, None),
            ("beta", 1, "await"),
        ]
        _write(
            dart_root,
            "lib/app.dart",
            "void alpha() {}\n"
            "Future<void> beta() async {}\n"
            "Future<void> entry(bool ok) async {\n"
            "  if (ok) { alpha(); }\n"
            "  while (ok) { await beta(); break; }\n"
            "}\n",
        )
        res = refresh_project(dstore, dart_root)
        assert res.changed == 1
        assert _calls_for(dstore, "lib/app.dart::entry#function") == [
            ("alpha", 0, "maybe"),
            ("beta", 1, "await_loop"),
        ]
    finally:
        dstore.conn.close()


def test_extract_generic_direct_and_resolve_references_with_root(tmp_path: Path) -> None:
    from nexgraph_engine.indexing.index.generic import extract_generic
    from nexgraph_engine.indexing.index.resolver import resolve_references
    from nexgraph_engine.storage.store.models import FileRec, Node
    from nexgraph_engine.core.ids import file_node_id
    from nexgraph_engine.core.schema.enums import NodeKind

    root = tmp_path / "direct_proj"
    _write(
        root,
        "mod.py",
        "def a():\n    pass\n"
        "async def b():\n    pass\n"
        "async def go():\n"
        "    a()\n"
        "    await b()\n",
    )
    x = extract_generic(root, "mod.py", "python", is_test=False)
    calls = [(e.target.split("::")[-1].split("#")[0], e.call_order, e.control_label) for e in x.edges if e.type == EdgeType.CALLS]
    calls.sort(key=lambda item: (item[1] if item[1] is not None else 999, item[0]))
    assert calls == [("a", 0, None), ("b", 1, "await")]

    # Kiểm tra resolve_references(..., root=root) điền luôn thu_tu_goi / nhan_dieu_khien cho Dart
    dart_root = tmp_path / "dart_res"
    _write(
        dart_root,
        "lib/main.dart",
        "void one() {}\n"
        "Future<void> two() async {}\n"
        "Future<void> main(List<int> xs) async {\n"
        "  for (final _ in xs) {\n"
        "    one();\n"
        "    await two();\n"
        "  }\n"
        "}\n",
    )
    from nexgraph_engine.indexing.dart.extractor import extract_dart
    from nexgraph_engine.indexing.index.discovery import sha256_file

    src = (dart_root / "lib/main.dart").read_bytes()
    dx = extract_dart("lib/main.dart", src, is_test=False)
    conn = open_graph_db(tmp_path / "res.db")
    store = GraphStore(conn)
    try:
        store.init_project("dart_res", False)
        run_id = store.begin_run()
        store.add_file(run_id, FileRec("lib/main.dart", "dart", len(src), 1, sha256_file(dart_root / "lib/main.dart")))
        store.add_nodes([Node(id=file_node_id("lib/main.dart"), kind=NodeKind.FILE, label="main.dart", qualified_name="lib/main.dart", file="lib/main.dart"), *dx.nodes])
        store.add_edges(dx.edges)
        store.add_unresolved(dx.refs)
        store.add_bindings(dx.bindings)
        created, _ = resolve_references(store, package_name=None, root=dart_root)
        assert created >= 2
        assert _calls_for(store, "lib/main.dart::main#function") == [
            ("one", 0, "loop"),
            ("two", 1, "await_loop"),
        ]
    finally:
        conn.close()


def test_on_free_call_site_observation_keyed_with_utf16_columns() -> None:
    from nexgraph_engine.core.schema.enums import NodeKind
    from nexgraph_engine.indexing.index.call_order import (
        CallSiteObservation,
        annotate_extraction_edges,
        observe_call_sites,
    )
    from nexgraph_engine.storage.store.models import Edge, Node

    src_text = (
        "export async function save(x: string) { return x; }\n"
        "export async function run(items: string[]) {\n"
        "  const tag = 'Thanh toán 💳'; save('a');\n"
        "  for (const item of items) { await save(item); }\n"
        "}\n"
    )
    src_bytes = src_text.encode("utf-8")
    caller_id = "svc.ts::run#function"
    callee_id = "svc.ts::save#function"
    nodes = [
        Node(id=caller_id, kind=NodeKind.FUNCTION, label="run", qualified_name="run", file="svc.ts", line_start=2, line_end=5),
        Node(id=callee_id, kind=NodeKind.FUNCTION, label="save", qualified_name="save", file="svc.ts", line_start=1, line_end=1),
    ]
    # Simulate edge deduplication keeping only first edge before annotation, while onFreeCallSite sees BOTH sites!
    edges = [Edge(source=caller_id, target=callee_id, type=EdgeType.CALLS, line=3)]
    observed: list[CallSiteObservation] = []
    annotated = annotate_extraction_edges(
        "svc.ts",
        "typescript",
        src_bytes,
        nodes,
        edges,
        on_free_call_site=observed.append,
        revision="rev123",
    )
    assert len(annotated) == 1
    assert annotated[0].call_order == 0
    assert len(observed) == 2

    line3 = "  const tag = 'Thanh toán 💳'; save('a');"
    col3 = len(line3[: line3.index("save('a')")].encode("utf-16-le")) // 2 + 1
    line4 = "  for (const item of items) { await save(item); }"
    col4 = len(line4[: line4.index("save(item)")].encode("utf-16-le")) // 2 + 1

    assert [(o.revision, o.file, o.caller_id, o.line, o.col, o.control_label) for o in observed] == [
        ("rev123", "svc.ts", caller_id, 3, col3, None),
        ("rev123", "svc.ts", caller_id, 4, col4, "await_loop"),
    ]
    assert len({o.key for o in observed}) == 2
    assert observed == observe_call_sites(
        "typescript",
        src_bytes,
        rel_path="svc.ts",
        caller_id=caller_id,
        line_start=2,
        line_end=5,
        revision="rev123",
    )


def test_ts_js_super_this_new_arrow_and_commonjs_module_exports(tmp_path: Path) -> None:
    root = tmp_path / "ts_js_res"
    _write(
        root,
        "base.ts",
        "export class Base {\n"
        "  greet() { return 1; }\n"
        "  helper() { return 2; }\n"
        "}\n",
    )
    _write(
        root,
        "child.ts",
        "import { Base } from './base';\n"
        "export class Child extends Base {\n"
        "  greet() { return super.greet(); }\n"
        "  run() { this.helper(); }\n"
        "}\n"
        "export function makeAndCall() { return new Child().run(); }\n"
        "export function withArrow(items: number[]) { return items.map(x => helperFn(x)); }\n"
        "function helperFn(x: number) { return x; }\n",
    )
    _write(
        root,
        "cjs_mod.js",
        "function internal(x) { return x + 1; }\n"
        "module.exports = function(x) { return internal(x); };\n",
    )
    _write(
        root,
        "cjs_use.js",
        "const runMod = require('./cjs_mod');\n"
        "function caller() { return runMod(1); }\n",
    )

    store = _index_fresh(root, tmp_path / "ts_js.db")
    try:
        calls = {
            (r[0], r[1])
            for r in store.conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'CALLS'"
            )
        }
        assert ("child.ts::Child.greet#method", "base.ts::Base.greet#method") in calls
        assert ("child.ts::Child.greet#method", "child.ts::Child.greet#method") not in calls
        assert ("child.ts::Child.run#method", "base.ts::Base.helper#method") in calls
        assert ("child.ts::makeAndCall#function", "child.ts::Child.run#method") in calls
        assert ("child.ts::withArrow#function", "child.ts::helperFn#function") in calls
        # Inline arrow callback does not create a dead standalone function node.
        child_fn_ids = {
            r[0]
            for r in store.conn.execute(
                "SELECT id_nut FROM nut WHERE id_nut LIKE 'child.ts::%' AND loai_nut = 'function'"
            )
        }
        assert child_fn_ids == {"child.ts::makeAndCall#function", "child.ts::withArrow#function", "child.ts::helperFn#function"}
        assert ("cjs_mod.js::<module_exports>#function", "cjs_mod.js::internal#function") in calls
        assert ("cjs_use.js::caller#function", "cjs_mod.js::<module_exports>#function") in calls
    finally:
        store.conn.close()


def test_python_local_var_shadowing_and_bare_call_guard(tmp_path: Path) -> None:
    root = tmp_path / "py_shadow_proj"
    _write(root, "mod_a.py", "def helper():\n    return 1\n\ndef dup():\n    return 2\n")
    _write(root, "mod_b.py", "def dup():\n    return 3\n")
    _write(
        root,
        "app.py",
        "import mod_a\n"
        "from mod_a import helper\n\n"
        "class Svc:\n"
        "    def only_method(self):\n"
        "        return 10\n\n"
        "def target():\n"
        "    return 20\n\n"
        "def use_with(ctx):\n"
        "    with ctx as mod_a:\n"
        "        mod_a.helper()\n\n"
        "def use_except():\n"
        "    try:\n"
        "        pass\n"
        "    except Exception as helper:\n"
        "        helper()\n\n"
        "def use_match(v):\n"
        "    match v:\n"
        "        case helper:\n"
        "            helper()\n\n"
        "def use_local_import():\n"
        "    from mod_b import dup\n"
        "    return dup()\n\n"
        "def use_bare_method():\n"
        "    return only_method()\n\n"
        "def use_bare_fn():\n"
        "    return target()\n",
    )

    store = _index_fresh(root, tmp_path / "py_shadow.db")
    try:
        calls = {
            (r[0], r[1])
            for r in store.conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'CALLS'"
            )
        }
        assert ("app.py::use_with#function", "mod_a.py::helper#function") not in calls
        assert ("app.py::use_except#function", "mod_a.py::helper#function") not in calls
        assert ("app.py::use_match#function", "mod_a.py::helper#function") not in calls
        assert ("app.py::use_local_import#function", "mod_a.py::dup#function") not in calls
        assert ("app.py::use_bare_method#function", "app.py::Svc.only_method#method") not in calls
        assert ("app.py::use_bare_fn#function", "app.py::target#function") in calls
    finally:
        store.conn.close()


def test_go_composite_factory_receiver_and_unknown_receiver_guard(tmp_path: Path) -> None:
    root = tmp_path / "go_recv_proj"
    _write(
        root,
        "main.go",
        "package main\n\n"
        "type Greeter struct{}\n\n"
        "func (g Greeter) Greet() {}\n"
        "func NewGreeter() Greeter { return Greeter{} }\n"
        "func Close() {}\n\n"
        "func useGo(u UnknownType) {\n"
        "    Greeter{}.Greet()\n"
        "    (&Greeter{}).Greet()\n"
        "    g := NewGreeter()\n"
        "    g.Greet()\n"
        "    u.Close()\n"
        "}\n",
    )

    store = _index_fresh(root, tmp_path / "go_recv.db")
    try:
        calls = [
            (r[0], r[1], r[2])
            for r in store.conn.execute(
                "SELECT ns.id_nut, nd.id_nut, c.dong_bang_chung FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'CALLS'"
                " ORDER BY c.dong_bang_chung"
            )
        ]
        assert ("main.go::useGo#function", "main.go::Greeter.Greet#method", 10) in calls
        assert ("main.go::useGo#function", "main.go::Greeter.Greet#method", 11) in calls
        assert ("main.go::useGo#function", "main.go::NewGreeter#function", 12) in calls
        assert ("main.go::useGo#function", "main.go::Greeter.Greet#method", 13) in calls
        # Unknown receiver u.Close() must NOT bind to same-file Close().
        assert all(dst != "main.go::Close#function" for _src, dst, _line in calls)
    finally:
        store.conn.close()


def test_kotlin_overload_separation(tmp_path: Path) -> None:
    root = tmp_path / "kt_overload_proj"
    kt_src = (
        "class Repo {\n"
        "    fun helperOne() {}\n"
        "    fun helperTwo() {}\n"
        "    fun save(a: Int) {\n"
        "        helperOne()\n"
        "    }\n"
        "    fun save(a: Int, b: String) {\n"
        "        helperTwo()\n"
        "    }\n"
        "}\n"
    )
    _write(root, "Overload.kt", kt_src)

    store = _index_fresh(root, tmp_path / "kt_ov.db")
    try:
        ov_nodes = {
            r[0]: (r[1], r[2], r[3])
            for r in store.conn.execute(
                "SELECT id_nut, dong_bat_dau, dong_ket_thuc, chu_ky FROM nut"
                " WHERE id_nut LIKE 'Overload.kt::Repo.save%'"
            )
        }
        assert set(ov_nodes) == {
            "Overload.kt::Repo.save(Int)#method",
            "Overload.kt::Repo.save(Int,String)#method",
        }
        assert ov_nodes["Overload.kt::Repo.save(Int)#method"] == (4, 6, "(a: Int)")
        assert ov_nodes["Overload.kt::Repo.save(Int,String)#method"] == (7, 9, "(a: Int, b: String)")

        calls = {
            (r[0], r[1])
            for r in store.conn.execute(
                "SELECT ns.id_nut, nd.id_nut FROM canh c"
                " JOIN nut ns ON ns.ma_nut = c.ma_nut_nguon"
                " JOIN nut nd ON nd.ma_nut = c.ma_nut_dich"
                " WHERE c.loai_canh = 'CALLS'"
            )
        }
        assert ("Overload.kt::Repo.save(Int)#method", "Overload.kt::Repo.helperOne#method") in calls
        assert ("Overload.kt::Repo.save(Int,String)#method", "Overload.kt::Repo.helperTwo#method") in calls
    finally:
        store.conn.close()

    # Line-independent IDs: inserting a comment line above preserves overload node IDs.
    _write(root, "Overload.kt", "// comment\n" + kt_src)
    store2 = _index_fresh(root, tmp_path / "kt_ov2.db")
    try:
        ov_ids2 = {
            r[0]
            for r in store2.conn.execute("SELECT id_nut FROM nut WHERE id_nut LIKE 'Overload.kt::Repo.save%'")
        }
        assert ov_ids2 == {
            "Overload.kt::Repo.save(Int)#method",
            "Overload.kt::Repo.save(Int,String)#method",
        }
    finally:
        store2.conn.close()


def test_independent_guards_early_exit_parallel_and_callback_ts() -> None:
    from nexgraph_engine.indexing.index.call_order import extract_rich_call_sites

    ts_src = (
        b"export async function confirmPayment(\n"
        b"  paid: boolean,\n"
        b"  course: boolean,\n"
        b"  vip: boolean,\n"
        b"  mode: string,\n"
        b") {\n"
        b"  if (paid) return;\n"
        b"  if (course) enroll();\n"
        b"  if (vip) extend();\n"
        b"  await Promise.all([sendMail(), updateDb()]);\n"
        b"  onComplete(() => auditLog());\n"
        b"  switch (mode) {\n"
        b"    case 'A': throw new Error('invalid');\n"
        b"    default: fallback();\n"
        b"  }\n"
        b"  res.status(201).json({ ok: true });\n"
        b"}\n"
    )

    sites = extract_rich_call_sites(
        "typescript",
        ts_src,
        rel_path="payment.ts",
        line_start=1,
        line_end=17,
    )
    assert sites is not None
    by_name = {s.callee_name: s for s in sites}

    # Hai `if` độc lập sau `if (paid) return;` KHÔNG được gộp thành if/else (`extend` không chứa `!course`).
    assert by_name["enroll"].guard_expression == "!paid && course"
    assert by_name["extend"].guard_expression == "!paid && vip"
    assert "!course" not in (by_name["extend"].guard_expression or "")

    # Promise.all gom hai lời gọi thành cùng nhóm song song không ép thứ tự.
    assert by_name["sendMail"].parallel_group is not None
    assert by_name["updateDb"].parallel_group is not None
    assert by_name["sendMail"].parallel_group.group_id == by_name["updateDb"].parallel_group.group_id
    assert by_name["sendMail"].parallel_group.kind == "Promise.all"
    assert by_name["sendMail"].guard_expression == "!paid"

    # Callback lồng dừng tại ranh giới callback, không nhận guard bên ngoài khi chưa biết quan hệ gọi.
    assert by_name["auditLog"].callback_boundary == "arrow_function"
    assert by_name["auditLog"].guard_expression is None

    # Switch với throw và nhánh default + early exit từ case 'A'.
    assert by_name["Error"].guard_expression == "!paid && mode == 'A'"
    assert by_name["fallback"].guard_expression == "!paid && mode == default"
    assert by_name["status"].guard_expression == "!paid && !(mode == 'A')"

    # Tác dụng phụ I/O / DB / HTTP status.
    assert any(e.category == "db" for e in by_name["enroll"].effects)
    assert any(e.category == "db" for e in by_name["updateDb"].effects)
    assert any(e.category == "event" for e in by_name["sendMail"].effects)
    assert any(e.category == "http" and e.status_code == 201 for e in by_name["status"].effects)


def test_independent_guards_python_and_nested_function_boundary() -> None:
    from nexgraph_engine.indexing.index.call_order import extract_rich_call_sites

    py_src = (
        b"async def process_order(paid, course, vip, mode):\n"
        b"    if paid:\n"
        b"        return\n"
        b"    if course:\n"
        b"        enroll()\n"
        b"    if vip:\n"
        b"        extend()\n"
        b"    if mode == 'fast':\n"
        b"        fast_path()\n"
        b"    elif mode == 'slow':\n"
        b"        slow_path()\n"
        b"    else:\n"
        b"        default_path()\n"
        b"    def inner():\n"
        b"        return nested_leaf()\n"
        b"    if course:\n"
        b"        inner()\n"
    )

    sites = extract_rich_call_sites(
        "python",
        py_src,
        rel_path="order.py",
        line_start=1,
        line_end=17,
    )
    assert sites is not None
    by_name = {s.callee_name: s for s in sites}

    assert by_name["enroll"].guard_expression == "!paid && course"
    assert by_name["extend"].guard_expression == "!paid && vip"
    assert by_name["fast_path"].guard_expression == "!paid && mode == 'fast'"
    assert by_name["slow_path"].guard_expression == "!paid && !(mode == 'fast') && mode == 'slow'"
    assert by_name["default_path"].guard_expression == "!paid && !(mode == 'fast') && !(mode == 'slow')"
    # Hàm lồng `def inner()` không thừa kế `!paid` của `process_order`.
    assert by_name["nested_leaf"].callback_boundary == "function_definition"
    assert by_name["nested_leaf"].guard_expression is None


def test_ast_parse_error_preserves_code_order_and_missing_reason() -> None:
    from nexgraph_engine.indexing.index.call_order import extract_rich_call_sites, extract_semantic_blocks

    broken_ts = (
        b"export function broken(ok: boolean) {\n"
        b"  if (ok) { stepOne(); }\n"
        b"  const x = ;\n"
        b"  stepTwo();\n"
        b"}\n"
    )

    sites = extract_rich_call_sites("typescript", broken_ts, rel_path="broken.ts", line_start=1, line_end=5)
    assert sites is not None
    assert [s.callee_name for s in sites] == ["stepOne", "stepTwo"]
    assert all(s.ast_error is True and s.missing_reason == "ast_parse_error" for s in sites)

    extracted = extract_semantic_blocks("typescript", broken_ts, rel_path="broken.ts", line_start=1, line_end=5)
    assert extracted is not None
    blocks, has_err = extracted
    assert has_err is True
    assert len(blocks) >= 1
