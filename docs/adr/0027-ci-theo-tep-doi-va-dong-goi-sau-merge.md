---
status: accepted
date: 2026-11-27
updated: 2026-12-10
amends: 0026 (pha 4e: số check bắt buộc)
---
# CI của PR chỉ chạy phần bị ảnh hưởng; đóng gói chạy trên main, không chặn PR

> **Cập nhật 2026-12-12:** Từ 07–10/12, CI bổ sung `e2e (macos-latest)`, `e2e-windows (windows-latest)` (PR #187) và `audit` (báo cáo, PR #174), bổ sung bước `node tools/ci/check-licenses.mjs` và Mypy vào `lint` (PR #177), đồng thời thu hẹp `changes.mjs` chỉ bật `desktop` cho tệp ảnh trong `docs/`/`design/` (PR #161). Tổng số job hiện là **6 check bắt buộc trên PR**, **12 job trên `main`** (`11` job thực thi chính gồm 8 job lõi chặn `release` + `changes` + `e2e`×2 macOS/Windows, cộng `audit`), và **14 job trên tag `v*`** (+ `version-check`, `release`). Xem quy tắc cổng merge/tag mới nhất tại [ADR 0028](0028-quy-trinh-co-dinh-den-het-bao-ve.md).

Ngày 27/11/2026, nhóm tối ưu thời gian chờ CI cho PR ở PR #98 (`97dae4e`).

## Bối cảnh (số đo trước khi tối ưu)

Mọi job chạy song song nên thời gian chờ bằng job chậm nhất:

| Job | Thời gian | Bước lâu nhất |
|---|---|---|
| `package (windows)` | 9–11 phút | electron-builder 5m21 (rebuild node-pty 1m26, nén NSIS 1m38), smoke bộ cài 2m23, PyInstaller 2m14 |
| `engine (windows)` | 7–9 phút | pytest tuần tự 8m33 |
| `package (macos)` | ~6 phút | electron-builder 2m44, PyInstaller 2m00 |
| `engine (macos)` | ~5 phút | pytest 4m37 |
| `desktop (windows / macos)` | ~5 / 2–5 phút | vitest |

## Quyết định

1. **Job `changes` (`tools/ci/changes.mjs`) chọn phần việc nặng theo tệp đổi của PR.**
   - Luật dựa trên đầu vào thật của test (ví dụ: `test_docs_secrets` quét mọi `.md`, nên PR chỉ đổi tài liệu vẫn chạy test này).
   - Đường dẫn chưa có luật, lỗi API, hoặc PR quá 3.000 tệp thì chạy đủ.
   - Push lên `main` và tag `v*` luôn chạy đủ.
2. **Job bắt buộc (`engine`, `desktop`) không bị bỏ ở cấp job; chỉ bỏ từng bước nặng** để matrix check của ruleset luôn có kết quả.
3. **`package` không còn là check bắt buộc của PR.** Ruleset `main-guard` giữ **6 check bắt buộc**: `lint`, `module-rules`, `engine` (macOS + Windows) và `desktop` (macOS + Windows).
   - PR chỉ chạy `package` khi đổi tệp đóng gói hoặc dependency (`electron-builder.yml`, `engine/packaging/`, `nex-runtime.json`, `apps/desktop/scripts/`, đường smoke, `pyproject.toml`/`uv.lock`, `package.json`/lockfile, workflow).
   - Mọi commit trên `main` vẫn đóng gói và smoke bộ cài trên hai hệ điều hành; `release` chờ `version-check` + 8 job lõi (`lint`, `module-rules`, `engine`×2, `desktop`×2, `package`×2).
4. **Engine chạy song song bằng `pytest-xdist` (`-n auto`)**; trên runner Windows đặt `TEMP`/`TMP` về `runner.temp`.
5. **Tắt quét thời gian thực của Defender trên runner Windows** (máy tạm, `continue-on-error`).

## Hệ quả

- PR chỉ đổi tài liệu hoàn tất CI trong dưới 1 phút (trước đây 10–11 phút).
- `engine (windows)` giảm từ 9m19 xuống ~3m38; `engine (macos)` giảm còn ~3 phút.
- Lỗi đóng gói được kiểm ở commit merge trên `main`; điều kiện hoàn tất công việc yêu cầu CI commit merge trên `main` xanh đủ các job thực thi.
- Bất biến workflow được khoá tự động bởi `engine/tests/repo/test_ci_workflow.py` và `apps/desktop/test/ci-changes.test.ts`.

## Phương án đã loại

- **Hạ mức nén NSIS:** bộ cài vượt giới hạn 500 MB (`apps/desktop/scripts/check-installer.mjs`).
- **Chỉ đóng gói khi phát hành:** dồn lỗi đóng gói đến sát ngày bảo vệ.
- **Tắt `npmRebuild` của electron-builder:** dễ bỏ sót lỗi native `node-pty` trên Windows.
