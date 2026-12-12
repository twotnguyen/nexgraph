# Kịch bản demo NexGraph

Dùng **bộ cài NexGraph mới nhất** (hiện phát hành [v0.2.0-alpha.8](https://github.com/twotnguyen/nexgraph/releases/tag/v0.2.0-alpha.8), đích trình diễn bảo vệ là **`v0.2.0-alpha.8` / `v0.2.0`** chạy trực tiếp trên **Windows 11 thật**) tải từ [GitHub Release, đối chiếu `.build.json`](release/README.md). Chạy trên bản sao dự án. Ghi tên và hash bộ cài, commit NexGraph, commit hoặc tên fixture của dự án, hệ điều hành và nhà cung cấp AI trước mỗi lượt. Biên bản nghiệm thu gần nhất: [alpha.3–alpha.5 macOS & Windows](release/acceptance/2026-12-03-alpha4-alpha5-macos-windows.md) · [alpha.6 macOS E2E](release/acceptance/2026-12-07-alpha6-orca-e2e-macos.md) · [alpha.7 macOS E5](release/acceptance/2026-12-08-alpha7-e5-macos.md) · [alpha.8 macOS & Windows 11](release/acceptance/2026-12-10-alpha8-macos-windows.md).

Nhãn nút trong tài liệu chép đúng chuỗi giao diện tiếng Việt ở `apps/desktop/src/renderer/src/i18n/strings.ts`; bản English ghi trong ngoặc khi khác (ví dụ **Tìm trong đồ thị** / *Search Graph*, **Tô luồng trên graph** / *Highlight flow on graph*). Đổi ngôn ngữ trong **Cài đặt** có hiệu lực ngay, không cần khởi động lại.

## Kiến trúc hiện hành cần nắm trước khi trình bày

- **Pipeline lập chỉ mục kết hợp:** với 5 ngôn ngữ hỗ trợ đầy đủ (TypeScript/JavaScript, Python, C#, Dart), engine mặc định chạy đường lập chỉ mục nhanh giúp cập nhật tăng dần 1 tệp khoảng **0,79 giây** trên dự án tầng L `open-design` 5.644 tệp ở bộ cài đóng gói **`v0.2.0-alpha.8`** ([`perf-alpha8-macos-2026-12-10.json`](benchmarks/data/perf-alpha8-macos-2026-12-10.json): lập chỉ mục đầy đủ **99,24 s** gồm dựng đủ 4 trang, mở lại API **389,1 ms** / lạnh **761,1 ms**, cập nhật 1 tệp **792,5 ms**, RAM đỉnh cả cây **1.251,0 MiB / 1,22 GiB** — đạt **15/15 chỉ tiêu NFR** trên macOS; trên Windows 11 i3-9100 [`perf-alpha8-windows-2026-12-10.json`](benchmarks/data/perf-alpha8-windows-2026-12-10.json) đạt **13/15 NFR**, RAM đỉnh TS-L chỉ **462,0 MiB**, 2 mục thời gian tầng L vượt ngưỡng do `IS_WINDOWS -> workers=1` + Defender); với dự án chủ yếu chứa ngôn ngữ ngoài (Go, Rust, Java…) hoặc khi bật tuỳ chọn **Tương thích Graphify**, engine tự chuyển sang bộ phân tích đa ngôn ngữ. Trang **Sơ đồ** chạy 100% offline qua thư viện đóng gói cục bộ (`/_libs/`), không gọi CDN ngoài.
- **Runtime trợ lý AI duy nhất — Nex (OpenCode 2.4.1):** ứng dụng đóng gói sẵn sidecar Nex kết nối duy nhất MCP của engine (`--file-guard strict`). Mặc định có sẵn gói mô hình miễn phí OpenCode (`opencode/big-pickle`, không cần đăng nhập) kèm hộp thoại đồng ý nêu rõ chính sách lưu trữ dữ liệu; đồng thời hỗ trợ kết nối nhà cung cấp HTTPS/API key dự phòng (khoá API lưu mã hoá trong `safeStorage`, chỉ truyền qua biến môi trường khi chạy và bị lọc sạch khỏi tiến trình shell con).
- **An toàn chế độ Sửa & thực thi:** mỗi thao tác ghi tệp luôn hiện diff để người dùng duyệt hoặc từ chối, chặn ghi tệp nhạy cảm (`.env`, `.git/hooks/`, symlink ngoài dự án), và **cho phép chạy lệnh shell (`allowCommands`) tắt mặc định**.

## Kiểm nhanh bằng fixture Python

Fixture `engine/tests/fixtures/flow_app` (4 tệp Python) dùng để thử Monaco, luồng, trích dẫn kiểm chứng và duyệt chỉnh sửa.

- **Trên bộ cài đã đóng gói:** dùng mô hình miễn phí mặc định **OpenCode** (`opencode/big-pickle`), Ollama cục bộ hoặc nhà cung cấp HTTPS. Lưu ý bảo mật: cờ `NEXGRAPH_ALLOW_HTTP_PROVIDER=1` **không có hiệu lực trên bộ cài đã đóng gói** để tránh hạ cấp TLS (chỉ chạy trong `pnpm dev` hoặc luồng smoke nội bộ `smoke-packaged.mjs`).
- **Khi cần thử máy chủ giả `fake-llm.mjs` trên `http://127.0.0.1:8787/v1`:** chạy từ mã nguồn (`pnpm dev`) với hồ sơ tạm riêng.

### Chạy với `fake-llm.mjs` (từ mã nguồn)

Mở terminal 1 ở gốc repo và khởi động máy chủ giả:

```sh
node apps/desktop/scripts/fake-llm.mjs 8787
```

Mở terminal 2 ở gốc repo, tạo bản sao fixture có đường dẫn tiếng Việt và khoảng trắng rồi chạy bản dev với hồ sơ cô lập:

**Windows (PowerShell)**

```powershell
$demo = Join-Path ([System.IO.Path]::GetTempPath()) ('nexgraph-demo-' + [guid]::NewGuid())
$fixture = Join-Path $demo 'Đồ án\flow app'
New-Item -ItemType Directory -Path (Split-Path $fixture -Parent) -Force | Out-Null
Copy-Item -LiteralPath 'engine\tests\fixtures\flow_app' -Destination $fixture -Recurse
$env:NEXGRAPH_USER_DATA_DIR = Join-Path $demo 'user-data'
$env:NEXGRAPH_DATA_DIR = Join-Path $demo 'engine-data'
$env:NEXGRAPH_ALLOW_HTTP_PROVIDER = '1'
$fixture
pnpm dev
```

**macOS**

```sh
demo=$(mktemp -d)
fixture="$demo/Đồ án/flow app"
mkdir -p "$demo/Đồ án"
cp -R engine/tests/fixtures/flow_app "$fixture"
printf '%s\n' "$fixture"
NEXGRAPH_USER_DATA_DIR="$demo/user-data" NEXGRAPH_DATA_DIR="$demo/engine-data" \
  NEXGRAPH_ALLOW_HTTP_PROVIDER=1 pnpm dev
```

**Lần đầu mở bản cài ad-hoc (macOS).** Bộ cài chưa ký số; lần đầu app dùng kho khoá để lưu API key, macOS có thể hiện hộp thoại Keychain hỏi quyền truy cập mục “… Safe Storage”. Bấm **Always Allow** (Luôn cho phép) **trước buổi demo**, không phải trong lúc demo: lời gọi `safeStorage` chạy đồng bộ trên main thread nên app đứng cho tới khi có người bấm. Mở app một lần, bấm **Always Allow**, thoát rồi mới bắt đầu tính giờ.

1. Trong app, kiểm engine sẵn sàng, mở bản sao fixture và lập chỉ mục. Xem **Tìm trong đồ thị**, **Kiến trúc** và **Luồng** trước khi cấu hình AI. Nếu chạy `fake-llm.mjs` ở bản dev: vào **Cài đặt → Tài khoản AI → Nhà cung cấp tuỳ chỉnh**, thêm Base URL `http://127.0.0.1:8787/v1`, model `fake`, để trống API key, lưu và bấm **Kiểm tra kết nối** (trên bộ cài thật thì chọn trực tiếp mô hình miễn phí OpenCode mặc định hoặc nhà cung cấp HTTPS).
2. Ở **Luồng**, tìm `login`. Mở trợ lý AI ở chế độ **Hỏi**, đọc và chấp nhận hộp thoại đồng ý (hiển thị rõ đích kết nối và chính sách dữ liệu), rồi hỏi về luồng đăng nhập. Kiểm trích dẫn hợp lệ mở đúng dòng trong Monaco; chip đặt con trỏ và tô khoảng dòng của trích dẫn — với tệp dài, chip cuộn tới đúng vùng. Bấm **Tô luồng trên graph**: các nút và cạnh của luồng được tô, hiện nút **Bỏ tô**. Với `fake-llm.mjs`, máy chủ giả cố ý trả thêm một trích dẫn tới tệp không tồn tại để kiểm chứng app khoá chip đó (nhãn “Tệp không có trong dự án đã lập chỉ mục”).
3. Chuyển sang **Sửa**, kiểm tra tuỳ chọn chạy lệnh shell đang **tắt mặc định**, rồi gửi `NEXGRAPH_DEMO_EDIT` (hoặc yêu cầu thêm một dòng chú thích ngắn khi dùng mô hình thật). Hộp duyệt hiện diff sửa `service.py`: bấm **Từ chối**, xác nhận tệp giữ nguyên; gửi lại rồi bấm **Duyệt thay đổi**. Kiểm nội dung đã ghi và thẻ **Vùng ảnh hưởng** (cập nhật trong ~0,5 giây).
4. Quay về **Hỏi**. Dừng máy chủ giả bằng `Ctrl+C` (hoặc ngắt mạng) rồi gửi một câu hỏi. Ghi lỗi kết nối và xác nhận **Tìm trong đồ thị**, **Kiến trúc**, **Sơ đồ** (offline) và **Luồng** vẫn hoạt động bình thường.
5. Thoát ứng dụng, kiểm engine và sidecar Nex đã dừng sạch (0 tiến trình sót).

**Sự cố engine giữa buổi.** Nếu engine dừng bất thường, app tự khởi động lại có backoff — tối đa 5 lần trong 10 phút — và thanh trạng thái nêu lý do; quá số lần thì hiện nút **Khởi động lại engine**, không cần thoát app.

## Demo cho giảng viên

Dùng bản sao **`ecommerce-backend-nestjs`**, repo demo của nhóm tại commit `d11f4ef7d906ba514cf9e3c2234116ad49789ee7` (**280 tệp mã nguồn được lập chỉ mục** trong tổng số **287 tệp** của bản sao theo đường lập chỉ mục kết hợp mặc định; cập nhật 1 tệp ~0,5 giây). Không dùng fixture `flow_app` ở mục trên cho phần này: `flow_app` chỉ có 4 tệp Python.

### Chuẩn bị (không tính giờ)

1. Cài bộ cài **`v0.2.0-alpha.8`** (hoặc mới nhất) trực tiếp trên **Windows 11 thật** (nếu kiểm thêm trên macOS ad-hoc, mở app một lần trước buổi demo và bấm **Always Allow** ở hộp thoại Keychain).
2. Tạo bản sao sạch của `ecommerce-backend-nestjs`, **giữ lịch sử Git** để **Vùng ảnh hưởng** so được với `HEAD`. Mở trong app và lập chỉ mục sẵn (kèm sẵn 1 dự án nhỏ để lập chỉ mục trực tiếp nếu hội đồng yêu cầu).
3. Kiểm tra trợ lý AI **Nex**: cấu hình **API key trả phí (OpenAI / Anthropic / Gemini) làm nhà cung cấp chính** để tránh giới hạn lượt `429` trong lúc trình bày trực tiếp, đồng thời giữ tầng **mô hình miễn phí OpenCode** (hoặc Ollama cục bộ) làm phương án dự phòng trong **Cài đặt → Tài khoản AI**. Bấm **Kiểm tra kết nối** và gửi thử 1 câu ở chế độ **Hỏi** (xác nhận đã qua hộp thoại đồng ý minh bạch và công tắc chạy lệnh shell `allowCommands` đang tắt).
4. Mở sẵn không gian làm việc của dự án, đóng thẻ thừa, tắt thông báo của hệ điều hành.
5. Để sẵn video dự phòng (quay ở lượt diễn tập 1 trên Windows 11 thật) và slide số liệu đánh giá.

### Bảy bước

| # | Thao tác | Nói gì | Thời lượng |
| --- | --- | --- | --- |
| 1 | Mở app trên bộ cài thật (`v0.2.0-alpha.8`, Windows 11). Chỉ không gian làm việc 3 cột: cây tệp bên trái, mã và sơ đồ ở giữa, trợ lý AI Nex bên phải. Bấm **← Tổng quan** xem số tệp (`280` tệp mã được lập chỉ mục / `1.253` nút / `2.997` cạnh) và đường lập chỉ mục kết hợp, rồi trở lại | Vào một dự án lạ, cần hiểu nhanh cấu trúc và biết sửa chỗ này ảnh hưởng chỗ nào. NexGraph biến mã nguồn thành đồ thị tri thức cục bộ | 0:45 |
| 2 | **Kiến trúc**: mở `src` → `apps` → `auth`, bấm mũi tên xem bằng chứng `file:dòng`. Mở **Sơ đồ** (ngoại tuyến `nxpage://`, 0 CDN) và **Bản đồ** (WebGL Sigma; máy thiếu WebGL có fallback hướng sang Kiến trúc/Sơ đồ) | Module phụ thuộc nhau ra sao; mỗi mũi tên kiến trúc đều dựa trên cạnh thật kèm bằng chứng là dòng mã cụ thể | 1:00 |
| 3 | **Luồng**: chọn `signIn`, phát từng bước từ đầu vào tới service và cơ sở dữ liệu; bấm **Mở tệp** nhảy đúng dòng trong Monaco | Lần theo luồng đăng nhập mà không phải mở tay từng tệp; tô trực tiếp đường đi trên đồ thị | 1:00 |
| 4 | Trợ lý AI **Nex**, chế độ **Hỏi** (dùng API key trả phí chính): “Luồng đăng nhập chạy thế nào?” (gọi MCP `list_flows` / `trace_flow`). Bấm chip trích dẫn mở đúng dòng trong Monaco, rồi bấm **Tô luồng trên graph** | Trợ lý chỉ đọc qua MCP của đồ thị; mọi trích dẫn đều được app kiểm chứng tệp tồn tại và khoảng dòng hợp lệ trên đĩa, trích dẫn sai bị khoá chip | 1:30 |
| 5 | Chế độ **Sửa** (`allowCommands` tắt mặc định): “Thêm comment phía trên `compare()` trong `src/common/utils/string-util/string-util.service.ts`”. Hộp duyệt hiện → **Xem diff ở giữa** → **Từ chối** (tệp giữ nguyên) → gửi lại → **Duyệt thay đổi** | AI không tự ghi tệp hay chạy lệnh. Mỗi thao tác ghi phải qua hộp duyệt diff và bị chặn nếu chạm tệp nhạy cảm (`.env`, `.git/hooks`) | 1:30 |
| 6 | **Vùng ảnh hưởng & Checkpoint hoàn tác**: chỉ tệp vừa sửa (đồ thị tự cập nhật trong ~0,5 giây), nút `compare`, lớp `StringUtilService`, các caller phụ thuộc, **Kiểm thử liên quan** / **Hàm chưa có kiểm thử**, sau đó bấm **Hoàn tác** qua checkpoint của Nex để khôi phục tệp nguyên trạng không cần Git | Trước khi commit, biết thay đổi lan tới đâu, cần chạy bộ kiểm thử nào, và hoàn tác an toàn chỉ bằng một bấm nếu không ưng ý | 0:45 |
| 7 | Slide số liệu: độ đúng trích xuất (E2), độ đúng vùng ảnh hưởng (E3, 14 ca 5 ngôn ngữ), khảo sát người dùng (E4), hiệu năng bộ cài đóng gói `v0.2.0-alpha.8` (E5 macOS 15/15 NFR: `index` 99,24 s, `refresh` 792 ms, RAM 1,22 GiB; Win 11 13/15 NFR, RAM 462 MiB), an toàn bảo mật và giới hạn | Trình bày ngắn kết quả thực nghiệm, ranh giới phần tự viết và hạn chế trung thực của đồ án | 0:30 |

Tổng khoảng 7 phút. Nếu chỉ có 5 phút: ở bước 2 chỉ mở **Kiến trúc** + **Sơ đồ**, gộp bước 6 vào cuối bước 5.

### Khi có sự cố

- **Nhà cung cấp chính bị chậm hoặc lỗi hạn mức:** chuyển ngay sang **nhà cung cấp dự phòng** (tầng miễn phí OpenCode / API key phụ / Ollama cục bộ) đã lưu sẵn trong **Cài đặt → Tài khoản AI** (không cần khởi động lại app).
- **Mất mạng hoặc mất kết nối AI hoàn toàn:** bỏ bước 4–5. Dùng **Kiến trúc**, **Sơ đồ** (chạy 100% offline) và **Luồng** để trình bày, sửa tay một comment trong Monaco, lưu bằng `Ctrl+S` hoặc `⌘S`, rồi mở **Vùng ảnh hưởng**.
- **Engine dừng bất thường:** app tự khởi động lại có backoff (xem mục trên). Có thể trình bày như một cơ chế chịu lỗi.
- **Lượt Sửa gặp phản hồi lạ hoặc ngay sau Từ chối model nhắc “hãy duyệt” mà không đề xuất lại:** bấm **Phiên mới** rồi gửi lại yêu cầu.
- **Hỏng hẳn:** chiếu video dự phòng đã quay ở lượt diễn tập 1.

## Nghiệm thu và diễn tập

Diễn tập ba lượt: chạy bảy bước ở mục trên ba lần trên **bộ cài `v0.2.0-alpha.8`** (ưu tiên trực tiếp trên Windows 11 thật), không dùng bản dev. Mỗi lượt kiểm một rủi ro khác nhau.

- [ ] **Lượt 1: trọn vẹn.** Chạy đủ bảy bước (kèm bước hoàn tác checkpoint ở bước 6), bấm giờ, quay màn hình làm video dự phòng. Ghi thời gian từng bước, commit của bộ cài, hệ điều hành, mô hình (API key trả phí chính / dự phòng) và thời gian lập chỉ mục mới.
- [ ] **Lượt 2: Duyệt / Từ chối, checkpoint và rào chắn an toàn.** Dùng bản sao sạch. Kiểm **Từ chối** giữ nguyên tệp, **Duyệt thay đổi** ghi đúng diff (`git diff`), **Vùng ảnh hưởng** cập nhật ~0,5 giây, **Hoàn tác** checkpoint khôi phục nguyên trạng, và `allowCommands` tắt mặc định.
- [ ] **Lượt 3: mất kết nối AI & offline.** Đang **Hỏi** thì tắt mạng hoặc đổi sang endpoint hỏng. Chuyển sang **Sơ đồ** (xác nhận hiển thị bình thường khi mất mạng) và **Luồng**. Sửa tay một tệp chưa lưu rồi đổi thẻ, xác nhận bản nháp không mất.
- [ ] Điền [checklist cho Windows và macOS](windows-checklist.md) và [mẫu biên bản nghiệm thu `alpha.8`](release/acceptance/2026-12-alpha8-template.md). Gắn ảnh hoặc video, log, artifact, hệ điều hành và cấu hình máy theo từng lượt.
