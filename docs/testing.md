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

> Luôn dùng `env -u PYTHONPATH` nếu máy có nhiều môi trường Python (xem mục 4).

## 2. Nhóm kiểm thử tuỳ chọn (opt-in)

| Biến / Lệnh | Phạm vi | Cách chạy |
|---|---|---|
| `NEXGRAPH_E2E=1` | Test tích hợp desktop với engine Python thật + LLM giả (`ai-e2e.test.ts`…) | `NEXGRAPH_E2E=1 pnpm --filter @nexgraph/desktop test ai-e2e` |
| Playwright Electron E2E | 6 kịch bản cửa sổ Electron thật (`apps/desktop/e2e/`) | `pnpm --dir apps/desktop e2e` |
| `NEXGRAPH_DEBUG_IT=1` | 15 test DAP thật (`js-debug`, `debugpy`, cần tải adapter) | `NEXGRAPH_DEBUG_IT=1 pnpm --dir apps/desktop exec vitest run test/debug-manager.test.ts test/debug-launch-config.test.ts` |
| `CHECK_I18N=1` | Kiểm tra mọi chuỗi `tr()`/`msg()` tiếng Việt đều có bản dịch tiếng Anh trong `uiEn` | `CHECK_I18N=1 pnpm --filter @nexgraph/desktop test keys` |

## 3. Hành vi CI (`.github/workflows/ci.yml`)

- **Push lên `main`:** tự động hủy lượt cũ nếu push liên tiếp (`cancel-in-progress: true`), chạy nhanh gồm `lint` (Ruff, Mypy, Biome, `check-licenses.mjs`), `module-rules`, `engine` (macOS + Windows), `desktop` (macOS + Windows) và `audit` (báo cáo không chặn).
- **Push tag `v*` hoặc chạy tay `workflow_dispatch`:** chạy đủ toàn bộ, bao gồm thêm `e2e` (macOS + Windows), `package` (đóng gói + smoke bộ cài macOS/Windows), `version-check` và `release` (khi là tag `v*`).
- **Pull Request (nếu mở PR):** lọc phần chạy nặng theo tệp đổi qua [`tools/ci/changes.mjs`](../tools/ci/changes.mjs).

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
