"""Kiểm thử G043 (E11): HAR 1.2 + Playwright trace ZIP, strip bí mật, IPv6, Zstd/ZIP bomb, và đối chiếu observed_diff."""
from __future__ import annotations

import io
import json
import struct
import zipfile
from pathlib import Path

import pytest

from nexgraph_engine.analysis.policy import SourcePolicy
from nexgraph_engine.analysis.routes.catalog import list_routes
from nexgraph_engine.analysis.routes.observed_diff import compare_observed_routes
from nexgraph_engine.core.errors import ApiError
from nexgraph_engine.indexing.runtime_trace import import_runtime_trace
from nexgraph_engine.indexing.runtime_trace.http_adapter import (
    ZIP_ZSTANDARD_WINDOW_CEILING,
    inspect_zstd_window_size,
    normalize_http_url_to_pattern,
)
from nexgraph_engine.indexing.runtime_trace.importer import (
    RuntimeTraceParseError,
    delete_runtime_trace_run,
    list_runtime_trace_runs,
    preview_runtime_trace,
)


def _write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _make_orders_project(root: Path) -> Path:
    _write(
        root,
        "src/orders/dto/order.dto.ts",
        "export class OrderResponseDto {\n  id: string;\n  total: number;\n}\n",
    )
    _write(
        root,
        "src/orders/orders.controller.ts",
        (
            "import { OrderResponseDto } from './dto/order.dto';\n"
            "@Controller('orders')\n"
            "export class OrdersController {\n"
            "  @Get(':id')\n"
            "  getOrder(@Param('id') id: string): Promise<OrderResponseDto> {\n"
            "    return { id, total: 100 } as any;\n"
            "  }\n"
            "  @Get('health')\n"
            "  health() {\n"
            "    return { ok: true };\n"
            "  }\n"
            "}\n"
        ),
    )
    _write(
        root,
        "secrets/credentials_admin.controller.ts",
        (
            "@Controller('secret-admin')\n"
            "export class SecretAdminController {\n"
            "  @Get()\n"
            "  dashboard() {\n"
            "    return { secret: true };\n"
            "  }\n"
            "}\n"
        ),
    )
    return root


def _build_playwright_zip(
    entries: dict[str, bytes],
    *,
    external_attrs: dict[str, int] | None = None,
) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            info = zipfile.ZipInfo(name)
            info.compress_type = zipfile.ZIP_DEFLATED
            if external_attrs and name in external_attrs:
                info.external_attr = external_attrs[name]
            zf.writestr(info, data)
    return buf.getvalue()


def _build_fake_zstd_zip(window_exponent: int = 17, mantissa: int = 0) -> bytes:
    """Tạo ZIP có entry compress_type=93 (Zstd) mang Frame_Header Window_Descriptor tuỳ chọn."""
    # RFC 8878: windowLog = 10 + exponent; exponent=17 -> 1<<27 = 128 MiB > 32 MiB
    zstd_frame = bytes([0x28, 0xB5, 0x2F, 0xFD, 0x00, (window_exponent << 3) | (mantissa & 0x07)]) + b"\x00" * 16
    fname = b"trace.network"
    local_hdr = struct.pack(
        "<IHHHHHIIIHH",
        0x04034B50,
        20,
        0,
        93,
        0,
        0,
        0,
        len(zstd_frame),
        1024,
        len(fname),
        0,
    )
    local_rec = local_hdr + fname + zstd_frame
    cd_hdr = struct.pack(
        "<IHHHHHHIIIHHHHHII",
        0x02014B50,
        20,
        20,
        0,
        93,
        0,
        0,
        0,
        len(zstd_frame),
        1024,
        len(fname),
        0,
        0,
        0,
        0,
        0,
        0,
    )
    cd_rec = cd_hdr + fname
    eocd = struct.pack(
        "<IHHHHIIH",
        0x06054B50,
        0,
        0,
        1,
        1,
        len(cd_rec),
        len(local_rec),
        0,
    )
    return local_rec + cd_rec + eocd


