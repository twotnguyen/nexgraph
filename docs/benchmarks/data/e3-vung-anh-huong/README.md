# Thực nghiệm E3 — Đo độ đúng Vùng ảnh hưởng (bộ 10 thay đổi cài sẵn)

> [!NOTE]
> **TRẠNG THÁI DUYỆT — ĐÃ DUYỆT CHÍNH THỨC (`reviewer_status: "approved"`):**
> Ngày **2026-12-08**, **Nguyễn Ngọc Tình** đã duyệt giữ nguyên toàn bộ 10/10 ca trong [bo-de-va-dap-an-nhap.json](./bo-de-va-dap-an-nhap.json) (đáp án nháp lập độc lập bằng đọc mã nguồn tĩnh trước khi chạy bộ phân tích, **không sửa ngược theo kết quả đo**; SHA-256 bản duyệt gốc nội bộ: `96fe843f1eaae8f3436335650031bdf7ebd108b2502976da61f993340feb32cc`, bản công khai giữ nguyên toàn bộ 10/10 ca và chỉ thay 3 đường dẫn máy cá nhân trong `repositories.*.repo_path` bằng đường dẫn tương đối) và chạy lại [eval_e3_impact.py](./eval_e3_impact.py) xuất kết quả chính thức tại [ket-qua-chinh-thuc.json](./ket-qua-chinh-thuc.json) (số liệu khớp tuyệt đối 100% với bản đo sơ bộ; sẵn sàng trích vào Chương 3 báo cáo cuối kỳ).

---

## 1. Thông tin phiên đo sơ bộ và cam kết trung thực học thuật

- **Ngày thực hiện:** 2026-12-08
- **Mốc mã nguồn bộ phân tích NexGraph:** commit `e026110` (`v0.2.0-alpha.7` trên `main`, logic bộ phân tích trùng khớp `3486270` sau Luồng P)
- **Đường lập chỉ mục:** đường mặc định kết hợp (`NEXGRAPH_PIPELINE` để trống → cả 3 dự án đều chọn đường nhóm `legacy`, xác minh bằng `built_pipeline()`)
- **Môi trường đo:** Apple Silicon (`arm64`), macOS 15.7.3, Python 3.12.16 (`uv run --locked`)
- **Khoá toàn vẹn đáp án (`bo-de-va-dap-an-nhap.json`):** bản nháp trước đo SHA-256 `93d11fe360d1c7382815e9920a9a6a57c3ca8aa933d42c0f426aecb3e5498ea1` (khớp `ket-qua-so-bo.json`); bản duyệt gốc nội bộ (`reviewer_status: "approved"`, không sửa đáp án) SHA-256 `96fe843f1eaae8f3436335650031bdf7ebd108b2502976da61f993340feb32cc` (khớp [ket-qua-chinh-thuc.json](./ket-qua-chinh-thuc.json)). Khi công khai vào repo sản phẩm, toàn bộ 10/10 ca và tập đáp án giữ nguyên tuyệt đối, chỉ ẩn đường dẫn máy cục bộ trong mục `repositories.*.repo_path` (truyền đường dẫn thực qua `--repos-dir` hoặc `--repo-map` khi tái lập).
- **Cô lập dữ liệu đo:** Mỗi dự án được xuất bản sao sạch từ commit ghim bằng `git archive` vào thư mục tạm cô lập kèm `--data-dir` riêng, khởi tạo 1 commit gốc (`base`), lập chỉ mục sạch qua HTTP API nội tiến trình (`TestClient(create_app(...))`), áp từng thay đổi 1 dòng lên đĩa, gọi `GET /v1/projects/{id}/changes?refresh=true`, ghi nhận toàn bộ kết quả, sau đó hoàn tác (`git checkout -- <tệp>`) và làm mới lại trước ca kế tiếp. Không ghi `.nexgraph/` hay sửa bất kỳ tệp nào trong các kho mã gốc; thư mục tạm được dọn sạch tự động sau khi chạy xong.

### Dự án đo (3 dự án thật, 3 ngôn ngữ: TypeScript, JavaScript, Python)

| Nhãn báo cáo | Dự án thật (nội bộ) | Commit ghim | Ngôn ngữ đo | Đường dựng | Tệp | Nút | Cạnh | Thời gian lập chỉ mục | `stale` sau lập chỉ mục |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | :---: |
| **TS-S** | `ecommerce-backend-nestjs` | `d11f4ef` (`d11f4ef7d906...`) | TypeScript (3 ca) | `legacy` | 280 | 1.253 | 2.986 | 2,251 s | `false` |
| **PY-S** | `Bot_Albion_TNC` | `b82be711` (`b82be71177dc...`) | Python (4 ca) + TypeScript (1 ca) | `legacy` | 125 | 925 | 1.736 | 3,700 s | `false` |
| **JS-S** | `staruml-plantuml-importer` | `760b8330` (`760b83303b87...`) | JavaScript CommonJS (2 ca) | `legacy` | 45 | 244 | 549 | 2,934 s | `false` |

---

## 2. Phương pháp lập đáp án nháp và quy tắc chấm

