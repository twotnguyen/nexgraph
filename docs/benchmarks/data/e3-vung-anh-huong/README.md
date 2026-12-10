# Thực nghiệm E3 — Đo độ đúng Vùng ảnh hưởng (bộ 14 ca, 5 ngôn ngữ)

> [!NOTE]
> **TRẠNG THÁI DUYỆT (`partial_approved_10_of_14`):**
> - **10 ca gốc (`E3-01`..`E3-10`, TS / JS / Python):** đã được Nguyễn Ngọc Tình duyệt giữ nguyên nguyên bản ngày **2026-12-08** (không sửa ngược theo kết quả đo; lưu trữ bộ đề 10 ca tại [bo-de-va-dap-an-nhap.json](./bo-de-va-dap-an-nhap.json) và kết quả trước vá tại [ket-qua-truoc-va.json](./ket-qua-truoc-va.json)).
> - **4 ca mở rộng (`E3-11`..`E3-14`, Dart & C#):** lập độc lập bằng phân tích mã nguồn tĩnh ngày **2026-12-10** nhằm phủ đủ **5/5 ngôn ngữ `FULL_SUPPORT`** (TypeScript, JavaScript, Python, Dart, C#), hợp nhất trong [bo-de-14-ca.json](./bo-de-14-ca.json) (SHA-256 `8e0a5e48139edbb3d30063faf316e8d4327e2232dbc4a4b55b7441accd99c7c4`, trạng thái `pending_user_review` cho 4 ca mới chờ duyệt chốt cuối).
> - **Kết quả đo hiện hành (`v0.2.0-alpha.8`, sau PR #186):** [ket-qua-chinh-thuc.json](./ket-qua-chinh-thuc.json).

---

## 1. Thông tin phiên đo và cam kết trung thực học thuật

- **Ngày thực hiện đợt mở rộng & đo sau vá:** 2026-12-10
- **Mốc mã nguồn bộ phân tích NexGraph:** `v0.2.0-alpha.8` (commit `4f7a240` trên `main`, sau bản vá kép `tested_by.py` / `analyze.py` và nâng cấp bộ trích xuất Dart 3 tại PR #186)
- **Đường lập chỉ mục:** đường mặc định kết hợp (`NEXGRAPH_PIPELINE` để trống → cả 5 dự án đều chạy đường nhóm `legacy`, xác minh bằng `built_pipeline()`)
- **Môi trường đo:** Apple Silicon (`arm64`), macOS 15.7.3, Python 3.12.16 (`uv run --locked`)
- **Cô lập dữ liệu đo:** Mỗi dự án được xuất bản sao sạch bằng `git archive <commit>` (với kho Git) hoặc sao chép bản chụp sạch `snapshot_copy` kèm `git init` tạm (với kho không `.git`) vào thư mục tạm cô lập kèm `--data-dir` riêng, lập chỉ mục sạch qua HTTP API nội tiến trình (`TestClient(create_app(...))`), áp từng thay đổi 1 dòng, gọi `GET /v1/projects/{id}/changes?refresh=true`, hoàn tác (`git checkout -- <tệp>`) và làm mới lại trước ca kế tiếp. Không ghi `.nexgraph/` hay sửa mã trong kho gốc.

### Dự án đo (5 dự án thật ẩn danh, phủ đủ 5 ngôn ngữ `FULL_SUPPORT`)

| Nhãn báo cáo | Ngôn ngữ đo | Đường dựng | Tệp | Nút | Cạnh | Thời gian lập chỉ mục | `stale` sau lập chỉ mục |
| --- | --- | --- | ---: | ---: | ---: | ---: | :---: |
| **TS-S** | TypeScript (3 ca: `E3-01..03`) | `legacy` | 280 | 1.253 | 2.997 | 2,198 s | `false` |
| **PY-S** | Python (4 ca: `E3-07..10`) + TypeScript (1 ca: `E3-04`) | `legacy` | 125 | 925 | 1.743 | 3,592 s | `false` |
| **JS-S** | JavaScript CommonJS (2 ca: `E3-05..06`) | `legacy` | 45 | 244 | 558 | 2,878 s | `false` |
| **DART-S** | Dart / Flutter (2 ca: `E3-11..12`) | `legacy` | 110 | 1.583 | 4.007 | 1,577 s | `false` |
| **CS-S** | C# (2 ca: `E3-13..14`) | `legacy` | 598 | 6.787 | 15.472 | 9,511 s | `false` |

---

## 2. Phương pháp và tiêu chí chấm (theo đặc tả sản phẩm §5.6)

- **Nút thay đổi (`changed_nodes`):** Mọi nút ký hiệu (`class`, `function`, `method`) trong tệp sửa có khoảng dòng `[line_start, line_end]` chứa dòng sửa đổi.
- **Ký hiệu bị ảnh hưởng (`impacted_symbols`):** Mọi nút ký hiệu phi kiểm thử (`is_test = false`, trừ `changed_nodes`) bị ảnh hưởng ở độ sâu ≤ 2 theo `CALLS` (gồm cả callback bọc luồng như `asyncio.to_thread`), `INHERITS` hoặc `IMPLEMENTS`.
- **Tệp bị ảnh hưởng (`impacted_files`):** Mọi tệp mã nguồn phi kiểm thử nhập trực tiếp tệp bị sửa (`IMPORTS` 1 bước, trọng số `0,5 ≥ MIN_SCORE 0,2`).
- **Toàn bộ Vùng ảnh hưởng (`impacted_all`):** Hợp của `impacted_symbols` và `impacted_files`.
- **Kiểm thử liên quan (`test_files`):** Tệp kiểm thử kiểm tra trực tiếp nút đổi/lớp chứa nút đổi hoặc gọi caller ở độ sâu ≤ 2. Tệp chỉ `import`/`require` tệp nguồn để thử hàm khác không tính vào đáp án.
- **Hàm chưa có kiểm thử (`test_gaps`):** Nút `function`/`method` bị sửa có tập `test_files` rỗng.

---

## 3. So sánh định lượng Trước vs Sau bản vá PR #186 và mở rộng 14 ca

Dữ liệu thô: [ket-qua-truoc-va.json](./ket-qua-truoc-va.json) (10 ca trước vá, `v0.2.0-alpha.7`) và [ket-qua-chinh-thuc.json](./ket-qua-chinh-thuc.json) (14 ca sau vá, `v0.2.0-alpha.8`).

### 3.1. Tổng hợp đối chiếu 10 ca gốc, 4 ca mở rộng và toàn bộ 14 ca

| Thành phần đầu ra (`GET /changes`) | 10 ca trước vá (`alpha.7`) | 10 ca sau vá (`alpha.8`) | 4 ca mới Dart + C# (`E3-11..14`) | **Tổng 14 ca (`E3-01..14`)** |
| --- | :---: | :---: | :---: | :---: |
| **Nút thay đổi (`changed_nodes`)** | `1,0000` *(12/0/0)* | `1,0000` *(12/0/0)* | **`1,0000`** *(7/0/0)* | **`1,0000`** *(19/0/0 · **14/14**)* |
| **Ký hiệu ảnh hưởng (`impacted_symbols`)** | `0,9054` *(67/4/10)* | `0,9054` *(67/4/10)* | `0,7222` *(13/0/10, P=1,0)* | **`0,8696`** *(80/4/20 · P=0,9524, R=0,8000)* |
| — *Độ phủ `1-hop` / `2-hop`* | `93,62%` / `76,67%` | `93,62%` / `76,67%` | `70,00%` / `46,15%` | **`89,47%`** *(51/57)* / **`67,44%`** *(29/43)* |
| **Tệp nhập trực tiếp (`impacted_files`)** | `0,8642` *(35/8/3)* | `0,8642` *(35/8/3)* | **`1,0000`** *(15/0/0)* | **`0,9009`** *(50/8/3 · P=0,8621, R=0,9434)* |
| **Toàn bộ Vùng ảnh hưởng (`impacted_all`)** | `0,8908` *(102/12/13)* | `0,8908` *(102/12/13)* | `0,8485` *(28/0/10)* | **`0,8814`** *(130/12/23 · P=0,9155, R=0,8497)* |
| **Kiểm thử liên quan (`test_files` Micro-F1)** | `0,5385` *(7/4/8 · R=46,67%)* | **`0,6857`** *(12/8/3 · **R=80,00%**)* | **`0,8889`** *(4/1/0 · R=100%)* | **`0,7273`** *(16/9/3 · P=0,6400, **R=84,21%**)* |
| — *Kiểm thử liên quan Macro-F1* | `0,4482` | **`0,7028`** *(+25,46 đpt)* | `0,8889` | **`0,7294`** |
| **Hàm chưa có kiểm thử (`test_gaps` F1)** | `0,5455` *(3/4/1)* | **`0,7500`** *(3/1/1)* | **`1,0000`** *(3/0/0)* | **`0,8571`** *(6/1/1 · P=0,8571, R=0,8571)* |
| — *Độ đúng nhị phân `test_gap_binary`* | `50,00%` *(5/10)* | **`80,00%`** *(8/10, +30 đpt)* | **`100,00%`** *(4/4)* | **`85,71%`** *(**12/14**: TP=6, TN=6, FP=1, FN=1)* |

### 3.2. Phân tách theo 5 ngôn ngữ lập trình (`overall_14`)

| Ngôn ngữ (số ca) | `changed_nodes` F1 | `impacted_symbols` P / R / **F1** | `impacted_files` F1 | `impacted_all` F1 | `test_files` P / R / **F1** | `test_gap_binary` Acc |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **TypeScript** (4 ca: `E3-01..04`) | **`1,0000`** *(5/0/0)* | 1,0000 / 1,0000 / **`1,0000`** *(24/0/0)* | `0,8333` *(20/8/0)* | **`0,9167`** | 0,6000 / **1,0000** / **`0,7500`** *(3/2/0)* | **`100,0%`** *(4/4)* |
| **JavaScript** (2 ca: `E3-05..06`) | **`1,0000`** *(2/0/0)* | 1,0000 / 0,8000 / **`0,8889`** *(4/0/1)* | `0,8000` *(2/0/1)* | **`0,8571`** | 0,5556 / **1,0000** / **`0,7143`** *(5/4/0)* | `50,0%` *(1/2)* |
| **Python** (4 ca: `E3-07..10`) | **`1,0000`** *(5/0/0)* | 0,9070 / 0,8125 / **`0,8571`** *(39/4/9)* | **`0,9286`** *(13/0/2)* | **`0,8739`** | 0,6667 / **`0,5714`** / **`0,6154`** *(4/2/3)* | **`75,0%`** *(3/4)* |
| **Dart** (2 ca: `E3-11..12`) | **`1,0000`** *(3/0/0)* | 1,0000 / 1,0000 / **`1,0000`** *(7/0/0)* | **`1,0000`** *(15/0/0)* | **`1,0000`** | 0,8000 / **1,0000** / **`0,8889`** *(4/1/0)* | **`100,0%`** *(2/2)* |
| **C#** (2 ca: `E3-13..14`) | **`1,0000`** *(4/0/0)* | 1,0000 / 0,3750 / **`0,5455`** *(6/0/10)* | n/a *(0/0/0)* | `0,5455` | n/a *(0/0/0)* | **`100,0%`** *(2/2)* |

### 3.3. Chi tiết 14 ca (`GET /changes?refresh=true`)

| Mã ca | Nhãn / Ngôn ngữ | Thời gian (ms) | `changed_nodes` | `impacted_symbols` | `impacted_files` | `test_files` | `test_gaps` |
| --- | --- | ---: | :---: | :---: | :---: | :---: | :---: |
| **E3-01** | `TS-S` (TS) | 118,45 | `2/0/0` (**1,0000**) | `11/0/0` (**1,0000**) | `13/8/0` (0,7647) | `2/1/0` (0,8000) | `0/0/0` (**khớp**) |
| **E3-02** | `TS-S` (TS) | 108,27 | `1/0/0` (**1,0000**) | `6/0/0` (**1,0000**) | `1/0/0` (**1,0000**) | `0/0/0` *(rỗng)* | `1/0/0` (**khớp**) |
| **E3-03** | `TS-S` (TS) | 92,85 | `1/0/0` (**1,0000**) | `3/0/0` (**1,0000**) | `2/0/0` (**1,0000**) | `1/1/0` (0,6667) | `0/0/0` (**khớp**) |
| **E3-04** | `PY-S` (TS) | 91,33 | `1/0/0` (**1,0000**) | `4/0/0` (**1,0000**) | `4/0/0` (**1,0000**) | `0/0/0` *(rỗng)* | `1/0/0` (**khớp**) |
| **E3-05** | `JS-S` (JS) | 91,87 | `1/0/0` (**1,0000**) | `2/0/1` (0,8000) | `1/0/1` (0,6667) | `5/0/0` (**1,0000**) | `0/0/0` (**khớp**) |
| **E3-06** | `JS-S` (JS) | 200,39 | `1/0/0` (**1,0000**) | `2/0/0` (**1,0000**) | `1/0/0` (**1,0000**) | `0/4/0` (0,0000) | `0/0/1` *(FN)* |
| **E3-07** | `PY-S` (Py) | 100,36 | `1/0/0` (**1,0000**) | `36/4/0` (0,9474) | `8/0/0` (**1,0000**) | `3/2/0` (0,7500) | `0/0/0` (**khớp**) |
| **E3-08** | `PY-S` (Py) | 97,06 | `1/0/0` (**1,0000**) | `0/0/9` (0,0000) | `4/0/2` (0,8000) | `0/0/3` (0,0000) | `0/1/0` *(FP)* |
| **E3-09** | `PY-S` (Py) | 207,06 | `1/0/0` (**1,0000**) | `2/0/0` (**1,0000**) | `0/0/0` *(rỗng)* | `1/0/0` (**1,0000**) | `0/0/0` (**khớp**) |
| **E3-10** | `PY-S` (Py) | 100,49 | `2/0/0` (**1,0000**) | `1/0/0` (**1,0000**) | `1/0/0` (**1,0000**) | `0/0/0` *(rỗng)* | `1/0/0` (**khớp**) |
| **E3-11** | `DART-S` (Dart) | 145,00 | `2/0/0` (**1,0000**) | `4/0/0` (**1,0000**) | `4/0/0` (**1,0000**) | `4/1/0` (0,8889) | `0/0/0` (**khớp**) |
| **E3-12** | `DART-S` (Dart) | 87,22 | `1/0/0` (**1,0000**) | `3/0/0` (**1,0000**) | `11/0/0` (**1,0000**) | `0/0/0` *(rỗng)* | `1/0/0` (**khớp**) |
| **E3-13** | `CS-S` (C#) | 166,92 | `2/0/0` (**1,0000**) | `4/0/0` (**1,0000**) | `0/0/0` *(rỗng)* | `0/0/0` *(rỗng)* | `1/0/0` (**khớp**) |
| **E3-14** | `CS-S` (C#) | 134,79 | `2/0/0` (**1,0000**) | `2/0/10` (0,2857) | `0/0/0` *(rỗng)* | `0/0/0` *(rỗng)* | `1/0/0` (**khớp**) |

Thời gian phản hồi trọn gói `GET /changes?refresh=true` trên 14 ca nằm trong khoảng **87,2 – 207,1 ms** (trung vị **104,4 ms**), kể cả dự án C# cỡ 598 tệp / 6.787 nút (`134,8 – 166,9 ms`).

---

## 4. Phân tích cải thiện sau PR #186 và giới hạn phân tích tĩnh còn lại

1. **Khắc phục triệt để lỗi kép `TESTED_BY` / `analyze.py` (PR #186):**
   - Trên 10 ca gốc, độ phủ `test_files` Python tăng **4 lần** (`14,29% → 57,14%`, F1 `0,2500 → 0,6154`), tổng `test_files` micro-F1 tăng từ `0,5385` lên `0,6857` (macro-F1 `0,4482 → 0,7028`), và độ chính xác nhị phân `test_gap_binary` tăng từ `50%` (5/10) lên **`80%` (8/10)** mà không làm tụt bất kỳ chỉ số nào của `changed_nodes` / `impacted_symbols` / `impacted_files`.
   - Khớp dứt điểm 3 ca từng báo `test_gap` giả (`E3-01`, `E3-03`, `E3-07`) nhờ fallback `TESTED_BY (direct)` có kiểm soát trên lớp bao ngoài (loại trừ test đã có cạnh gọi phương thức anh em) và per-pair `(test_file, target_file)` sửa trọn `E3-05` lên `5/5` (`F1 = 1,0000`).
2. **Kiểm chứng Dart 3 & C# (`E3-11`..`E3-14`):**
   - **Dart (`E3-11`, `E3-12`):** đạt `F1 = 1,0000` cho cả `changed_nodes` (`3/0/0`), `impacted_symbols` (`7/0/0`, bao gồm lan truyền 2-hop qua Dart `factory` constructor ở `E3-11` và lời gọi trong chuỗi nội suy `${...}` ở `E3-12`), `impacted_files` (`15/0/0`) và `test_gap_binary` (`2/2`); `E3-11` chỉ có 1 FP `test_files` do tệp test khác nhập `search.dart` chỉ để tham chiếu kiểu.
   - **C# (`E3-13`, `E3-14`):** `E3-13` đạt `1,0000` trên hình thoi 2×2 cùng namespace; `E3-14` đạt Precision `1,0000` (`2/0/10`) và đo trung thực giới hạn phân tích tĩnh hiện hành với lời gọi đầy đủ namespace 3–4 đoạn trong C#.
3. **Hai giới hạn phân tích tĩnh còn mở trên tập gốc:**
   - **E3-08 (Python):** truyền hàm bậc cao qua `asyncio.to_thread(save_json, ...)` và `sys.path` động ngoài gốc gói.
   - **E3-06 (JavaScript CommonJS):** đánh đổi Precision/Recall cố hữu khi nhiều tệp test dùng `require()` mức tệp nhưng chỉ gọi hàm khác cùng mô-đun.

---

## 5. Lệnh tái lập

Từ thư mục gốc repo `nexgraph/`, truyền thư mục hoặc ánh xạ từng kho mã qua `--repo-map`:

```bash
env -u PYTHONPATH -u NEXGRAPH_PIPELINE \
  uv run --project engine --locked \
  python docs/benchmarks/data/e3-vung-anh-huong/eval_e3_impact.py \
  --ground-truth docs/benchmarks/data/e3-vung-anh-huong/bo-de-14-ca.json \
  --repo-map TS-S=/path/to/ts-s \
  --repo-map PY-S=/path/to/py-s \
  --repo-map JS-S=/path/to/js-s \
  --repo-map DART-S=/path/to/dart-s \
  --repo-map CS-S=/path/to/cs-s \
  --out docs/benchmarks/data/e3-vung-anh-huong/ket-qua-chinh-thuc.json
```

## 6. Danh mục tệp

- [README.md](./README.md) — Tài liệu phương pháp, so sánh trước/sau PR #186 và kết quả 14 ca trên 5 ngôn ngữ.
- [bo-de-14-ca.json](./bo-de-14-ca.json) — Bộ đề 14 ca ẩn danh (`TS-S`, `PY-S`, `JS-S`, `DART-S`, `CS-S`; SHA-256 `8e0a5e48...`).
- [bo-de-va-dap-an-nhap.json](./bo-de-va-dap-an-nhap.json) — Lưu trữ bộ đề 10 ca gốc đã duyệt 2026-12-08.
- [ket-qua-truoc-va.json](./ket-qua-truoc-va.json) — Dữ liệu đối chiếu 10 ca trước bản vá (`v0.2.0-alpha.7`).
- [ket-qua-chinh-thuc.json](./ket-qua-chinh-thuc.json) — Dữ liệu chính thức 14 ca sau bản vá (`v0.2.0-alpha.8`).
- [eval_e3_impact.py](./eval_e3_impact.py) — Script tái lập (hỗ trợ cả `git_archive` và `snapshot_copy`).
