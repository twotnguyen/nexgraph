# Chạy kiểm thử NexGraph

Tài liệu này gom các lệnh chạy test và các nhóm **opt-in** (chỉ chạy khi đặt biến môi trường) để không phải đọc comment trong tệp test. Kế hoạch kiểm thử của bản phát hành ở [release/test-plan.md](release/test-plan.md).

## 1. Lệnh cơ bản

```sh
# engine (Python), song song mỗi lõi một worker (pytest-xdist; bỏ `-n auto` khi cần đọc log tuần tự)
cd engine && env -u PYTHONPATH uv run --locked pytest -q -n auto

# kiểm thử 176 kịch bản CSDL SQLite (Graph v9 + App v4 + Global v1)
cd engine && env -u PYTHONPATH uv run --locked python -X utf8 ../design/database/kiem_thu.py

# desktop (Electron/Vitest) + typecheck
env -u PYTHONPATH pnpm test
pnpm typecheck

# luật phụ thuộc giữa module + lint (Ruff + Mypy + Biome) + kiểm giấy phép
pnpm rules:strict
pnpm lint
node tools/ci/check-licenses.mjs
```

`env -u PYTHONPATH` không phải mẹo trang trí: xem mục 4.

### CI chỉ chạy phần bị ảnh hưởng (PR)

Job `changes` của `.github/workflows/ci.yml` đọc danh sách tệp đổi của PR và [tools/ci/changes.mjs](../tools/ci/changes.mjs) quyết định phần việc nặng nào cần chạy:

- **Tài liệu `.md`:** chỉ chạy kiểm tra che secret của engine (test này quét mọi `.md`); riêng tệp ảnh trong `docs/` hoặc `design/` kích hoạt thêm kiểm tra phía desktop.
- **Mã desktop (renderer, main, preload, contracts) hoặc test desktop:** chạy test desktop (và kích hoạt `e2e` khi đổi mã UI/vòng đời app).
- **Mã engine:** test engine và test desktop (E2E dùng engine thật), không đóng gói.
- **Test engine:** không đóng gói, không test desktop. Riêng `engine/tests/fixtures/**` thì vẫn test desktop, vì E2E desktop dùng fixture này.
- **Tệp đóng gói** (`electron-builder.yml`, `engine/packaging/`, `nex-runtime.json`, `apps/desktop/scripts/`, `src/main/app/smoke*.ts`) **hoặc dependency** (`pyproject.toml`, `uv.lock`): có đóng gói.
- **Tệp `.github/`, `tools/ci/`, `package.json`, lockfile, hoặc đường dẫn chưa có luật:** chạy đủ.

6 check bắt buộc (`lint` — gồm Ruff, Mypy, Biome và `check-licenses.mjs`, `module-rules`, `engine`/`desktop` × 2) luôn có kết quả: job vẫn chạy, chỉ các bước nặng được bỏ qua. `package` và `e2e` (macOS + Windows) chạy khi được kích hoạt bởi `changes.mjs`; `audit` (kiểm lỗ hổng phụ thuộc) chạy ở chế độ báo cáo không chặn merge. **Push lên `main` luôn chạy đủ 12 job** (`11` job thực thi chính gồm `changes`, `lint`, `module-rules`, `engine`×2, `desktop`×2, `e2e` macOS, `e2e-windows`, `package`×2, cộng `audit`), và **tag `v*` chạy đủ 14 job** (+ `version-check`, `release`), nên lỗi lọt qua bộ lọc của PR vẫn bị bắt trên commit merge. `main` đỏ ở `package` hoặc `e2e` thì sửa ngay.

Thêm một test đọc tệp ngoài thư mục của nó (tài liệu, ảnh, workflow, lược đồ `design/database/`) thì phải sửa luật trong `changes.mjs` và `apps/desktop/test/ci-changes.test.ts`.

## 2. Nhóm opt-in

