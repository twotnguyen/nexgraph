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

### Model Whisper small đóng kèm bộ cài (H1)

- Lưu ý tương thích: extra `media` ghim `av<19` (`18.1.1`) vì `faster-whisper` 1.2.1 dùng `metadata_errors` mà PyAV 19 đã bỏ.
- Job `package` cài extra Python `media` (`uv sync --locked --extra media` và `uv run --locked --extra media pyinstaller packaging/nexgraph-engine.spec --noconfirm`) để binary engine có `faster-whisper` cùng `ctranslate2`, `onnxruntime`, `tokenizers`, `av`; spec dừng ngay nếu thiếu.
- Trước `electron-builder`, job `package` cache `apps/desktop/build-resources/whisper` theo `hashFiles('apps/desktop/whisper-small.json')` rồi chạy `node apps/desktop/scripts/fetch-whisper-model.mjs` (~484 MB, kiểm SHA-256 từng tệp; sai hash thì xoá tệp và job đỏ). Khi làm tay: chạy script trước, hoặc để `pnpm --filter @nexgraph/desktop run package` tự gọi.
- `check-installer.mjs` kiểm `models/whisper/small/{model.bin,config.json,tokenizer.json,vocabulary.txt}` trong app chưa nén khớp SHA-256 trong `apps/desktop/whisper-small.json` (giống `assertPackagedNexRuntime`).
- Kích thước tham chiếu (macOS arm64): trước H1 `383.993.471 B` (366,2 MiB); sau H1 `885.468.811 B` (844,4 MiB; SHA-256 `c89edc584134413761138efebd9a1176a3884d13079d52f8e89594c4dd603217`) — vẫn dưới trần `< 2 GiB` (`MAX_INSTALLER_BYTES`).
- Engine đóng gói nhận model qua env `NEXGRAPH_WHISPER_DIR=<resources>/models/whisper` do launcher truyền; model người dùng tải trong `<userData>/models/whisper` vẫn thắng bản đóng sẵn. `THIRD_PARTY_LICENSES.md` có mục `faster-whisper-small` (MIT, Systran/OpenAI Whisper).

## 4. Lưu ý mở bộ cài chưa ký số & Cập nhật trong app

- **macOS:** mở lần đầu gặp Gatekeeper → **System Settings → Privacy & Security → Open Anyway** (hoặc `xattr -dr com.apple.quarantine /Applications/NexGraph.app`). Khi đã cài trong `/Applications/NexGraph.app` (có quyền ghi), trình cập nhật trong app tự tải `.dmg`, xác thực mã băm **`SHA-512`** từ `latest-mac.yml`, thay thế nguyên tử `NexGraph.app` (`ditto` kèm rollback tự động) sau khi dừng sạch Engine/Nex và tự khởi động lại sang bản mới (`open -n`); nếu chạy từ DMG chỉ đọc hoặc App Translocation thì tự lùi về mở liên kết DMG thủ công.
- **Windows:** SmartScreen (lần cài đầu) → **More info → Run anyway**. Trình cập nhật trong app kiểm tra `latest.yml`, hiện banner không chặn thao tác; khi người dùng bấm xác nhận sẽ tải bộ cài trong nền có tiến độ `%` (xác thực **`SHA-512`**), đóng sạch Engine/Nex rồi gọi `quitAndInstall(true, true)` để cài đè và tự khởi động lại bản mới. Với bản chưa ký số Authenticode, `autoInstallOnAppQuit` luôn tắt để không bao giờ tự cài ngầm khi người dùng không bấm xác nhận.