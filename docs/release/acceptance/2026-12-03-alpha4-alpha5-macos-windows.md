# Nghiệm thu bộ cài v0.2.0-alpha.4 (03/12/2026)

Bản phát hành: tag `v0.2.0-alpha.4` → `e42cb7b` (PR #126), CI `main` 8/8 run 47012756429, workflow phát hành run 47014282824. Claude Code chạy qua CDP; hồ sơ thử riêng (`NEXGRAPH_USER_DATA_DIR`, `NEXGRAPH_DATA_DIR`), provider OpenAI-compatible cục bộ `cockpit-tools` · `gpt-6-luna` (cần `NEXGRAPH_ALLOW_HTTP_PROVIDER=1`), dự án demo `ecommerce-backend-nestjs` ở đường dẫn có dấu và khoảng trắng. Key provider đã xoá khỏi hồ sơ thử sau khi kiểm.

## macOS (MacBook Pro Apple Silicon, macOS 15)

| Bước | Kết quả | Ảnh |
|---|---|---|
| DMG từ Release | 372.784.114 byte, sha256 `a987ff58…618dcb`, khớp `.build.json` (commit `e42cb7b`) | — |
| Mở app | Engine sẵn sàng `v0.2.0a4` | mac/01 |
| Lập chỉ mục | 2.032 nút, 5.226 quan hệ (trùng alpha.3) | mac/02 |
| Kiến trúc | `src → Thư viện ngoài 45`, không còn `__(graphify-external)` (#116) | mac/04 |
| Graph | Vẽ 114 nút quanh nút trung tâm, không còn "Không có nút .#repository" (#122) | mac/05 |
| Sửa (Nex, công cụ `patch`) | Hộp duyệt "Ghi tệp … · Xem diff ở giữa · Duyệt thay đổi / Từ chối" (#121); xem diff mở Monaco diff | mac/11–12 |
| Từ chối | Tệp không đổi (sha1 `b06dc5f…`); model báo đã bị từ chối, không tự thử lại | — |
| Gửi lại → Duyệt | Ghi đúng +1 dòng, đúng thụt lề (git diff) | mac/14 |
| Vùng ảnh hưởng sau sửa | So với HEAD: tệp M, lớp `StringUtilService`, các nơi phụ thuộc (0,60 · 1 bước) | mac/16 |
| SIGTERM Electron main | Không còn tiến trình nào (opencode, engine) (#120) | — |

## Windows 11 23H2 (qua `ssh win`, app trong phiên tương tác bằng `schtasks /IT`)

| Bước | Kết quả | Ảnh |
|---|---|---|
| Tải bộ cài trên máy | 45 s; 350.598.903 byte, sha256 `4B053440…25F0D7` khớp `.build.json` | — |
| Cài im lặng `/S` đè alpha.3 | 115 s; engine `v0.2.0a4`, dự án gần đây giữ nguyên | win/01 |
| Lập chỉ mục lại | 18 s; 2.032 nút, 5.226 quan hệ (trùng macOS) | — |
| Kiến trúc, Graph | `src → Thư viện ngoài 45`; Graph 114 nút | win/02–03 |
| Sửa trên tệp **CRLF** | **Lỗi**: "Không dựng được bản xem trước … đoạn cần thay không khớp", model thử 2 lần rồi dừng, không hiện hộp duyệt | win/05 |
| Nguyên nhân | Tệp checkout với `core.autocrlf=true` có CRLF (39 CR); OpenCode dựng patch trên bản LF, `applyUnifiedPatch` so với dòng còn `\r`. Sửa ở PR #132 | — |
| Sửa trên cùng tệp đổi sang **LF** | Hộp duyệt hiện; Từ chối → tệp không đổi (sha1 `B06DC5F…`); Duyệt → +1 dòng đúng thụt lề | win/06, win/08 |
| Đóng cửa sổ (`window.close()` từ renderer, cùng sự kiện `close` như nút X) | 7 tiến trình → 0 | — |

Ghi chú: trong `C:\ng-test` có thêm thư mục `Dá»± Ã¡n demo` (tên UTF-8 bị đọc thành Latin-1 do script PowerShell hôm 02/12); dự án app mở là `Dự án demo` thật. Trên máy còn `opencode serve --service` cài qua npm của người dùng, không thuộc NexGraph.

Chưa làm được bằng tự động: cập nhật trong app (hộp thoại hệ thống, trình cập nhật tắt khi dùng hồ sơ thử), bấm nút X thật trên cửa sổ, đăng nhập ClinePass/OpenCode, diễn tập 3 lượt và quay video.

## Kiểm lại trên bộ cài v0.2.0-alpha.5 (Windows 11, 03/12)

Tag `v0.2.0-alpha.5` → `b56db55` (PR #133, gồm #127–#132). CI `main` 8/8 run 47024073624; workflow phát hành run 47025448478: `desktop (windows-latest)` lần đầu quá giờ ở ca TableViewer 5.000 dòng (`[FLAKY-2]` lặp lần hai, không thuộc diff) nên chạy lại một lần thì xanh. Lỗi gốc đã sửa ở PR #134.

| Bước | Kết quả | Ảnh |
|---|---|---|
| Tải bộ cài trên máy | 350.600.491 byte, sha256 `5728AAF0…E86EFF`, khớp `.build.json` | — |
| Cài im lặng `/S` đè alpha.4 | 109 s; engine `v0.2.0a5` | — |
| Tệp demo về **CRLF** (`git checkout -- .`) | 38 CR / 38 LF, sha1 `204D1E24…` | — |
| Lượt Sửa đầu | "Trợ lý AI gặp lỗi" không có chi tiết, 0 lượt gọi công cụ; provider gọi thẳng vẫn trả 200 nên coi là lỗi thoáng qua. Phiên mới gửi lại thì chạy bình thường | — |
| Sửa trên tệp CRLF | Hộp duyệt hiện (lỗi của alpha.4 đã hết) | win/a5-02 |
| Từ chối | Tệp không đổi (sha1 `204D1E24…`, 38/38) | — |
| Duyệt (phiên mới) | `git diff` +1 dòng đúng thụt lề, trước `compare()` | win/a5-03 |
| Đóng cửa sổ | Không còn tiến trình NexGraph | — |

Ghi chú:
- Sau khi duyệt, tệp có kết thúc dòng lẫn lộn (37 CR / 39 LF, trước đó 38/38). Bản xem trước của NexGraph là CRLF thuần (`session.ts` đổi lại `\r\n` sau khi áp hunk); tệp thật do công cụ `patch` của OpenCode ghi sau khi duyệt, và công cụ này ghi các dòng của hunk bằng LF. Git chỉ cảnh báo "LF will be replaced by CRLF", `git diff` vẫn đúng một dòng. Ghi vào backlog `[MIN-crlf-mixed]` (P3, chưa sửa vì nằm trong sidecar).
- Ở lượt "Làm lại" ngay sau khi Từ chối, trong cùng phiên, model trả lời "hãy duyệt" mà không gọi lại công cụ. Đây là hành vi của model, không phải lỗi app; phiên mới thì chạy đúng.
- Key provider và cấu hình đã xoá khỏi hồ sơ thử; tệp demo đã đưa về trạng thái ban đầu.
