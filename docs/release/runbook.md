# Runbook phát hành NexGraph

Một trang cho người phát hành (hiện là Tình). Tệp này gom các bước bắt buộc trước và sau khi tạo tag phát hành.

## 0. Điều kiện vào

Không tạo tag khi còn bất kỳ điều kiện nào dưới đây chưa đạt:

- Workflow trên `main` có đủ `version-check` (so tag với bốn nguồn version), job `release` chờ đủ `lint`, `module-rules`, `version-check`, `engine`, `desktop`, `package`, và tự gắn `--prerelease` khi tag có dấu `-` (đã có từ #60).
- Phiên bản mới đã được đồng bộ ở bốn tệp nguồn cộng `engine/uv.lock` (bản phát hành thử nghiệm hiện hành: `0.2.0-alpha.8` / engine `0.2.0a8`).
- Mọi lỗi chặn (blocker/Important) của lượt nghiệm thu trước đã merge vào `main`.
- CI của **commit merge cuối trên `main`** xanh đủ **11/11 job thực thi chính** (`changes`, `lint` gồm Ruff/Mypy/Biome/`check-licenses.mjs`, `module-rules`, `engine`×2, `desktop`×2, `e2e`×2 macOS & Windows, `package`×2; tổng **12 job** trên `main` gồm cả `audit` báo cáo, và **14 job** trên tag `v*` khi chạy thêm `version-check` + `release`). Job `release` chờ `version-check` + 8 job lõi (`lint`, `module-rules`, `engine`×2, `desktop`×2, `package`×2).
- Bản dựng từ `main` cuối đã được nghiệm thu: cài đúng bộ cài, làm checklist trên máy macOS (và Windows nếu có máy), biên bản trong [acceptance/](acceptance/) ghi Đạt các mục chặn. Biên bản của bản trước **không thay** cho lượt nghiệm thu bộ cài dựng từ commit mới.
- Ruleset `main-guard` xanh.

**Ghi SHA nghiệm thu — `ACCEPTED_SHA`.** Ngay sau lượt nghiệm thu, ghi lại SHA đầy đủ (40 ký tự) của **commit merge trên `main` đã dựng ra đúng bộ cài vừa nghiệm thu**: lấy trường `commit` trong `.build.json` của artifact và đối chiếu biên bản trong [acceptance/](acceptance/) — không lấy từ `git rev-parse HEAD` hay trí nhớ. Đây là SHA duy nhất được phép gắn tag ở mục 3:

```sh
ACCEPTED_SHA=<sha-đầy-đủ-ghi-trong-.build.json-và-biên-bản>
git fetch origin
git rev-parse origin/main
git merge-base --is-ancestor "$ACCEPTED_SHA" origin/main && echo "ACCEPTED_SHA có trong main"
```

- `git rev-parse origin/main` **bằng** `ACCEPTED_SHA`: đúng trạng thái, đi tiếp mục 1–2 rồi tag ở mục 3.
- `ACCEPTED_SHA` là **tổ tiên** của `origin/main` (main đã tiến thêm sau lượt nghiệm thu): **dừng**. Các commit sau `ACCEPTED_SHA` chưa có CI xanh đủ và chưa được nghiệm thu; gắn tag vào `origin/main` lúc này là phát hành bản chưa ai nghiệm thu. Chạy lại nghiệm thu trên `main` mới rồi cập nhật `ACCEPTED_SHA`, hoặc quyết định bỏ các commit đó — không tự tag.
- `main` **không chứa** `ACCEPTED_SHA` (lệnh `merge-base` trả khác 0): SHA sai hoặc thuộc nhánh chưa merge — dừng, kiểm lại `.build.json`/biên bản.

## 1. Tăng version ở bốn tệp (cộng `uv.lock`)

Phải khớp nhau; sau #60, job `version-check` (và `package`) gọi `tools/ci/check-version.mjs` để so tag với **cả bốn nguồn version**; trên workflow cũ chỉ `package` so `tag == version` của `apps/desktop/package.json`:

| Tệp | Trường | Ghi chú |
|---|---|---|
| `package.json` (gốc) | `"version"` | Từ đợt V1 (24/11/2026) đã về cùng số với app; trước đó lệch (0.1.0 so với 0.1.2) |
| `apps/desktop/package.json` | `"version"` | Nguồn cho tên tệp bộ cài và bước kiểm tag; viết theo semver (vd. `0.2.0-alpha.8`) |
| `engine/pyproject.toml` | `version` | `nexgraph-engine`; viết theo PEP 440 (vd. `0.2.0a8`) |
| `engine/src/nexgraph_engine/__init__.py` | `__version__` | Giá trị engine trả ở `/v1/health` và hiện trên thanh trạng thái app; cùng dạng PEP 440 |
| `engine/uv.lock` | `[[package]] name = "nexgraph-engine"` → `version` | Cập nhật bằng `cd engine && uv lock` sau khi sửa pyproject; chỉ đổi dòng version của gói, không nâng phụ thuộc |

Bản alpha dùng semver ở hai `package.json` và PEP 440 ở phía Python: ví dụ `0.2.0-alpha.8` ↔ `0.2.0a8`. `engine/tests/repo/test_version_consistency.py` so bốn tệp (và `uv.lock`) khớp nhau, nên bump sót sẽ đỏ ngay ở `pytest`.

Kiểm nhanh trước khi commit:

```sh
grep -n '"version"' package.json apps/desktop/package.json
grep -n '^version = ' engine/pyproject.toml
grep -n '__version__' engine/src/nexgraph_engine/__init__.py
grep -A1 'name = "nexgraph-engine"' engine/uv.lock | grep version
```

Commit dạng `chore: phát hành <version>`, mở PR, chờ 6 check bắt buộc (và `package` nếu kích hoạt) xanh, merge.

## 2. Tải artifact và đối chiếu

1. Mở lượt Actions của **commit merge** trên `main`; chỉ dùng lượt xanh đủ 11/11 job thực thi chính (12/12 gồm cả `audit`).
2. Tải hai gói `NexGraph-<version>-macos-arm64` và `NexGraph-<version>-windows-x64`.
3. Mỗi gói có bộ cài và tệp `.build.json`. Đối chiếu `version`, `platform`, `arch`, `filename`, `bytes`, `sha256`, `commit`, `run`.
4. Tính hash tệp thực tế: `shasum -a 256 <tệp>` (macOS) hoặc `Get-FileHash -Algorithm SHA256 -LiteralPath '<tệp>'` (PowerShell). So không phân biệt hoa/thường.
5. Ghi tên tệp, byte, SHA-256, commit, run id vào biên bản.

## 3. Tạo tag (Tình duyệt trước)

Chỉ tạo tag khi **mục 0** đã đạt hết. Tag gắn vào **đúng `ACCEPTED_SHA`** đã nghiệm thu — không gắn `HEAD` sau `git pull`, không gắn nhánh PR hay commit chưa merge:

```sh
# ACCEPTED_SHA lấy từ mục 0; ví dụ <version> = 0.2.0-alpha.8
test "$(git rev-parse origin/main)" = "$ACCEPTED_SHA" \
  || { echo "main khác ACCEPTED_SHA — dừng, xem mục 0"; exit 1; }
git tag -a "v<version>" "$ACCEPTED_SHA" -m "NexGraph <version>"
git push origin "v<version>"
```

`git tag -a … "$ACCEPTED_SHA"` nhận commit tường minh nên tag không phụ thuộc nhánh đang đứng hay `main` vừa tiến; đừng dùng `git tag v<version>` trần (mặc định gắn `HEAD`). Bước `test` ở trên là chốt chặn: `main` khác `ACCEPTED_SHA` thì dừng, không tag.

Sau khi push tag, kiểm workflow chạy trên đúng SHA đó:

```sh
gh run list --commit "$ACCEPTED_SHA" --limit 5 \
  --json databaseId,headSha,headBranch,event,status,conclusion
```

Run của tag phải có `headBranch` = `v<version>`, `event` = `push`, `headSha` = `ACCEPTED_SHA`; các job `lint`/`module-rules`/`version-check`/`engine`/`desktop`/`package` phải xanh trước khi `release` chạy. Run có `headSha` khác là tag gắn sai chỗ: xoá tag trên GitHub, sửa, làm lại.

Bản alpha dùng tag đúng chuỗi `v<version>` (vd. `v0.2.0-alpha.8`; CI so **tuyệt đối** với `version` trong `apps/desktop/package.json`):

- Job `version-check` chạy trước và chặn `release` nếu tag không khớp version ở cả bốn nguồn.
- Tag có dấu `-` (`0.2.0-alpha.1`, `-beta.N`, `-rc.N`) thì job `release` gọi `gh release create … --prerelease` **ngay khi tạo Release** — không có khoảng thời gian bản alpha bị xếp là bản thường.
- `gh release edit v<version> --prerelease` chỉ dùng để **khôi phục** khi phát hiện Release bị sai nhãn (ví dụ chạy lại trên workflow cũ), không phải bước thường quy và không thay cho việc kiểm ở mục 4.

Không sửa tag sau khi push; nếu sai, xoá tag trên GitHub rồi làm lại từ commit đúng (không force-push `main`).

## 4. Kiểm Release

CI tạo Release từ tag (`release` job, `needs: [lint, module-rules, version-check, engine, desktop, package]`). Job dùng `gh release create … --generate-notes`, kèm `--prerelease` khi tag có dấu `-`, nên body ban đầu là body tự sinh; sau khi job `release` xanh, thay bằng **body phát hành** đã duyệt.

**Hai tệp, hai mục đích — không dán bản nháp.**

- `docs/release/notes-0.2.0.md` là **tài liệu ghi chú lịch sử/nháp**: không dán nguyên tệp nháp có mục chưa merge lên Release.
- Với mỗi bản phát hành `v<version>`, chuẩn bị tệp body sạch (ví dụ `notes-<version>-body.md` hoặc rà soát lại phần ghi chú tự sinh của GitHub) sao cho chỉ liệt kê các PR đã `MERGED` và nằm trong `ACCEPTED_SHA`.

**Kiểm cuối trước khi đăng body (khi dùng tệp body riêng):** đảm bảo mọi số PR dẫn chiếu đều đã `MERGED`:

```sh
grep -oE '#[0-9]+' <tệp-body-phát-hành>.md | sort -u | tr -d '#' \
  | while read -r n; do gh pr view "$n" --json number,state --jq '"#\(.number) \(.state)"'; done
```

Kết quả phải toàn `MERGED`; nếu còn `OPEN`/`CLOSED` thì loại bỏ trước khi cập nhật body Release:

```sh
gh release edit v<version> --notes-file <tệp-body-phát-hành>.md
gh release view v<version> --json body --jq .body | head -30
```

Kiểm:

```sh
gh release view v<version> --json tagName,assets \
  --jq '.tagName, (.assets[] | .name + " " + (.size|tostring))'
```

- `.build.json` của **cả hai** gói có `commit` = `ACCEPTED_SHA` (tag trỏ đúng commit đã nghiệm thu) và `run` trỏ về run của tag; lệch SHA là tag gắn sai chỗ — dừng, xoá tag, làm lại từ mục 3.
- Đủ **6 asset** trên bản phát hành `0.2.0-alpha.*`/`0.2.0`:
  1. `NexGraph-<version>-macos-arm64.dmg`
  2. `NexGraph-<version>-macos-arm64.build.json`
  3. `NexGraph-<version>-windows-x64.exe`
  4. `NexGraph-<version>-windows-x64.build.json`
  5. `latest.yml` (metadata cho `electron-updater`)
  6. `NexGraph-<version>-windows-x64.exe.blockmap` (blockmap cập nhật Windows)
- **Bản alpha:** `gh release view v<version> --json isPrerelease` trả `true`. Nếu `false`, dừng phát hành và kiểm lại tag/workflow; `gh release edit … --prerelease` chỉ là khôi phục.
- Body phát hành đã được rà soát sạch (không chứa ghi chú nháp hoặc PR chưa merge).
- Gắn run id CI của commit merge và tag vào phần ghi chú phát hành.
- Nếu job `release` chạy lại, nó chỉ upload đè tệp (`--clobber`) và giữ nhãn prerelease, không tạo Release trùng.

## 5. Thông báo

- Nói rõ bộ cài **chưa ký số**: macOS Gatekeeper (Open Anyway, hoặc `xattr -dr com.apple.quarantine`), Windows SmartScreen, và máy bật Application Control/Code Integrity có thể chặn trước khi cài; đồng thời trình cập nhật trên bản Windows chưa ký mở thẳng trang GitHub Releases thay vì tự chạy bộ cài. Dẫn [README](README.md#mở-bộ-cài-chưa-ký-số).
- Nói rõ **chỉ có macOS Apple silicon (arm64) và Windows x64**; không có bản Intel hay Windows ARM (R2).
- Dẫn liên kết Release và [kế hoạch kiểm thử](test-plan.md) để người dùng biết phạm vi kiểm chứng và giới hạn đã biết.

## 6. Sau phát hành

- Cập nhật tài liệu tổng quan dự án (số bản, kích thước, liên kết Release) và nhật ký phát hành.
- Ghi run id CI của commit merge và tag vào biên bản phát hành.
- Nếu phát hiện lỗi chặn sau khi phát hành: mở issue, không xoá Release; sửa ở bản vá kế tiếp.