### 2.1. Quy trình độc lập hai giai đoạn
1. **Giai đoạn 1 — Đọc mã nguồn tĩnh (không chạy bộ phân tích):** Đọc trực tiếp mã nguồn tại commit ghim qua `git show`, `git grep` và trình phân tích cú pháp chuẩn Python (`ast`) để liệt kê toàn bộ nút bị sửa, danh sách người gọi 1 bước (`1-hop`) và 2 bước (`2-hop`), danh sách tệp nhập trực tiếp (`IMPORTS`), danh sách tệp/hàm kiểm thử liên quan và danh sách hàm chưa có kiểm thử. Ghi toàn bộ vào `bo-de-va-dap-an-nhap.json` và ghi nhận mã băm SHA-256.
2. **Giai đoạn 2 — Chạy đo và chấm tự động:** Chạy `eval_e3_impact.py` trên bộ phân tích NexGraph ở cấu hình mặc định, so khớp chặt theo định danh nút chuẩn `{duong_dan}::{ten_day_du}#{loai_nut}` (hoặc đường dẫn tệp cho mức tệp) và xuất `ket-qua-so-bo.json`. Mọi sai khác (FP/FN) đều được giữ nguyên đáp án nháp và phân tích nguyên nhân gốc tại Mục 5.

### 2.2. Tiêu chí định nghĩa từng tập đáp án (theo đặc tả sản phẩm §5.6)
- **Nút thay đổi (`changed_nodes`):** Mọi nút ký hiệu (`class`, `function`, `method`) trong tệp sửa có khoảng dòng `[line_start, line_end]` chứa dòng sửa đổi (sửa trong thân phương thức của lớp làm đổi cả lớp bao ngoài lẫn phương thức).
- **Ký hiệu bị ảnh hưởng (`impacted_symbols`):** Mọi nút ký hiệu phi kiểm thử (`is_test = false`, trừ chính `changed_nodes`) bị ảnh hưởng ở độ sâu ≤ 2 theo cạnh `CALLS` (gồm cả lời gọi trực tiếp lẫn truyền hàm vào hàm bọc luồng như `asyncio.to_thread`, đánh dấu `call_kind = "indirect_callback"`), `INHERITS` hoặc `IMPLEMENTS`.
- **Tệp bị ảnh hưởng (`impacted_files`):** Mọi tệp mã nguồn phi kiểm thử nhập trực tiếp tệp bị sửa (`IMPORTS` 1 bước, trọng số `0,5 ≥ MIN_SCORE 0,2`; lan truyền 2 bước `IMPORTS → IMPORTS = 0,15 < 0,2` bị cắt theo đặc tả).
- **Toàn bộ Vùng ảnh hưởng (`impacted_all`):** Hợp của `impacted_symbols` và `impacted_files` — đối chiếu trực tiếp với trường `impacted` của API `GET /changes`.
- **Kiểm thử liên quan (`test_files` & `test_symbols`):** Tệp kiểm thử (và hàm `def test_*` ở Python) kiểm thử trực tiếp nút đổi/lớp chứa nút đổi hoặc gọi caller ở khoảng cách ≤ 2 bước. Tệp kiểm thử chỉ `import`/`require` tệp nguồn để kiểm thử một hàm hoàn toàn khác **không** được tính vào đáp án.
- **Hàm chưa có kiểm thử (`test_gaps`):** Nút `function`/`method` bị sửa (không tính `class`, không phải tệp kiểm thử) mà không có kiểm thử liên quan nào.

---

## 3. Bộ 10 thay đổi cài sẵn và đáp án đã duyệt chính thức (2026-12-08)

