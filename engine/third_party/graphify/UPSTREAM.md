# Graphify (vendored)

| | |
|---|---|
| Nguồn | https://github.com/Graphify-Labs/graphify |
| Commit | `16127eb30892f997d758efdd894e5e04264edbbb` (tag `v0.9.120`) |
| Phiên bản | 0.9.120 — **đã gỡ đóng băng** (được phép nâng cấp hoặc chỉnh sửa khi cần; xem `AGENTS.md`) |
| Ngày commit | 2026-11-25 |
| Giấy phép | Apache-2.0 (`LICENSE`); phần đóng góp trước 2026-07-22 còn theo MIT (`LICENSE-MIT`); xem `NOTICE` |
| Trạng thái khi nhập | Chép thư mục `graphify/` và `tests/` từ tag `v0.9.120` ngày 2026-11-26 (ADR 0026). Trước đó: `c60eea0` (0.9.112, nhập 2026-11-20, W1, ADR 0018); `86c57be` (0.9.92, nhập 2026-10-27) |
| File đã sửa | 6 tệp mang thông báo `# Modified by NexGraph contributors, 2026` (Apache-2.0 §4(b)): `graphify/extract.py` (`AST cache:` ra stderr); `graphify/detect.py` & `graphify/export.py` (vá bảo mật SEC-02/H-01: `-c core.fsmonitor= -c core.hooksPath=/dev/null`, lọc token môi trường, chặn đường dẫn UNC); `graphify/extractors/fortran.py` (vá bảo mật H-03: tắt gọi `cpp` hệ thống mặc định); `graphify/tree_html.py` (vá bảo mật SEC-10: thay CDN d3 bằng `/_libs/d3.v7.min.js` ngoại tuyến); `graphify/pg_introspect.py` (bổ sung dự phòng thuần Python `pg8000` DB-API 2.0 song song `psycopg`) |

Mã nằm ở `engine/src/graphify/` (chép nguyên thư mục `graphify/` của upstream, bỏ `__pycache__`). Test gốc nằm ở `tests/` bên cạnh file này, chép nguyên thư mục `tests/` của upstream.

**Chính sách cập nhật (chế độ phát triển sản phẩm):** bản vendor gốc nhập ở `0.9.120` đã **gỡ đóng băng** — được phép nâng cấp upstream hoặc chỉnh sửa trực tiếp khi cần phục vụ lộ trình phát triển, vẫn giữ cổng truy cập qua `nexgraph_engine/adapters/graphify/` và tuân thủ đầy đủ nghĩa vụ ghi công Apache-2.0 §4(b) dưới đây.

## Quy ước khi sửa

File nào trong `engine/src/graphify/` bị sửa phải có dòng đầu tiên:

```python
# Modified by NexGraph contributors, 2026
```

(Apache-2.0 §4b). Cập nhật bảng "Trạng thái khi nhập" thành danh sách file đã sửa khi có thay đổi đầu tiên.

## Chạy test gốc

```bash
cd engine/third_party/graphify
PYTHONPATH=. uv run --project ../.. pytest tests -q -p conftest_known
```

Test hỏng sẵn ở upstream trong môi trường này (thiếu extras tuỳ chọn, cần mạng) ghi trong `KNOWN_FAILURES.txt`.
