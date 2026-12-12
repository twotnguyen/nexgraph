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

CI sẽ tự chạy `version-check`, `lint`, `module-rules`, `engine`×2, `desktop`×2, `e2e`×2, `package`×2 (giới hạn kích thước bộ cài `< 2 GiB` khớp giới hạn GitHub Releases trong `apps/desktop/scripts/check-installer.mjs`) và tạo GitHub Release với đủ bộ asset (`.dmg`, `.exe`, 2 `.build.json`, `latest.yml`, `.blockmap`). Lưu ý: job `release` chờ `version-check`, `lint`, `module-rules`, `engine`, `desktop`, `package` — còn `e2e`/`e2e-windows` chạy song song để quan sát, cố ý không chặn `release` tránh kẹt bản thử nghiệm khi runner Windows chập chờn.

## 4. Lưu ý mở bộ cài chưa ký số

- **macOS:** mở lần đầu gặp Gatekeeper → **System Settings → Privacy & Security → Open Anyway** (hoặc `xattr -dr com.apple.quarantine /Applications/NexGraph.app`).
- **Windows:** SmartScreen → **More info → Run anyway**. Trình cập nhật trong app tắt `autoInstallOnAppQuit` khi chưa ký số Authenticode và mở trang GitHub Releases để người dùng tải thủ công.