| Mã ca | Dự án (nhãn) | Ngôn ngữ | Tệp:dòng sửa | Loại thay đổi cài sẵn | Nút đổi kỳ vọng | Ký hiệu ảnh hưởng kỳ vọng (1-hop / 2-hop) | Tệp import kỳ vọng | Kiểm thử liên quan kỳ vọng | Hàm chưa có kiểm thử kỳ vọng | Trạng thái duyệt |
| --- | --- | --- | --- | --- | --- | --- | ---: | --- | --- | :---: |
| **E3-01** | `TS-S` | TypeScript | `src/common/utils/string-util/string-util.service.ts:10` | Thân phương thức lá trùng tên builtin Python (`hash`) trong dịch vụ DI | `StringUtilService`, `StringUtilService.hash` (2) | **11** (5 / 6): `AuthService.resetPassword`, 4 phương thức `UsersService`, `AuthService.signUp`, 5 phương thức controller | 13 | 2 tệp: `string-util.service.spec.ts`, `users.service.spec.ts` | Không (0) | `approved` |
| **E3-02** | `TS-S` | TypeScript | `src/apps/payments/utils/vnpay.util.ts:7` | Thân hàm lá mức tệp (`export function`), có caller nội tệp & liên tệp, **không có kiểm thử** | `sortObject` (1) | **6** (2 / 4): `createVNPaySignature`, `VNPayService.handleCallback`, `verifyVNPaySignature`, `VNPayService.createPaymentUrl`, `PaymentsController.vnpayReturn`, `vnpayIpn` | 1 | Không (0) | `sortObject` (1) | `approved` |
| **E3-03** | `TS-S` | TypeScript | `src/common/utils/data-format/data-fomat.util.ts:11` | Thân hàm tiện ích lá import chéo tệp theo `baseUrl` (`src/...`), kiểm thử gián tiếp ở caller 1-hop | `parseAttributes` (1) | **3** (1 / 2): `ProductVariantsService.importProductVariants`, 2 controller `importProductVariants` | 2 | 1 tệp: `product-variants.service.spec.ts` | Không (0) | `approved` |
| **E3-04** | `PY-S` | TypeScript | `web_dashboard/src/lib/reloadBots.ts:9` | Thân hàm `async` lá import chéo tệp qua path alias `@/lib/reloadBots`, **không có kiểm thử** | `reloadBots` (1) | **4** (4 / 0): `PATCH` tại 4 route API (`ai-config`, `config`, `corebank`, `modules`) | 4 | Không (0) | `reloadBots` (1) | `approved` |
| **E3-05** | `JS-S` | JavaScript | `utils/input-guard.js:19` | Thân hàm lá CommonJS nội bộ, caller 1-hop cùng tệp → 2-hop khác tệp qua `require()`, có kiểm thử | `countCharacters` (1) | **3** (1 / 2): `validateInput` (1-hop), `main.js::handleImportAuto`, `utils/preview-helper.js::preparePreview` (2-hop) | 2 | 5 tệp: `run_input_guard_test.js`, `run_import_guard_integration_test.js`, `run_import_warning_integration_test.js`, `run_preview_security_test.js`, `run_regression_tests.js` | Không (0) | `approved` |
| **E3-06** | `JS-S` | JavaScript | `utils/dialog-helper.js:9` | Thân hàm lá CommonJS nội bộ, chuỗi gọi 1-hop → 2-hop cùng tệp, **không có kiểm thử** (kiểm chứng độ chính xác `TESTED_BY`) | `encode6bit` (1) | **2** (1 / 1): `append3bytes` (1-hop), `encodePlantUML` (2-hop) | 1 | Không (0) *(các tệp test `require` tệp mẹ nhưng chỉ thử hàm khác)* | `encode6bit` (1) | `approved` |
| **E3-07** | `PY-S` | Python | `bot/core/permissions.py:4` | Thân hàm lá Python import chéo tệp qua thư mục nguồn con `bot/`, fan-in cao (8 cog) | `is_officer` (1) | **36** (27 / 9): 27 phương thức/hàm ở 8 cog; 2 handler phản ứng ở `CoreBankCog` + 7 callback ở `PartyView` | 8 | 3 tệp (8 hàm test): `test_config_concurrency.py`, `test_discord_workflows.py`, `test_financial_invariants.py` | Không (0)* | `approved` |
| **E3-08** | `PY-S` | Python | `bot/core/storage.py:37` | Thân hàm lõi Python (**không phải hàm lá**), gồm caller trực tiếp lẫn callback gián tiếp `asyncio.to_thread(save_json, ...)` | `save_json` (1) | **9** (3 / 6): `save_json_async` (callback), 2 script `_backup_chatbot`, 5 caller của `save_json_async` | 6 | 3 tệp (4 hàm test): `test_storage_consistency.py`, `test_discord_workflows.py`, `test_webhook_heartbeat.py` | Không (0) | `approved` |
| **E3-09** | `PY-S` | Python | `bot/cogs/corebank.py:24` | Thân hàm lá Python có 2 caller phương thức cùng tệp và 3 ca kiểm thử đơn vị trực tiếp | `parse_emoji_input` (1) | **2** (2 / 0): `CoreBankCog.coreadd_cmd`, `CoreBankCog.coreremove_cmd` | 0 | 1 tệp (3 hàm test trực tiếp): `test_corebank_logic.py` | Không (0) | `approved` |
| **E3-10** | `PY-S` | Python | `bot/core/system_logger.py:45` | Thân phương thức lớp (`@classmethod`) lá Python, 1 caller cùng tệp, **không có kiểm thử** | `SystemLogger`, `SystemLogger.add_log` (2) | **1** (1 / 0): `SupabaseLogInterceptor.write` | 1 | Không (0) | `SystemLogger.add_log` (1) | `approved` |

*\*Ghi chú ca E3-07:* Theo quy tắc đặc tả §5.6, cả 3 tệp kiểm thử đều gọi caller 1-hop/2-hop nên xếp vào `expected_test_files`; tuy nhiên cả 3 tệp đều monkeypatch `is_officer` thành `True` — điểm này được đánh dấu rõ ở Mục 6 để Tình cân nhắc khi duyệt.

---

## 4. Kết quả đo chính thức (sau khi Nguyễn Ngọc Tình duyệt 10/10 ca ngày 2026-12-08)

Dữ liệu thô chính thức: [ket-qua-chinh-thuc.json](./ket-qua-chinh-thuc.json) (đối chiếu lưu trữ bản đo sơ bộ trước duyệt: `ket-qua-so-bo.json` — kết quả TP/FP/FN và P/R/F1 khớp tuyệt đối 100%).

