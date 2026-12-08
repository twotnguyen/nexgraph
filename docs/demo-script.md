# Kịch bản demo NexGraph

Dùng **bộ cài NexGraph mới nhất** (hiện là [v0.2.0-alpha.6](https://github.com/twotnguyen/nexgraph/releases/tag/v0.2.0-alpha.6)) tải từ [GitHub Release, đối chiếu `.build.json`](release/README.md). Chạy trên bản sao dự án. Ghi tên và hash bộ cài, commit NexGraph, commit hoặc tên fixture của dự án, hệ điều hành và provider trước mỗi lượt. [Biên bản nghiệm thu 18/11](release/acceptance/2026-11-18.md) · [biên bản RC 23/11](release/acceptance/2026-11-23-macos.md).

Nhãn nút trong tài liệu chép đúng chuỗi giao diện tiếng Việt ở `apps/desktop/src/renderer/src/i18n/strings.ts`; bản English ghi trong ngoặc khi khác (ví dụ **Tìm trong đồ thị** / *Search Graph*, **Tô luồng trên graph** / *Highlight flow on graph*). Đổi ngôn ngữ trong **Cài đặt** có hiệu lực ngay, không cần khởi động lại.

## Kiểm nhanh bằng fixture Python

Fixture `engine/tests/fixtures/flow_app` dùng để thử Monaco, luồng, trích dẫn và duyệt chỉnh sửa với engine và mô hình giả. Lưu ý bảo mật: cờ `NEXGRAPH_ALLOW_HTTP_PROVIDER=1` chỉ có hiệu lực trên bản chạy từ mã nguồn (`pnpm dev`, chưa đóng gói) hoặc luồng smoke nội bộ — **không hoạt động trên bộ cài đã đóng gói** để tránh hạ cấp TLS. Khi thử trên bộ cài thật, dùng model miễn phí mặc định OpenCode, Ollama cục bộ hoặc nhà cung cấp HTTPS; khi cần thử với `fake-llm.mjs` trên `http://127.0.0.1:8787/v1`, chạy từ mã nguồn (`pnpm dev`) hoặc qua `smoke-packaged.mjs`. Dùng checkout cùng commit để lấy fixture và script máy chủ giả. Tạo bản sao và hồ sơ thử riêng mỗi lượt.

Mở một terminal ở gốc repo và khởi động máy chủ giả cục bộ. Giữ terminal này mở trong các lượt cần AI.

```sh
node apps/desktop/scripts/fake-llm.mjs 8787
```

Trong terminal thứ hai, cũng ở gốc repo, tạo bản sao có đường dẫn tiếng Việt và khoảng trắng rồi mở executable đã cài. Ghi lại đường dẫn fixture mà lệnh in ra.

**Windows (PowerShell)**

```powershell
$app = (Get-Item -LiteralPath (Read-Host 'Đường dẫn đầy đủ đến NexGraph.exe đã cài')).FullName
$demo = Join-Path ([System.IO.Path]::GetTempPath()) ('nexgraph-demo-' + [guid]::NewGuid())
$fixture = Join-Path $demo 'Đồ án\flow app'
New-Item -ItemType Directory -Path (Split-Path $fixture -Parent) -Force | Out-Null
Copy-Item -LiteralPath 'engine\tests\fixtures\flow_app' -Destination $fixture -Recurse
$env:NEXGRAPH_USER_DATA_DIR = Join-Path $demo 'user-data'
$env:NEXGRAPH_DATA_DIR = Join-Path $demo 'engine-data'
$env:NEXGRAPH_ALLOW_HTTP_PROVIDER = '1'
$fixture
& $app
```

**macOS**

```sh
app='/Applications/NexGraph.app'
demo=$(mktemp -d)
fixture="$demo/Đồ án/flow app"
mkdir -p "$demo/Đồ án"
cp -R engine/tests/fixtures/flow_app "$fixture"
printf '%s\n' "$fixture"
NEXGRAPH_USER_DATA_DIR="$demo/user-data" NEXGRAPH_DATA_DIR="$demo/engine-data" \
  NEXGRAPH_ALLOW_HTTP_PROVIDER=1 "$app/Contents/MacOS/NexGraph"
```

**Lần đầu mở bản cài ad-hoc (macOS, BUG-A).** Bản cài chưa ký số; lần đầu app dùng kho khoá để lưu API key, macOS có thể hiện hộp thoại Keychain hỏi quyền truy cập mục “… Safe Storage”. Bấm **Always Allow** (Luôn cho phép) **trước buổi demo**, không phải trong lúc demo: lời gọi `safeStorage` chạy đồng bộ trên main thread nên app đứng cho tới khi có người bấm, và trên máy không người trực thì không ai bấm được. Đây là hành vi của macOS với bản ad-hoc khác chữ ký, không phải lỗi NexGraph. Mở app một lần, bấm **Always Allow**, thoát rồi mới bắt đầu tính giờ.

1. Trong app, kiểm engine sẵn sàng, mở bản sao fixture và lập chỉ mục. Xem **Tìm trong đồ thị**, **Kiến trúc** và **Luồng** trước khi cấu hình AI. Vào **Cài đặt → Tài khoản AI → Nhà cung cấp tuỳ chỉnh**, thêm Base URL `http://127.0.0.1:8787/v1` và model `fake`, để trống API key. Lưu, chọn model và bấm **Kiểm tra kết nối**.
2. Ở **Luồng**, tìm `login`. Mở Agent ở chế độ **Hỏi**, đồng ý gửi dữ liệu cho endpoint cục bộ rồi hỏi về luồng đăng nhập. Kiểm trích dẫn hợp lệ mở đúng dòng trong Monaco; chip đặt con trỏ và tô khoảng dòng của trích dẫn (#54) — với tệp dài, chip cuộn tới đúng vùng. Bấm **Tô luồng trên graph**: các nút và cạnh của luồng được tô, hiện nút **Bỏ tô**. Máy chủ giả cố ý trả thêm một trích dẫn tới tệp không tồn tại để kiểm tra app không cho mở chip đó (chip bị khoá, có nhãn “Tệp không có trong dự án đã lập chỉ mục”).
3. Chuyển sang **Sửa**, gửi `NEXGRAPH_DEMO_EDIT`. Máy chủ giả đề xuất thêm comment vào dòng `return save_session(user)` trong `service.py`. Bấm **Từ chối**, xác nhận tệp giữ nguyên, gửi lại và bấm **Duyệt thay đổi**. Kiểm nội dung đã ghi và thẻ **Vùng ảnh hưởng**.
4. Quay về **Hỏi**. Dừng máy chủ giả bằng Ctrl+C rồi gửi một câu hỏi. Ghi lỗi kết nối và kiểm **Tìm trong đồ thị**, **Kiến trúc** và **Luồng** vẫn mở được. Ghi phép thử này là gián đoạn endpoint AI cục bộ.
5. Thoát ứng dụng, kiểm engine của lượt thử đã dừng rồi đóng terminal đã đặt biến thử trên Windows.

**Sự cố engine giữa buổi.** Nếu engine chết (kill, hết bộ nhớ), app tự khởi động lại có backoff — tối đa 5 lần trong 10 phút — và thanh trạng thái nêu lý do chết; quá số lần thì hiện nút **Khởi động lại engine**. Không cần thoát app. Kịch bản “engine bị kill” để trình bày: `kill -9` tiến trình `nexgraph-engine serve`, đợi vài giây, thanh trạng thái đổi sang trạng thái đang khởi động lại rồi **Engine: sẵn sàng**, tra đồ thị vẫn chạy (sửa ở #50).

[Phiên kiểm Electron đóng gói trên macOS ngày 15/11](benchmarks/2026-11-15-editor-agent.md) ghi lại lượt thử fixture trước khi bỏ công cụ chạy lệnh. Ghi riêng kết quả của bản đang dùng và loại nhà cung cấp đã thử.

## Demo cho giảng viên

Dùng bản sao **`ecommerce-backend-nestjs`**, repo demo riêng của nhóm, baseline `d11f4ef7d906ba514cf9e3c2234116ad49789ee7`. Bản sao này có 287 tệp được lập chỉ mục, cho ra 2.032 nút và 5.226 quan hệ, như nhau trên macOS và Windows (nghiệm thu 02–03/12). Không dùng fixture `flow_app` ở mục trên cho phần này: `flow_app` chỉ có 4 tệp Python.

### Chuẩn bị (không tính giờ)

1. Cài bộ cài mới nhất. Trên macOS, mở app một lần và bấm **Always Allow** ở hộp thoại Keychain (xem BUG-A ở trên).
2. Tạo bản sao sạch, **giữ lịch sử Git** để **Vùng ảnh hưởng** so được với HEAD. Mở trong app và lập chỉ mục sẵn (khoảng 18 giây trên Windows 11).
3. Cấu hình tài khoản AI. Model phải hỗ trợ tool calling. Bấm **Kiểm tra kết nối** và gửi thử một câu ở chế độ **Hỏi**.
4. Mở sẵn không gian làm việc của dự án, đóng thẻ thừa, tắt thông báo của hệ điều hành.
5. Để sẵn video dự phòng (quay ở lượt diễn tập 1) và slide số liệu.

### Bảy bước

| # | Thao tác | Nói gì | Thời lượng |
| --- | --- | --- | --- |
| 1 | Chỉ không gian làm việc: cây tệp bên trái, mã và sơ đồ ở giữa, trợ lý AI bên phải. Bấm **← Tổng quan** để chỉ số tệp, nút, quan hệ, rồi trở lại | Vào một dự án lạ, cần hiểu nhanh cấu trúc và biết sửa chỗ này ảnh hưởng chỗ nào. NexGraph biến mã nguồn thành đồ thị tri thức | 0:45 |
| 2 | **Kiến trúc**: mở `src` → `apps` → `auth`, bấm mũi tên xem bằng chứng. Mở **Graph** hoặc **Bản đồ** (máy thiếu WebGL thì chỉ dùng Kiến trúc) | Module phụ thuộc nhau ra sao; mỗi quan hệ có bằng chứng là dòng mã cụ thể | 1:00 |
| 3 | **Luồng**: chọn `signIn`, phát qua các bước | Theo luồng đăng nhập từ controller xuống service và cơ sở dữ liệu mà không phải mở từng tệp | 1:00 |
| 4 | Trợ lý AI, chế độ **Hỏi**: "Luồng đăng nhập chạy thế nào?" (khoảng 30 giây). Bấm một chip trích dẫn, rồi **Tô luồng trên graph** | AI trả lời dựa trên đồ thị và có trích dẫn; app kiểm tra từng trích dẫn trỏ vào tệp và dòng có thật | 1:30 |
| 5 | Chế độ **Sửa**: "Thêm comment phía trên `compare()` trong `src/common/utils/string-util/string-util.service.ts`". Hộp duyệt hiện → **Xem diff ở giữa** → **Từ chối** (tệp giữ nguyên) → gửi lại → **Duyệt thay đổi** | AI không tự ghi tệp. Mỗi thao tác ghi đều phải được người dùng xem diff và duyệt | 1:30 |
| 6 | **Vùng ảnh hưởng**: tệp vừa sửa, lớp `StringUtilService` và các nơi phụ thuộc | Trước khi commit, biết thay đổi lan tới đâu và cần chạy test nào | 0:45 |
| 7 | Slide số liệu: độ đúng, trợ lý AI có và không có MCP, hiệu năng, hạn chế | Số đo ở [báo cáo đánh giá](benchmarks/2026-12-danh-gia.md) và báo cáo tuần 7–8 | 0:30 |

Tổng khoảng 7 phút. Nếu chỉ có 5 phút: ở bước 2 chỉ mở Kiến trúc, gộp bước 6 vào cuối bước 5.

### Khi có sự cố

- **Mất kết nối AI:** bỏ bước 4–5. Dùng **Luồng** để trình bày, sửa tay một comment trong Monaco, lưu bằng `⌘S` hoặc `Ctrl+S`, rồi mở **Vùng ảnh hưởng**.
- **Engine chết:** app tự khởi động lại (xem "Sự cố engine giữa buổi" ở trên). Có thể trình bày như một tính năng chịu lỗi.
- **Lượt Sửa đầu báo "Trợ lý AI gặp lỗi" không kèm chi tiết:** bấm **Phiên mới** rồi gửi lại. Lỗi này gặp một lần khi nghiệm thu alpha.5 trên Windows (03/12); phiên mới chạy đúng.
- **Ngay sau Từ chối, model trả lời "hãy duyệt" mà không đề xuất lại:** gửi lại yêu cầu trong **Phiên mới**.
- **Hỏng hẳn:** chiếu video dự phòng.

## Nghiệm thu

Diễn tập ba lượt: chạy bảy bước ở mục trên ba lần, trên bộ cài, không dùng bản dev. Mỗi lượt kiểm một rủi ro khác nhau.

- [ ] **Lượt 1: trọn vẹn.** Chạy đủ bảy bước, bấm giờ, quay màn hình làm video dự phòng. Ghi thời gian từng bước, commit của bộ cài, hệ điều hành, model. Ghi thời gian lập chỉ mục mới bên cạnh thời gian trình bày.
- [ ] **Lượt 2: Duyệt / Từ chối.** Dùng bản sao sạch. Kiểm **Từ chối** giữ nguyên tệp và **Duyệt** ghi đúng thay đổi (`git diff`). Ghi provider, model và diff thấy được.
- [ ] **Lượt 3: mất kết nối AI.** Đang **Hỏi** thì tắt mạng hoặc tắt provider. Chuyển sang **Luồng** để trình bày tiếp. Sửa tay một tệp chưa lưu rồi đổi thẻ, kiểm bản nháp không mất. Ghi cách gây gián đoạn và nội dung lỗi.
- [ ] Điền [checklist cho Windows và macOS](windows-checklist.md), cập nhật biên bản nghiệm thu. Gắn ảnh hoặc video, log, artifact, hệ điều hành và cấu hình máy theo từng lượt.
