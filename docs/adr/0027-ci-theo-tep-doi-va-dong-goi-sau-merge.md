---
status: accepted
date: 2026-11-27
amends: 0026 (pha 4e: số check bắt buộc)
---
# CI của PR chỉ chạy phần bị ảnh hưởng; đóng gói chạy trên main, không chặn PR

Ngày 27/11/2026 Tình thấy mỗi PR chờ CI quá lâu, kể cả khi chỉ sửa một đoạn nhỏ. Tình đồng ý phương án dưới đây cùng ngày. Thực hiện ở PR #98 (CI-02), merge squash `97dae4e` ngày 27/11/2026; CI của commit merge run 46026380670 xanh đủ 8 job.

## Bối cảnh (đo trên 3 run gần nhất trước khi sửa)

Mọi job đã chạy song song, nên thời gian chờ bằng job chậm nhất:

| Job | Thời gian | Bước lâu nhất |
|---|---|---|
| package (windows) | 9–11 phút | electron-builder 5m21 (rebuild node-pty 1m26, nén NSIS 1m38), smoke bộ cài 2m23, PyInstaller 2m14 |
| engine (windows) | 7–9 phút | pytest tuần tự 8m33 |
| package (macos) | ~6 phút | electron-builder 2m44, PyInstaller 2m00 |
| engine (macos) | ~5 phút | pytest 4m37 |
| desktop (windows / macos) | ~5 / 2–5 phút | vitest |

## Quyết định

1. **Job `changes` (`tools/ci/changes.mjs`) chọn phần việc nặng theo tệp đổi của PR.**
   - Luật dựa trên đầu vào thật của test, không dựa trên thư mục. Ví dụ: `test_docs_secrets` quét mọi `.md`, nên PR chỉ đổi tài liệu vẫn chạy test này.
   - Đường dẫn chưa có luật, lỗi API, hoặc PR quá 3000 tệp thì chạy đủ.
   - Push lên `main` và tag luôn chạy đủ.
2. **Job bắt buộc (`engine`, `desktop`) không bị bỏ ở cấp job; chỉ bỏ từng bước nặng.** `if` ở cấp job làm check matrix `engine (macos-latest)`… không bao giờ có kết quả và PR kẹt.
3. **`package` không còn là check bắt buộc của PR.** Ruleset `main-guard` còn 6 check: `lint`, `module-rules`, `engine` và `desktop` trên macOS và Windows.
   - PR chỉ đóng gói khi đổi tệp đóng gói hoặc dependency: `electron-builder.yml`, `engine/packaging/`, `nex-runtime.json`, `apps/desktop/scripts/`, đường smoke trong main process, `pyproject.toml`/`uv.lock`, `package.json`/lockfile, workflow. Khi đó kết quả chỉ để tham khảo.
   - Mọi commit trên `main` vẫn đóng gói và smoke bộ cài trên hai hệ điều hành. `release` vẫn chờ `package` xanh.
   - Bản ruleset trước khi sửa: `.bot/main-guard-truoc-ci02.json` (khôi phục bằng `gh api -X PUT repos/twotnguyen/nexgraph/rulesets/27850324 --input <tệp>`).
4. **Engine chạy song song bằng pytest-xdist (`-n auto`).** Trên runner Windows, đặt `TEMP`/`TMP` về `runner.temp`. Thư mục tạm mặc định nằm ở ổ C: chậm; đặt lại thì 4 worker mới nhanh hơn chạy tuần tự.
5. **Tắt quét thời gian thực của Defender trên runner Windows** (máy tạm, `continue-on-error`).

## Hệ quả

- PR chỉ đổi tài liệu: CI xong trong **48 giây** (PR thử #99), trước đây 10–11 phút.
- engine (windows) 9m19 → **3m38**; engine (macos) ~5 phút → ~3 phút.
- PR sửa code không còn chờ job đóng gói. Thời gian chờ còn lại do desktop (windows), khoảng 6 phút.
- **Cái giá:** lỗi đóng gói (PyInstaller thiếu hidden import, đường dẫn tài nguyên trong bộ cài, native module) lộ ra trên commit merge chứ không trước merge.
  - Gặp thì `main` đỏ, sửa ngay bằng một PR.
  - Điều kiện "xong" vẫn yêu cầu CI của commit merge xanh đủ 8 job, gồm package × 2.
- Thêm test đọc tệp nằm ngoài thư mục của nó thì phải thêm luật vào `changes.mjs` và `apps/desktop/test/ci-changes.test.ts`. `engine/tests/repo/test_ci_workflow.py` khoá các bất biến trên.

## Phương án đã loại

- **Hạ mức nén NSIS:** bộ cài 350 MB, giới hạn 500 MB (`check-installer.mjs`). Nén kiểu store vượt giới hạn.
- **Chỉ đóng gói khi phát hành:** lỗi dồn qua nhiều PR, không biết commit nào gây ra, và phát hành kẹt đúng lúc cần.
- **Tắt `npmRebuild` của electron-builder (bớt ~1,5 phút):** smoke bộ cài hiện không chạy thử terminal, nên node-pty hỏng sẽ không bị phát hiện. Để sau, làm kèm phần kiểm terminal trong smoke.