### 4.1. Tổng hợp toàn bộ 10 ca (4 TypeScript + 2 JavaScript + 4 Python)

| Thành phần đầu ra của `GET /changes` | TP | FP | FN | Precision (Micro) | Recall (Micro) | **F1 (Micro)** | **Macro-F1** *(ca có mẫu)* | Ca khớp tuyệt đối (0 FP, 0 FN) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **Nút thay đổi (`changed_nodes`)** | 12 | 0 | 0 | **1,0000** | **1,0000** | **1,0000** | **1,0000** | **10 / 10** |
| **Ký hiệu bị ảnh hưởng (`impacted_symbols`)** | 67 | 4 | 10 | **0,9437** | **0,8701** | **0,9054** | **0,8747** | **7 / 10** |
| — *Tách riêng độ phủ theo số bước: `1-hop`* | 44 | — | 3 | — | **0,9362** *(44/47)* | — | — | — |
| — *Tách riêng độ phủ theo số bước: `2-hop`* | 23 | — | 7 | — | **0,7667** *(23/30)* | — | — | — |
| **Tệp bị ảnh hưởng (`impacted_files`, 1-hop `IMPORTS`)** | 35 | 8 | 3 | 0,8140 | **0,9211** | **0,8642** | **0,9146** | **7 / 10** |
| **Toàn bộ Vùng ảnh hưởng (`impacted_all` = ký hiệu + tệp)** | 102 | 12 | 13 | **0,8947** | **0,8870** | **0,8908** | **0,8985** | **6 / 10** |
| **Kiểm thử liên quan — mức tệp (`test_files`)** | 7 | 4 | 8 | 0,6364 | 0,4667 | **0,5385** | 0,4482 | 4 / 10 |
| **Kiểm thử liên quan — mức hàm test (3 ca Python có nhãn)** | 3 | 0 | 12 | **1,0000** | 0,2000 | 0,3333 | 0,3333 | 1 / 3 |
| **Hàm chưa có kiểm thử (`test_gaps`)** | 3 | 4 | 1 | 0,4286 | **0,7500** | **0,5455** | 0,7500 | 5 / 10 |
| — *Phân loại nhị phân có/không `test_gap` (10 ca)* | TP=3, TN=2 | FP=4 | FN=1 | 0,4286 | 0,7500 | 0,5455 | *(Accuracy = 0,5000)* | 5 / 10 |

### 4.2. Tổng hợp theo ngôn ngữ

| Ngôn ngữ (số ca) | `changed_nodes` F1 | `impacted_symbols` P / R / **F1** | `1-hop` / `2-hop` Recall | `impacted_files` P / R / **F1** | `impacted_all` P / R / **F1** | `test_files` P / R / **F1** | `test_gaps` P / R / **F1** |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **TypeScript** (4 ca: E3-01..04) | **1,0000** *(5/0/0)* | 1,0000 / 1,0000 / **1,0000** *(24/0/0)* | **1,0000** *(12/12)* / **1,0000** *(12/12)* | 0,7143 / 1,0000 / **0,8333** *(20/8/0)* | 0,8462 / 1,0000 / **0,9167** *(44/8/0)* | 0,6667 / 0,6667 / **0,6667** *(2/1/1)* | 0,5000 / 1,0000 / **0,6667** *(2/2/0)* |
| **JavaScript** (2 ca: E3-05..06) | **1,0000** *(2/0/0)* | 1,0000 / 0,8000 / **0,8889** *(4/0/1)* | **1,0000** *(2/2)* / 0,6667 *(2/3)* | 1,0000 / 0,6667 / **0,8000** *(2/0/1)* | 1,0000 / 0,7500 / **0,8571** *(6/0/2)* | 0,5714 / 0,8000 / **0,6667** *(4/3/1)* | n/a / 0,0000 / **0,0000** *(0/0/1)* |
| **Python** (4 ca: E3-07..10) | **1,0000** *(5/0/0)* | 0,9070 / 0,8125 / **0,8571** *(39/4/9)* | 0,9091 *(30/33)* / 0,6000 *(9/15)* | 1,0000 / 0,8667 / **0,9286** *(13/0/2)* | 0,9286 / 0,8254 / **0,8739** *(52/4/11)* | 1,0000 / 0,1429 / **0,2500** *(1/0/6)* | 0,3333 / 1,0000 / **0,5000** *(1/2/0)* |

### 4.3. Chi tiết từng ca (kèm thời gian `GET /changes?refresh=true`)

