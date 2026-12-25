"""Luồng truy cập dữ liệu + DFD (PR-D): chuỗi gọi dẫn tới bảng, chữ cái C/R/U/D, giới hạn 5 lifeline / 12 thông điệp, SourcePolicy,
tiến trình rơi về thư mục, trạng thái rỗng và Mermaid an toàn (nhãn lấy từ mã nguồn không chèn được câu lệnh)."""
from __future__ import annotations

from pathlib import Path

from nexgraph_engine.analysis.db import access_flows
from nexgraph_engine.analysis.db.access_flows import (
    MAX_LIFELINES,
    MAX_MESSAGES,
    Access,
    Context,
    Flow,
    get_access_flow,
    list_access_flows,
    write_ops,
)
from nexgraph_engine.analysis.db.crud_matrix import _LineReader
from nexgraph_engine.analysis.db.dfd import _assign_processes, build_dfd
from nexgraph_engine.analysis.export.db_flow_mermaid import (
    MAX_PROCESSES,
    MAX_STORES,
    _esc,
    cap_dfd,
    export_flow_mermaid,
    render_dfd_mermaid,
    render_sequence_mermaid,
)

SCHEMA_SQL = """\
CREATE TABLE public.customers (id uuid PRIMARY KEY, total int);
CREATE TABLE public.orders (id uuid PRIMARY KEY, customer_id uuid REFERENCES public.customers(id));
CREATE TABLE public.audit_log (id uuid PRIMARY KEY);
"""

APP_PY = """\
from fastapi import FastAPI
from service import place_order_service, list_orders_service
from repo import find_orders

app = FastAPI()


@app.post("/orders")
def place_order(body):
    return place_order_service(body)


@app.get("/orders")
def list_orders():
    return list_orders_service()


@app.get("/export")
def export_orders():
    return find_orders(None)


def ok():
    return "pong"


@app.get("/health")
def health():
    return ok()
"""

SERVICE_PY = """\
from repo import insert_order, bump_customer, find_orders


def place_order_service(body):
    insert_order(body)
    bump_customer(body)
    return body


def list_orders_service():
    return find_orders()
"""

REPO_PY = """\
def insert_order(conn, body):
    conn.execute("INSERT INTO orders (id, customer_id) VALUES (?, ?)", body)


def bump_customer(conn, body):
    conn.execute("UPDATE customers SET total = 1 WHERE id = ?", body)


def find_orders(conn):
    return conn.execute("SELECT id FROM orders").fetchall()
"""

TEST_REPO_PY = """\
from repo import find_orders


def test_purge(conn):
    conn.execute("DELETE FROM audit_log")
    assert find_orders(conn) == []
"""


def make_project(tmp_path: Path, name: str = "shop") -> Path:
    root = tmp_path / name
    for sub in ("db", "src", "tests"):
        (root / sub).mkdir(parents=True)
    (root / "db" / "schema.sql").write_text(SCHEMA_SQL, encoding="utf-8")
    (root / "src" / "app.py").write_text(APP_PY, encoding="utf-8")
    (root / "src" / "service.py").write_text(SERVICE_PY, encoding="utf-8")
    (root / "src" / "repo.py").write_text(REPO_PY, encoding="utf-8")
    (root / "tests" / "test_repo.py").write_text(TEST_REPO_PY, encoding="utf-8")
    return root


def by_name(listing: dict) -> dict[str, dict]:
    return {f["name"]: f for f in listing["flows"]}


def test_chain_to_tables_has_ordered_messages_and_crud_letters(tmp_path, index_project):
    root = make_project(tmp_path)
    store, _, _ = index_project(root)
    listing = list_access_flows(store, root)
    flows = by_name(listing)
    # `health` không chạm bảng nào nên không có trong danh sách; chạm bảng thì có.
    assert set(flows) == {"place_order", "list_orders", "export_orders"}

    detail = get_access_flow(store, root, flows["place_order"]["id"])
    assert detail is not None
    assert [(m["kind"], m["label"] or m["table_label"], m["ops"]) for m in detail["messages"]] == [
        ("call", "place_order_service()", []),
        ("call", "insert_order()", []),
        ("write", "orders", ["C"]),
        ("call", "bump_customer()", []),
        ("write", "customers", ["U"]),
    ]
    assert [m["index"] for m in detail["messages"]] == [0, 1, 2, 3, 4]
    names = {life["id"]: life["label"] for life in detail["lifelines"]}
    assert [names[m["from"]] for m in detail["messages"]] == ["app", "service", "repo", "service", "repo"]
    assert [names[m["to"]] for m in detail["messages"]][:2] == ["service", "repo"]
    assert detail["messages"][2]["to"] == "T:db:public.orders" and detail["messages"][4]["to"] == "T:db:public.customers"
    # Mỗi thông điệp trỏ về dòng thật trong tệp thật để mở mã.
    write = detail["messages"][2]
    assert (write["file"], write["line"]) == ("src/repo.py", 2)
    assert (detail["messages"][0]["file"], detail["messages"][0]["line"]) == ("src/app.py", 10)
    assert detail["compact"] is True and detail["truncated"] is False
    assert detail["flow"]["name"] == "place_order" and detail["flow"]["writes"] == 2
    assert [life["kind"] for life in detail["lifelines"]] == ["code", "code", "code", "db", "db"]
    assert len(detail["lifelines"]) <= MAX_LIFELINES


