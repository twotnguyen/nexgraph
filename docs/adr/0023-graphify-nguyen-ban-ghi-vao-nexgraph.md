---
status: superseded-in-part by 0030 (phần đường lập chỉ mục mặc định cho ngôn ngữ FULL_SUPPORT; giữ chế độ "Tương thích Graphify" và ngôn ngữ ngoài FULL_SUPPORT)
date: 2026-11-26
amends: 0001, 0005, 0018
---
# Graphify chạy nguyên bản là nguồn đồ thị; xuất vào `.nexgraph/`; SQLite là chỉ mục truy vấn; đóng gói theo gói mở rộng

> **Cập nhật 2026-12-08 ([ADR 0030](./0030-pipeline-ket-hop.md)):** Phần đường lập chỉ mục mặc định cho các ngôn ngữ hỗ trợ đầy đủ (`FULL_SUPPORT`: TS/JS/Python/C#/Dart) đã được thay bởi **pipeline kết hợp** (đường lập chỉ mục của nhóm làm mặc định, SQLite là nguồn sự thật, trang Sơ đồ/Cây/luồng gọi và `graph.json` dựng từ SQLite). Quyết định chạy trọn pipeline Graphify bên dưới được giữ cho dự án chỉ gồm ngôn ngữ ngoài `FULL_SUPPORT` và tuỳ chọn **"Tương thích Graphify"** (nơi tiêu chí F10 tương đương Graphify tiếp tục áp dụng). Nội dung gốc bên dưới được giữ nguyên để tra cứu lịch sử.

Tình yêu cầu ngày 26/11/2026: NexGraph dùng **nguyên mã và tính năng của Graphify** (không viết lại), cộng tính năng NexGraph, tính năng từ repo tham khảo và agent native.

## Quyết định

1. **Nguồn đồ thị duy nhất là pipeline Graphify gốc** (`detect → extract → build → cluster → analyze → report → export`), mã vendor không sửa (chỉ nâng phiên bản). Đặt `GRAPHIFY_OUT=<dự án>/.nexgraph`, nên mọi tệp Graphify thường ghi vào `graphify-out/` nằm trong `.nexgraph/`: `graph.json`, `GRAPH_REPORT.md`, `graph.html`, `GRAPH_TREE.html`, `<project>-callflow.html`, `manifest.json`, `cache/`, `wiki/`, `memory/`, `reflections/`, `converted/`, `transcripts/`…
2. **Cấu trúc đồ thị theo Graphify:** schema `graph.json` (node `label/file_type/source_file/source_location/community`, cạnh `relation/confidence ∈ {EXTRACTED, INFERRED, AMBIGUOUS}/confidence_score`, hyperedge) là chuẩn. NexGraph không đặt schema riêng song song.
3. **`.nexgraph/graph.db` (SQLite) là chỉ mục truy vấn dựng từ `graph.json`**, không trích xuất mã lần hai. Bằng chứng, vùng ảnh hưởng, luồng, kiến trúc, FTS5 của NexGraph đọc SQLite. Cập nhật tăng dần: `graphify update` rồi nạp phần khác (`graph_diff`).
4. **LLM cho Graphify:** mặc định đi qua tài khoản của agent native bằng một endpoint OpenAI-compatible loopback do main mở (token tạm), đăng ký thành provider `nexgraph` trong cấu hình provider của Graphify. Người dùng có thể chọn backend riêng (custom provider như cockpit-tools, `openai`, `ollama`, `claude-cli`, OpenRouter…).
5. **Đóng gói theo gói mở rộng** như `extras` của Graphify: gói lõi cho mã nguồn kèm sẵn; tài liệu (PDF/Office/Google Workspace), media (Whisper), ngôn ngữ bổ sung, đồ thị ngoài (Neo4j/FalkorDB/PostgreSQL) tải trong app khi người dùng bật (dùng `uv` đi kèm, cài vào thư mục dữ liệu app); tuỳ chọn "tất cả" vài GB.

## Lý do (số đo 26/11, `.bot/lead-run-2026-11-23/research/do-graphify-vs-nexgraph-2026-11-26.md`)

- Trên `hermes-agent` (`cc8cc35e60`): Graphify nguyên bản dựng 420 s, RAM đỉnh 2,43 GB, `graph.json` 410 MB; **mỗi truy vấn CLI 13–18 s và 1,1–1,4 GB** vì nạp lại cả JSON. SQLite của NexGraph: mở 0,1–0,2 s, FTS 1–2 ms, lân cận 2 bước 0,46 s, 63 MB.
- JSON + networkx đúng cho sản phẩm của Graphify (CLI/skill cho agent, artifact commit được, thuật toán toàn đồ thị) nhưng không đủ cho app tương tác; SQLite tốt cho truy vấn điểm/lân cận nhưng không thay được phân tích toàn đồ thị. Kết hợp giữ cả hai mặt.
- Hết 16 dòng lệch trong `graphify-parity.md` theo cách dựng; nâng Graphify chỉ thay thư mục vendor.

## Kết quả spike A1 (26/11, `.bot/lead-run-2026-11-23/research/spikeA1-import-graph-json.md`)

- Nạp `graph.json` hermes (409,6 MB, 371.072 nút / 912.922 cạnh) vào schema v8: **44,1 s, RAM đỉnh 1,71 GB, graph.db 329 MB**, rẻ hơn dựng khoảng 9 lần. Mọi truy vấn chạy: search 1–21 ms, neighbors 13–44 ms, tests_for 25 ms, impact 0,5 s, rebuild_flows 2,3 s; integrity sạch.
- `graph.json` là đồ thị đơn (mỗi cặp nút 1 cạnh; vết ở `also_seen`) → mất cạnh song song có loại mà ADR 0005 cần. Thiếu thêm: loại nút, dòng kết thúc, sha256 tệp, `TESTED_BY`, tham chiếu chưa phân giải, kiểu biến, chữ ký. Bổ sung bằng một bước làm giàu của NexGraph đọc lại tệp đã đổi (không dựng đồ thị lần hai), và sinh `TESTED_BY` sau khi nạp.
- Tăng dần: `graphify update` sửa 1 tệp 12,9 s (`--no-cluster`), không đổi 1,19 s; lần đầu sau `extract` dựng lại toàn bộ (manifest thiếu tsconfig/package.json). `graph_diff` chậm (12,5 s / 2,14 GB) và thiếu `kind` → nạp tăng dần theo `manifest.json` và thay cả tệp (`GraphStore.replace_file`). `GRAPHIFY_OUT` phải nằm trong gốc dự án (`.nexgraph/`) để khoá manifest đúng.

## Hệ quả và rủi ro

- Dựng đồ thị chậm hơn khoảng 2 lần và RAM đỉnh cao hơn (~2,4 GB ở 12 worker) trên dự án rất lớn; giảm bằng số worker. Bước nạp `graph.json` → SQLite cần đo (spike A).
- Các test độ đúng/ảnh hưởng/luồng của engine phải xanh lại trên dữ liệu nạp từ `graph.json`.
- ADR 0005 đổi: `graph.json` không còn "chỉ là định dạng xuất" mà là nguồn; SQLite là chỉ mục.
- Ghi công Graphify (Apache-2.0, NOTICE) trong app, `THIRD_PARTY_LICENSES.md` và báo cáo cuối.
