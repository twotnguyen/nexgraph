"""Kiểm thử nhận diện điểm vào mở rộng cho 5 framework trong `analysis/flows/entry.py` (W4.4)."""
from __future__ import annotations

import threading
from pathlib import Path

from nexgraph_engine.analysis.flows.entry import detect_entry_points
from nexgraph_engine.core.schema.db import open_graph_db
from nexgraph_engine.pipeline.legacy_indexer import Indexer
from nexgraph_engine.storage.store.graph_store import GraphStore


def test_detect_entry_points_nextjs_and_express(tmp_path: Path) -> None:
    (tmp_path / "app" / "api" / "orders").mkdir(parents=True)
    (tmp_path / "app" / "api" / "orders" / "route.ts").write_text(
        """
function loadOrders() { return []; }
export async function GET() {
  return loadOrders();
}
""",
        encoding="utf-8",
    )
    (tmp_path / "app" / "actions.ts").write_text(
        """'use server';
function persist() { return true; }
export async function saveProfile() {
  return persist();
}
""",
        encoding="utf-8",
    )
    (tmp_path / "express_app.ts").write_text(
        """
function helper() { return 1; }
function handleHealth(req: any, res: any) { return helper(); }
export function mount(app: any) {
  app.get('/health', handleHealth);
}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    store.init_project("framework_entry_test", has_git=False)
    Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()

    entries = detect_entry_points(conn, tmp_path)
    by_label = {e.label.removesuffix("()"): e for e in entries}
    assert by_label["GET"].kind == "route"
    assert by_label["saveProfile"].kind == "route"
    assert by_label["handleHealth"].kind == "route"


def test_detect_entry_points_nestjs_and_fastapi(tmp_path: Path) -> None:
    (tmp_path / "service.py").write_text(
        """
def fetch_item():
    return {"ok": True}

@router.get("/items")
def list_items():
    return fetch_item()
""",
        encoding="utf-8",
    )
    (tmp_path / "users.controller.ts").write_text(
        """
function queryUsers() { return []; }

@Controller('users')
export class UsersController {
  @Post('create')
  createUser() {
    return queryUsers();
  }
}
""",
        encoding="utf-8",
    )

    conn = open_graph_db(tmp_path / "g.db")
    store = GraphStore(conn)
    store.init_project("framework_entry_test", has_git=False)
    Indexer(store, tmp_path, on_progress=lambda _e: None, cancel=threading.Event()).run()

    entries = detect_entry_points(conn, tmp_path)
    by_label = {e.label.removesuffix("()"): e for e in entries}
    assert by_label["list_items"].kind == "route"
    assert by_label["createUser"].kind == "route"