def test_read_flow_is_read_and_only_touched_tables_are_listed(tmp_path, index_project):
    root = make_project(tmp_path)
    store, _, _ = index_project(root)
    listing = list_access_flows(store, root)
    flows = by_name(listing)
    detail = get_access_flow(store, root, flows["list_orders"]["id"])
    assert detail is not None
    last = detail["messages"][-1]
    assert (last["kind"], last["ops"], last["table_label"]) == ("read", ["R"], "orders")
    # Mã kiểm thử không nằm trong luồng nào: audit_log chỉ bị chạm trong test nên không có trong bảng của luồng.
    assert {t["label"] for t in listing["tables"]} == {"orders", "customers"}
    assert listing["stats"]["tables"] == 3 and listing["stats"]["tables_touched"] == 2
    assert listing["stats"]["flows_total"] == 4 and listing["stats"]["flows_with_access"] == 3
    assert listing["stats"]["by_kind"]["route"] == 3
    assert listing["status"] == "ready" and listing["reason"] is None and listing["truncated"] is False


def test_unknown_or_table_free_flow_is_none(tmp_path, index_project):
    root = make_project(tmp_path)
    store, _, _ = index_project(root)
    health = store.conn.execute("SELECT ma_luong FROM luong WHERE ten = 'health'").fetchone()[0]
    assert get_access_flow(store, root, health) is None
    assert get_access_flow(store, root, 99999) is None


def test_source_policy_hides_blocked_files_and_their_subtree(tmp_path, index_project):
    root = make_project(tmp_path)
    store, _, _ = index_project(root)

    # service.py bị chặn: hai luồng qua service mất cả nhánh dưới nó; luồng gọi thẳng repo còn nguyên.
    no_service = list_access_flows(store, root, keep_file=lambda p: p != "src/service.py")
    assert set(by_name(no_service)) == {"export_orders"}
    place = store.conn.execute("SELECT ma_luong FROM luong WHERE ten = 'place_order'").fetchone()[0]
    assert get_access_flow(store, root, place, keep_file=lambda p: p != "src/service.py") is None

    # repo.py bị chặn: mọi liên kết nằm ở đó nên không luồng nào còn chạm bảng; trả rỗng, không lỗi.
    no_repo = list_access_flows(store, root, keep_file=lambda p: p != "src/repo.py")
    assert no_repo["status"] == "empty" and no_repo["reason"] == "no_links" and no_repo["flows"] == []

    # Tệp lược đồ bị chặn: bảng không còn nên không còn liên kết nào để dựng.
    no_schema = list_access_flows(store, root, keep_file=lambda p: not p.startswith("db/"))
    assert no_schema["status"] == "empty" and no_schema["tables"] == []
    assert "orders" not in str(no_schema)
    assert build_dfd(store, root, keep_file=lambda p: not p.startswith("db/"))["status"] == "empty"


def test_empty_project_reports_no_flows(tmp_path, index_project):
    root = tmp_path / "plain"
    root.mkdir()
    (root / "util.py").write_text("def helper():\n    return 1\n", encoding="utf-8")
    store, _, _ = index_project(root)
    listing = list_access_flows(store, root)
    assert (listing["status"], listing["reason"], listing["flows"], listing["tables"]) == ("empty", "no_flows", [], [])
    dfd = build_dfd(store, root)
    assert (dfd["status"], dfd["reason"], dfd["processes"], dfd["flows"]) == ("empty", "no_flows", [], [])


def test_schema_without_flows_reports_no_links(tmp_path, index_project):
    root = make_project(tmp_path, "linkless")
    for name in ("app.py", "service.py", "repo.py"):
        (root / "src" / name).write_text("def only(x):\n    return x\n", encoding="utf-8")
    store, _, _ = index_project(root)
    assert list_access_flows(store, root)["reason"] in {"no_flows", "no_links"}
    assert list_access_flows(store, root)["status"] == "empty"