def test_ipv6_url_normalization_and_id_collapsing() -> None:
    assert (
        normalize_http_url_to_pattern("http://[::1]:8080/orders/123?token=secret#frag")
        == "/orders/:id"
    )
    assert (
        normalize_http_url_to_pattern(
            "https://user:pass@[2001:db8::1]:8443/api/v1/orders/550e8400-e29b-41d4-a716-446655440000/items/5f8d0d55b54764421b7156c1?api_key=xyz#top"
        )
        == "/api/v1/orders/:id/items/:id"
    )
    assert normalize_http_url_to_pattern("javascript:alert(1)") is None
    assert normalize_http_url_to_pattern("http://[::1:8080/bad") is None


def test_har_drops_secrets_classifies_diff_and_respects_source_policy(
    tmp_path: Path,
    index_project,
) -> None:
    root = _make_orders_project(tmp_path / "orders_proj")
    store, _, _ = index_project(root)

    secret_markers = [
        "SECRET_QUERY_17",
        "FRAG_MARKER_17",
        "SECRET_AUTH_17",
        "SECRET_COOKIE_17",
        "SAFARI_NO_EXPIRES_VAL",
        "SECRET_BODY_VAL_17",
        "SECRET_QUERY_18",
        "FRAG_MARKER_18",
        "SECRET_AUTH_18",
        "SECRET_BODY_VAL_18",
        "PASS_USERINFO_99",
        "550e8400-e29b-41d4-a716-446655440000",
    ]

    har_payload = {
        "log": {
            "entries": [
                {
                    "request": {
                        "method": "GET",
                        "url": "http://[::1]:8080/orders/17?token=SECRET_QUERY_17#FRAG_MARKER_17",
                        "headers": [
                            {"name": "Authorization", "value": "Bearer SECRET_AUTH_17"},
                            {"name": "X-Custom-Id", "value": "SECRET_COOKIE_17"},
                        ],
                        "cookies": [{"name": "sid", "value": "SAFARI_NO_EXPIRES_VAL"}],
                        "queryString": [{"name": "token", "value": "SECRET_QUERY_17"}],
                    },
                    "response": {
                        "status": 200,
                        "cookies": [{"name": "safari_ck", "value": "SAFARI_NO_EXPIRES_VAL"}],
                        "content": {
                            "mimeType": "application/json",
                            "text": json.dumps({"id": "17", "total": 42, "note": "SECRET_BODY_VAL_17"}),
                        },
                    },
                },
                {
                    "request": {
                        "method": "GET",
                        "url": "https://[2001:db8::1]/orders/18?api_key=SECRET_QUERY_18#FRAG_MARKER_18",
                        "headers": [{"name": "Authorization", "value": "Bearer SECRET_AUTH_18"}],
                    },
                    "response": {
                        "status": 200,
                        "content": {
                            "mimeType": "application/json",
                            "text": json.dumps({"id": "18", "total": "42", "note": "SECRET_BODY_VAL_18"}),
                        },
                    },
                },
                {
                    "request": {
                        "method": "POST",
                        "url": "http://admin:PASS_USERINFO_99@[::1]:8080/payments/550e8400-e29b-41d4-a716-446655440000?key=SECRET_QUERY_18",
                    },
                    "response": {"status": 201},
                },
                {
                    "request": {
                        "method": "GET",
                        "url": "http://[::1]:8080/secret-admin",
                    },
                    "response": {"status": 200},
                },
            ]
        }
    }

    har_file = root / "capture.har"
    har_file.write_text(json.dumps(har_payload), encoding="utf-8")

    preview = preview_runtime_trace(store, root, har_file)
    assert preview["format"] == "har"
    assert preview["observation_count"] == 3
    preview_dump = json.dumps(preview, ensure_ascii=False)
    for marker in secret_markers:
        assert marker not in preview_dump

    summary = import_runtime_trace(store, root, har_file, run_id="har-orders", opt_in=True)
    assert summary["run"]["format"] == "har"
    assert summary["http_observations_recorded"] == 3

    # Kiểm tra 0 byte bí mật hay ID lọt vào SQLite
    db_rows = store.conn.execute(
        "SELECT method, path_pattern, status_code, so_luong FROM vet_chay_http_quan_sat"
    ).fetchall()
    db_dump = json.dumps([tuple(r) for r in db_rows], ensure_ascii=False)
    for marker in (*secret_markers, "/orders/17", "/orders/18", "[::1]"):
        assert marker not in db_dump
    for _meth, pat, _st, _cnt in db_rows:
        assert pat.startswith("/")
        assert "?" not in pat and "#" not in pat

    policy = SourcePolicy(root, store.last_exclude())
    diff = compare_observed_routes(
        store,
        root,
        run_id="har-orders",
        keep_file=policy.allows,
        observed_shapes=summary["observed_shapes"],
    )
    assert diff["sanitized_secrets_dropped"] is True
    assert diff["counts"]["matched"] == 1
    assert diff["counts"]["static_unobserved"] == 1
    assert diff["counts"]["observed_only"] == 2  # /payments/:id và /secret-admin (bị SourcePolicy che)

    orders_item = next(it for it in diff["items"] if it["status"] == "matched")
    assert orders_item["method"] == "GET"
    assert orders_item["path_pattern"] == "/orders/:id"
    assert orders_item["observed_count"] == 2
    assert any(
        m["field_path"] == "total"
        and m["declared_type"] == "number"
        and m["observed_type"] == "string"
        and m["kind"] == "type_mismatch"
        for m in orders_item["mismatches"]
    )

    health_item = next(it for it in diff["items"] if it["status"] == "static_unobserved")
    assert health_item["path_pattern"] == "/orders/health"

    # Route trong secrets/ bị SourcePolicy chặn -> không được lộ route_node_id tĩnh
    secret_item = next(it for it in diff["items"] if it["path_pattern"] == "/secret-admin")
    assert secret_item["status"] == "observed_only"
    assert secret_item["route_node_id"] is None

    # Gọi qua list_routes(view="observed_diff") đồng bộ
    catalog_view = list_routes(
        store,
        root,
        keep_file=policy.allows,
        view="observed_diff",
        run_id="har-orders",
        observed_shapes=summary["observed_shapes"],
    )
    assert catalog_view["observed_diff"] == diff


