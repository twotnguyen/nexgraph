# Quy trình phát hành bộ cài NexGraph

## 1. Phân 2 mức phát hành

- **Bản thử nghiệm (`vX.Y.Z-alpha.N`, `-beta.N`, `-rc.N`):** chỉ cần `main` xanh CI (`lint`, `module-rules`, `engine`, `desktop`) và người phát hành xác nhận là gắn tag được ngay. Tag có dấu `-` được CI tự tạo GitHub Release ở chế độ `--prerelease`.
- **Bản chính thức (`vX.Y.Z`):** kiểm thử tay các luồng chính trên bộ cài dựng từ `workflow_dispatch` / bản alpha trước khi gắn tag chính thức.

## 2. Tăng version ở 4 tệp + `engine/uv.lock`

Job `version-check` (chạy `tools/ci/check-version.mjs`) đối chiếu tag `v<version>` với cả 4 tệp (semver ở JS, PEP 440 ở Python — ví dụ `0.3.0-alpha.1` ↔ `0.3.0a1`):

| Tệp | Trường |
|---|---|
| `package.json` | `"version"` |
| `apps/desktop/package.json` | `"version"` |
| `engine/pyproject.toml` | `version` |
| `engine/src/nexgraph_engine/__init__.py` | `__version__` |
| `engine/uv.lock` | cập nhật bằng `cd engine && uv lock` |

Kiểm tra nhanh:
```sh
grep -n '"version"' package.json apps/desktop/package.json
grep -n '^version = ' engine/pyproject.toml
grep -n '__version__' engine/src/nexgraph_engine/__init__.py
```

## 3. Gắn và đẩy tag phát hành

```sh
git tag -a "v<version>" -m "NexGraph <version>"
git push origin "v<version>"
```

CI sẽ tự chạy `version-check`, `lint`, `module-rules`, `engine`×2 OS, `desktop`×2 OS × 2 shard Vitest, `e2e`×2 OS, `package`×2 (giới hạn kích thước bộ cài `< 2 GiB` khớp giới hạn GitHub Releases trong `apps/desktop/scripts/check-installer.mjs`) và tạo GitHub Release với đủ bộ asset (`.dmg`, `.exe`, 2 `.build.json`, `latest.yml`, `.blockmap`). Lưu ý (TEST-04): job `release` chỉ chạy khi **push tag `v*`** (không bao giờ khi `workflow_dispatch`/`schedule`/PR) và chờ `version-check`, `lint`, `module-rules`, `engine`, `desktop`, `package` **cùng `e2e` (macOS) và `e2e-windows`** — hai job này chạy phân vùng `@critical` (smoke lõi, editor lưu/impact, webview chặn mạng ngoài, cold start Nex, trích dẫn, duyệt/từ chối/hoàn tác) theo kiểu fail-closed: thiếu, skipped, flaky hoặc đỏ ở bất kỳ OS nào thì `release` không chạy. Bước đầu của `release` còn kiểm lại `needs` phải đủ và đều `success`. Kịch bản quan sát (`@observation`) chạy riêng ở `e2e-observation`, báo lỗi nhưng không chặn. Muốn thử cổng mà không publish: chạy tay `workflow_dispatch` (chạy E2E nhưng `release` bị bỏ qua). Không retag để né: nếu critical đỏ, mở artifact `e2e-<os>-results` (trace + `error-context.md`) và sửa nguyên nhân.

## 4. Lưu ý mở bộ cài chưa ký số

- **macOS:** mở lần đầu gặp Gatekeeper → **System Settings → Privacy & Security → Open Anyway** (hoặc `xattr -dr com.apple.quarantine /Applications/NexGraph.app`).
- **Windows:** SmartScreen → **More info → Run anyway**. Trình cập nhật trong app tắt `autoInstallOnAppQuit` khi chưa ký số Authenticode và mở trang GitHub Releases để người dùng tải thủ công.