def long_chain_project(tmp_path: Path, depth: int, tables: int) -> Path:
    """Một route gọi chuỗi `depth` hàm ở `depth` tệp khác nhau; hàm cuối chạm `tables` bảng."""
    root = tmp_path / f"chain-{depth}-{tables}"
    (root / "db").mkdir(parents=True)
    (root / "src").mkdir(parents=True)
    (root / "db" / "schema.sql").write_text("".join(f"CREATE TABLE public.items_{i:02d} (id int PRIMARY KEY);\n" for i in range(tables)), encoding="utf-8")
    (root / "src" / "app.py").write_text(
        "from fastapi import FastAPI\nfrom m0 import step0\n\napp = FastAPI()\n\n\n@app.get('/go')\ndef go():\n    return step0()\n",
        encoding="utf-8",
    )
    for i in range(depth):
        body = f"    return step{i + 1}()\n" if i < depth - 1 else "".join(
            f"    conn.execute(\"SELECT id FROM items_{t:02d}\")\n" for t in range(tables)
        ) + "    return 1\n"
        imports = f"from m{i + 1} import step{i + 1}\n\n\n" if i < depth - 1 else "\n"
        sig = f"def step{i}():\n" if i < depth - 1 else f"def step{i}(conn=None):\n"
        (root / "src" / f"m{i}.py").write_text(imports + sig + body, encoding="utf-8")
    return root


def test_compact_mode_respects_five_lifelines_and_twelve_messages(tmp_path, index_project):
    root = long_chain_project(tmp_path, depth=6, tables=4)
    store, _, _ = index_project(root)
    listing = list_access_flows(store, root)
    assert [f["name"] for f in listing["flows"]] == ["go"]
    flow_id = listing["flows"][0]["id"]

    compact = get_access_flow(store, root, flow_id)
    assert compact is not None
    assert compact["compact"] is True
    assert len(compact["lifelines"]) <= MAX_LIFELINES and len(compact["messages"]) <= MAX_MESSAGES
    # Quá 5 lifeline thì bảng gộp vào một lifeline CSDL, tên bảng nằm ở nhãn thông điệp.
    dbs = [life for life in compact["lifelines"] if life["kind"] == "db"]
    assert [life["id"] for life in dbs] == ["D"] and len(dbs[0]["tables"]) == 4
    assert {m["table_label"] for m in compact["messages"] if m["kind"] == "read"} == {"items_00", "items_01", "items_02", "items_03"}
    # Chuỗi gọi qua lifeline bị ẩn thu thành một mũi tên ghi rõ số bước ẩn.
    collapsed = [m for m in compact["messages"] if m["kind"] == "call" and m["collapsed"]]
    assert collapsed and all(m["collapsed"] >= 1 for m in collapsed)
    assert compact["stats"]["lifelines_shown"] == len(compact["lifelines"])
    ids = {life["id"] for life in compact["lifelines"]}
    assert all(m["from"] in ids and m["to"] in ids for m in compact["messages"])

    full = get_access_flow(store, root, flow_id, full=True)
    assert full is not None and full["compact"] is False
    assert len([life for life in full["lifelines"] if life["kind"] == "code"]) == 7
    assert [life["kind"] for life in full["lifelines"]].count("db") == 4
    assert len(full["messages"]) == full["stats"]["messages_total"] == 6 + 4  # 6 lời gọi (go → step0 … step4 → step5) + 4 lần đọc bảng
    assert not any(m["collapsed"] for m in full["messages"]) and full["truncated"] is False


def test_message_budget_truncates_with_a_hidden_count(tmp_path, index_project):
    root = long_chain_project(tmp_path, depth=2, tables=14)
    store, _, _ = index_project(root)
    flow_id = list_access_flows(store, root)["flows"][0]["id"]
    compact = get_access_flow(store, root, flow_id)
    assert compact is not None
    assert len(compact["messages"]) == MAX_MESSAGES and compact["truncated"] is True
    assert compact["stats"]["messages_hidden"] == compact["stats"]["messages_total"] - MAX_MESSAGES > 0
    full = get_access_flow(store, root, flow_id, full=True)
    assert full is not None and len(full["messages"]) == compact["stats"]["messages_total"] and full["truncated"] is False