| Mã ca | Ngôn ngữ | Thời gian (ms) | `changed_nodes` (TP/FP/FN · F1) | `impacted_symbols` (TP/FP/FN · F1) | `impacted_files` (TP/FP/FN · F1) | `impacted_all` (TP/FP/FN · F1) | `test_files` (TP/FP/FN · F1) | `test_gaps` (TP/FP/FN) |
| --- | --- | ---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **E3-01** | TypeScript | 153,25 | `2/0/0` (**1,0000**) | `11/0/0` (**1,0000**) | `13/8/0` (0,7647) | `24/8/0` (0,8571) | `2/1/0` (0,8000) | `0/1/0` *(FP)* |
| **E3-02** | TypeScript | 88,12 | `1/0/0` (**1,0000**) | `6/0/0` (**1,0000**) | `1/0/0` (**1,0000**) | `7/0/0` (**1,0000**) | `0/0/0` *(đúng rỗng)* | `1/0/0` (**khớp**) |
| **E3-03** | TypeScript | 92,78 | `1/0/0` (**1,0000**) | `3/0/0` (**1,0000**) | `2/0/0` (**1,0000**) | `5/0/0` (**1,0000**) | `0/0/1` (0,0000) | `0/1/0` *(FP)* |
| **E3-04** | TypeScript | 85,75 | `1/0/0` (**1,0000**) | `4/0/0` (**1,0000**) | `4/0/0` (**1,0000**) | `8/0/0` (**1,0000**) | `0/0/0` *(đúng rỗng)* | `1/0/0` (**khớp**) |
| **E3-05** | JavaScript | 91,18 | `1/0/0` (**1,0000**) | `2/0/1` (0,8000) | `1/0/1` (0,6667) | `3/0/2` (0,7500) | `4/0/1` (0,8889) | `0/0/0` (**khớp**) |
| **E3-06** | JavaScript | 197,44 | `1/0/0` (**1,0000**) | `2/0/0` (**1,0000**) | `1/0/0` (**1,0000**) | `3/0/0` (**1,0000**) | `0/3/0` (0,0000) | `0/0/1` *(FN)* |
| **E3-07** | Python | 79,58 | `1/0/0` (**1,0000**) | `36/4/0` (0,9474) | `8/0/0` (**1,0000**) | `44/4/0` (0,9565) | `0/0/3` (0,0000) | `0/1/0` *(FP)* |
| **E3-08** | Python | 88,33 | `1/0/0` (**1,0000**) | `0/0/9` (0,0000) | `4/0/2` (0,8000) | `4/0/11` (0,4211) | `0/0/3` (0,0000) | `0/1/0` *(FP)* |
| **E3-09** | Python | 200,06 | `1/0/0` (**1,0000**) | `2/0/0` (**1,0000**) | `0/0/0` *(đúng rỗng)* | `2/0/0` (**1,0000**) | `1/0/0` (**1,0000**; 3/3 hàm) | `0/0/0` (**khớp**) |
| **E3-10** | Python | 90,05 | `2/0/0` (**1,0000**) | `1/0/0` (**1,0000**) | `1/0/0` (**1,0000**) | `2/0/0` (**1,0000**) | `0/0/0` *(đúng rỗng)* | `1/0/0` (**khớp**) |

Thời gian phản hồi trọn gói `GET /changes?refresh=true` trên phiên chạy chính thức (`ket-qua-chinh-thuc.json`, gồm làm mới đồ thị tăng dần + phân tích vùng ảnh hưởng) nằm trong khoảng **79,6 – 200,1 ms** (trung vị **90,6 ms**) trên cả 3 dự án.

---

## 5. Phân tích nguyên nhân gốc của từng nhóm điểm mạnh và sai khác (FP / FN)

Mọi nhận định dưới đây đều đã được đối chiếu trực tiếp trên bảng `canh` của CSDL SQLite `.nexgraph/graph.db` sinh ra trong phiên đo.

### 5.1. Hai kết quả kiểm chứng quan trọng đạt tuyệt đối
1. **Xác định nút thay đổi đạt 10/10 (`F1 = 1,0000`, `12/0/0`):** Trong 10 ca có tới **9 ca sửa một dòng nằm bên trong thân hàm lá** (không gọi hàm nội bộ nào). Trước Luồng P, đường nhóm gán `line_end = line_start` nên mọi ca sửa thân hàm lá đều trả rỗng; kết quả `12/0/0` khẳng định bản vá điền khoảng dòng thật đã khắc phục triệt để lỗi này trên cả TypeScript, JavaScript và Python.
2. **Lan truyền ký hiệu trên TypeScript đạt 4/4 tuyệt đối (`F1 = 1,0000`, `24/0/0`):** Bao gồm ca **E3-01 (`StringUtilService.hash`)** trùng tên hàm dựng sẵn Python (`hash`) — khẳng định bản vá lọc builtin ở Luồng P hoạt động đúng trên mã thật (nối đủ cả 5 caller 1-hop qua thuộc tính tiêm phụ thuộc, kể cả thuộc tính gõ nhầm tên `this.stringUtilServive`, và cả 6 caller 2-hop ở controller/service) — cùng ca **E3-04 (`reloadBots`)** giải đúng đường dẫn bí danh `@/lib/reloadBots` trong `web_dashboard/tsconfig.json`.

### 5.2. Phân tích 6 nguyên nhân FP / FN cụ thể

