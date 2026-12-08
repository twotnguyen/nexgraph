# Nghiệm thu bộ cài v0.2.0-alpha.3 trên macOS (02/12/2026)

Máy: MacBook Pro Apple Silicon, macOS 15 (Darwin 24.6). Bộ cài `NexGraph-0.2.0-alpha.3-macos-arm64.dmg` (372.783.722 byte, sha256 `fb79a1e8…895e4c`, khớp `.build.json`; commit `662a83b`, run CI 46908226234). App chép từ DMG ra thư mục tạm, chạy với hồ sơ thử riêng (`NEXGRAPH_USER_DATA_DIR`, `NEXGRAPH_DATA_DIR`, `--use-mock-keychain`), điều khiển qua CDP. Dự án demo: bản sao `ecommerce-backend-nestjs` (306 tệp git, chép từ máy Windows) ở đường dẫn có dấu và khoảng trắng `…/Dự án demo/ecommerce`.

## 1. Bộ cài alpha.3

| Bước | Kết quả | Ảnh |
|---|---|---|
| Mở app | Màn chào, phiên bản `0.2.0-alpha.3`, engine sẵn sàng `v0.2.0a3` | 01 |
| Lập chỉ mục | **2.032 nút, 5.226 quan hệ** (trùng macOS/Windows 29/11) | 02–03 |
| Kiến trúc | Mở được; vẫn hiện khối `__(graphify-external)` (lỗi đã biết, sửa ở nhánh `fix/engine-external-block-name`) | 04 |
| Luồng | 170 luồng; `signIn()` 8 bước, trình phát từng bước, mã nguồn bước 1 `auth.controller.ts:24-36` | 05–06 |
| Bản đồ, Cây, Báo cáo, Sơ đồ | Mở được | 07, 09–11 |
| Graph | **Lỗi**: "Không có nút .#repository", Thử lại vẫn vậy (đồ thị nhập Graphify không có nút gốc) | 08 |
| Sửa `string-util.service.ts` từ ngoài app | Vùng ảnh hưởng so với HEAD: `compare()` → `AuthService.signIn()` 1,00; controller `signIn()` 0,60 (2 bước) | 12 |
| Kết nối AI → Nex | Liệt kê tài khoản Nex (OpenAI, Anthropic, Copilot, OpenCode Zen/Go…); chưa đăng nhập nên không chọn được model miễn phí | 13–15 |
| Nhà cung cấp tuỳ chỉnh `cockpit-tools` (OpenAI-compatible cục bộ, `gpt-6-luna`) | Bản cài chặn HTTP nếu không đặt `NEXGRAPH_ALLOW_HTTP_PROVIDER=1` (đúng thiết kế); đặt cờ thì nạp được | 17–19 |
| Hỏi "Luồng đăng nhập (signIn)…" qua Nex | Hộp đồng ý gửi dữ liệu → hoàn tất **32 s, 8 công cụ, 11/11 trích dẫn đã xác minh**, 23.526 token vào | 20–21 |
| Bấm chip `auth.service.ts:70–85` | Mở Monaco đúng tệp, tô dòng 70–85, con trỏ 70:1 | 22 |
| Tô luồng trên graph | Tô 8 nút được trích dẫn, hiện **Bỏ tô** | 23 |
| Sửa: thêm comment trên `compare()` | **Lỗi**: model dùng công cụ `patch` (apply_patch) của OpenCode; app không dựng được hộp duyệt, từ chối ngầm ("The user declined"), lượt dừng "Đã dừng" | 24–25 |
| Thoát app bằng SIGTERM (2 lần) | **Lỗi**: sót `opencode serve` của bộ cài và tiến trình engine MCP con của nó (`[N1-A1-orphan]`) | — |

Nguyên nhân lỗi Sửa (tra binary OpenCode 2.4.1): công cụ `patch` gửi `metadata.files[].patch` qua hàm `TG()` bỏ thụt lề chung của các dòng (chỉ để hiển thị), nên patch không áp được lên mã thụt lề; công cụ `edit` gửi patch nguyên bản nên lần kiểm 29/11 (Big Pickle dùng `edit`) không gặp.

## 2. Bản dev gộp các nhánh sửa (nhánh tạm `tmp/kiem-tuan8`, binary OpenCode 2.4.1 của bộ cài)

| Bước | Kết quả | Ảnh |
|---|---|---|
| Kiến trúc | Khối ngoài dự án hiện **"Thư viện ngoài"** (`src → Thư viện ngoài 45`), không còn tên nội bộ | 30 |
| Giới hạn tác vụ | Mặc định 400.000 token | — |
| Sửa bằng công cụ `patch` → hộp duyệt | Hiện "Ghi tệp … · Xem diff ở giữa · Duyệt thay đổi / Từ chối" | 31–32 |
| Từ chối | Tệp không đổi (sha1 `b06dc5f…`) | 33 |
| Gửi lại → Duyệt thay đổi | Ghi đúng +1 dòng, đúng thụt lề (git diff khớp) | 34 |
| SIGTERM Electron main | Không còn `opencode serve` hay engine sót | — |
| Graph (nhánh `fix/ui-graph-root-fallback`) | Vẽ 114 nút quanh nút trung tâm, không còn lỗi | 35 |
| `kill -9` Electron main | Sidecar sót (pid 12958); **mở app lại thì tự dọn**, thư mục `pids` trống | — |

Chưa làm trên macOS: model miễn phí OpenCode sau đăng nhập (cần Tình duyệt mã thiết bị), ClinePass/key tuỳ chỉnh (`providers.json` còn mẫu), checklist Graphify bấm tay.