def test_write_ops_uses_evidence_line_and_falls_back_to_w(tmp_path):
    (tmp_path / "w.py").write_text('conn.execute("DELETE FROM orders")\nsave(orders)\n', encoding="utf-8")
    ctx = Context({}, {}, [], _LineReader(tmp_path), set())

    def acc(subtype: str, line: int | None, file: str | None = "w.py") -> Access:
        return Access("db:public.orders", subtype, file, line, "EXTRACTED", 1.0)

    mixed = Context(
        {"db:public.orders": {"label": "orders"}, "db:public.customers": {"label": "customers"}},
        {}, [], _LineReader(tmp_path), set(),
    )
    (tmp_path / "mixed.py").write_text("cart.delete(); vendor.create()\n", encoding="utf-8")
    cart = Access("db:public.cart", "writes_table", "mixed.py", 1, "EXTRACTED", 1.0)
    vendor = Access("db:public.vendor", "writes_table", "mixed.py", 1, "EXTRACTED", 1.0)
    assert write_ops(mixed, cart) == ("D",)
    assert write_ops(mixed, vendor) == ("C",)

    assert write_ops(ctx, acc("reads_table", 1)) == ("R",)
    assert write_ops(ctx, acc("writes_table", 1)) == ("D",)
    assert write_ops(ctx, acc("writes_table", 2)) == ("W",)  # dòng không nhận ra → W
    assert write_ops(ctx, acc("writes_table", 99)) == ("W",)  # dòng ngoài tệp → W
    assert write_ops(ctx, acc("writes_table", 1, "missing.py")) == ("W",)  # tệp không đọc được → W
    assert write_ops(ctx, acc("migrates_table", 1)) == ()


def make_flow(**kw) -> Flow:
    base = dict(id=1, entry_pk=1, name="f", kind="route", detail=None, entry_file="src/a.py", entry_line=1, block=None, step_count=1, criticality=0.5, truncated=False)
    return Flow(**{**base, **kw})


def test_dfd_process_names_follow_feature_module():
    flows = [
        make_flow(id=1, entry_file="src/apps/orders/orders.controller.ts", block="src 6"),
        make_flow(id=2, entry_file="src/apps/payments/payments.controller.ts", block="src 6"),
        make_flow(id=3, entry_file="src/apps/auth/auth.controller.ts", block="auth"),
        make_flow(id=4, entry_file="src/apps/orders/x.controller.ts"),
        make_flow(id=5, entry_file="src/main.ts"),
        make_flow(id=6, entry_file=None),
    ]
    got = _assign_processes(flows)
    assert got[1] == ("proc:module:src/apps/orders", "orders", "module")
    assert got[2] == ("proc:module:src/apps/payments", "payments", "module")
    assert got[3] == ("proc:block:auth", "auth", "block")
    assert got[5] == ("proc:root", "", "root") and got[6] == ("proc:root", "", "root")


def test_dfd_dominant_module_is_not_mistaken_for_the_common_folder():
    files = [f"src/apps/orders/c{i}.controller.ts" for i in range(9)] + ["src/apps/auth/auth.controller.ts"]
    got = _assign_processes(make_flow(id=i, entry_file=f) for i, f in enumerate(files, 1))
    assert {v[1] for v in got.values()} == {"orders", "auth"}


def test_dfd_stray_module_outside_the_container_keeps_its_name():
    files = [f"src/apps/{m}/{m}.controller.ts" for m in ("orders", "auth", "carts", "users", "vendors")] + ["src/health/health.controller.ts"]
    got = _assign_processes(make_flow(id=i, entry_file=f) for i, f in enumerate(files, 1))
    assert [got[i][1] for i in range(1, 7)] == ["orders", "auth", "carts", "users", "vendors", "health"]


def test_dfd_named_block_mixing_two_modules_is_split():
    flows = [make_flow(id=1, entry_file="src/apps/orders/a.ts", block="checkout"), make_flow(id=2, entry_file="src/apps/payments/b.ts", block="checkout")]
    assert {v[2] for v in _assign_processes(flows).values()} == {"module"}


def test_dfd_flat_routes_use_file_stem():
    flows = [make_flow(id=i, entry_file=f"routes/{n}.routes.js") for i, n in enumerate(["orders", "users", "carts"], 1)]
    got = _assign_processes(flows)
    assert [got[i][1] for i in (1, 2, 3)] == ["orders", "users", "carts"]


