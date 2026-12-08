# Biên bản thực nghiệm E5 — Đo NFR và kiểm chứng giao diện bộ cài thật `NexGraph v0.2.0-alpha.7`

- **Ngày thực hiện:** 2026-12-08
- **Phiên bản phát hành:** GitHub Release `twotnguyen/nexgraph` tag [`v0.2.0-alpha.7`](https://github.com/twotnguyen/nexgraph/releases/tag/v0.2.0-alpha.7), commit `e026110ea00e15575f42b33723c9fe211da46c75` ([workflow run #48018127761](https://github.com/twotnguyen/nexgraph/actions/runs/48018127761/attempts/1))
- **Bộ cài kiểm chứng:**
  - macOS arm64: `NexGraph-0.2.0-alpha.7-macos-arm64.dmg` — **`351.671.631` byte (`335,4 MiB` / `351,7 MB`)**, SHA-256 `27acb0362633dc1c56898a8f2e7af10aa781cdcb3ef116fcd2dba53cf5b35db7` (khớp tuyệt đối `.build.json`)
  - Windows x64 (metadata Release): `NexGraph-0.2.0-alpha.7-windows-x64.exe` — **`336.260.702` byte (`320,7 MiB` / `336,3 MB`)**, SHA-256 `401f94bd490c913467bcde22cf8329b972fa526dd9cbf2df9d2ec293734a81e4`
- **Thành phần đóng gói xác minh trong `NexGraph.app/Contents/Resources/`:**
  - `engine/nexgraph-engine` (`30.065.488` byte, PyInstaller onedir kèm `_internal/`; thanh trạng thái ứng dụng báo `Engine: sẵn sàng (v0.2.0a7)`)
  - `opencode/opencode` (`240.032.544` byte, xác minh trực tiếp `--version` → **`opencode v2.4.1`**)
- **Máy đo:** Apple M3 Pro, 12 lõi, 18 GB RAM, macOS 15.7.3 (`arm64`, Darwin `24.6.0`)
- **Cô lập môi trường:** DMG được mount bằng `hdiutil attach -nobrowse -readonly`, chép `NexGraph.app` vào thư mục tạm `scratch/e5/` rồi `hdiutil detach` ngay. Mọi lần chạy đều cô lập hoàn toàn qua `NEXGRAPH_USER_DATA_DIR`, `NEXGRAPH_DATA_DIR`, `--use-mock-keychain`, `NEXGRAPH_UPDATE_CHECK=0` và **không đặt `NEXGRAPH_PIPELINE`** (đo đúng đường mặc định kết hợp của bản đóng gói); không chạm `/Applications`, `~/Library/Application Support/NexGraph`, `~/.opencode`, hay bất kỳ repo nguồn nào.
- **Dữ liệu đo thô:** [e5-nfr-alpha7.json](../../benchmarks/data/perf-alpha7-2026-12-08.json)

---

## 1. Kết quả đo hiệu năng & NFR trên binary `nexgraph-engine` đóng gói (Phần 1)

### 1.1. Phương pháp đo

- Chạy trực tiếp binary đóng gói `NexGraph.app/Contents/Resources/engine/nexgraph-engine serve --data-dir <tmp> --port 0 --exit-on-stdin-close` (không dùng `uv run`, bỏ `PYTHONPATH`/`NEXGRAPH_PIPELINE`) và gọi toàn bộ HTTP API thật (`POST /v1/projects`, `POST /index`, `GET /jobs/{id}`, `GET /stats`, `POST /refresh`, `GET /flows`, `GET /map`, `GET /search`, `GET /changes`).
- Mỗi dự án được xuất sạch bằng `git archive` từ đúng commit mốc vào thư mục tạm độc lập và khởi tạo commit git gốc (`base`).
  - **`TS-S`** (`ecommerce-backend-nestjs`, commit `d11f4ef7d906ba514cf9e3c2234116ad49789ee7`): 3 lần `index` lạnh (mỗi lần thư mục dự án, `data-dir` và tiến trình `nexgraph-engine` mới hoàn toàn), 3 lần `reopen` lạnh, 3 lần `refresh` 1 tệp (`src/apps/app.controller.spec.ts`, thêm hàm mới mỗi lần), 1 lần `refresh` no-op, 5 lần mỗi truy vấn đọc (`flows`, `map`, `search`, `changes`).
  - **`PY-S`** (`Bot_Albion_TNC`, commit `b82be71177dc6ab0b96b566ea4ded8c029ed6712`): tương tự tầng S, sửa 1 tệp Python thật (`bot/cogs/about.py`).
  - **`TS-L`** (`open-design`, commit `b4ec310921f49ae512de1f0a1f3a4e7ce3d05f2f`): 1 lần `index` lạnh (gồm dựng đủ 4 tệp trang P2/P3), 3 lần `reopen` lạnh, 1 lần `refresh` no-op, 3 lần `refresh` 1 tệp (`packages/launcher/esbuild.config.ts`, thêm hàm mới mỗi lần), theo dõi dựng lại 4 trang nền sau debounce `1,5 s`, và 5 lần mỗi truy vấn đọc.
- Lấy mẫu RAM bằng `ps -A -o pid=,ppid=,rss=` mỗi **`0,25 s`** trên **toàn bộ cây tiến trình cha + con** gốc tại PID của `nexgraph-engine`.
- Số đo `reopen` ghi nhận minh bạch cả hai mức:
  1. **Mở lại API (`reopen_api_ms`):** `GET /v1/projects/{id}/stats` đầu tiên trên tiến trình engine mới mở CSDL từ đĩa (tương đương cách đo tuần 7/P7).
  2. **Mở lại toàn phần khởi động lạnh binary (`reopen_total_cold_ms`):** tổng thời gian từ lúc spawn binary PyInstaller `nexgraph-engine serve` → nhận `ready` (~363–379 ms) + `GET /stats` đầu tiên.

### 1.2. Bảng tổng hợp đối chiếu ngưỡng NFR (spec §6.1) — **ĐẠT 15/15**

| Chỉ số | Ngưỡng NFR (spec §6.1) | **TS-S** (280 tệp) | **PY-S** (125 tệp) | **TS-L** (5.644 tệp) | Kết luận |
| --- | --- | ---: | ---: | ---: | :---: |
| Dung lượng bộ cài macOS arm64 (`.dmg`) | `< 500 MB` | — | — | **`335,4 MiB`** (`351,7 MB`) | **ĐẠT** |
| Dung lượng bộ cài Windows x64 (`.exe`) | `< 500 MB` | — | — | **`320,7 MiB`** (`336,3 MB`) | **ĐẠT** |
| Đường lập chỉ mục tự động (`NEXGRAPH_PIPELINE` trống) | Mặc định kết hợp (`legacy`) | `legacy` (`fallback: null`) | `legacy` (`fallback: null`) | `legacy` (`fallback: null`) | **ĐẠT** |
| **Lập chỉ mục lần đầu (`index`)** *(gồm 4 trang P2/P3)* | S `< 60 s`; L `≤ 600 s` | **`2,13 s`** `[2,02–2,21]` *(n=3)* | **`4,02 s`** `[3,97–4,56]` *(n=3)* | **`93,65 s`** *(n=1)* | **ĐẠT** |
| **Mở lại (`reopen`) — API đầu tiên** *(trung vị 3 lần)* | S `< 3.000 ms`; L `< 5.000 ms` | **`30,49 ms`** `[29,39–30,56]` | **`27,59 ms`** `[26,66–28,53]` | **`259,46 ms`** `[242,25–267,81]` | **ĐẠT** |
| — Mở lại toàn phần (khởi động lạnh PyInstaller + API) | S `< 3.000 ms`; L `< 5.000 ms` | **`392,28 ms`** `[387,6–424,8]` | **`394,85 ms`** `[394,4–423,7]` | **`638,86 ms`** `[631,8–646,7]` | **ĐẠT** |
| **Cập nhật 1 tệp (`refresh`)** *(trung vị 3 lần)* | S & L `< 2.000 ms` | **`35,22 ms`** `[34,96–38,92]` | **`35,37 ms`** `[34,50–61,79]` | **`586,16 ms`** `[560,34–615,62]` | **ĐẠT** |
| Cập nhật không đổi gì (`refresh` no-op) | — | `17,97 ms` | `13,59 ms` | `193,45 ms` | **ĐẠT** |
| **RAM đỉnh tổng cây (cha + con) lúc `index`** (`ps` 0,25 s) | L `< 2.048 MB` (`2 GB`) | `738,1 MB` *(cha 140,0; 9 con)* | `140,8 MB` *(cha 140,8; 0 con)* | **`1.217,4 MB`** (`1,19 GB`; cha `437,8`, 9 con) | **ĐẠT** |
| **RAM đỉnh tổng cây lúc `refresh` 1 tệp** | L `< 2.048 MB` | `98,2 MB` | `94,5 MB` | **`144,1 MB`** *(dựng lại 4 trang nền: `327,1 MB`)* | **ĐẠT** |
| Truy vấn `GET /flows` *(trung vị 5 lần)* | — | `2,51 ms` | `2,46 ms` | `2,86 ms` | **ĐẠT** |
| Truy vấn `GET /map` *(trung vị 5 lần)* | — | `7,92 ms` | `3,74 ms` | `165,63 ms` | **ĐẠT** |
| Truy vấn `GET /search` *(trung vị 5 lần)* | — | `1,77 ms` | `1,64 ms` | `2,60 ms` | **ĐẠT** |
| Truy vấn `GET /changes?refresh=false` *(trung vị 5 lần)* | — | `25,45 ms` | `27,81 ms` | `75,96 ms` | **ĐẠT** |
| Quy mô đồ thị (Tệp / Nút / Cạnh / Cụm) | — | `280 / 1.253 / 2.986 / 10` | `125 / 925 / 1.736 / 8` | `5.644 / 45.580 / 167.418 / 67` | Khớp P7 100% |
| Dung lượng `graph.db` | — | `1,67 MB` | `1,32 MB` | `88,85 MB` | — |
| Cờ độ mới (`stale`) sau index / no-op / edit | `false (0)` | `false (0)` / `false (0)` / `false (0)` | `false (0)` / `false (0)` / `false (0)` | `false (0)` / `false (0)` / `false (0)` | **ĐẠT** |
| Sinh đủ 4 tệp trang P2/P3 trong `.nexgraph/` | Đủ 4 tệp | Đủ 4 tệp | Đủ 4 tệp | Đủ 4 tệp (`graph.json` 9,68 MB, `graph.html` 8,59 MB, `open-design-callflow.html` 0,44 MB, `GRAPH_TREE.html` 0,34 MB) | **ĐẠT** |

**Nhận xét đối chiếu với P7 (chạy từ mã nguồn `uv run`, `6adaf36`):**
- Số nút, cạnh, cụm và số tệp trên binary PyInstaller đóng gói của `v0.2.0-alpha.7` **khớp tuyệt đối 100%** với P7 trên cả 3 dự án (`TS-L`: `5.644` tệp, `45.580` nút, `167.418` cạnh, `67` cụm, `92.891` cạnh `CALLS`).
- Thời gian `index` tầng L trên binary đóng gói là **`93,65 s`** (biên an toàn **6,4×** so với ngưỡng `600 s`, đạt luôn mục tiêu nội bộ `≤ 300 s`); `refresh` 1 tệp đạt **`586,16 ms`** (biên **3,4×** so với ngưỡng `< 2 s`), và `PageRebuilder` tự dựng lại đủ cả 4 tệp trang ở nền sau debounce (`mtime` cập nhật sau ~11 s, RAM đỉnh `327,1 MB`) mà không chặn `POST /refresh`.
- RAM đỉnh tổng cây tiến trình lúc lập chỉ mục tầng L trên binary đóng gói chỉ **`1.217,4 MB` (`1,19 GB`)**, thấp hơn ngưỡng `2.048 MB` tới **830 MB**.

---

## 2. Kiểm chứng ứng dụng desktop thật `v0.2.0-alpha.7` & Trợ lý AI Nex (Phần 2)

- **Dự án kiểm chứng sạch Q4:** bản sao TypeScript đặt tại `scratch/e5/ts-demo-service` (khởi tạo commit Git sạch, loại bỏ hoàn toàn tên dự án tham khảo và tệp phụ không liên quan trước khi mở trên ứng dụng).
- **Cách điều khiển & giới hạn môi trường nền (ghi nhận trung thực):**
  - Toàn bộ thao tác mở dự án, lập chỉ mục, kiểm tra màn Chào mừng, Tổng quan, Kiến trúc (drill-down `src`), Sơ đồ offline, Luồng xử lý, Vùng ảnh hưởng (sửa 1 dòng trong thân hàm lá `hash()`), hộp thoại Kết nối AI và hộp thoại đồng ý minh bạch OpenCode lần đầu được điều khiển ở chế độ nền bằng **`orca computer`** (`orca-computer-use-macos` v1.0.0, không dùng `--restore-window`, không cướp chuột/bàn phím người dùng).
  - Trong quá trình kiểm chứng AI cuối phiên, hai giới hạn thực tế của chế độ nền macOS xuất hiện và được xử lý đúng quy trình:
    1. `<select>` gốc macOS (`Model mặc định OpenCode Console`) bị chế độ nền chặn mở popup (tương tự giới hạn đã ghi nhận ở biên bản `alpha.6`), nên model miễn phí OpenCode được chọn qua cùng cấu hình `nexSelectedModel` trong `scratch/e5/userdata/prefs.json` cô lập / IPC `nex.selectModel`.
    2. Khi người dùng chuyển sang không gian màn hình khác (`Space`), cửa sổ `NexGraph` chuyển sang trạng thái `isOffscreen: true`, khiến click toạ độ nền của `orca computer` báo `background_unavailable` và bộ đệm chụp cửa sổ macOS ngừng cập nhật cho vùng offscreen. Để hoàn tất hai ảnh AI (`app-05`, `app-06`) mà **tuyệt đối không chiếm quyền màn hình người dùng**, phiên bản `NexGraph.app` đóng gói thật tiếp tục được điều khiển nền sạch qua cờ `--remote-debugging-port=9337` chuẩn của dự án (`skills/nexgraph-desktop-ui-testing/SKILL.md`).

### 2.1. Kết quả kiểm chứng từng hạng mục trên `v0.2.0-alpha.7`

| Hạng mục | Kết quả | Quan sát thực tế trên `v0.2.0-alpha.7` |
| --- | :---: | --- |
| Khởi động bộ cài & nhận engine đóng gói | **Đạt** | Thanh trạng thái báo `Engine: sẵn sàng (v0.2.0a7)`. Phụ đề màn Chào mừng không còn bị cắt chữ và nút thêm vào `Graph chung` đã hiển thị rõ không cần di chuột (đã vá lỗi từ `alpha.6`, xem ``hinh/01-welcome.png``). |
| Lập chỉ mục & màn Tổng quan (`stale = false`) | **Đạt** | Lập chỉ mục `ts-demo-service` trong ~2 s; màn Tổng quan hiện nhãn xanh **`Đồ thị đồng bộ`** (`279 tệp · 1.252 nút · 2.985 quan hệ`), không còn cảnh báo giả "Graph cũ hơn mã nguồn" và không rò `external` vào danh sách ngôn ngữ mức chung (``hinh/02b-overview-no-stale.png``). |
| Thẻ **Kiến trúc** (React Flow) | **Đạt** | Vẽ rõ khối và cạnh kèm số bằng chứng; double-click drill-down `Dự án > src` hiển thị `apps (187 tệp)`, `common (67 tệp)`, `catch-everything (4 tệp)`, `events (3 tệp)`, `testing (1 tệp)` cùng bảng quan hệ (`apps → common 499`, `apps → testing 26`…). |
| Thẻ **Sơ đồ** (P2 offline từ SQLite) | **Đạt** | Nạp mượt 1.123 nút · 2.377 cạnh · 11 cộng đồng hoàn toàn offline không cần CDN; giao diện đã Việt hoá (`Sáng / Tối / Hệ thống`, `Tìm nút…`, `THÔNG TIN NÚT`, `CỘNG ĐỒNG`); chọn `AuthService` hiện đủ thông tin nút (`Degree: 13`, `Neighbors`) và thẻ thao tác nhanh (`Mở mã`, `Vùng ảnh hưởng`, `Hỏi Nex`). |
| Thẻ **Luồng** (Flows + xem mã) | **Đạt** | Liệt kê 169 luồng kèm thanh mức độ quan trọng; chọn `signIn` (`ROUTE Post('sign-in')`, `8 bước · 4 tệp`) hiển thị đầy đủ đồ thị bước, thanh phát `0,5×/1×/2×`, xem trước mã nguồn và nút `Mở tệp` mở đúng `auth.controller.ts` trong trình soạn thảo (``hinh/04b-flows-monaco.png``). |
| **Vùng ảnh hưởng** sau sửa 1 dòng trong thân hàm lá (`line_end` + P5 `hash`) | **Đạt** | Sửa dòng 10 (`bcrypt.genSalt()` → `bcrypt.genSalt(12)`) bên trong thân phương thức lá `StringUtilService.hash` (`src/common/utils/string-util/string-util.service.ts:9–12`): thanh hoạt động bật huy hiệu `1`, bảng Thay đổi bắt chính xác `StringUtilService` & **`StringUtilService.hash`**, thanh Inspector hiển thị đúng khoảng dòng `:9–12` cùng **`← CALLS (5)`** (`resetPassword`, `createUser`, `updateUser`, `updateUserProfile`, `importUsers`), đồ thị tô rõ nhãn **`ĐÃ ĐỔI`**, **`ẢNH HƯỞNG`**, và **`CHƯA CÓ TEST`** kèm 3 tệp kiểm thử liên quan. |
| **Trợ lý AI Nex — Model miễn phí OpenCode (không đăng nhập)** | **Đạt (có ghi nhận 429 tạm thời)** | Không cần đăng nhập hay API key: khi gửi tin nhắn lần đầu, hộp thoại **đồng ý minh bạch quyền riêng tư OpenCode** hiện đúng cảnh báo lưu trữ dữ liệu (``hinh/05c-opencode-consent-dialog.png``). Ghi nhận thực tế: `big-pickle` và `mimo-v2.6-flash-free` chạm hạn mức miễn phí tạm thời (ứng dụng hiển thị thông báo rõ ràng, gợi ý đổi sang `deepseek-v4.1-flash-free`, xem ``hinh/05d-big-pickle-rate-limit.png``). Khi chạy bằng **`opencode/deepseek-v4.1-flash-free`**, trợ lý gọi 11 công cụ tra đồ thị, trả lời đầy đủ luồng `signIn` kèm **`7/7 trích dẫn đã xác minh`**, nút **`Tô luồng trên graph`** tô đúng 7 nút trên đồ thị, thanh chi phí hiện `≈ $0.0000` và vòng ngữ cảnh `15%`. Ngoài ra, khi gửi yêu cầu sửa tệp trong lúc đang ở chế độ **Hỏi**, trợ lý từ chối ghi (xác nhận chế độ chỉ đọc được thực thi chặt). |
| **Trợ lý AI Nex — Chế độ Sửa có duyệt** | **Đạt** | Chuyển sang chế độ **Sửa** hiện hộp thoại xác nhận tiếng Việt chuẩn trong DOM (`Hủy / Chuyển sang Sửa`, thay cho `window.confirm` gốc hệ điều hành ở `alpha.6`). Chạy bằng **`opencode/nemotron-3.5-lightning-free`** (miễn phí, không đăng nhập, `≈ $0.0000`), trợ lý đề xuất thêm 1 dòng JSDoc tiếng Việt vào `src/common/utils/data-format/data-fomat.util.ts` và dừng ở **`Chờ duyệt · 3/30 lượt`** kèm thẻ duyệt (`Ghi tệp`, nút **`Xem diff ở giữa`** mở khung so sánh dòng xanh `+` ở trung tâm, **`Duyệt thay đổi`**, **`Từ chối`**). Chọn **`Từ chối`** giữ nguyên đĩa (`git status` = 0 tệp đổi). Tuỳ chọn chạy lệnh shell (`allowCommands`) mặc định tắt. |
| Đóng ứng dụng & dọn tiến trình phụ | **Đạt** | Đóng sạch qua `SIGTERM` (`exit code 0`), kiểm tra lại **0 tiến trình sót** (`NexGraph`, `nexgraph-engine`, `opencode` đóng gói, tiến trình ngôn ngữ phụ đều thoát hoàn toàn). Đã dọn sạch `.dmg`, `NexGraph.app` và bản sao dữ liệu nặng trong `scratch/e5/`. |

---

## 3. Danh sách ảnh chụp giao diện `v0.2.0-alpha.7` chọn lọc cho Chương 3 báo cáo cuối

Tất cả 6 ảnh đặt tại `/Users/twot/Documents/CODE/DACN-CNTT/bao-cao/bao-cao-cuoi/hinh/app-*.png` (tiền tố `app-`, tách biệt hoàn toàn với 6 sơ đồ `kien-truc.png`, `uml-*.png`, `erd-do-thi.png`), đã kiểm tra trực quan từng ảnh và xác nhận **sắc nét, không màn trắng, không lộ tên dự án cấm Q4**:

| Tệp ảnh (`bao-cao/bao-cao-cuoi/hinh/`) | Kích thước (`pixelWidth × pixelHeight`) | Dung lượng | Nội dung minh hoạ Chương 3 |
| --- | ---: | ---: | --- |
| `app-01-kien-truc.png` | `1728 × 1080` | `242 KB` | Thẻ **Kiến trúc** (drill-down `Dự án > src`): các khối thư mục/tệp, mũi tên phụ thuộc kèm số bằng chứng (`apps → common 499`, `apps → testing 26`…) và cây tệp `ts-demo-service`. |
| `app-02-so-do.png` | `1280 × 800` | `763 KB` | Thẻ **Sơ đồ** (P2 offline dựng từ SQLite, không CDN): đồ thị 1.123 nút · 2.377 cạnh · 11 cộng đồng, thanh **Thông tin nút** (`AuthService`, `Degree: 13`) và thẻ thao tác nhanh. |
| `app-03-luong.png` | `1728 × 1080` | `340 KB` | Thẻ **Luồng**: truy vết luồng `signIn` (`ROUTE Post('sign-in')`, `8 bước · 4 tệp`) kèm thanh criticality, danh sách 8 bước, thanh phát từng bước `0,5×/1×/2×` và khung xem mã kèm nút `Mở tệp`. |
| `app-04-vung-anh-huong.png` | `1728 × 1080` | `317 KB` | **Thay đổi & Vùng ảnh hưởng** sau khi sửa 1 dòng trong thân phương thức lá `StringUtilService.hash` (`:9–12`): hiển thị `← CALLS (5)`, đồ thị tô `ĐÃ ĐỔI` / `ẢNH HƯỞNG` / `CHƯA CÓ TEST` và danh sách hàm chịu ảnh hưởng theo khoảng cách bước. |
| `app-05-tro-ly-hoi.png` | `2560 × 1544` | `471 KB` | **Trợ lý AI Nex** ở chế độ **Hỏi** dùng model miễn phí OpenCode (`deepseek-v4.1-flash-free`, không đăng nhập, `≈ $0.0000`, `15%`): giải thích luồng `signIn` kèm **`7/7 trích dẫn đã xác minh`** và nút **`Tô luồng trên graph`** tô đồng bộ 7 nút trên đồ thị trung tâm. |
| `app-06-tro-ly-sua-duyet.png` | `2560 × 1544` | `476 KB` | **Trợ lý AI Nex** ở chế độ **Sửa có duyệt** dùng model miễn phí OpenCode (`nemotron-3.5-lightning-free`, `≈ $0.0000`, `5%`): hộp duyệt thay đổi kèm khung xem trước diff dòng `+` ở trung tâm và nút **`Duyệt thay đổi`** / **`Từ chối`** (chưa ghi đĩa trước khi duyệt). |

### Ảnh bằng chứng phụ trợ tại `evidence/tuan-10/e5-bo-cai-alpha7/hinh/`

- `01-welcome.png`, `02-overview.png`, `02b-overview-no-stale.png` (xác nhận `Đồ thị đồng bộ`, không cảnh báo giả `stale`)
- `03a-arch-root.png`, `03b-sodo-zoom-authservice.png`, `04a-flows-inline-code.png`, `04b-flows-monaco.png`
- `05a-ai-settings-opencode.png`, `05b-ai-nex-free.png`, `05c-opencode-consent-dialog.png` (hộp thoại đồng ý minh bạch OpenCode lần đầu), `05d-big-pickle-rate-limit.png` (xử lý chạm hạn mức miễn phí 429), `06b-settings-allowcommands-off.png`
