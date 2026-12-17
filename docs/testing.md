# Kiểm thử và CI NexGraph

## 1. Lệnh kiểm thử cơ bản ở máy

```sh
# Engine (Python) — bọc trong subshell để chạy liền mạch từ gốc nexgraph/
(cd engine && env -u PYTHONPATH uv run --locked pytest -q -n auto)

# Kiểm thử ràng buộc lược đồ SQLite (Graph v11 + App v6 + Global v2 — 237 ca)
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

`pnpm test:quick` gom tập tệp đổi cục bộ (untracked, staged, đổi đang có, commit local so với nhánh cơ sở
mặc định upstream rồi `origin/main`; đổi tên và tệp bị xoá giữ ĐỦ cả hai phía, tên unicode an toàn nhờ
`git -z --no-renames`) rồi chạy **fast lane**:

- **Desktop:** `vitest related` chọn test theo đồ thị import của tệp đổi, cộng nhóm test đọc thẳng mã nguồn
  (`SOURCE_GUARDS` trong `tools/ci/quick.mjs`). Đổi CSS chỉ chạy `CSS_GUARDS`. Test mới đọc tệp nguồn bằng
  `readFileSync` phải được thêm vào danh sách tương ứng.
- **Engine:** thư mục `tests/<pkg>`; riêng `core/` và `storage/` là tầng nền nên chạy đủ pytest engine.

Không chắc nhắm đúng (tệp bị xoá, `packages/contracts`, cấu hình, script…) thì chạy đủ. Không chạy app, không
đóng gói; thất bại ở bất kỳ bước nào lan ra mã exit. Số worker tự chọn theo số lõi; máy yếu đặt
`QUICK_WORKERS=2`. `test:quick` không chạy typecheck.

```sh
pnpm test:quick            # chọn theo diff rồi chạy (fast lane)
pnpm test:quick:plan       # chỉ in kế hoạch (dry-run), không chạy
pnpm test:full             # đủ: engine pytest -n auto + SQLite kiem_thu.py + desktop vitest
                           #      + typecheck + lint + rules:strict + check-licenses