def test_dfd_directions_follow_access_kind(tmp_path, index_project):
    root = make_project(tmp_path)
    store, _, _ = index_project(root)
    dfd = build_dfd(store, root)
    assert dfd["status"] == "ready"
    assert [(e["kind"], e["inferred"], e["flows"]) for e in dfd["externals"]] == [("route", True, 3)]
    assert len(dfd["processes"]) == 1 and dfd["processes"][0]["flows"] == 3
    edges = {(f["store"], f["direction"]): (f["ops"], f["flows"]) for f in dfd["flows"]}
    assert edges == {
        ("db:public.orders", "write"): (["C"], 1),
        ("db:public.customers", "write"): (["U"], 1),
        ("db:public.orders", "read"): (["R"], 2),
    }
    assert {s["label"] for s in dfd["stores"]} == {"orders", "customers"}
    assert dfd["stats"]["flows_with_access"] == 3 and dfd["stats"]["stores"] == 2
    assert [(e["from"], e["flows"]) for e in dfd["entries"]] == [("ext:route", 3)]


def test_esc_neutralises_mermaid_syntax():
    assert _esc('a;b#c<d>e"f%g\nh') == "a#59;b#35;c#60;d#62;e#34;f#37;g h"
    assert _esc(None) == ""
    # Một lượt: thực thể vừa sinh ra không bị thay lần nữa.
    assert "#35;35;" not in _esc("#")


def test_sequence_mermaid_is_valid_and_matches_the_diagram(tmp_path, index_project):
    root = make_project(tmp_path)
    store, _, _ = index_project(root)
    flow_id = by_name(list_access_flows(store, root))["place_order"]["id"]
    detail = get_access_flow(store, root, flow_id)
    assert detail is not None
    text = render_sequence_mermaid(detail, lang="en")
    assert text.splitlines()[0] == "sequenceDiagram"
    assert text.endswith("\n")
    assert "participant P0 as app" in text and "participant P3 as DB: orders" in text and "participant P4 as DB: customers" in text
    assert "P2->>P3: create (C)" in text and "P2->>P4: update (U)" in text
    assert "P0->>P1: place_order_service()" in text
    vi = render_sequence_mermaid(detail)
    assert "tạo (C)" in vi and "sửa (U)" in vi


def test_sequence_mermaid_cannot_inject_statements():
    evil = 'x"\nnote over P0: pwned; end #'
    detail = {
        "flow": {"name": evil},
        "lifelines": [
            {"id": "L0", "kind": "code", "label": evil, "file": None},
            {"id": "T:t", "kind": "db", "label": evil, "file": None, "tables": ["t"]},
        ],
        "messages": [
            {"index": 0, "kind": "call", "from": "L0", "to": "L0", "label": evil, "collapsed": 2, "ops": [], "table_label": None, "weak": False},
            {"index": 1, "kind": "write", "from": "L0", "to": "T:t", "label": "", "collapsed": 0, "ops": ["U"], "table_label": evil, "weak": True},
        ],
        "stats": {"messages_hidden": 3},
    }
    out = render_sequence_mermaid(detail)
    assert all(not line.startswith("note") for line in out.splitlines())
    assert out.count("\n") == len(out.splitlines())
    for line in out.splitlines()[1:]:
        assert line.startswith("    ")  # không dòng mới nào thoát khỏi thụt lề của câu lệnh
    assert "+2 bước ẩn" in out and "sửa (U) ~" in out and "còn ẩn 3 thông điệp" in out


def test_dfd_mermaid_shapes_and_direction(tmp_path, index_project):
    root = make_project(tmp_path)
    store, _, _ = index_project(root)
    dfd = build_dfd(store, root)
    text = render_dfd_mermaid(dfd, lang="en")
    lines = text.splitlines()
    assert lines[0] == "flowchart LR"
    # Mọi điểm vào nằm ở `src/app.py` nên chỉ có tiến trình gốc: nhãn engine để rỗng, Mermaid tự đặt "Project root".
    assert [(p["id"], p["label"]) for p in dfd["processes"]] == [("proc:root", "")]
    assert 'E0["HTTP client"]' in text and 'P0(["Project root"])' in text
    assert 'S0[("public.customers")]' in text and 'S1[("public.orders")]' in text
    assert "E0 --> P0" in text
    assert 'S1 -->|"read (R)"| P0' in text  # đọc: kho → tiến trình
    assert 'P0 -->|"create (C)"| S1' in text and 'P0 -->|"update (U)"| S0' in text  # ghi: tiến trình → kho