| Biến | Nhóm test | Cách chạy | Vì sao không chạy mặc định |
|---|---|---|---|
| `NEXGRAPH_E2E=1` | `apps/desktop/test/ai-e2e.test.ts` và các test cần engine Python thật + LLM giả | `NEXGRAPH_E2E=1 pnpm --filter @nexgraph/desktop test ai-e2e` | cần engine chạy được và thời gian lâu hơn |
| E2E Electron (Playwright) | 6 kịch bản trong `apps/desktop/e2e/` (`app.spec.ts`, `editor-impact.spec.ts`, `git-and-terminal.spec.ts`, `nex-ui-webview.spec.ts`, `settings-and-licenses.spec.ts`, `views-and-search.spec.ts`) | `pnpm --dir apps/desktop e2e` | mở cửa sổ Electron thật, CI chạy song song ở `e2e` (`macos-latest`) và `e2e-windows` (`windows-latest`) |
| `NEXGRAPH_DEBUG_IT=1` | `apps/desktop/test/debug-manager.test.ts` (10 test) và `apps/desktop/test/debug-launch-config.test.ts` (5 test) | `NEXGRAPH_DEBUG_IT=1 pnpm --dir apps/desktop exec vitest run test/debug-manager.test.ts test/debug-launch-config.test.ts` | tải js-debug và debugpy từ mạng về thư mục tạm, chạy tiến trình thật |

- CI đặt `NEXGRAPH_E2E: '1'` ở job desktop; 15 test DAP (`NEXGRAPH_DEBUG_IT=1`) chỉ chạy khi có người chạy tay.
- Khi chạy tay, ghi kết quả vào biên bản nghiệm thu (ngày, máy, phiên bản adapter).

## 3. Chạy trên bản đóng gói

```sh
pnpm --filter @nexgraph/desktop package:dir          # build app trong apps/desktop/dist
pnpm --filter @nexgraph/desktop smoke:packaged       # smoke bản vừa build
# hoặc kiểm thẳng bộ cài:
node apps/desktop/scripts/smoke-packaged.mjs --installer <tệp .exe|.dmg>
```

Smoke kiểm dòng `SMOKE OK` với đủ trường như CI; danh sách trường ở [release/README.md](release/README.md). Thêm `--disable-webgl` để kiểm fallback Bản đồ.

## 4. Bẫy `PYTHONPATH` (và `PYTHONHOME`)

Nếu môi trường cha đặt `PYTHONPATH` trỏ tới gói Python của dự án khác (ví dụ môi trường ảo/shell khác), tiến trình engine do app spawn sẽ thừa hưởng biến đó, import nhầm module và thoát ngay; app báo **"Engine thoát trước khi sẵn sàng (exit 1)"**. Đây là bẫy của môi trường, không phải lỗi mã.

Cách tránh:

```sh
env -u PYTHONPATH -u PYTHONHOME pnpm test
env -u PYTHONPATH -u PYTHONHOME pnpm dev
```

Mã sản phẩm đã lọc bỏ `PYTHONPATH` và `PYTHONHOME` cùng đặt `PYTHONNOUSERSITE=1` khi spawn engine (`python-env.ts` và mọi cấu hình MCP sinh ra), nhưng vẫn nên chạy lệnh `env -u PYTHONPATH -u PYTHONHOME` ở shell khi chạy `pytest` hoặc `pnpm dev` trực tiếp trên máy có nhiều môi trường Python.

## 5. Hồ sơ dữ liệu riêng khi thử

```sh
NEXGRAPH_USER_DATA_DIR=/tmp/nexgraph-test/user-data \
NEXGRAPH_DATA_DIR=/tmp/nexgraph-test/engine-data \
pnpm dev
```

Dùng thư mục riêng cho mỗi lượt để không lẫn phiên chat, chỉ mục và khóa MCP với dữ liệu đang dùng. Trên macOS, đặt trong thư mục có dấu và khoảng trắng để kiểm luôn đường dẫn Unicode.

## 6. Kiểm thử giao diện bằng CDP

Có thể khởi chạy Electron kèm `--remote-debugging-port=<cổng>` và hồ sơ tạm (`NEXGRAPH_USER_DATA_DIR`, `NEXGRAPH_DATA_DIR` trong `/tmp/`) để kiểm thử giao diện, phím/chuột và chụp ảnh màn hình tự động qua Chrome DevTools Protocol (CDP). Không dùng app NexGraph làm công cụ để tự mở chính mã nguồn `nexgraph/` trong lúc phát triển.