def test_playwright_trace_zip_failed_requests_accumulate_and_delete_by_run_id(
    tmp_path: Path,
    index_project,
) -> None:
    root = _make_orders_project(tmp_path / "pw_proj")
    store, _, _ = index_project(root)

    ndjson_lines = [
        json.dumps({"type": "context-options", "origin": "http://[::1]:8080"}),
        json.dumps({
            "type": "resource-snapshot",
            "snapshot": {
                "request": {
                    "method": "GET",
                    "url": "http://[::1]:8080/orders/99?token=PW_SECRET_99#FRAG_PW",
                    "headers": [{"name": "Cookie", "value": "auth=PW_COOKIE_99"}],
                },
                # Failed request (#23531): không có timings, status=0
                "response": {"status": 0},
                "_failureText": "net::ERR_CONNECTION_REFUSED",
            },
        }),
        json.dumps({
            "type": "resource-snapshot",
            "snapshot": {
                "request": {
                    "method": "GET",
                    "url": "http://[::1]:8080/orders/100?token=PW_SECRET_100",
                    "headers": [{"name": "Authorization", "value": "Bearer PW_AUTH_100"}],
                },
                "response": None,
            },
        }),
        json.dumps({
            "type": "resource-snapshot",
            "snapshot": {
                "request": {"method": "DELETE", "url": "https://[::1]/orders/101"},
                "response": {"status": 204},
            },
        }),
    ]
    pw_zip_bytes = _build_playwright_zip(
        {
            "trace.network": ("\n".join(ndjson_lines) + "\n").encode("utf-8"),
            "trace.trace": json.dumps({"type": "before", "callId": "c1"}).encode("utf-8"),
            "resources/blob1.bin": b"SECRET_RESOURCE_BLOB_NEVER_READ",
        }
    )
    pw_file = root / "trace.zip"
    pw_file.write_bytes(pw_zip_bytes)

    summary = import_runtime_trace(
        store,
        root,
        pw_file,
        run_id="pw-run-1",
        format="playwright_trace",
        opt_in=True,
    )
    assert summary["run"]["format"] == "playwright_trace"
    assert summary["run"]["signal_type"] == "http_request"

    # Hai failed request status_code IS NULL cùng mẫu /orders/:id phải cộng dồn so_luong = 2 qua uq_vchttp_entry
    null_row = store.conn.execute(
        "SELECT so_luong, ma_nut_route FROM vet_chay_http_quan_sat"
        " WHERE method = 'GET' AND path_pattern = '/orders/:id' AND status_code IS NULL"
    ).fetchone()
    assert null_row is not None
    assert int(null_row[0]) == 2
    assert null_row[1] is not None

    # Kiểm tra ON CONFLICT tích luỹ trực tiếp trong SQLite với status_code IS NULL
    ma_lan = int(summary["run"]["ma_lan_chay"])
    store.conn.execute(
        "INSERT INTO vet_chay_http_quan_sat (ma_lan_chay, method, path_pattern, status_code, so_luong)"
        " VALUES (?, 'GET', '/orders/:id', NULL, 3)"
        " ON CONFLICT(ma_lan_chay, method, path_pattern, ifnull(status_code, -1))"
        " DO UPDATE SET so_luong = vet_chay_http_quan_sat.so_luong + excluded.so_luong",
        (ma_lan,),
    )
    acc_cnt = store.conn.execute(
        "SELECT so_luong FROM vet_chay_http_quan_sat"
        " WHERE ma_lan_chay = ? AND method = 'GET' AND path_pattern = '/orders/:id' AND status_code IS NULL",
        (ma_lan,),
    ).fetchone()[0]
    assert int(acc_cnt) == 5

    # Không lọt bí mật hay resource blob vào DB
    all_rows_dump = json.dumps(
        [
            tuple(r)
            for r in store.conn.execute(
                "SELECT method, path_pattern, status_code, so_luong FROM vet_chay_http_quan_sat"
            ).fetchall()
        ]
    )
    for forbidden in ("PW_SECRET_99", "PW_COOKIE_99", "PW_AUTH_100", "FRAG_PW", "SECRET_RESOURCE_BLOB_NEVER_READ"):
        assert forbidden not in all_rows_dump

    runs = list_runtime_trace_runs(store)
    assert any(r["run_id"] == "pw-run-1" and r["format"] == "playwright_trace" for r in runs)

    # Xóa sạch theo run_id (ON DELETE CASCADE) giữ nguyên route tĩnh
    static_before = store.conn.execute("SELECT count(*) FROM nut WHERE loai_nut = 'route'").fetchone()[0]
    del_res = delete_runtime_trace_run(store, "pw-run-1")
    assert del_res["deleted"] is True
    assert del_res["observations_removed"] == 2
    assert store.conn.execute("SELECT count(*) FROM vet_chay_lan").fetchone()[0] == 0
    assert store.conn.execute("SELECT count(*) FROM vet_chay_http_quan_sat").fetchone()[0] == 0
    assert store.conn.execute("SELECT count(*) FROM nut WHERE loai_nut = 'route'").fetchone()[0] == static_before

    # Truy vấn lại đúng run_id đã xóa phải fail-closed (not_found), còn mặc định (run_id=None) chỉ còn route tĩnh
    with pytest.raises(ApiError) as exc_deleted:
        compare_observed_routes(store, root, run_id="pw-run-1")
    assert exc_deleted.value.status == 404
    assert exc_deleted.value.code == "not_found"

    after_del = compare_observed_routes(store, root)
    assert after_del["counts"]["matched"] == 0
    assert after_del["counts"]["observed_only"] == 0
    assert after_del["counts"]["static_unobserved"] >= 2


