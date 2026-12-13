# Kiểm thử và CI NexGraph

## 1. Lệnh kiểm thử cơ bản ở máy

```sh
# Engine (Python) — bọc trong subshell để chạy liền mạch từ gốc nexgraph/
(cd engine && env -u PYTHONPATH uv run --locked pytest -q -n auto)

# Kiểm thử ràng buộc lược đồ SQLite (Graph v9 + App v4 + Global v1)
(cd engine && env -u PYTHONPATH uv run --locked python -X utf8 ../design/database/kiem_thu.py)

# Desktop (Vitest) + typecheck
env -u PYTHONPATH pnpm test
pnpm typecheck

# Luật module + lint (Ruff, Mypy, Biome) + kiểm giấy phép
pnpm rules:strict
pnpm lint
node tools/ci/check-licenses.mjs
```

### Lệnh nhanh cho thay đổi nhỏ (TEST-03)

`pnpm test:quick` chọn tập kiểm thử theo **tập tệp đổi cục bộ** (untracked, staged, đổi đang có — kể cả
đổi tên — và commit local so với nhánh cơ sở, mặc định nhánh upstream rồi `origin/main`), rồi tự chạy
phần liên quan. Không chạy app, giới hạn ≤ 2 worker (`pytest -n 2`, `vitest --maxWorkers 2`), không đóng
gói; thất bại ở bất kỳ bước nào lan ra mã exit (không nuốt lỗi). An toàn như CI: không xác định được phạm vi
(lỗi git, thiếu base) thì chạy ĐỦ, không để phạm vi trống "qua xanh" giả.

```sh
pnpm test:quick            # chọn theo diff rồi chạy
pnpm test:quick:plan       # chỉ in kế hoạch (dry-run), không chạy
pnpm test:full             # chạy đủ: engine pytest -n 2 + desktop vitest --maxWorkers 2
QUICK_BASE=<ref> pnpm test:quick   # cơ sở so sánh commit local tường minh
```

> Luôn dùng `env -u PYTHONPATH` nếu máy có nhiều môi trường Python (xem mục 4).

## 2. Nhóm kiểm thử tuỳ chọn (opt-in)

| Biến / Lệnh | Phạm vi | Cách chạy |
|---|---|---|
| `NEXGRAPH_E2E=1` | Test tích hợp desktop với engine Python thật + LLM giả (`ai-e2e.test.ts`…) | `NEXGRAPH_E2E=1 pnpm --filter @nexgraph/desktop test ai-e2e` |
| Playwright Electron E2E | 6 kịch bản cửa sổ Electron thật (`apps/desktop/e2e/`) | `pnpm --dir apps/desktop e2e` |
| `NEXGRAPH_DEBUG_IT=1` | 15 test DAP thật (`js-debug`, `debugpy`, cần tải adapter) | `NEXGRAPH_DEBUG_IT=1 pnpm --dir apps/desktop exec vitest run test/debug-manager.test.ts test/debug-launch-config.test.ts` |
| `CHECK_I18N=1` | Kiểm tra mọi chuỗi `tr()`/`msg()` tiếng Việt đều có bản dịch tiếng Anh trong `uiEn` | `CHECK_I18N=1 pnpm --filter @nexgraph/desktop test keys` |

## 3. Hành vi CI (`.github/workflows/ci.yml`)

- **Push lên `main`:** tự động hủy lượt cũ nếu push liên tiếp (`cancel-in-progress: true`) và chạy **đủ** phần lõi: `lint`, `module-rules`, `engine` (macOS + Windows), `desktop` (macOS + Windows), `audit` (báo cáo không chặn). Chạy đủ trên `main` là cách an toàn tương đương "diff theo SHA successful gần nhất" — vì `cancel-in-progress` có thể hủy lượt test của commit trước nên diff theo `event.before` có thể bỏ sót test; chạy đủ thì không bao giờ bỏ sót.
- **Push tag `v*` hoặc chạy tay `workflow_dispatch`:** chạy đủ toàn bộ, bao gồm thêm `e2e` (macOS + Windows), `package` (đóng gói + smoke bộ cài macOS/Windows), `version-check` và `release` (khi là tag `v*`).
- **Regression định kỳ (`schedule`, Chủ nhật 03:00 UTC):** chạy đủ kiểm lõi với coverage cả 2 OS (lint, module-rules, engine×2, desktop×2, audit), KHÔNG đóng gói, không e2e, không release — lịch không publish.
- **Pull Request (nếu mở PR):** lọc phần chạy nặng theo tệp đổi qua [`tools/ci/changes.mjs`](../tools/ci/changes.mjs). Job `changes` ghi `GITHUB_STEP_SUMMARY` phân biệt job thật và no-op.

## 4. Chạy trên bản đóng gói

```sh
pnpm --filter @nexgraph/desktop package:dir          # build app trong apps/desktop/dist
pnpm --filter @nexgraph/desktop smoke:packaged       # smoke bản vừa build
# hoặc kiểm thẳng bộ cài:
node apps/desktop/scripts/smoke-packaged.mjs --installer <tệp .exe|.dmg>
```

## 5. Bẫy `PYTHONPATH` và hồ sơ cô lập khi thử

Nếu shell cha đặt `PYTHONPATH`/`PYTHONHOME`, engine spawn ra có thể import nhầm gói và thoát với `exit 1`. Khi chạy thử hoặc mở app cục bộ, luôn cô lập:

```sh
env -u PYTHONPATH -u PYTHONHOME \
  NEXGRAPH_USER_DATA_DIR=/tmp/nexgraph-test/user-data \
  NEXGRAPH_DATA_DIR=/tmp/nexgraph-test/engine-data \
  pnpm dev
```

Để điều khiển UI Electron qua CDP (chụp ảnh, kiểm DOM), thêm `--remote-debugging-port=9333`. Không dùng app NexGraph tự mở chính thư mục mã nguồn `nexgraph/`.