def test_dfd_cap_keeps_busiest_processes_and_stores():
    procs = [{"id": f"proc:{i}", "label": f"p{i}", "source": "block", "flows": 100 - i, "tables": 1, "kinds": ["route"]} for i in range(MAX_PROCESSES + 3)]
    stores = [{"id": f"db:s{i}", "label": f"s{i}", "full_name": f"public.s{i}", "schema": "public", "kind": "table"} for i in range(MAX_STORES + 5)]
    flows = [
        {"id": f"{p['id']}>{s['id']}", "process": p["id"], "store": s["id"], "direction": "read", "flows": 1 + (i % 3), "ops": ["R"], "ref_count": 1, "refs": [], "weak": False}
        for i, (p, s) in enumerate(zip(procs * 3, stores * 2, strict=False))
    ]
    dfd = {"processes": procs, "stores": stores, "flows": flows, "entries": [{"from": "ext:route", "to": p["id"], "flows": 1} for p in procs], "externals": [{"id": "ext:route", "kind": "route", "flows": 1, "inferred": True}]}
    view = cap_dfd(dfd)
    assert len(view["processes"]) == MAX_PROCESSES and len(view["stores"]) <= MAX_STORES
    assert {f["process"] for f in view["flows"]} <= {p["id"] for p in view["processes"]}
    assert {f["store"] for f in view["flows"]} <= {s["id"] for s in view["stores"]}
    assert len(view["entries"]) == MAX_PROCESSES
    text = render_dfd_mermaid({**dfd, "stats": {}}, lang="en")
    assert f"showing {MAX_PROCESSES}/{len(procs)} processes" in text
    assert "%% showing" in text


def test_export_flow_mermaid_writes_a_file(tmp_path):
    out = tmp_path / "out"
    out.mkdir()
    res = export_flow_mermaid("flowchart LR\n", "My Shop", kind="mermaid-dfd", tables=2, out_dir=out)
    assert Path(res["path"]).name == "my-shop-dfd.mmd" and Path(res["path"]).read_text(encoding="utf-8") == "flowchart LR\n"
    assert (res["format"], res["tables"], res["files"], res["content"]) == ("mermaid-dfd", 2, [res["path"]], "flowchart LR\n")
    seq = export_flow_mermaid("sequenceDiagram\n", "My Shop", kind="mermaid-seq", tables=1, flow_id=7, out_dir=out)
    assert Path(seq["path"]).name == "my-shop-flow-7.mmd"
    mem = export_flow_mermaid("x\n", "My Shop", kind="mermaid-dfd", tables=0)
    assert mem["path"] == "" and mem["files"] == [] and mem["content"] == "x\n"


def test_module_constants_match_the_plan():
    assert (access_flows.MAX_LIFELINES, access_flows.MAX_MESSAGES) == (5, 12)


def test_weak_links_are_flagged_on_messages_and_dfd(tmp_path, index_project):
    root = make_project(tmp_path)
    store, _, _ = index_project(root)
    # Liên kết chỉ khớp theo tên có điểm thấp hơn ngưỡng: hạ điểm các liên kết tới `customers` để mô phỏng.
    store.conn.execute(
        "UPDATE canh SET diem_tin_cay = 0.5 WHERE loai_canh = 'REFERENCES' AND ma_nut_dich ="
        " (SELECT ma_nut FROM nut WHERE loai_nut = 'table' AND nhan = 'customers')"
    )
    flow_id = by_name(list_access_flows(store, root))["place_order"]["id"]
    detail = get_access_flow(store, root, flow_id)
    assert detail is not None
    assert {m["table_label"]: m["weak"] for m in detail["messages"] if m["kind"] == "write"} == {"orders": False, "customers": True}
    assert all(m["weak"] is False for m in detail["messages"] if m["kind"] == "call")
    assert {(f["store"], f["weak"]) for f in build_dfd(store, root)["flows"] if f["direction"] == "write"} == {
        ("db:public.orders", False),
        ("db:public.customers", True),
    }
    assert "sửa (U) ~" in render_sequence_mermaid(detail)
    dfd_text = render_dfd_mermaid(build_dfd(store, root))
    assert 'update (U) ~"' not in dfd_text  # mặc định tiếng Việt
    assert '"sửa (U) ~"' in dfd_text and '"tạo (C)"' in dfd_text


def test_list_is_ordered_by_criticality_and_cut_at_the_cap(tmp_path, index_project, monkeypatch):
    root = make_project(tmp_path)
    store, _, _ = index_project(root)
    # Đặt điểm rõ ràng: cao nhất trước, bằng điểm thì theo tên.
    for name, score in (("export_orders", 0.9), ("list_orders", 0.5), ("place_order", 0.5)):
        store.conn.execute("UPDATE luong SET diem = ? WHERE ten = ?", (score, name))
    flows = list_access_flows(store, root)["flows"]
    assert [f["name"] for f in flows] == ["export_orders", "list_orders", "place_order"]
    monkeypatch.setattr(access_flows, "MAX_LISTED_FLOWS", 2)
    cut = list_access_flows(store, root)
    assert cut["truncated"] is True and [f["id"] for f in cut["flows"]] == [f["id"] for f in flows[:2]]
    # Phần bị cắt chỉ là danh sách hiển thị: số liệu và bảng vẫn tính mọi luồng chạm bảng.
    assert cut["stats"]["flows_with_access"] == 3
    assert {t["label"] for t in cut["tables"]} == {"orders", "customers"}