def test_explicit_missing_run_id_fails_closed(
    tmp_path: Path,
    index_project,
) -> None:
    root = _make_orders_project(tmp_path / "missing_run_proj")
    store, _, _ = index_project(root)

    with pytest.raises(ApiError) as exc_missing:
        compare_observed_routes(store, root, run_id="missing-run-id")
    assert exc_missing.value.status == 404
    assert exc_missing.value.code == "not_found"

    with pytest.raises(ApiError) as exc_view:
        list_routes(store, root, view="observed_diff", run_id="missing-run-id")
    assert exc_view.value.status == 404
    assert exc_view.value.code == "not_found"

    with pytest.raises(ApiError) as exc_blank:
        compare_observed_routes(store, root, run_id="   ")
    assert exc_blank.value.status == 400
    assert exc_blank.value.code == "bad_param"

    # Không truyền run_id (run_id=None) khi chưa có lần chạy nào vẫn trả đủ static_unobserved
    no_run = compare_observed_routes(store, root)
    assert no_run["run_id"] == ""
    assert no_run["counts"]["matched"] == 0
    assert no_run["counts"]["observed_only"] == 0
    assert no_run["counts"]["static_unobserved"] >= 2


def test_playwright_trace_zip_security_ceilings_and_failure_classification(
    tmp_path: Path,
    index_project,
) -> None:
    root = _make_orders_project(tmp_path / "sec_proj")
    store, _, _ = index_project(root)

    # 1. Non-ZIP -> unrecognized
    bad_bin = root / "not-zip.zip"
    bad_bin.write_bytes(b"\x89PNG\r\n\x1a\nnot-a-zip")
    with pytest.raises(RuntimeTraceParseError) as exc_nonzip:
        import_runtime_trace(store, root, bad_bin, format="playwright_trace", opt_in=True)
    assert exc_nonzip.value.error_kind == "unrecognized"

    # 2. Truncated ZIP -> truncated
    valid_zip = _build_playwright_zip({"trace.network": b""})
    trunc_zip = root / "truncated.zip"
    trunc_zip.write_bytes(valid_zip[:-14])
    with pytest.raises(RuntimeTraceParseError) as exc_trunc:
        import_runtime_trace(store, root, trunc_zip, format="playwright_trace", opt_in=True)
    assert exc_trunc.value.error_kind == "truncated"

    # 3. Valid ZIP without .network/.trace -> unrecognized
    no_trace_zip = root / "empty-trace.zip"
    no_trace_zip.write_bytes(_build_playwright_zip({"readme.txt": b"hello"}))
    with pytest.raises(RuntimeTraceParseError) as exc_notrace:
        import_runtime_trace(store, root, no_trace_zip, format="playwright_trace", opt_in=True)
    assert exc_notrace.value.error_kind == "unrecognized"

    # 4. Path traversal entry -> rejected
    traversal_zip = root / "traversal.zip"
    traversal_zip.write_bytes(_build_playwright_zip({"../../evil.network": b""}))
    with pytest.raises(RuntimeTraceParseError) as exc_trav:
        import_runtime_trace(store, root, traversal_zip, format="playwright_trace", opt_in=True)
    assert exc_trav.value.error_kind == "unrecognized"

    # 5. Symlink entry -> rejected
    symlink_zip = root / "symlink.zip"
    symlink_zip.write_bytes(
        _build_playwright_zip(
            {"trace.network": b"/etc/passwd"},
            external_attrs={"trace.network": 0o120777 << 16},
        )
    )
    with pytest.raises(RuntimeTraceParseError):
        import_runtime_trace(store, root, symlink_zip, format="playwright_trace", opt_in=True)

    # 6. ZIP bomb (tỉ lệ nén > MAX_HTTP_ZIP_RATIO) -> truncated
    bomb_payload = b" " * (1024 * 1024)
    bomb_zip = root / "bomb.zip"
    bomb_zip.write_bytes(_build_playwright_zip({"trace.network": bomb_payload}))
    with pytest.raises(RuntimeTraceParseError) as exc_bomb:
        import_runtime_trace(store, root, bomb_zip, format="playwright_trace", opt_in=True)
    assert exc_bomb.value.error_kind == "truncated"

    # 7. Zstd window ceiling (#23438): window 128 MiB > ZIP_ZSTANDARD_WINDOW_CEILING (32 MiB)
    assert ZIP_ZSTANDARD_WINDOW_CEILING == 32 * 1024 * 1024
    with pytest.raises(RuntimeTraceParseError) as exc_zstd_raw:
        inspect_zstd_window_size(bytes([0x28, 0xB5, 0x2F, 0xFD, 0x00, 17 << 3]))
    assert exc_zstd_raw.value.error_kind == "truncated"

    zstd_bomb_zip = root / "zstd-bomb.zip"
    zstd_bomb_zip.write_bytes(_build_fake_zstd_zip(window_exponent=17))
    with pytest.raises(RuntimeTraceParseError) as exc_zstd_zip:
        import_runtime_trace(store, root, zstd_bomb_zip, format="playwright_trace", opt_in=True)
    assert exc_zstd_zip.value.error_kind == "truncated"

    # Fail-closed: 0 bản ghi rác trong DB
    assert store.conn.execute("SELECT count(*) FROM vet_chay_lan").fetchone()[0] == 0
    assert store.conn.execute("SELECT count(*) FROM vet_chay_http_quan_sat").fetchone()[0] == 0