1. **Nguyên nhân A — Lan truyền 2-hop sang tệp mô-đun DI qua cạnh `CALLS (construct)` (E3-01: 8 FP ở `impacted_files`):**
   - Trong `TS-S`, các tệp mô-đun khai báo `providers: [StringUtilService]` được bộ trích xuất biểu diễn bằng cạnh `CALLS (loai_con = 'construct')` từ nút tệp mô-đun tới lớp `StringUtilService` (trọng số `1,0`). Khi lớp `StringUtilService` nằm trong `changed_nodes`, lan truyền đi ngược `StringUtilService#class ←(CALLS 1,0) orders.module.ts#file ←(IMPORTS 0,5) order-promotions.module.ts#file`, cho điểm `1,0 × 0,5 × 0,6 = 0,30 ≥ 0,20`. Kết quả là 8 tệp `*.module.ts` ở tầng 2 không trực tiếp import `string-util.service.ts` xuất hiện trong `impacted_files` (`score = 0,30`, `hops = 2`).
   - *Bản chất:* Hệ quả thiết kế khi gán trọng số `1,0` (`CALLS`) thay vì `REFERENCES` (`0,6`) cho tham chiếu đăng ký lớp trong mảng `providers`.

2. **Nguyên nhân B — Lỗi thật trong `analysis/impact/analyze.py:161` làm đứt liên kết `TESTED_BY (direct)` ở lớp bao ngoài (E3-01: 1 FP ở `test_gaps`; E3-03: 1 FN ở `test_files` + 1 FP ở `test_gaps`):**
   - Kiểm tra trực tiếp SQLite cho thấy `StringUtilService#class` và `ProductVariantsService#class` **đều có** cạnh `DEFINES` tới phương thức con (`hash`, `importProductVariants`) **và đều có** cạnh `TESTED_BY` tới tệp `*.spec.ts` tương ứng — nhưng mang `loai_con = 'direct'` (vì được suy từ cạnh `CALLS (construct)` trong `Test.createTestingModule({ providers: [...] })` của tệp `*.spec.ts`, không phải từ fallback `IMPORTS`).
   - Tuy nhiên, hàm `tests_for()` tại `nexgraph/engine/src/nexgraph_engine/analysis/impact/analyze.py:160-163` khi truy ngược lên chủ sở hữu (`owners`: lớp/tệp chứa nút) lại lọc cứng điều kiện **`AND loai_con = 'import'`**. Do đó, `tests_for(StringUtilService.hash)` và `tests_for(parseAttributes)` bỏ qua hoàn toàn cạnh `TESTED_BY (loai_con = 'direct')` nằm trên lớp bao ngoài:
     - Trên **E3-01**, `report.tests` vẫn liệt kê đủ 2 tệp spec (nhờ nút lớp `StringUtilService#class` cũng nằm trong `changed_nodes`), nhưng `report.test_gaps` lại mâu thuẫn khi báo `StringUtilService.hash` chưa có kiểm thử!
     - Trên **E3-03**, caller 1-hop là phương thức `ProductVariantsService.importProductVariants`, còn nút đổi `parseAttributes` không nằm trong lớp đó, nên `product-variants.service.spec.ts` bị bỏ sót hoàn toàn (`FN = 1`) và `parseAttributes` bị đánh dấu nhầm là `test_gap` (`FP = 1`).
   - *Giá trị kỹ thuật:* Đây là phát hiện lỗi thật rất giá trị từ E3 (chưa sửa trong đợt đóng mã `v0.2.0-alpha.7`; ghi nhận làm hướng khắc phục ngắn hạn sau bảo vệ: mở rộng điều kiện ở `analyze.py:161` để nhận cả `TESTED_BY` ở mức lớp bao ngoài khi đích là nút tệp kiểm thử).

3. **Nguyên nhân C — Lời gọi qua callback Promise và `require()` cục bộ trong thân hàm JavaScript CommonJS (E3-05: 1 FN ở `impacted_symbols`, 1 FN ở `impacted_files`, 1 FN ở `test_files`):**
   - Tại `main.js:192`, `inputGuard.validateInput(code)` nằm bên trong callback ẩn danh `.then(function (code) { ... })` của `handleImportAuto`; bộ trích xuất JS chưa nối cạnh `CALLS` từ `handleImportAuto` tới `validateInput`, kéo theo bỏ sót tệp kiểm thử tích hợp `test/run_regression_tests.js`.
   - Tại `utils/preview-helper.js:78`, lệnh `require("./input-guard").validateInput` nằm bên trong thân hàm `preparePreview` thay vì đầu tệp nên không tạo cạnh `IMPORTS` mức tệp (`FN = 1` ở `impacted_files`), mặc dù cạnh `CALLS` từ `preparePreview → validateInput` vẫn giải được chính xác.

4. **Nguyên nhân D — Fallback `TESTED_BY (import)` ở mức tệp gây dương tính giả và che lấp `test_gap` (E3-06: 3 FP ở `test_files`, 1 FN ở `test_gaps`; E3-01: 1 FP ở `test_files`):**
   - Trên **E3-06**, 3 tệp kiểm thử JS (`run_import_guard_integration_test.js`, `run_import_warning_integration_test.js`, `run_preview_security_test.js`) đều `require("../utils/dialog-helper")` nhưng chỉ kiểm thử `showImportDialog`/`closeImportDialog`/`openExternalSafely`, tuyệt đối không gọi `encode6bit`, `append3bytes` hay `encodePlantUML`. Vì `tested_by.py` gắn `TESTED_BY (import)` vào nút tệp `utils/dialog-helper.js#file`, `tests_for(encode6bit)` kế thừa cả 3 tệp kiểm thử đó (`3 FP`) và che mất `test_gap` thật (`1 FN`).
   - Tương tự trên **E3-01**, `order.service.spec.ts` import `StringUtilService` chỉ để mock `.random()`, nhưng vẫn bị kéo vào `tests` (`1 FP`).
   - *Bản chất:* Đánh đổi cố hữu giữa Recall và Precision khi suy liên kết kiểm thử từ quan hệ nhập mức tệp/lớp đối với các framework JS/TS không có hàm kiểm thử đặt tên tường minh.