def test_f7_collapsed_call_keeps_the_real_caller_file_and_line(tmp_path: Path, index_project):
    root = long_chain_project(tmp_path, depth=6, tables=1)
    store, _, _ = index_project(root)
    flow_id = list_access_flows(store, root)["flows"][0]["id"]
    compact = get_access_flow(store, root, flow_id)
    full = get_access_flow(store, root, flow_id, full=True)
    assert compact is not None and full is not None

    def call_to(detail: dict, label: str) -> dict:
        return next(m for m in detail["messages"] if m["kind"] == "call" and m["label"] == label)

    compact_step5 = call_to(compact, "step5()")
    full_step5 = call_to(full, "step5()")
    assert (compact_step5["file"], compact_step5["line"]) == ("src/m4.py", 5)
    assert (compact_step5["file"], compact_step5["line"]) == (full_step5["file"], full_step5["line"])
    assert compact_step5["collapsed"] >= 1
    # Giới hạn hiển thị không đổi.
    assert len(compact["lifelines"]) <= MAX_LIFELINES and len(compact["messages"]) <= MAX_MESSAGES


BRANCH_SCHEMA = """
CREATE TABLE public.orders (id uuid PRIMARY KEY);
"""

BRANCH_APP = """\
from fastapi import FastAPI
from branch_a import from_a
from branch_b import from_b

app = FastAPI()


@app.get("/both")
def both():
    return from_a() + from_b()
"""

BRANCH_A = """\
from repo_a import delete_orders


def from_a():
    return delete_orders()
"""

BRANCH_B = """\
from repo_b import read_orders


def from_b():
    return read_orders()
"""

BRANCH_REPO_A = """\
def delete_orders(conn=None):
    conn.execute("DELETE FROM orders")
"""

BRANCH_REPO_B = """\
def read_orders(conn=None):
    return conn.execute("SELECT id FROM orders").fetchall()
"""


def branch_project(tmp_path: Path) -> Path:
    root = tmp_path / "branches"
    for sub in ("db", "src"):
        (root / sub).mkdir(parents=True)
    (root / "db" / "schema.sql").write_text(BRANCH_SCHEMA, encoding="utf-8")
    (root / "src" / "app.py").write_text(BRANCH_APP, encoding="utf-8")
    (root / "src" / "branch_a.py").write_text(BRANCH_A, encoding="utf-8")
    (root / "src" / "branch_b.py").write_text(BRANCH_B, encoding="utf-8")
    (root / "src" / "repo_a.py").write_text(BRANCH_REPO_A, encoding="utf-8")
    (root / "src" / "repo_b.py").write_text(BRANCH_REPO_B, encoding="utf-8")
    return root


def test_f8_summary_and_detail_share_the_post_policy_step_set(tmp_path: Path, index_project):
    root = branch_project(tmp_path)
    store, _, _ = index_project(root)
    flow_id = list_access_flows(store, root)["flows"][0]["id"]
    def blocked(path: str) -> bool:
        return path not in {"src/branch_a.py", "src/repo_a.py"}

    detail = get_access_flow(store, root, flow_id, keep_file=blocked)
    assert detail is not None
    # Nhánh bị quyền loại không còn nhưng nhánh còn lại vẫn truy cập DB.
    assert detail["flow"]["tables"] == ["db:public.orders"]
    assert detail["flow"]["steps"] == detail["stats"]["steps_total"]
    assert detail["stats"]["steps_filtered"] > 0
    # Bước chỉ thu gọn/ẩn để vẽ nằm ở messages_hidden, không trộn vào steps_filtered.
    assert detail["stats"]["messages_hidden"] >= 0

    listing = list_access_flows(store, root, keep_file=blocked)
    summary = next(f for f in listing["flows"] if f["id"] == flow_id)
    assert summary["steps"] == detail["stats"]["steps_total"]

    # Chặn nốt nhánh còn lại → luồng biến mất thay vì hiện số bước ảo.
    assert get_access_flow(store, root, flow_id, keep_file=lambda p: p not in {
        "src/branch_a.py", "src/repo_a.py", "src/branch_b.py", "src/repo_b.py",
    }) is None


SAME_LINE_SCHEMA = """
CREATE TABLE public.cart (id uuid PRIMARY KEY);
CREATE TABLE public.vendor (id uuid PRIMARY KEY);
"""

