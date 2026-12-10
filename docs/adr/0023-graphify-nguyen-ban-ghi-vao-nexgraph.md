---
status: superseded-in-part by 0030 (phần đường lập chỉ mục mặc định cho ngôn ngữ FULL_SUPPORT; giữ chế độ "Tương thích Graphify" và ngôn ngữ ngoài FULL_SUPPORT)
date: 2026-11-26
amends: 0001, 0005, 0018
---
# Graphify chạy nguyên bản là nguồn đồ thị; xuất vào `.nexgraph/`; SQLite là chỉ mục truy vấn; đóng gói theo gói mở rộng

> **Cập nhật 2026-12-08 ([ADR 0030](./0030-pipeline-ket-hop.md)):** Phần đường lập chỉ mục mặc định cho các ngôn ngữ hỗ trợ đầy đủ (`FULL_SUPPORT`: TS/JS/Python/C#/Dart) đã được thay bởi **pipeline kết hợp** (đường lập chỉ mục của nhóm làm mặc định, SQLite là nguồn sự thật, trang Sơ đồ/Cây/luồng gọi và `graph.json` dựng từ SQLite). Quyết định chạy trọn pipeline Graphify bên dưới được giữ cho dự án có đa số tệp ngoài `FULL_SUPPORT` và tuỳ chọn **"Tương thích Graphify"** (nơi tiêu chí F10 tương đương Graphify tiếp tục áp dụng). Nội dung gốc bên dưới được giữ nguyên để tra cứu lịch sử.

Ngày 26/11/2026, nhóm chốt tích hợp trọn pipeline Graphify (không viết lại từ đầu) kết hợp với chỉ mục SQLite của NexGraph.

## Quyết định

1. **Nguồn đồ thị là pipeline Graphify gốc** (`detect → extract → build → cluster → analyze → report → export`). Đặt `GRAPHIFY_OUT=<dự án>/.nexgraph`, nên mọi tệp Graphify ghi vào `graphify-out/` được xuất vào `.nexgraph/`: `graph.json`, `GRAPH_REPORT.md`, `graph.html`, `GRAPH_TREE.html`, `<project>-callflow.html`, `manifest.json`, `cache/`, `wiki/`, `memory/`, `reflections/`, `converted/`, `transcripts/`…
2. **Cấu trúc đồ thị tương thích schema `graph.json`:** nút `label/file_type/source_file/source_location/community`, cạnh `relation/confidence ∈ {EXTRACTED, INFERRED, AMBIGUOUS}/confidence_score`, hyperedge.
3. **`.nexgraph/graph.db` (SQLite) là chỉ mục truy vấn dựng từ `graph.json`** trong chế độ Graphify, không trích xuất mã lần hai. Bằng chứng, vùng ảnh hưởng, luồng, kiến trúc, FTS5 của NexGraph đọc SQLite.
4. **LLM cho phân tích ngữ nghĩa:** mặc định đi qua tài khoản trợ lý AI tích hợp (nay là Nex) hoặc backend tương thích OpenAI do người dùng chọn.
5. **Đóng gói theo gói mở rộng:** gói lõi cho mã nguồn đóng gói sẵn; tài liệu (PDF/Office/Google Workspace), media (Whisper), ngôn ngữ bổ sung và đồ thị ngoài (Neo4j/FalkorDB/PostgreSQL) là phần mở rộng tuỳ chọn.

## Lý do (số đo 26/11)

- Trên `hermes-agent` (`cc8cc35e60`): Graphify nguyên bản dựng 420 s, RAM đỉnh 2,43 GB, `graph.json` 410 MB; **mỗi truy vấn CLI 13–18 s và 1,1–1,4 GB** vì nạp lại cả JSON. SQLite của NexGraph: mở 0,1–0,2 s, FTS 1–2 ms, lân cận 2 bước 0,46 s, 63 MB.
- JSON + networkx phù hợp cho artifact trao đổi và thuật toán toàn đồ thị nhưng không đủ nhanh cho ứng dụng desktop tương tác; SQLite nhanh cho truy vấn điểm/lân cận. Kết hợp giữ cả hai mặt.
- Giảm sai lệch trong [graphify-parity.md](../release/acceptance/graphify-parity.md) ở chế độ tương thích Graphify.

## Kết quả spike A1 (26/11)

- Nạp `graph.json` `hermes-agent` (409,6 MB, 371.072 nút / 912.922 cạnh) vào schema v8: **44,1 s, RAM đỉnh 1,71 GB, `graph.db` 329 MB**. Mọi truy vấn chạy: search 1–21 ms, neighbors 13–44 ms, tests_for 25 ms, impact 0,5 s, rebuild_flows 2,3 s; integrity sạch.
- `graph.json` là đồ thị đơn (mỗi cặp nút 1 cạnh; vết ở `also_seen`) và thiếu một số trường cho phân tích sâu (`line_end`, `sha256`, `TESTED_BY`, chữ ký). Bước làm giàu của NexGraph bổ sung từ nguồn và sinh `TESTED_BY` sau khi nạp.
- Tăng dần: `graphify update` sửa 1 tệp 12,9 s (`--no-cluster`), không đổi 1,19 s; nạp tăng dần theo `manifest.json` và thay cả tệp (`GraphStore.replace_file`).

## Hệ quả và rủi ro

- Ở chế độ Graphify nguyên bản, dựng đồ thị trên dự án lớn tốn thời gian và RAM cao hơn — lý do dẫn tới kiến trúc pipeline kết hợp tại [ADR 0030](./0030-pipeline-ket-hop.md).
- Ghi công Graphify (Apache-2.0, `NOTICE`) trong app và `THIRD_PARTY_LICENSES.md`.
