"""API chú thích của thẻ Cơ sở dữ liệu: ghi, sửa, xoá, kiểm tham số và sống sót qua việc gỡ rồi mở lại dự án."""
from __future__ import annotations

import pytest


@pytest.fixture
def project(api, tmp_path):
    root = tmp_path / "shop"
    root.mkdir()
    return api.open(root)["project_id"], root


def _url(pid: str) -> str:
    return f"/v1/projects/{pid}/database/annotations"


def _put(api, pid: str, kind: str, key: str, value: str, **headers):
    return api.client.put(_url(pid), headers={**api.headers, **headers}, json={"kind": kind, "key": key, "value": value})


def test_set_update_and_clear(api, project):
    pid, _ = project
    assert api.get(_url(pid)).json() == []
    assert _put(api, pid, "column_desc", "public.Order.status", "  Trạng thái đơn ").status_code == 200
    r = _put(api, pid, "column_desc", "public.Order.status", "Trạng thái xử lý")
    assert [(a["kind"], a["key"], a["value"]) for a in r.json()] == [("column_desc", "public.Order.status", "Trạng thái xử lý")]
    assert _put(api, pid, "column_desc", "public.Order.status", "   ").json() == []


@pytest.mark.parametrize(
    ("kind", "key", "value"),
    [("la", "public.Order", "x"), ("table_desc", "  ", "x"), ("table_desc", "k" * 513, "x"), ("table_desc", "public.Order", "x" * 2001)],
)
def test_rejects_invalid_input(api, project, kind, key, value):
    pid, _ = project
    r = _put(api, pid, kind, key, value)
    assert r.status_code == 400, r.text
    assert api.get(_url(pid)).json() == []


def test_unknown_project_is_404(api):
    pid = "00000000-0000-4000-8000-000000000000"
    assert api.get(_url(pid)).status_code == 404
    assert _put(api, pid, "table_desc", "public.Order", "x").status_code == 404


def test_annotations_are_scoped_to_their_project(api, project, tmp_path):
    pid, _ = project
    other = tmp_path / "other"
    other.mkdir()
    other_id = api.open(other)["project_id"]
    _put(api, pid, "table_desc", "public.Order", "Đơn hàng")
    assert api.get(_url(other_id)).json() == []


def test_annotations_survive_removing_and_reopening_the_project(api, project):
    pid, root = project
    _put(api, pid, "table_desc", "public.Order", "Đơn hàng")
    assert api.app.state.services.registry.remove(pid)
    assert api.open(root)["project_id"] == pid
    assert [a["value"] for a in api.get(_url(pid)).json()] == ["Đơn hàng"]
