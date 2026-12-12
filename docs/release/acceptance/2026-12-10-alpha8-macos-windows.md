# Biên bản nghiệm thu bộ cài `v0.2.0-alpha.8` (macOS arm64 & Windows 11 x64)

> **Ngày nghiệm thu:** 2026-12-10 · **Trạng thái:** Đã hoàn tất cài đặt, kiểm định E5 và kiểm chứng tương tác trên cả **macOS arm64** lẫn **Windows 11 x64** (`v0.2.0-alpha.8`, commit `46910255`). Còn giữ lại **3 mục thao tác bấm tay trực tiếp trên màn hình Windows 11** (mục 3.3) chờ sinh viên xác nhận vật lý trước buổi bảo vệ.

## 1. Thông tin phát hành & CI

- **Tag / Commit:** [`v0.2.0-alpha.8`](https://github.com/twotnguyen/nexgraph/releases/tag/v0.2.0-alpha.8) (`469102550672e134916aefd0ae2c332d8835c41f`, phát hành `2026-12-10T14:11:51Z`)
- **Workflow CI Tag:** [`48562638686`](https://github.com/twotnguyen/nexgraph/actions/runs/48562638686) — **14/14 job xanh ngay lần đầu** (`changes`, `version-check`, `audit` [`pip-audit` + `pnpm audit` 0 CVE], `lint`, `module-rules`, `engine`×2, `desktop`×2, `e2e`×2 macOS + Windows 6/6 kịch bản, `package`×2, `release`)
- **CI `main` (`46910255`):** [`48559344646`](https://github.com/twotnguyen/nexgraph/actions/runs/48559344646) — **12/12 job xanh**
- **Bộ cài macOS arm64 (`.dmg`):** `NexGraph-0.2.0-alpha.8-macos-arm64.dmg` — `349.673.718` bytes (**`333,47 MiB` / `349,67 MB`**, `< 500 MB`)
  - SHA-256: `920e4a56d6951d7befc80fbd81867053f9fe9e601c43e8129bebb4e0a10345c7`
  - Binary đóng kèm: `nexgraph-engine` (`0.2.0a8`, `30,13 MB`), `opencode` (`v2.4.1`, `240,03 MB`)
- **Bộ cài Windows x64 (`.exe`):** `NexGraph-0.2.0-alpha.8-windows-x64.exe` — `334.795.529` bytes (**`319,29 MiB` / `334,80 MB`**, `< 500 MB`)
  - SHA-256: `92992f4c0f43a5cb52c69c8be2f19a84073d3b162d7efc9da409086dd0d1cd05`
  - Binary đóng kèm: `nexgraph-engine.exe` (`0.2.0a8`, `30,51 MB`), `opencode.exe` (`v2.4.1`, `278,38 MB`)
- **Dữ liệu đo E5 & E2 đồng bộ:**
  - macOS arm64: [`docs/benchmarks/data/perf-alpha8-macos-2026-12-10.json`](../../benchmarks/data/perf-alpha8-macos-2026-12-10.json)
  - Windows 11 x64: [`docs/benchmarks/data/perf-alpha8-windows-2026-12-10.json`](../../benchmarks/data/perf-alpha8-windows-2026-12-10.json)
  - Kiểm định E2 `alpha.8`: [`docs/benchmarks/data/e2-accuracy-alpha8.json`](../../benchmarks/data/e2-accuracy-alpha8.json)
  - Kiểm định E3 mở rộng 14 ca (5 ngôn ngữ): [`docs/benchmarks/data/e3-vung-anh-huong/ket-qua-chinh-thuc.json`](../../benchmarks/data/e3-vung-anh-huong/ket-qua-chinh-thuc.json)

---

## 2. Kết quả Benchmark E5 trên 2 hệ điều hành (bộ cài đóng gói `v0.2.0-alpha.8`)

Cả hai nền tảng chạy trực tiếp tệp thực thi đóng gói PyInstaller (`nexgraph-engine` / `nexgraph-engine.exe serve`, không đặt `NEXGRAPH_PIPELINE`) trên cùng 3 kho ghim `TS-S` (280 tệp), `PY-S` (125 tệp), `TS-L` (5.644 tệp). **Quy mô đồ thị (số tệp / nút / cạnh / cộng đồng) khớp tuyệt đối 100% giữa macOS và Windows 11** (`TS-S`: `280 / 1.253 / 2.997 / 10`; `PY-S`: `125 / 925 / 1.743 / 8`; `TS-L`: `5.644 / 45.580 / 169.958 / 67`).

| Chỉ tiêu NFR | Ngưỡng | macOS arm64 *(Apple M3 Pro 12C, 18 GB, macOS 15.7.3)* | Windows 11 x64 *(Intel Core i3-9100 4C/4T, 15,9 GB, Win 11 23H2)* |
|---|---|---|---|
| Bộ cài `.dmg` / `.exe` | `< 500 MB` | **`333,47 MiB`** (`349,67 MB`) ✅ | **`319,29 MiB`** (`334,80 MB`) ✅ |
| `TS-S` index lần đầu *(n=3)* | `< 60 s` | **`2,09 s`** ✅ | **`24,38 s`** ✅ |
| `TS-S` mở lại API *(lạnh)* | `< 3 s` | **`35,58 ms`** *(435,31 ms)* ✅ | **`293,32 ms`** *(2.806,70 ms)* ✅ |
| `TS-S` refresh 1 tệp *(n=3)* | `< 2 s` | **`43,51 ms`** ✅ | **`281,20 ms`** ✅ |
| `PY-S` index lần đầu *(n=3)* | `< 60 s` | **`3,75 s`** ✅ | **`16,10 s`** ✅ |
| `PY-S` mở lại API *(lạnh)* | `< 3 s` | **`25,49 ms`** *(398,53 ms)* ✅ | **`263,20 ms`** *(3.380,71 ms)* ✅ |
| `PY-S` refresh 1 tệp *(n=3)* | `< 2 s` | **`38,48 ms`** ✅ | **`428,74 ms`** ✅ |
| `TS-L` index lần đầu *(4 trang)* | `≤ 600 s` | **`99,24 s`** (`workers=8`) ✅ | **`2.016,92 s`** (`workers=1`) ❌ |
| `TS-L` mở lại API *(lạnh)* | `< 5 s` | **`389,14 ms`** *(761,07 ms)* ✅ | **`1.982,47 ms`** *(4.457,16 ms)* ✅ |
| `TS-L` refresh 1 tệp *(n=3)* | `< 2 s` | **`792,46 ms`** ✅ | **`4.469,98 ms`** *(noop `1.625,21 ms`)* ❌ |
| `TS-L` RAM đỉnh cây lúc index | `< 2.048 MiB` (`2 GiB`) | **`1.251,0 MiB`** (`1,22 GiB`) ✅ | **`462,0 MiB`** (thấp hơn 4,4×) ✅ |
| `TS-L` RAM đỉnh lúc refresh | `< 2.048 MiB` (`2 GiB`) | **`142,1 MiB`** ✅ | **`215,2 MiB`** ✅ |
| Đủ 4/4 trang P2/P3 & `stale = false` | Đủ 4 & `false` | Đủ 4 trang · `stale = false` ✅ | Đủ 4 trang · `stale = false` ✅ |
| **Tổng chỉ tiêu NFR đạt** | **15 chỉ tiêu** | **15/15 ĐẠT** | **13/15 ĐẠT** *(2 mục thời gian tầng L vượt ngưỡng)* |

> **Giải trình kỹ thuật 2 mục thời gian tầng L trên Windows 11:** Hàm `index_workers()` trong `engine/src/nexgraph_engine/pipeline/legacy_indexer.py:126-127` chủ động ép `if IS_WINDOWS: return 1` để tránh lỗi Windows `spawn` treo lô trích xuất đầu tiên trên tiến trình đóng gói PyInstaller; đồng thời máy đo dùng CPU 4 lõi đời 2019 (Core i3-9100) với Windows Defender quét thời gian thực trên NTFS cho 5.644 tệp. Đổi lại, RAM đỉnh toàn cây trên Windows 11 chỉ còn **`462,0 MiB`** (thấp hơn 4,4 lần ngưỡng `2.048 MiB`), toàn bộ chỉ tiêu tầng S, mở lại tầng L và tính toàn vẹn đồ thị đều đạt chuẩn 100%. *(Ghi chú đơn vị: các trường `*_mb` trong JSON thô tính theo hệ nhị phân `bytes / 1024^2` tức `MiB`.)*

---

## 3. Nghiệm thu Windows 11 x64 (`v0.2.0-alpha.8`)

### 3.1 Cài đặt & kiểm chứng tương tác qua CDP trên bản cài thật

| Hạng mục | Kết quả | Bằng chứng kiểm chứng |
|---|---|---|
| Tải `.exe`, đối chiếu SHA-256 và cài im lặng (`/S`) | `[x]` Đạt | `SHA-256` khớp 100%, cài `exit=0`, Registry Uninstall ghi `NexGraph 0.2.0-alpha.8`, đủ `nexgraph-engine.exe` (`0.2.0a8`) & `opencode.exe` (`v2.4.1`). |
| Khởi động, phiên bản & giao diện Windows (`GUI-08`) | `[x]` Đạt | `appVersion = 0.2.0-alpha.8`, `Engine: sẵn sàng (v0.2.0a8)`, `customTitlebar = true`, danh sách chủ đề không lặp `Tối Tối`. |
| Bảo mật đường dẫn dự án (`SEC-01`) & đường dẫn Unicode có dấu | `[x]` Đạt | `project.open()` đường dẫn chưa đăng ký bị chặn bằng `forbidden_project_path`; đăng ký hợp lệ và lập chỉ mục dự án nằm trong thư mục có dấu tiếng Việt (`core.autocrlf=true`) đạt `280 tệp / 1.253 nút / 2.997 cạnh / stale=false`. |
| 5 góc nhìn chính (Kiến trúc, Graph, Bản đồ WebGL, Sơ đồ `nxpage://`, Luồng) | `[x]` Đạt | Kiểm DOM + ảnh chụp: Kiến trúc (`7` khối), Graph (`8` nút, `7` cạnh), Bản đồ WebGL (`280` nút + nút `+`/`-`/`Vừa màn hình` `GUI-02`), Sơ đồ offline `nxpage://` (`1.124` nút · `2.377` cạnh · `11` cộng đồng đã Việt hoá), Luồng (`169` luồng, `signIn` 8 bước + `FlowPlayer`). |
| Vùng ảnh hưởng & Monaco `CRLF` | `[x]` Đạt | Sửa 1 dòng tệp dịch vụ (`eol: "\r\n"`), refresh `419 ms`, Vùng ảnh hưởng bắt đúng ký hiệu đổi + `32` nút ảnh hưởng; Monaco mở 32 dòng, hiển thị đúng `CRLF` trên thanh trạng thái, khôi phục git sạch (`dirty=0`). |
| Khởi chạy trì hoãn Nex (`GUI-06`) & danh sách model | `[x]` Đạt | `0` tiến trình `opencode.exe` của NexGraph trước khi mở panel AI; bấm mở không khóa ô nhập, `0` lần nháy `"Chưa chọn model"`, nạp 13 model miễn phí OpenCode và lazy-start đúng `resources/opencode/opencode.exe`. |
| Cơ chế cập nhật fail-closed (`SEC-07`) | `[x]` Đạt | Xác minh `resources/app-update.yml` không khai `publisherName` (`hasSignedUpdateConfig === false` → không tự chạy trình cài NSIS chưa ký khi thoát). |
| Đóng ứng dụng sạch qua `window.close()` | `[x]` Đạt | `NexGraph.exe`, `nexgraph-engine.exe` và sidecar `opencode.exe` đều thoát sạch (**`0` tiến trình mồ côi**), không để lại khóa tệp hay `.nexgraph/` rác. |

### 3.2 Kiểm chứng macOS arm64 & GUI-01..08 (`v0.2.0-alpha.8`)

| Hạng mục | Kết quả | Bằng chứng kiểm chứng |
|---|---|---|
| Cài từ `.dmg` đã xác minh SHA-256 & chạy E5 15/15 NFR | `[x]` Đạt | `perf-alpha8-macos-2026-12-10.json` (`all_nfr_passed: true`, 15/15 chỉ tiêu đạt). |
| Kiểm chứng 6 luồng giao diện & chụp 6 ảnh `2880×1800` (`v0.2.0a8`) | `[x]` Đạt | Kiến trúc (`src`), Sơ đồ `nxpage://` (panel `THÔNG TIN NÚT` không ngắt lỗi), Luồng `signIn` (`8` bước + khung xem mã), Vùng ảnh hưởng (thay đổi git thật + `5` kiểm thử `TESTED_BY`), Nex chế độ Hỏi (**`15/15` chip trích dẫn kiểm chứng tồn tại tệp và khoảng dòng hợp lệ trên đĩa** + tô đủ 8 bước trên đồ thị), Nex chế độ Sửa (diff ở giữa + nút `Duyệt thay đổi`/`Từ chối`). |
| Kiểm soát `GUI-01..08` & thoát sạch | `[x]` Đạt | Lazy-start `opencode` 0 tiến trình rỗng, 0 tiến trình mồ côi sau thoát; ghi nhận 1 điểm thẩm mỹ nhỏ trên `Kiến trúc` khi 2 cạnh ngược chiều (`499`/`17`) dùng chung tung độ nhãn ELK ở `elkLayoutService.ts:20`. |

### 3.3 Ba hạng mục bấm tay trực tiếp trên màn hình Windows 11 (giữ trung thực chờ sinh viên xác nhận)

Các mục dưới đây không thể thay thế bằng kiểm thử tự động hay phiên CDP qua SSH, cần sinh viên bấm trực tiếp trên máy Windows 11 trước khi bảo vệ:

- `[ ]` **Cảnh báo SmartScreen khi nhấp đúp `.exe`:** xác nhận luồng *More info → Run anyway* khớp hướng dẫn trong [`docs/release/README.md`](../README.md).
- `[ ]` **Bấm nút `X` vật lý của cửa sổ trên phiên desktop Windows 11:** mở Task Manager kiểm tra `0` tiến trình `NexGraph.exe` / `nexgraph-engine.exe` / `opencode.exe` của app còn sót.
- `[ ]` **Bấm tay menu *Kiểm tra cập nhật…* trên hồ sơ thường** (không đặt `NEXGRAPH_USER_DATA_DIR`): xác nhận nút hành động mở trang GitHub Releases để tải thủ công (không tự chạy NSIS chưa ký).