5. **Nguyên nhân E — Sai khác định nghĩa đáp án nháp và cách gọi `.callback(...)` trong kiểm thử Python (E3-07: 4 FP ở `impacted_symbols`, 3 FN ở `test_files`, 1 FP ở `test_gaps`):**
   - Về **`impacted_symbols` (`36/4/0`, Recall `1,0000`)**: Cả 4 nút bị chấm là FP thực chất đều là **phát hiện có thật trong mã nguồn** mà bộ phân tích tìm được:
     1. Ba phương thức `OfficerApprovalView.approve`, `OfficerApprovalView.rename_member`, `OfficerApprovalView.reject` trong `scripts/persistent_views.py` thật sự chứa lệnh `from core.permissions import is_officer` và gọi `is_officer(interaction.user)` tại dòng 93, 144, 180 (bị bỏ sót trong lúc lập đáp án nháp; giữ nguyên đáp án nháp không sửa ngược để bảo toàn quy trình độc lập, xem Mục 6).
     2. Hàm đóng lồng `bot/cogs/massing.py::mutate@582` bên trong `PartyView.delete_callback` thật sự gọi `can_manage` tại dòng 583; NexGraph tách thành nút riêng trong khi đáp án nháp gộp vào phương thức bao ngoài `PartyView.delete_callback`.
   - Về **`test_files` (`0/0/3`)**: Cả 3 tệp kiểm thử Python gọi lệnh slash của Discord qua thuộc tính khung kiểm thử `.callback(...)` (`cog.aloconfig_cmd.callback(...)`, `GuildCheckCog.guildconfig_cmd.callback(...)`, `cog.coresetup_cmd.callback(...)`) hoặc gọi `cog.on_raw_reaction_add(...)` trên biến cục bộ không chú thích kiểu bên trong hàm lồng `async def run()`, nên phân tích tĩnh không nối được cạnh `CALLS` tới phương thức đích.

6. **Nguyên nhân F — Truyền hàm bậc cao (`asyncio.to_thread`) và nhập mô-đun ngoài thư mục gốc theo `sys.path` động (E3-08: 9 FN ở `impacted_symbols`, 2 FN ở `impacted_files`, 3 FN ở `test_files`, 1 FP ở `test_gaps`):**
   - Trong `bot/core/storage.py:52`, `save_json_async` gọi `await asyncio.to_thread(save_json, snapshot, path)` — truyền đối tượng hàm `save_json` như tham số thay vì cú pháp gọi trực tiếp `save_json(...)`. Bộ phân tích tĩnh chỉ nối cạnh gọi tường minh (để tránh dương tính giả callback như đã ghi nhận trong P0), nên đứt mắt xích 1-hop `save_json_async → save_json`, kéo theo mất 5 caller 2-hop và 3 tệp kiểm thử liên quan.
   - Hai kịch bản phụ trong `_backup_chatbot/` thêm `bot/` vào `sys.path` lúc chạy rồi viết `from core.storage import load_json, save_json`; bộ phân giải import tĩnh không đoán `sys.path` động ngoài cây gói, đồng thời tên `save_json` bị trùng với hàm giả lập cục bộ trong `bot/tests/test_discord_workflows.py:139` nên không thể nối theo tên duy nhất toàn dự án.

---

## 6. Các điểm biên đáp án đã được Nguyễn Ngọc Tình duyệt & hướng dẫn tái lập

Ngày 2026-12-08, Nguyễn Ngọc Tình đã rà soát [bo-de-va-dap-an-nhap.json](./bo-de-va-dap-an-nhap.json) và quyết định giữ nguyên toàn bộ 10/10 ca đáp án nháp lập độc lập (không sửa ngược theo đầu ra bộ phân tích), bao gồm **3 điểm biên đáp án** đã ghi nhận minh bạch:
1. **Ca E3-07 (`scripts/persistent_views.py:92-180` và `bot/cogs/massing.py:582`):** Giữ nguyên đáp án ban đầu (loại trừ thư mục `scripts/` và gộp hàm lồng vào `delete_callback`), ghi nhận 4 nút phát hiện thêm ở Mục 5.2 làm bằng chứng đối chiếu.
2. **Ca E3-07 (`expected_test_files`):** Giữ 3 tệp kiểm thử (vì gọi caller 1-hop/2-hop theo đặc tả §5.6), đồng thời ghi chú rõ việc cả 3 tệp monkeypatch `is_officer` thành `True`.
3. **Ca E3-08 (`save_json_async` gọi qua `asyncio.to_thread`):** Giữ `save_json_async` và 5 caller 2-hop trong đáp án để phản ánh trung thực giới hạn phân tích tĩnh không lần theo callback bậc cao.

