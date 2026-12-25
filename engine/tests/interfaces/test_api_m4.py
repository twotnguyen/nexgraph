"""Kiểm thử API HTTP cho các route M4 (`/git/hotspots`, `/study`, `/study/progress`, `/report/bundle`)."""
from __future__ import annotations

import base64
import io
import json
import re
import sqlite3
import subprocess
import time
import uuid
import zipfile
from pathlib import Path
from xml.etree import ElementTree

import pytest
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient

from nexgraph_engine.analysis.query.model_view import MODEL_AUDIENCE_HEADER
from nexgraph_engine.interfaces.api import (
    routes_arch,
    routes_changes,
    routes_m4,
    routes_projects,
    routes_prs,
    routes_query,
    routes_verify,
    routes_workspace,
)
from nexgraph_engine.interfaces.api.errors import ApiError, error_response
from nexgraph_engine.interfaces.api.services import Services


def _write(root: Path, rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


def _git(root: Path, *args: str, name: str = "Alice", email: str = "alice@example.com") -> str:
    proc = subprocess.run(
        ["git", "-c", f"user.name={name}", "-c", f"user.email={email}", *args],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    return proc.stdout.strip()


def _build_test_app(*, services: Services | None = None, app_db: Path | None = None) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    if services is not None:
        app.state.services = services
    if app_db is not None:
        app.state.app_db = app_db

    @app.exception_handler(ApiError)
    async def _api_error(_: Request, exc: ApiError):
        return error_response(exc.status, exc.code, exc.message)

    @app.exception_handler(RequestValidationError)
    async def _validation(_: Request, exc: RequestValidationError):
        first = exc.errors()[0] if exc.errors() else {}
        where = ".".join(str(p) for p in first.get("loc", ())[1:]) or "request"
        return error_response(400, "bad_param", f"Tham số không hợp lệ ({where}): {first.get('msg', '')}")

    if services is not None:
        app.include_router(routes_projects.router)
    app.include_router(routes_workspace.router)
    app.include_router(routes_arch.router)
    app.include_router(routes_changes.router)
    app.include_router(routes_prs.router)
    app.include_router(routes_query.router)
    app.include_router(routes_verify.router)
    app.include_router(routes_m4.router)
    return app


class _M4Api:
    def __init__(self, client: TestClient, app: FastAPI) -> None:
        self.client = client
        self.app = app

    def open_and_index(self, root: Path) -> str:
        opened = self.client.post("/v1/projects", json={"path": str(root)})
        assert opened.status_code == 200, opened.text
        pid = str(opened.json()["project_id"])
        started = self.client.post(f"/v1/projects/{pid}/index")
        assert started.status_code == 202, started.text
        job_id = started.json()["job_id"]
        deadline = time.time() + 30
        while time.time() < deadline:
            job = self.client.get(f"/v1/jobs/{job_id}").json()
            if job["state"] in ("done", "error", "cancelled"):
                assert job["state"] == "done", job
                return pid
            time.sleep(0.02)
        raise AssertionError("index job timed out")


@pytest.fixture
def m4_api(tmp_path: Path):
    services = Services(tmp_path / "appdata")
    app = _build_test_app(services=services)
    client = TestClient(app)
    yield _M4Api(client, app)
    services.shutdown()


def _create_git_fullstack_repo(root: Path) -> None:
    root.mkdir(parents=True, exist_ok=True)
    _git(root, "init")

    _write(
        root,
        "db/schema.sql",
        "CREATE TABLE public.orders (id uuid PRIMARY KEY, total integer NOT NULL);\n",
    )
    _write(
        root,
        "src/app.py",
        (
            "from fastapi import FastAPI\n"
            "from src.service import OrderService\n\n"
            "app = FastAPI()\n\n"
            "@app.post('/orders')\n"
            "def create_order_route(payload):\n"
            "    return OrderService().place_order(payload)\n"
        ),
    )
    _write(
        root,
        "src/service.py",
        (
            "class OrderService:\n"
            '    """Dịch vụ xử lý đơn hàng."""\n\n'
            "    def place_order(self, payload):\n"
            "        return payload\n"
        ),
    )
    _write(root, ".env", "SUPER_SECRET_TOKEN=DO_NOT_LEAK_ENV\n")
    _write(
        root,
        "src/excluded_vault.py",
        (
            "class ExcludedVault:\n"
            '    """Lớp bí mật bị loại bởi gitignore."""\n\n'
            "    def secret(self):\n"
            "        return 'EXCLUDED_SECRET'\n"
        ),
    )
    _git(
        root,
        "add",
        "db/schema.sql",
        "src/app.py",
        "src/service.py",
        ".env",
        "src/excluded_vault.py",
    )
    _git(root, "commit", "-m", "feat: initial order service", name="Alice", email="alice@example.com")

    _write(
        root,
        "src/app.py",
        (
            "from fastapi import FastAPI\n"
            "from src.service import OrderService\n\n"
            "app = FastAPI()\n\n"
            "@app.post('/orders')\n"
            "def create_order_route(payload):\n"
            "    return OrderService().place_order(payload)\n\n"
            "def main():\n"
            "    return create_order_route({'id': '1'})\n"
        ),
    )
    _write(root, "Nhóm 8/tài_liệu.py", "def chao():\n    return 'xin chào'\n")
    _write(
        root,
        "src/excluded_vault.py",
        (
            "class ExcludedVault:\n"
            "    def secret(self):\n"
            "        return 'EXCLUDED_SECRET_V2'\n"
        ),
    )
    _git(root, "add", "src/app.py", "Nhóm 8/tài_liệu.py", "src/excluded_vault.py")
    _git(root, "commit", "-m", "feat: add main & unicode module", name="Bob", email="bob@example.com")


def test_git_hotspots_git_and_non_git_and_validation(m4_api: _M4Api, tmp_path: Path) -> None:
    # 1. Non-Git repo trả trạng thái rỗng chuẩn
    plain_root = tmp_path / "plain_repo"
    _write(plain_root, "src/main.py", "def run():\n    return 1\n")
    plain_pid = m4_api.open_and_index(plain_root)

    empty_res = m4_api.client.get(f"/v1/projects/{plain_pid}/git/hotspots")
    assert empty_res.status_code == 200, empty_res.text
    assert empty_res.json()["has_git"] is False
    assert empty_res.json()["hotspots"] == []
    assert empty_res.json()["timeline"] == []
    assert empty_res.json()["stats"]["commits"] == 0

    # 2. Git repo thực có hotspots, Unicode, bus factor, max_commits và lọc .env
    git_root = tmp_path / "Nhóm 8_GitRepo"
    _create_git_fullstack_repo(git_root)
    git_pid = m4_api.open_and_index(git_root)

    res_vi = m4_api.client.get(f"/v1/projects/{git_pid}/git/hotspots", params={"max_commits": 50, "lang": "vi"})
    assert res_vi.status_code == 200, res_vi.text
    data_vi = res_vi.json()
    assert data_vi["has_git"] is True
    assert data_vi["stats"]["commits"] == 2
    assert data_vi["stats"]["contributors"] == 2
    hotspot_files = [h["file"] for h in data_vi["hotspots"]]
    assert "src/app.py" in hotspot_files
    assert "Nhóm 8/tài_liệu.py" in hotspot_files
    # .env bị SourcePolicy chặn ngay cả ở chế độ user thường
    assert ".env" not in json.dumps(data_vi, ensure_ascii=False)
    assert "DO_NOT_LEAK_ENV" not in json.dumps(data_vi, ensure_ascii=False)

    # max_commits = 1 giới hạn timeline còn 1 commit mới nhất
    res_one = m4_api.client.get(f"/v1/projects/{git_pid}/git/hotspots", params={"max_commits": 1, "lang": "en"})
    assert res_one.status_code == 200, res_one.text
    assert len(res_one.json()["timeline"]) == 1

    # scope & window filter
    res_scoped = m4_api.client.get(
        f"/v1/projects/{git_pid}/git/hotspots",
        params={"scope": "src", "window": "all", "lang": "vi"},
    )
    assert res_scoped.status_code == 200, res_scoped.text
    assert res_scoped.json()["scope"] == "src"
    assert res_scoped.json()["window"] == "all"
    assert all(h["file"].startswith("src/") for h in res_scoped.json()["hotspots"])

    # Validation & unknown project
    assert m4_api.client.get(f"/v1/projects/{git_pid}/git/hotspots", params={"max_commits": 0}).status_code == 400
    assert m4_api.client.get(f"/v1/projects/{git_pid}/git/hotspots", params={"max_commits": 2001}).status_code == 400
    assert m4_api.client.get(f"/v1/projects/{git_pid}/git/hotspots", params={"lang": "fr"}).status_code == 400
    unknown = str(uuid.uuid4())
    assert m4_api.client.get(f"/v1/projects/{unknown}/git/hotspots").status_code == 404


def test_source_policy_redacts_excluded_files_in_hotspots_and_study(
    m4_api: _M4Api, tmp_path: Path
) -> None:
    root = tmp_path / "policy_repo"
    _create_git_fullstack_repo(root)
    pid = m4_api.open_and_index(root)

    # Lưu tiến độ trước khi gọi model audience để chứng minh GET /study cho model không rò app.db
    prog_res = m4_api.client.put(
        f"/v1/projects/{pid}/study/progress",
        json={"stage_id": "tong_quan", "status": "da_hieu", "quiz_score": 90},
    )
    assert prog_res.status_code == 200, prog_res.text
    assert prog_res.json()["understood_pct"] == 20.0

    # Trước khi thêm .gitignore: user thường thấy src/excluded_vault.py trong hotspots, nhưng .env luôn bị chặn
    user_hs_before = json.dumps(m4_api.client.get(f"/v1/projects/{pid}/git/hotspots").json(), ensure_ascii=False)
    assert "src/excluded_vault.py" in user_hs_before
    assert ".env" not in user_hs_before

    # Thêm .gitignore sau khi lập chỉ mục để kiểm chứng SourcePolicy lọc động
    _write(root, ".gitignore", ".env\nsrc/excluded_vault.py\n")

    user_study = m4_api.client.get(f"/v1/projects/{pid}/study").json()
    assert user_study["progress"]["understood_pct"] == 20.0
    assert "ExcludedVault" in json.dumps(user_study, ensure_ascii=False)

    # Model audience: ẩn hoàn toàn .env và src/excluded_vault.py trên cả /git/hotspots và /study,
    # đồng thời /study KHÔNG đọc app.db cá nhân của người dùng.
    hdr = {MODEL_AUDIENCE_HEADER: "model"}
    for endpoint in ("/git/hotspots", "/study"):
        resp = m4_api.client.get(f"/v1/projects/{pid}{endpoint}", headers=hdr)
        assert resp.status_code == 200, (endpoint, resp.text)
        dump = json.dumps(resp.json(), ensure_ascii=False)
        for secret in (".env", "DO_NOT_LEAK_ENV", "excluded_vault", "ExcludedVault", "EXCLUDED_SECRET"):
            assert secret not in dump, (endpoint, secret)

    model_study = m4_api.client.get(f"/v1/projects/{pid}/study", headers=hdr).json()
    assert model_study["progress"]["understood_pct"] == 0.0
    assert all(s["status"] == "chua_hoc" and s["quiz_score"] is None for s in model_study["stages"])
    assert any(g["term"] == "OrderService" for g in model_study["glossary"])


def test_study_progress_persistence_validation_and_for_model_403(
    m4_api: _M4Api, tmp_path: Path
) -> None:
    root = tmp_path / "study_repo"
    _write(root, "db/schema.sql", "CREATE TABLE users (id integer PRIMARY KEY);\n")
    _write(root, "src/main.py", "def main():\n    return 42\n")
    pid = m4_api.open_and_index(root)

    # Ban đầu 0%
    initial_study = m4_api.client.get(f"/v1/projects/{pid}/study", params={"lang": "en"})
    assert initial_study.status_code == 200, initial_study.text
    assert initial_study.json()["lang"] == "en"
    assert initial_study.json()["progress"]["understood_pct"] == 0.0
    assert [s["id"] for s in initial_study.json()["stages"]] == [
        "tong_quan", "diem_vao", "luong_chinh", "du_lieu", "nang_cao"
    ]

    # Lưu 2 chặng -> 40.0%
    r1 = m4_api.client.put(
        f"/v1/projects/{pid}/study/progress",
        json={"stage_id": "tong_quan", "status": "da_hieu", "quiz_score": 100},
    )
    assert r1.status_code == 200, r1.text
    assert r1.json()["understood_pct"] == 20.0
    assert len(r1.json()["items"]) == 1

    r2 = m4_api.client.put(
        f"/v1/projects/{pid}/study/progress",
        json={"stage_id": "diem_vao", "status": "da_hieu", "quiz_score": 80},
    )
    assert r2.status_code == 200, r2.text
    assert r2.json()["understood_pct"] == 40.0
    assert len(r2.json()["items"]) == 2

    r3 = m4_api.client.put(
        f"/v1/projects/{pid}/study/progress",
        json={"stage_id": "luong_chinh", "status": "dang_hoc"},
    )
    assert r3.status_code == 200, r3.text
    assert r3.json()["understood_pct"] == 40.0
    assert r3.json()["in_progress_stages"] == 1

    # Bền vững qua GET /study và qua remove + reopen dự án
    assert m4_api.app.state.services.registry.remove(pid) is True
    reopened_pid = m4_api.client.post("/v1/projects", json={"path": str(root)}).json()["project_id"]
    assert reopened_pid == pid

    persisted_study = m4_api.client.get(f"/v1/projects/{pid}/study").json()
    assert persisted_study["progress"] == {
        "total_stages": 5,
        "completed_stages": 2,
        "in_progress_stages": 1,
        "understood_pct": 40.0,
    }
    by_stage = {s["id"]: s for s in persisted_study["stages"]}
    assert by_stage["tong_quan"]["status"] == "da_hieu"
    assert by_stage["tong_quan"]["quiz_score"] == 100
    assert by_stage["diem_vao"]["quiz_score"] == 80
    assert by_stage["luong_chinh"]["status"] == "dang_hoc"
    assert by_stage["luong_chinh"]["quiz_score"] is None

    # Model audience bị từ chối 403 protected_source trên PUT /study/progress & GET /report/bundle
    hdr = {MODEL_AUDIENCE_HEADER: "model"}
    for method, url, body in (
        ("PUT", f"/v1/projects/{pid}/study/progress", {"stage_id": "tong_quan", "status": "da_hieu"}),
        ("GET", f"/v1/projects/{pid}/report/bundle", None),
        ("GET", f"/v1/projects/{pid}/report/bundle?format=docx", None),
    ):
        denied = m4_api.client.request(method, url, headers=hdr, json=body)
        assert denied.status_code == 403, f"{method} {url}: {denied.text}"
        assert denied.json()["error"]["code"] == "protected_source"

    # Validation payload sai
    bad_cases = [
        {"stage_id": "   ", "status": "da_hieu"},
        {"stage_id": "tong_quan", "status": "invalid_status"},
        {"stage_id": "tong_quan", "status": "da_hieu", "quiz_score": 101},
        {"stage_id": "tong_quan", "status": "da_hieu", "quiz_score": -1},
        {"stage_id": "tong_quan", "status": "da_hieu", "quiz_score": True},
    ]
    for payload in bad_cases:
        bad = m4_api.client.put(f"/v1/projects/{pid}/study/progress", json=payload)
        assert bad.status_code == 400, (payload, bad.text)
        assert bad.json()["error"]["code"] == "bad_param"

    unknown = str(uuid.uuid4())
    assert (
        m4_api.client.put(
            f"/v1/projects/{unknown}/study/progress",
            json={"stage_id": "tong_quan", "status": "da_hieu"},
        ).status_code
        == 404
    )


def test_report_bundle_html_and_docx_with_pins_and_source_policy(
    m4_api: _M4Api, tmp_path: Path
) -> None:
    root = tmp_path / "bundle_repo"
    _write(root, "db/schema.sql", "CREATE TABLE orders (id integer PRIMARY KEY);\n")
    _write(root, "src/app.py", "def handle():\n    return 'ok'\n")
    _write(root, ".env", "BUNDLE_SECRET=NEVER_IN_BUNDLE\n")
    _write(root, "src/hidden_secret.py", "def secret_fn():\n    return 'HIDDEN'\n")
    pid = m4_api.open_and_index(root)
    _write(root, ".gitignore", ".env\nsrc/hidden_secret.py\n")

    # 1. Bundle khi chưa có mục ghim nào
    empty_html = m4_api.client.get(f"/v1/projects/{pid}/report/bundle")
    assert empty_html.status_code == 200, empty_html.text
    eh = empty_html.json()
    assert eh["format"] == "html"
    assert eh["filename"].endswith(".html")
    assert eh["pins_count"] == 0
    assert eh["content_base64"] is None
    assert "<!DOCTYPE html>" in eh["content"]

    # 2. Ghim 2 mục vào app.db qua /report/pinned
    pin1 = m4_api.client.post(
        f"/v1/projects/{pid}/report/pinned",
        json={
            "view_id": "api",
            "title": "Danh sách API <script>alert(1)</script>",
            "kind": "table",
            "data": {
                "columns": ["Method", "Path"],
                "rows": [["GET", "/orders"], ["POST", "/orders"]],
            },
        },
    )
    assert pin1.status_code == 200, pin1.text
    pin2 = m4_api.client.post(
        f"/v1/projects/{pid}/report/pinned",
        json={
            "view_id": "c4",
            "title": "Sơ đồ C4",
            "kind": "diagram",
            "data": {"mermaid": "graph TD\n  Client --> API"},
        },
    )
    assert pin2.status_code == 200, pin2.text

    # 3. Xuất HTML tổng hợp
    html_res = m4_api.client.get(
        f"/v1/projects/{pid}/report/bundle",
        params={"format": "html", "title": "Báo cáo <M4> & Kiến trúc", "lang": "vi"},
    )
    assert html_res.status_code == 200, html_res.text
    hb = html_res.json()
    assert hb["format"] == "html"
    assert hb["pins_count"] == 2
    assert hb["content_base64"] is None
    html_str = hb["content"]
    assert '<meta http-equiv="Content-Security-Policy"' in html_str
    assert not re.search(r"https?://", html_str, re.IGNORECASE)
    assert "<script" not in html_str.lower()
    assert "&lt;script&gt;alert(1)&lt;/script&gt;" in html_str
    assert "Báo cáo &lt;M4&gt; &amp; Kiến trúc" in html_str
    assert "/orders" in html_str
    assert "Client --&gt; API" in html_str
    # Kiểm tra SourcePolicy: chỉ 2 tệp hợp lệ (db/schema.sql, src/app.py), không tính .env & hidden_secret.py
    assert "<tr><th>Tệp nguồn</th><td>2</td></tr>" in html_str

    # 4. Xuất DOCX tổng hợp + kiểm chứng zipfile OOXML
    docx_res = m4_api.client.get(
        f"/v1/projects/{pid}/report/bundle",
        params={"format": "docx", "title": "Audit & Report <M4>", "lang": "en"},
    )
    assert docx_res.status_code == 200, docx_res.text
    db_json = docx_res.json()
    assert db_json["format"] == "docx"
    assert db_json["filename"].endswith(".docx")
    assert db_json["content"] is None
    assert db_json["pins_count"] == 2
    assert isinstance(db_json["content_base64"], str) and len(db_json["content_base64"]) > 100

    docx_bytes = base64.b64decode(db_json["content_base64"])
    with zipfile.ZipFile(io.BytesIO(docx_bytes)) as zf:
        assert zf.testzip() is None
        assert {
            "[Content_Types].xml",
            "_rels/.rels",
            "word/_rels/document.xml.rels",
            "word/styles.xml",
            "word/document.xml",
        }.issubset(set(zf.namelist()))
        doc_root = ElementTree.fromstring(zf.read("word/document.xml"))

    extracted = "\n".join(
        node.text or ""
        for node in doc_root.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t")
    )
    assert "Audit & Report <M4>" in extracted
    assert "Sơ đồ C4" in extracted
    assert "/orders" in extracted

    # Validation & unknown project
    assert m4_api.client.get(f"/v1/projects/{pid}/report/bundle", params={"format": "pdf"}).status_code == 400
    assert m4_api.client.get(f"/v1/projects/{pid}/report/bundle", params={"lang": "de"}).status_code == 400
    assert (
        m4_api.client.get(f"/v1/projects/{pid}/report/bundle", params={"title": "x" * 201}).status_code == 400
    )
    unknown = str(uuid.uuid4())
    assert m4_api.client.get(f"/v1/projects/{unknown}/report/bundle").status_code == 404


def test_standalone_app_db_v5_migration_for_study_progress(tmp_path: Path) -> None:
    db_path = tmp_path / "app.db"
    pid = str(uuid.uuid4())
    c5 = sqlite3.connect(db_path)
    c5.executescript(
        """
        PRAGMA foreign_keys = ON;
        PRAGMA user_version = 5;
        CREATE TABLE du_an_da_mo (
            ma_du_an TEXT NOT NULL PRIMARY KEY CHECK (length(ma_du_an) = 36),
            duong_dan_tuyet_doi TEXT NOT NULL UNIQUE,
            ten TEXT NOT NULL,
            noi_luu TEXT NOT NULL,
            mo_lan_cuoi INTEGER NOT NULL,
            da_go INTEGER NOT NULL DEFAULT 0 CHECK (da_go IN (0, 1))
        );
        CREATE TABLE ai_theo_du_an (
            ma_du_an TEXT NOT NULL PRIMARY KEY REFERENCES du_an_da_mo (ma_du_an) ON DELETE CASCADE,
            bat INTEGER NOT NULL DEFAULT 0 CHECK (bat IN (0, 1)),
            kieu_ket_noi TEXT,
            ten_model TEXT
        );
        CREATE TABLE chu_thich_db (
            ma_du_an TEXT NOT NULL CHECK (length(ma_du_an) = 36),
            loai TEXT NOT NULL,
            khoa TEXT NOT NULL,
            gia_tri TEXT NOT NULL,
            cap_nhat_luc INTEGER NOT NULL,
            PRIMARY KEY (ma_du_an, loai, khoa)
        );
        """
    )
    c5.commit()
    c5.close()

    app = _build_test_app(app_db=db_path)
    client = TestClient(app)

    res = client.put(
        f"/v1/projects/{pid}/study/progress",
        json={"stage_id": "tong_quan", "status": "da_hieu", "quiz_score": 85},
    )
    assert res.status_code == 200, res.text
    assert res.json()["understood_pct"] == 20.0
    assert res.json()["items"][0]["stage_id"] == "tong_quan"
    assert res.json()["items"][0]["quiz_score"] == 85


def test_architecture_delta_recomputes_summary_and_cycle_flag_after_model_filter(
    m4_api: _M4Api, tmp_path: Path
) -> None:
    """[Wave1 Security #1] GET /architecture/delta model audience phải lọc .gitignore/.nexgraphignore và tính lại summary."""
    root = tmp_path / "api_delta_policy"
    root.mkdir(parents=True)
    _git(root, "init")

    _write(root, "src/app.py", "def app_entry():\n    return 1\n")
    _write(root, "secret/vault.py", "def secret_v1():\n    return 0\n")
    _git(root, "add", ".")
    _git(root, "commit", "-m", "c1: base", name="Alice", email="alice@example.com")

    _write(
        root,
        "src/app.py",
        "from src_extra.helper import run_helper\nfrom secret.vault import secret_v2\n\ndef app_entry():\n    return run_helper() + secret_v2()\n",
    )
    _write(root, "src_extra/__init__.py", "")
    _write(root, "src_extra/helper.py", "def run_helper():\n    return 2\n")
    _write(
        root,
        "secret/vault.py",
        "from secret_aux.gate import check\nfrom src.app import app_entry\n\ndef secret_v2():\n    return check() + app_entry()\n",
    )
    _write(root, "secret_aux/__init__.py", "")
    _write(
        root,
        "secret_aux/gate.py",
        "from secret.vault import secret_v2\n\ndef check():\n    return secret_v2()\n",
    )
    _git(root, "add", ".")
    _git(root, "commit", "-m", "c2: add src_extra and secret_aux cycle", name="Bob", email="bob@example.com")

    pid = m4_api.open_and_index(root)
    # Thêm .gitignore sau khi index để kiểm tra lọc động khi DB vẫn chứa bản ghi cũ
    _write(root, ".gitignore", "secret/\nsecret_aux/\n")

    for scope_val in ("files", "folder"):
        ui_res = m4_api.client.get(
            f"/v1/projects/{pid}/architecture/delta",
            params={"base": "HEAD~1", "head": "HEAD", "scope": scope_val},
        )
        assert ui_res.status_code == 200, ui_res.text
        ui_data = ui_res.json()
        assert ui_data["new_cycle_link"] is True
        assert ui_data["summary"]["new_cycle_links"] >= 1

        model_res = m4_api.client.get(
            f"/v1/projects/{pid}/architecture/delta",
            params={"base": "HEAD~1", "head": "HEAD", "scope": scope_val},
            headers={MODEL_AUDIENCE_HEADER: "model"},
        )
        assert model_res.status_code == 200, model_res.text
        model_data = model_res.json()
        dumped = json.dumps(model_data, ensure_ascii=False)
        assert "secret/" not in dumped
        assert "secret_aux/" not in dumped
        assert "vault.py" not in dumped
        assert "gate.py" not in dumped
        assert model_data["new_cycle_links"] == []
        assert model_data["new_cycle_link"] is False
        for key in (
            "added_blocks",
            "removed_blocks",
            "changed_blocks",
            "added_links",
            "removed_links",
            "changed_links",
            "new_reverse_links",
            "new_cycle_links",
        ):
            assert model_data["summary"][key] == len(model_data[key]), (scope_val, key)
        assert model_data["summary"]["added_blocks"] < ui_data["summary"]["added_blocks"]


def test_verify_http_extended_and_doc_drift_and_changes_filter(m4_api: _M4Api, tmp_path: Path) -> None:
    """M4.2a: kiểm tra POST/GET /verify, GET /doc-drift và lọc structural_delta mở rộng ở GET /changes."""
    root = tmp_path / "verify_m4_repo"
    root.mkdir(parents=True)
    _git(root, "init")

    _write(root, "src/pay.py", "def charge(amount):\n    return amount\n")
    _write(root, "src/checkout.py", "from src.pay import charge\n\ndef run():\n    return charge(10)\n")
    _write(root, "docs/guide.md", "# Guide\n[Pay](src/pay.py)\n[Removed](src/gone.py)\n")
    _write(root, "config.json", json.dumps({"api": {"endpoint_v1": "https://x", "secret": "RAW_VAL_1"}}))
    _write(root, "secret/vault.py", "def secret_fn(x):\n    return x\n")
    _git(root, "add", ".")
    _git(root, "commit", "-m", "base", name="Alice", email="alice@example.com")

    _write(root, "src/pay.py", "def charge(amount, currency):\n    return f'{amount}:{currency}'\n")
    _write(root, "config.json", json.dumps({"api": {"endpoint_v2": "https://y", "secret": "RAW_VAL_2"}}))
    _write(root, "secret/vault.py", "def secret_fn(x, y):\n    return x + y\n")
    _git(root, "add", ".")
    _git(root, "commit", "-m", "head", name="Bob", email="bob@example.com")

    pid = m4_api.open_and_index(root)
    _write(root, ".gitignore", "secret/\n")

    # 1. Default POST /verify giữ nguyên 8 key gốc
    r_def = m4_api.client.post(f"/v1/projects/{pid}/verify", json={})
    assert r_def.status_code == 200, r_def.text
    assert set(r_def.json()) == {
        "ok",
        "status",
        "elapsed_ms",
        "structural_delta",
        "lsp_diagnostics",
        "architecture_rules",
        "targeted_tests",
        "risk_summary",
    }

    # 2. Mở rộng POST /verify và GET /verify với scope đường dẫn + sections='doc_drift,signature_diff,callers,hunks'
    r_post = m4_api.client.post(
        f"/v1/projects/{pid}/verify",
        json={
            "include_hunks": True,
            "sections": ["doc_drift", "signature_diff", "callers"],
            "base": "HEAD~1",
            "head": "HEAD",
            "scope": "src",
        },
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert r_post.status_code == 200, r_post.text
    body = r_post.json()
    assert body["scope"] == "src"
    assert any(h["file"] == "src/pay.py" for h in body["hunks"])
    assert all(h["file"].startswith("src/") for h in body["hunks"])
    assert "secret/vault.py" not in json.dumps(body)
    assert "RAW_VAL_1" not in json.dumps(body) and "RAW_VAL_2" not in json.dumps(body)

    r_get = m4_api.client.get(
        f"/v1/projects/{pid}/verify",
        params={
            "include_hunks": "true",
            "sections": "doc_drift,signature_diff,callers",
            "base": "HEAD~1",
            "head": "HEAD",
            "scope": "src",
        },
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert r_get.status_code == 200, r_get.text
    assert r_get.json()["hunks"] == body["hunks"]
    assert r_get.json()["signature_diff"] == body["signature_diff"]

    # 3. GET /doc-drift
    r_dd = m4_api.client.get(
        f"/v1/projects/{pid}/doc-drift",
        params={"base": "HEAD~1", "head": "HEAD"},
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert r_dd.status_code == 200, r_dd.text
    dd = r_dd.json()
    assert dd["comparable"] is True
    by_ref = {it["target_ref"]: it for it in dd["items"]}
    assert by_ref["src/gone.py"]["status"] == "missing_target"
    assert by_ref["api.endpoint_v1"]["status"] == "renamed"
    assert by_ref["api.endpoint_v1"]["yaml_json_key_drift"]["values_redacted"] is True
    assert "RAW_VAL_1" not in json.dumps(dd) and "RAW_VAL_2" not in json.dumps(dd)

    # 4. GET /changes lọc structural_delta theo SourcePolicy
    _write(root, "secret/vault.py", "def secret_fn():\n    return 0\n")
    r_chg = m4_api.client.get(
        f"/v1/projects/{pid}/changes",
        params={"refresh": "false"},
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert r_chg.status_code == 200, r_chg.text
    assert "secret/vault.py" not in json.dumps(r_chg.json())


def test_post_ast_search_rewrite_preview_and_verify_session(m4_api: _M4Api, tmp_path: Path) -> None:
    """M4.3a: kiểm tra POST /ast-search (rewrite_preview 0 ghi đĩa + luat_kien_truc + SourcePolicy) và /verify?scope=session."""
    root = tmp_path / "m43_http_repo"
    _write(root, "UI/page.py", "from Service.svc import save_order\n\ndef render(x):\n    return save_order(x)\n")
    _write(root, "Service/svc.py", "from DB.repo import write_db\n\ndef save_order(x):\n    return write_db(x)\n")
    _write(root, "DB/repo.py", "def write_db(x):\n    return x\n")
    _write(root, "secret/vault.py", "def secret_fn(x):\n    return x\n")

    pid = m4_api.open_and_index(root)
    _write(root, ".gitignore", "secret/\n")

    # Lưu luật G035 UI -> DB bị cấm trong app.db
    put_rules = m4_api.client.put(
        f"/v1/projects/{pid}/architecture/rules",
        json={
            "version": 1,
            "rules": [
                {
                    "id": "no-ui-to-db",
                    "version": 1,
                    "kind": "forbidden",
                    "direct_only": True,
                    "from": {"path": "^UI/"},
                    "to": {"path": "^DB/"},
                }
            ],
        },
    )
    assert put_rules.status_code == 200, put_rules.text

    ui_before = (root / "UI" / "page.py").read_bytes()
    rw_res = m4_api.client.post(
        f"/v1/projects/{pid}/ast-search",
        json={
            "mode": "rewrite_preview",
            "action": "rewrite",
            "target": "save_order($ARG)",
            "replacement": "write_db($ARG)",
            "scope_files": ["UI/page.py"],
        },
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert rw_res.status_code == 200, rw_res.text
    rw_data = rw_res.json()
    assert rw_data["mode"] == "rewrite_preview"
    pv = rw_data["rewrite_preview"]
    assert pv["in_memory_only"] is True and pv["files_written"] == 0
    assert pv["blocked"] is True
    assert any(v["rule_id"] == "no-ui-to-db" for v in pv["arch_violations"])
    assert (root / "UI" / "page.py").read_bytes() == ui_before

    # Rewrite hợp lệ không vi phạm luật -> blocked=False
    rw_ok = m4_api.client.post(
        f"/v1/projects/{pid}/ast-search",
        json={
            "mode": "rewrite_preview",
            "action": "rewrite",
            "target": "save_order($ARG)",
            "replacement": "save_order($ARG)",
            "scope_files": ["UI/page.py"],
        },
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert rw_ok.status_code == 200 and rw_ok.json()["rewrite_preview"]["blocked"] is False

    # Model audience bị chặn 403 protected_source khi phạm vi chạm tệp bí mật
    denied = m4_api.client.post(
        f"/v1/projects/{pid}/ast-search",
        json={
            "mode": "rewrite_preview",
            "action": "rename",
            "target": "secret/vault.py::secret_fn",
            "new_name": "public_fn",
        },
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert denied.status_code == 403 and denied.json()["error"]["code"] == "protected_source"

    # mode='pattern' giữ tương thích
    pat_res = m4_api.client.post(
        f"/v1/projects/{pid}/ast-search",
        json={"mode": "pattern", "pattern": "save_order($X)", "lang": "python"},
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert pat_res.status_code == 200 and len(pat_res.json()["matches"]) == 1

    # verify scope='session' vs default 8 keys
    v_def = m4_api.client.post(f"/v1/projects/{pid}/verify", json={})
    assert v_def.status_code == 200
    assert set(v_def.json()) == {
        "ok",
        "status",
        "elapsed_ms",
        "structural_delta",
        "lsp_diagnostics",
        "architecture_rules",
        "targeted_tests",
        "risk_summary",
    }
    v_sess = m4_api.client.post(f"/v1/projects/{pid}/verify", json={"scope": "session"})
    assert v_sess.status_code == 200 and v_sess.json()["scope"] == "session"
    v_sess_get = m4_api.client.get(f"/v1/projects/{pid}/verify", params={"scope": "session"})
    assert v_sess_get.status_code == 200 and v_sess_get.json()["scope"] == "session"


def test_ast_search_rewrite_preview_surfaces_app_db_read_error(
    m4_api: _M4Api, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """[Wave 3 Silent #4] app.db lỗi schema hoặc file hỏng khi rewrite_preview phải báo arch_rules_unavailable + warning."""
    root = tmp_path / "m43_appdb_err"
    _write(root, "UI/page.py", "from Service.svc import save_order\n\ndef render(x):\n    return save_order(x)\n")
    _write(root, "Service/svc.py", "def save_order(x):\n    return x\n")
    pid = m4_api.open_and_index(root)

    # 1. Lỗi schema trên bảng luat_kien_truc trong app.db -> HTTP POST /ast-search báo cảnh báo rõ ràng
    data_dir = Path(m4_api.app.state.services.data_dir)
    app_conn = sqlite3.connect(data_dir / "app.db")
    try:
        app_conn.execute("DROP TABLE luat_kien_truc")
        app_conn.execute("CREATE TABLE luat_kien_truc (id TEXT)")
        app_conn.commit()
    finally:
        app_conn.close()

    res_schema = m4_api.client.post(
        f"/v1/projects/{pid}/ast-search",
        json={
            "mode": "rewrite_preview",
            "action": "rewrite",
            "target": "save_order($ARG)",
            "replacement": "save_order($ARG)",
            "scope_files": ["UI/page.py"],
        },
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert res_schema.status_code == 200, res_schema.text
    pv_schema = res_schema.json()["rewrite_preview"]
    assert pv_schema["arch_rules_unavailable"] is True
    assert any(
        w["kind"] == "app_db_read_error"
        and "app_db_read_error:" in w["detail"]
        and w["blocking"] is False
        for w in pv_schema["warnings"]
    )
    assert str(data_dir) not in json.dumps(pv_schema, ensure_ascii=False)

    # 2. Tệp app.db hỏng hoàn toàn -> _load_arch_rules_for_rewrite cũng bắt và gắn cảnh báo qua HTTP
    corrupt_dir = tmp_path / "corrupt_appdir"
    corrupt_dir.mkdir(parents=True)
    (corrupt_dir / "app.db").write_bytes(b"NOT_A_VALID_SQLITE_FILE_CORRUPT")
    monkeypatch.setattr(m4_api.app.state.services, "data_dir", corrupt_dir)

    res_corrupt = m4_api.client.post(
        f"/v1/projects/{pid}/ast-search",
        json={
            "mode": "rewrite_preview",
            "action": "rewrite",
            "target": "save_order($ARG)",
            "replacement": "save_order($ARG)",
            "scope_files": ["UI/page.py"],
        },
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert res_corrupt.status_code == 200, res_corrupt.text
    pv_corrupt = res_corrupt.json()["rewrite_preview"]
    assert pv_corrupt["arch_rules_unavailable"] is True
    assert any(
        w["kind"] == "app_db_read_error" and "DatabaseError" in w["detail"]
        for w in pv_corrupt["warnings"]
    )
    assert str(corrupt_dir) not in json.dumps(pv_corrupt, ensure_ascii=False)

    # 3. Nếu người gọi truyền inline rule_set -> vẫn kiểm được luật mà không gắn cảnh báo app.db
    res_inline = m4_api.client.post(
        f"/v1/projects/{pid}/ast-search",
        json={
            "mode": "rewrite_preview",
            "action": "rewrite",
            "target": "save_order($ARG)",
            "replacement": "save_order($ARG)",
            "scope_files": ["UI/page.py"],
            "rule_set": {"version": 1, "rules": []},
        },
        headers={MODEL_AUDIENCE_HEADER: "model"},
    )
    assert res_inline.status_code == 200, res_inline.text
    pv_inline = res_inline.json()["rewrite_preview"]
    assert "arch_rules_unavailable" not in pv_inline
    assert all(w["kind"] != "app_db_read_error" for w in pv_inline["warnings"])