QUICK_BASE=HEAD pnpm test:quick   # macOS: chỉ xét thay đổi chưa commit trên nhánh lớn
# PowerShell: $env:QUICK_BASE='HEAD'; try { pnpm test:quick } finally { Remove-Item Env:QUICK_BASE }
```

> Luôn dùng `env -u PYTHONPATH` nếu máy có nhiều môi trường Python (xem mục 4).

## 2. Nhóm kiểm thử tuỳ chọn (opt-in)

| Biến / Lệnh | Phạm vi | Cách chạy |
|---|---|---|
| `NEXGRAPH_E2E=1` | Test tích hợp desktop với engine Python thật + LLM giả (`ai-e2e.test.ts`…) | `NEXGRAPH_E2E=1 pnpm --filter @nexgraph/desktop test ai-e2e` |
| Playwright E2E | 14 kịch bản (13 qua Electron và 1 khởi động runtime riêng), chia `@critical` (6) và `@observation` (8) | `pnpm --dir apps/desktop e2e --grep @critical` · `... --grep @observation` · liệt kê: `pnpm --dir apps/desktop exec playwright test --list` |
| `NEXGRAPH_DEBUG_IT=1` | 15 test DAP thật (`js-debug`, `debugpy`, cần tải adapter) | `NEXGRAPH_DEBUG_IT=1 pnpm --dir apps/desktop exec vitest run test/debug-manager.test.ts test/debug-launch-config.test.ts` |
| `CHECK_I18N=1` | Kiểm tra mọi chuỗi `tr()`/`msg()` tiếng Việt đều có bản dịch tiếng Anh trong `uiEn` | `CHECK_I18N=1 pnpm --filter @nexgraph/desktop test keys` |

## 3. Hành vi CI (`.github/workflows/ci.yml`)

- **Push lên `main`:** tự hủy lượt cũ nếu push liên tiếp. So với SHA của lượt push `main` thành công gần nhất của `ci.yml`, không chỉ `event.before`, để không bỏ sót thay đổi của lượt bị hủy. `git diff` từ merge-base đến HEAD với `-z --no-renames` lấy cả tên cũ/mới và tệp bị xoá. Thiếu mốc, lỗi API, force-push hoặc không xác định → chạy đủ kiểm lõi. Engine và Desktop chỉ thu coverage khi chạy theo lịch, thủ công và trên tag `v*`, không thu cho PR và push nhánh thông thường. Job `desktop` chia Vitest thành 2 phần trên mỗi OS (`--shard`); coverage chạy trọn ở phần 1.
- **Push tag `v*` hoặc chạy tay `workflow_dispatch`:** chạy đủ toàn bộ, bao gồm thêm `e2e` (macOS + Windows), `package` (đóng gói + smoke bộ cài macOS/Windows), `version-check` và `release` (khi là tag `v*`).
- **Regression định kỳ (`schedule`, Chủ nhật 03:00 UTC):** chạy đủ kiểm lõi + `e2e` cả 2 OS với coverage, KHÔNG đóng gói, không release — lịch không publish.
- **E2E Electron chia 2 phân vùng độc lập (TEST-04):** mỗi kịch bản có mã `[E2E-…]` trong tiêu đề và đúng một tag.
  - `@critical` (chặn release): `E2E-CORE-SMOKE`, `E2E-EDITOR-IMPACT`, `E2E-WEBVIEW` (render `nxpage://` + chặn mạng ngoài — ràng buộc bảo mật), `E2E-NEX-COLDSTART`, `E2E-NEX-CITE` (lazy-start + chip trích dẫn thật/giả), `E2E-NEX-EDIT` (duyệt/từ chối/hoàn tác). Chạy ở job `e2e` (macOS) và `e2e-windows` trên tag `v*`, `workflow_dispatch`, `schedule`. **Fail-closed:** Playwright đỏ → job đỏ; thêm bước `apps/desktop/e2e/verify-critical.mjs` đọc báo cáo JSON và đỏ khi thiếu/trùng bất kỳ critical bắt buộc, hoặc test không phải `status=expected` + `expectedStatus=passed` + đúng 1 attempt `passed` (cấm skipped/fixme/`test.fail`/flaky/không có kết quả), báo cáo thiếu/hỏng, hoặc có `@critical` chưa đăng ký trong `REQUIRED_CRITICAL`. Retry CI giữ 1 (chỉ để ghi trace); critical xanh nhờ retry vẫn bị coi là flaky = đỏ.
  - `@observation` (không chặn): `E2E-VIEWS-SEARCH`, `E2E-GIT-TERMINAL`, `E2E-SETTINGS`, cùng 5 kịch bản góc nhìn mới `E2E-M0-VIEWSHELL-TABS` (`m0-viewshell-tabs`), `E2E-M1-OVERVIEW-API` (`m1-overview-api`), `E2E-M2-C4-STACK-INFRA` (`m2-c4-stack-infra`), `E2E-M3-SCREENS` (`m3-screens`), `E2E-M4-HISTORY-STUDY-EXPORT` (`m4-history-study-export`). Chạy riêng ở job `e2e-observation` (2 OS, `continue-on-error` cấp job): lỗi vẫn hiện đỏ + annotation `::error` + summary + artifact trace, nhưng không chặn run và `release` không chờ job này.
  - **Fixture bộ phân giải M5 (Engine `tests/indexing/` & `tests/analysis/`):** kiểm thử route HTTP, ORM/CSDL và điều hướng UI đa ngôn ngữ gồm `test_jvm_resolvers.py`, `test_go_resolvers.py`, `test_php_resolvers.py`, `test_swift_resolvers.py`, `test_ruby_resolvers.py`, `test_rust_resolvers.py`, `test_ui_navigation_resolver.py`, `test_manifests.py`, `test_cross_layer_di_orm.py`, `test_http_routes.py`, cùng các test góc nhìn/xuất gói `test_overview_profile.py`, `test_routes_catalog.py`, `test_c4.py`, `test_stack.py`, `test_infra_security.py`, `test_screens.py`, `test_study.py`, `test_bundle_export.py`.
  - Thêm kịch bản `@critical` mới = thêm mã vào `REQUIRED_CRITICAL`; `apps/desktop/test/ci-tier.test.ts` kiểm hai tập khớp nhau, `release.needs`, điều kiện chỉ-push-tag và các ca âm của `verify-critical`.
  - Chẩn đoán Nex: `E2E-NEX-COLDSTART` chạy thẳng `opencode serve` với HOME/XDG cô lập và env theo allowlist (không secret) để tách lỗi runtime/nền tảng khỏi lỗi UI; các spec Nex dùng mock provider loopback, và khi panel báo lỗi khởi động Nex **mới** (không có trong ảnh chụp alert trước lúc gửi, không phải "Đã từ chối thao tác" chủ đích) sẽ **fail ngay** thay vì chờ 60 s. Kèm theo là chẩn đoán đã sanitize (loại lỗi như `sqlite-locked-or-migration`/`config-invalid`/`permission`…, exit code, signal, thời gian sống — không bao giờ in stderr thô): trên macOS/Linux `NEX_OPENCODE_BIN` trỏ tới wrapper test-only bao đúng binary thật (`e2e/nex-diagnostics.ts`); trên Windows (không bọc được) test chạy lại binary trên bản sao cấu hình/HOME app đã sinh, sau khi test đã thất bại.
  - Giới hạn Windows: chưa có bằng chứng chạy cục bộ trên Windows; hành vi `taskkill`, Defender và đường dẫn chỉ được xác nhận qua runner `windows-latest`.
- **Pull Request (nếu mở PR):** lọc phần chạy nặng theo tệp đổi qua [`tools/ci/changes.mjs`](../tools/ci/changes.mjs). Job `changes` ghi `GITHUB_STEP_SUMMARY` phân biệt job thật và no-op, báo package theo điều kiện thật của sự kiện.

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