### Lệnh tái lập số liệu chính thức

Từ thư mục gốc repo `nexgraph/`, đặt thư mục chứa 3 kho mã nguồn tương ứng (qua `--repos-dir <thư-mục>` hoặc `--repo-map <tên>=<đường-dẫn>`) rồi chạy:

```bash
env -u PYTHONPATH -u NEXGRAPH_PIPELINE \
  uv run --project engine --locked \
  python docs/benchmarks/data/e3-vung-anh-huong/eval_e3_impact.py \
  --repos-dir /path/to/eval-repos \
  --out docs/benchmarks/data/e3-vung-anh-huong/ket-qua-chinh-thuc.json
```

---

## 7. Khung tóm tắt dùng cho Chương 3 báo cáo cuối kỳ *(sạch tên công cụ tham chiếu & tên dự án nội bộ — đã duyệt chính thức)*

> *Lưu ý biên tập:* Đoạn dưới đây sử dụng nhãn dự án ẩn danh `TS-S`, `JS-S`, `PY-S` theo quy ước báo cáo cuối kỳ và khớp số liệu chính thức trong `ket-qua-chinh-thuc.json`.

Để đánh giá độ đúng của chức năng **Vùng ảnh hưởng** (impact analysis) trên đường lập chỉ mục mặc định, nhóm thiết kế bộ 10 thay đổi cài sẵn đơn dòng phủ ba ngôn ngữ gồm TypeScript (4 ca trên `TS-S` và phân hệ web của `PY-S`), JavaScript CommonJS (2 ca trên `JS-S`) và Python (4 ca trên `PY-S`), trong đó 9/10 ca sửa trực tiếp bên trong thân hàm lá và 1 ca sửa phương thức trùng tên hàm dựng sẵn (`hash`). Đáp án nháp được lập độc lập từ đọc mã nguồn tĩnh trước khi chạy bộ phân tích, được sinh viên duyệt nguyên bản trước khi chấm điểm chính thức.

Trên bộ đo chính thức đã duyệt (`ket-qua-chinh-thuc.json`), bộ phân tích xác định chính xác tuyệt đối tập **nút thay đổi** (`Precision = 1,0000`, `Recall = 1,0000`, `F1 = 1,0000` trên 10/10 ca, thời gian phản hồi trung vị ~`91 ms` mỗi lần cập nhật tăng dần và truy vấn). Đối với tập **ký hiệu bị ảnh hưởng** ở độ sâu tối đa 2 bước, hệ thống đạt `Precision = 0,9437`, `Recall = 0,8701`, `F1 = 0,9054` (đạt `F1 = 1,0000` trên cả 4 ca TypeScript; độ phủ 1 bước đạt `93,62%` và 2 bước đạt `76,67%`); khi gộp cả tệp nhập trực tiếp (`IMPORTS`), toàn bộ vùng ảnh hưởng đạt `Precision = 0,8947`, `Recall = 0,8870`, `F1 = 0,8908`. Ở chiều ngược lại, chất lượng suy diễn **Kiểm thử liên quan** (`F1 = 0,5385` ở mức tệp) và **Hàm chưa có kiểm thử** (`F1 = 0,5455`, `Recall = 0,7500`) thấp hơn rõ rệt do ba nguyên nhân cụ thể: (1) truy vấn kiểm thử theo chủ sở hữu lớp chưa tính cạnh `TESTED_BY` loại trực tiếp ở lớp dịch vụ TypeScript; (2) đánh đổi độ chính xác khi suy kiểm thử theo quan hệ nhập mức tệp ở JavaScript; và (3) giới hạn cố hữu của phân tích tĩnh với lời gọi bậc cao (`asyncio.to_thread`), gọi lệnh qua thuộc tính `.callback(...)` của khung kiểm thử và cấu hình `sys.path` động trong Python.

---

## 8. Danh mục tệp trong thư mục bằng chứng này

- [README.md](./README.md) — Tài liệu mô tả phương pháp, bảng 10 ca, kết quả chính thức, phân tích FP/FN và khung tóm tắt Chương 3.
- [bo-de-va-dap-an-nhap.json](./bo-de-va-dap-an-nhap.json) — Bộ đề và đáp án đã duyệt (`reviewer_status: "approved"`, SHA-256 `96fe843f1eaae8f3436335650031bdf7ebd108b2502976da61f993340feb32cc`).
- [ket-qua-chinh-thuc.json](./ket-qua-chinh-thuc.json) — Dữ liệu thô kết quả đo chính thức sau khi Nguyễn Ngọc Tình duyệt 10/10 ca.
- `ket-qua-so-bo.json` — Dữ liệu thô lưu trữ bản đo sơ bộ trước duyệt (SHA-256 bản nháp `93d11fe3…`).
- [eval_e3_impact.py](./eval_e3_impact.py) — Script tái lập đầy đủ (tự động xuất `git archive`, lập chỉ mục, áp thay đổi, tính P/R/F1 và dọn sạch thư mục tạm).