SAME_LINE_APP = """\
from fastapi import FastAPI
from service import mixed

app = FastAPI()


@app.post("/mixed")
def mixed_route():
    return mixed()
"""

SAME_LINE_SERVICE = """\
from repo import mixed_ops


def mixed():
    return mixed_ops()
"""

SAME_LINE_REPO = """\
def mixed_ops(cart=None, vendor=None):
    cart.delete(); vendor.create()
"""


def test_f4_sequence_and_dfd_keep_each_table_operation_on_a_shared_line(tmp_path: Path, index_project):
    """F4: cùng dòng `cart.delete(); vendor.create()` → Sequence và DFD cũng tách Cart=D, Vendor=C."""
    from nexgraph_engine.analysis.db.dfd import build_dfd

    root = tmp_path / "same_line"
    for sub in ("db", "src"):
        (root / sub).mkdir(parents=True)
    (root / "db" / "schema.sql").write_text(SAME_LINE_SCHEMA, encoding="utf-8")
    (root / "src" / "app.py").write_text(SAME_LINE_APP, encoding="utf-8")
    (root / "src" / "service.py").write_text(SAME_LINE_SERVICE, encoding="utf-8")
    (root / "src" / "repo.py").write_text(SAME_LINE_REPO, encoding="utf-8")
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"

    listing = list_access_flows(store, root)
    flow = by_name(listing)["mixed_route"]
    detail = get_access_flow(store, root, flow["id"])
    assert detail is not None
    writes = {
        str(message["table_label"]): message["ops"]
        for message in detail["messages"]
        if message["kind"] == "write"
    }
    assert writes == {"cart": ["D"], "vendor": ["C"]}, writes

    dfd = build_dfd(store, root)
    ops_by_store = {
        (item["store"], item["direction"]): item["ops"]
        for item in dfd["flows"]
    }
    assert ops_by_store[("db:public.cart", "write")] == ["D"], ops_by_store
    assert ops_by_store[("db:public.vendor", "write")] == ["C"], ops_by_store

    from nexgraph_engine.analysis.export.db_flow_mermaid import render_dfd_mermaid, render_sequence_mermaid

    sequence = render_sequence_mermaid(detail, lang="vi")
    assert "D" in sequence and "C" in sequence
    mermaid_dfd = render_dfd_mermaid(dfd, lang="vi")
    assert "cart" in mermaid_dfd and "vendor" in mermaid_dfd


def test_g026_e04_access_flow_tracks_operation_source_transactions_and_schema(tmp_path: Path, index_project):
    """E04: thông điệp luồng mang `source`, `dynamic_sql`, tóm tắt mang `transactions`, và giữ ranh giới schema."""
    root = tmp_path / "e04_flow"
    for sub in ("db", "src"):
        (root / sub).mkdir(parents=True)
    (root / "db" / "schema.sql").write_text(
        "CREATE TABLE public.orders (id uuid PRIMARY KEY, status text);\n"
        "CREATE TABLE billing.orders (id uuid PRIMARY KEY, total int);\n",
        encoding="utf-8",
    )
    (root / "src" / "app.py").write_text(
        "from fastapi import FastAPI\nfrom repo import pay_order\n\napp = FastAPI()\n\n\n"
        "@app.post('/pay')\ndef pay(session, oid):\n    return pay_order(session, oid)\n",
        encoding="utf-8",
    )
    (root / "src" / "repo.py").write_text(
        "def pay_order(session, oid):\n"
        "    with session.begin():\n"
        "        session.execute(\"UPDATE public.orders SET status = 'paid' WHERE id = ?\", (oid,))\n"
        "        return session.execute(f\"SELECT id FROM billing.orders WHERE id = '{oid}'\").fetchall()\n",
        encoding="utf-8",
    )
    store, res, _ = index_project(root)
    assert res.state == "hoan_tat"

    listing = list_access_flows(store, root)
    flow = by_name(listing)["pay"]
    assert len(flow["transactions"]) == 1
    assert flow["transactions"][0]["kind"] == "session"
    assert (flow["transactions"][0]["line_start"], flow["transactions"][0]["line_end"]) == (2, 4)

    detail = get_access_flow(store, root, flow["id"])
    assert detail is not None
    db_msgs = [m for m in detail["messages"] if m["kind"] in ("read", "write")]
    assert {(m["table"], m["source"], m["dynamic_sql"]) for m in db_msgs} == {
        ("db:public.orders", "sql", False),
        ("db:billing.orders", "raw_dynamic", True),
    }
