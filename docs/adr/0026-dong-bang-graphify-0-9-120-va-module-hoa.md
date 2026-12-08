---
status: accepted (Tình duyệt 26/11/2026; nâng thử 0.9.120 xem mục "Kiểm chứng")
date: 2026-11-26
amends: 0001, 0018, 0023, 0025
---
# Đóng băng Graphify ở 0.9.120 đến hết bảo vệ; mã NexGraph chỉ gọi Graphify qua một cổng; cải cách cấu trúc repo theo module

Tình yêu cầu ngày 26/11/2026: review cấu trúc thư mục, chuyển repo `nexgraph/` sang dạng module hoá như một sản phẩm thật; chốt có nên chạy theo phiên bản mới của Graphify hay đóng băng một bản đến khi bảo vệ.

## Bối cảnh (số đo 26/11 trên `main` `e0d118d`)

**Graphify:**
- Vendor đang ở 0.9.112 (`c60eea0`). Upstream ra 8 bản trong 7 ngày (0.9.112 ngày 18/11 → 0.9.120 ngày 25/11).
- 0.9.115 vá **GHSA-g6c9-j4vm-mwq4**: khi lập chỉ mục repo lạ, dòng `source \\host\share\x` trong `.sh` hoặc `.git` trỏ `gitdir:` UNC làm Windows gửi NetNTLMv2 tới máy lạ, ngay ở cài đặt mặc định. Engine gọi đúng `graphify.detect`/`graphify.extract`, app chạy trên Windows và mở được repo từ URL GitHub/GitLab.
- 0.9.119–0.9.120 sửa phân giải lời gọi **Python** (tham số lambda, tham số hàm, import cục bộ trong hàm gán nhầm vào định nghĩa cùng tên ở mức module). Python là ngôn ngữ ưu tiên 1 của demo (ADR 0009).
- Phân tích tĩnh: 101/101 tên mà `nexgraph_engine` import từ `graphify` còn nguyên và cùng chữ ký ở 0.9.112, 0.9.118 và 0.9.120. Danh sách phụ thuộc trong `pyproject.toml` của upstream không đổi từ 0.9.112 đến 0.9.120. `LICENSE`, `LICENSE-MIT`, `NOTICE` không đổi.
- Graphify xuyên khắp engine: **31 tệp ở 16 package** import trực tiếp khoảng 30 module Graphify.
- Lệch phiên bản ngoài sản phẩm: CLI `graphify` cài trên máy (`uv tool`, dùng trong `.bot/refresh-graph.sh`) là 0.9.115, khác bản vendor.

**Cấu trúc repo:**
- Desktop chia theo tầng kỹ thuật: một tính năng (ví dụ agent) nằm rải ở `main/agent`, `shared/agent-types.ts`, `renderer/components/agent`, `renderer/state`, `test/agent-*`.
- `main/ipc.ts` 1.338 dòng, 73 import. `main/` có 24 tệp rời.
- `renderer/state/` 57 tệp trộn hook, store, tiện ích; 8 tệp import ngược từ `components/`.
- Engine có 24 package ngang hàng, 5 vòng phụ thuộc: `index↔store`, `query↔store`, `index↔pipeline`, `index↔sources`, `flows↔query`. Tầng lưu trữ import lên tầng lập chỉ mục (`store/freshness.py` → `index.indexer._git_head`).
- `apps/extension`, `apps/shell` là thử nghiệm (không đổi từ 19/11) nhưng vẫn nằm trong `pnpm-workspace` (`apps/*`).
- `design/` và `docs/superpowers/` có bản ở workspace và bản trong repo, nội dung đã lệch nhau.

## Quyết định

### A. Graphify

1. **Nâng một lần lên v0.9.120 (`16127eb30892f997d758efdd894e5e04264edbbb`), rồi đóng băng đến hết bảo vệ đồ án.** Chốt mốc khi PR nâng cấp merge; mọi số đo cho chương thực nghiệm lấy trên đúng commit đó và ghi phiên bản vào báo cáo.
2. **Sau khi đóng băng chỉ backport bản vá bảo mật** (theo GitHub Security Advisories của repo upstream). Mỗi tệp backport có dòng đầu `# Modified by NexGraph contributors, 2026` và được ghi vào `UPSTREAM.md` cùng `THIRD_PARTY_LICENSES.md`. Không nâng vì sửa lỗi thường hay tính năng mới.
3. **Một phiên bản cho cả nhóm:** CLI trên máy và script của đội bot dùng đúng bản vendor (`uv tool install graphifyy==0.9.120`, hoặc `uv run python -m graphify` trong `engine/`). Số liệu lấy từ CLI phải ghi phiên bản.
4. **Cổng duy nhất `nexgraph_engine/adapters/graphify/`.** Chỉ package này được import `graphify`; phần còn lại của engine gọi qua cổng. Nhóm theo năng lực: `extract` (extract, detect, rcfile, extractors), `analysis` (analyze, report, benchmark, wiki, callflow_html), `export`, `llm` (llm, dedup, validate), `security`, `ingest` (ingest, `*_introspect`, `*_ingest`, google_workspace, transcribe), `serve` (serve, sections, prs, reflect, paths, build, cross_repo_*), `runner` (chạy `-m graphify` ở tiến trình con, đang ở `pipeline/child.py`). Sửa hành vi thì sửa ở cổng, không sửa mã vendor.
5. **Test hợp đồng vendor:** pytest kiểm mọi tên cổng dùng từ `graphify` tồn tại và đúng chữ ký; import-linter chặn import `graphify` ngoài cổng.
6. **Tool MCP `affected` mới của upstream 0.9.120** [Đề xuất]: không thêm trong thời gian đóng băng tính năng; ghi khoảng trống trong checklist F10 với tool tương đương của NexGraph là `get_impact`. 11 tool trùng tên (ADR 0025) vẫn phải ra đúng văn bản bản gốc 0.9.120.
7. **Không làm trước bảo vệ:** tách vendor thành package riêng `engine/vendor/graphify` (đụng PyInstaller spec và `-m graphify` trong bản cài), script nâng tự động, CI so với upstream. Xem lại sau bảo vệ nếu sản phẩm tiếp tục.

### B. Cấu trúc repo theo module

Đích (giữ tên import `graphify`, `nexgraph_engine`, `@nexgraph/desktop`):

```
nexgraph/
├─ apps/desktop/            Electron app, chỉ lắp ráp
├─ engine/                  Python sidecar
├─ packages/contracts/      @nexgraph/contracts: kiểu API engine + IPC (từ apps/desktop/src/shared)
├─ labs/extension, labs/shell   thử nghiệm, ngoài pnpm workspace mặc định
├─ tools/                   scripts/ci, bench/eval (từ engine/scripts)
├─ docs/                    tài liệu sản phẩm: srs, release, hướng dẫn
└─ design/                  bản duy nhất
```

- **Desktop chia theo tính năng.** `src/main/{app,platform,features/<x>}`: mỗi feature có `register(ctx)` cho IPC của nó, `ipc.ts` chỉ còn gọi lần lượt. `src/renderer/src/{app,features/<x>,shared/{ui,lib},i18n,styles}`: component, state và test của một tính năng ở cùng thư mục.
- **Engine chia tầng:** `core` (schema, ids, errors, logging, subprocesses, text, contracts) ← `storage` (store) ← `indexing` (index, graphify_import, sources, languages/dart, docs) ← `analysis` (query, arch, flows, impact, changes, prs, semantic, tour, report, memory, global_graph, bridge, export) ← điều phối (`pipeline`, kèm phần điều phối job đang nằm trong `index/jobs.py`) ← `interfaces` (api, mcp, cli, hook_guard). _Chỉnh 27/11 khi viết luật pha 0: `pipeline` gọi cả `index`, `graphify_import` lẫn `flows` nên là tầng điều phối, không thuộc `indexing`; `analysis` được dùng `indexing`, không ngược lại._ `adapters/graphify` chỉ phụ thuộc `core`. Gỡ 5 vòng phụ thuộc. Phần `index` gọi `arch`/`flows`/`impact` sau khi lập chỉ mục chuyển lên `pipeline` hoặc tầng `interfaces`. Test chia `tests/{core,storage,indexing,analysis,interfaces,e2e}/`.
- **Luật phụ thuộc được kiểm trong CI:** import-linter (Python), dependency-cruiser (TypeScript). Pha 0 chỉ báo cáo, pha 4 bật chặn.

Lộ trình, mỗi pha gồm các PR nhỏ chỉ `git mv` cùng sửa import (không đổi logic), qua đủ 7 check:

| Pha | Nội dung | Thời điểm |
|---|---|---|
| G | Nâng vendor 0.9.120 (mục A.1) | Trước 30/11 |
| 0 | Luật phụ thuộc ở chế độ báo cáo | Trước 30/11 |
| 1 | `labs/`, `tools/`, hợp nhất `design/` + `docs/`, sửa README | Trước 30/11 |
| 2 | Desktop `main/`: gom tệp rời vào `features/`, tách `ipc.ts` | Trước 30/11 |
| 3 | `packages/contracts`, renderer theo tính năng | Sau khi báo cáo chương 3 chốt đường dẫn |
| 4 | Engine chia tầng, `adapters/graphify`, gỡ vòng, bật luật chặn | Sau khi báo cáo chương 3 chốt đường dẫn |

## Lý do

- Mỗi lần nâng vendor tốn 1–2 ngày (test gốc, tương đương MCP, smoke bộ cài 2 hệ điều hành, đo lại). Chạy theo upstream trong lúc đóng băng tính năng và trước mốc GVHD tuần 8 không đáng.
- Số liệu báo cáo gắn với một phiên bản Graphify; nâng giữa chừng làm số đã đo không so sánh được.
- Chọn 0.9.120 thay vì 0.9.118: có cả bản vá bảo mật lẫn sửa Python (ưu tiên 1); lỗi hồi quy `anyio` của 0.9.118 không ảnh hưởng NexGraph nhưng 0.9.120 đã sửa; API mà engine dùng không đổi giữa hai bản.
- Không đóng băng ở 0.9.112 vì còn lỗ hổng SMB trên Windows.
- Cổng adapter có lợi kể cả khi không bao giờ nâng nữa: ranh giới mã tái sử dụng và mã của nhóm rõ ràng (ghi công, câu hỏi hội đồng), thay Graphify bằng bản giả khi test, có một chỗ để vá.
- Tổ chức theo tính năng giảm xung đột merge ở `ipc.ts` và giúp mỗi thành viên sở hữu trọn một thư mục.

## Phương án đã cân nhắc

- **Chạy theo bản mới nhất:** loại, lý do ở trên.
- **Giữ 0.9.112 và tự vá lỗ hổng SMB:** ít thay đổi hơn nhưng nhóm tự chịu trách nhiệm bản vá và mất các sửa Python.
- **Hấp thụ Graphify thành mã của NexGraph (fork):** loại. 104k dòng, mất ranh giới ghi công, mọi tệp sửa phải đánh dấu theo Apache-2.0 §4.
- **Cắt phần Graphify không dùng:** loại trong đồ án. `skills/` và `extractors/` phục vụ F10 và W5.

## Hệ quả

- ADR 0001, 0018: "ghim một commit, không đồng bộ upstream" giữ nguyên; commit ghim đổi sang `16127eb`, thêm luật chỉ backport bảo mật.
- ADR 0023, 0025: "mã vendor không sửa, chỉ nâng phiên bản bằng cách thay thư mục" → trong thời gian đóng băng không nâng; đổi tên hiển thị vẫn ở lớp đầu ra.
- Cache AST của Graphify đổi schema (`_AST_CACHE_SCHEMA` 48 → 56): lần dựng đầu sau khi nâng trích xuất lại toàn bộ ngôn ngữ bị ảnh hưởng.
- Đồ thị Python, C#, Go thay đổi: đo lại độ đúng (NestJS, Albion) và hiệu năng (tầng S/L/XL) trên commit đóng băng.
- Báo cáo cuối, phần công nghệ sử dụng: ghi Graphify v0.9.120 và commit.
- Tài liệu trích `file:dòng` (ADR, báo cáo, prompt đội bot) phải cập nhật sau mỗi pha chuyển thư mục.

## Bổ sung 27/11/2026 (review lại kế hoạch)

Tình quyết: giữ nguyên quyết định và bảng pha ở trên, chỉ bổ sung. Claude Code làm hết các pha, tự review kèm bằng chứng và merge khi CI 7/7, rồi báo lại một lần khi xong. Riêng gắn tag phát hành vẫn phải hỏi Tình. Các điểm bổ sung dưới đây có từ lần đối chiếu kế hoạch với cây thư mục thật.

1. **Bảng đường dẫn cũ → mới.** Mỗi PR chuyển thư mục ghi các đường dẫn đã đổi vào mục "Đường dẫn đã chuyển" của `nexgraph/docs/module-boundaries.md`. Sau khi merge, chạy `scripts/kiem-duong-dan.py`: script tìm đường dẫn trỏ vào repo trong tài liệu của workspace và của repo mà tệp không còn, rồi sửa các chỗ đó. Tài liệu đang trích đường dẫn repo gồm `tong-quan`, `GLOSSARY`, hai skill trong `skills/`, `scripts/README.md`, các ADR và `docs/benchmarks/`.
2. **`labs/` (pha 1).**
   - `apps/extension` import thẳng mã desktop bằng đường dẫn tương đối, ví dụ `src/webview.ts` dùng `../../desktop/src/preload/index`, `shared/api`, `renderer/src/main`. Khi chuyển sang `labs/`, sửa các import này theo vị trí mới.
   - Job `desktop` (check bắt buộc) đang chạy typecheck/test của extension. Tách phần này thành job `labs (báo cáo)`, không bắt buộc và không chặn phát hành. Nhờ vậy các pha sau chuyển tệp desktop mà làm gãy `labs/` thì vẫn thấy lỗi.
   - `apps/shell` không có `package.json`, chỉ cần `git mv`.
3. **`tools/` (pha 1).**
   - `engine/scripts` chạy trong môi trường `uv` của engine. Sau khi chuyển, lệnh chạy là `uv run --project engine python tools/bench/<script>.py` từ gốc repo.
   - `engine/tests/test_eval_scripts.py` (nay `engine/tests/repo/`, pha 4d) đổi đường dẫn tìm script theo.
   - Tài liệu `docs/benchmarks/` cập nhật lệnh. Riêng số đo cũ vẫn ghi kèm commit lúc đo.
4. **Hợp nhất `design/` và `docs/superpowers/` (pha 1).** Hai bản lệch theo hai chiều:
   - Repo mới hơn ở `design/database` (`graph.sql` v8, `app.sql` v3; bản workspace còn v1) và có thêm `kiem_thu.py` cùng mockup `flows/index/map`.
   - Workspace mới hơn ở spec và có thêm `design/diagrams/uml-hd-lap-chi-muc.html`.
   - Repo đang public. Spec và plan của workspace có nội dung quản lý dự án, nhắc đội bot và công cụ tham chiếu.
   - Cách chốt: `design/` chỉ còn **trong repo** (gộp tệp chỉ có ở workspace vào, lấy bản mới hơn của từng tệp). Script workspace (`chup-anh/*`, `csdl/kiem_thu.py`) đọc `nexgraph/design`. Spec và plan chỉ còn **ở workspace** (nguồn sự thật như `AGENTS.md`). Bỏ `nexgraph/docs/superpowers/` vì đó là bản cũ đã lệch (5 plan 10/2026, 5 spec dừng ở 19/11). Tài liệu sản phẩm của repo là `docs/srs/`.
   - Điều chỉnh khi làm (27/11, PR #85): 4 spec CSDL/phân tích chức năng ngày 24/10 không bỏ được khỏi repo vì chú thích đầu `design/database/*.sql` và `engine/src/nexgraph_engine/schema/*.sql` trỏ tới chúng. Bản công khai (không nhắc repo tham khảo) chuyển sang `nexgraph/docs/srs/csdl/`; bản ở workspace là bản nội bộ, ghi rõ ở đầu tệp. Các spec/plan khác vẫn chỉ ở workspace.
5. **Trích mã trong báo cáo** bằng permalink theo SHA (`github.com/twotnguyen/nexgraph/blob/<sha>/<đường dẫn>#L<dòng>`) của commit chốt. Như vậy pha 3–4 chuyển thư mục cũng không làm trích dẫn sai. Đoạn văn nêu đường dẫn thì dùng đường dẫn sau pha 4.
6. **Pha 4 có phần đổi logic.** Gỡ vòng `index → arch/flows/impact` và `graphify_import → impact` là chuyển hậu xử lý lên tầng điều phối, không chỉ là `git mv`. Vì vậy chia thành hai loại PR:
   - PR chỉ chuyển thư mục, không đổi hành vi;
   - PR gỡ vòng, có test khoá hành vi trước (TDD), và có so sánh đồ thị trước/sau (số nút, cạnh theo loại) trên dự án mẫu cùng thời gian lập chỉ mục tầng S.
   - Nếu đồ thị khác thì đo lại số liệu chương thực nghiệm trên commit sau pha 4.
7. **Cổng `adapters/graphify` và test.** Test đang `monkeypatch` theo đường dẫn module (`graphify.x.y`, `nexgraph_engine.x.y`). Khi đổi chỗ import, sửa đích patch theo nơi tên được tra cứu. Tiến trình con `-m graphify` (`pipeline/child.py`) và PyInstaller spec phải chạy được trong smoke bộ cài.
8. **Phối hợp nhóm.** Trước pha 2–3 kiểm nhánh đang mở của Tùng và Đông (hiện có `feat/desktop-native-menu`, đã squash-merge ở #49). Nếu có việc dở trên `src/main` hoặc `renderer` thì rebase giúp hoặc báo trước.
9. **Pha 4 bật `rules:strict` thành check bắt buộc thứ 8.** Khi đó sửa `AGENTS.md`, `tong-quan` (ghi "7 check" → 8), `test_ci_workflow.py` và ruleset `main-guard`.
10. **Workspace ngoài repo.**
    - `Agents-native/opencode-2.4.1` là mã của người khác, chuyển vào `repo-reference/` (chỉ đọc).
    - Ba tệp `Dang_Ky_Do_An_Chuyen_Nganh.*` ở gốc chuyển vào `docs/project/ho-so/`.

## Thực hiện pha 2–4 (27/11/2026)

**Đã xong toàn bộ** (13 PR #83–#95, `main` tại `85b8880`, CI `45896677377` xanh). Ruleset `main-guard` có 8 check bắt buộc, gồm `module-rules`; engine và desktop đều 0 vi phạm.

Chi tiết từng PR và bảng đường dẫn cũ → mới ở `nexgraph/docs/module-boundaries.md`. Các điều chỉnh so với kế hoạch:

- **Pha 3b, renderer:** thêm `shared/lib/workspaceTab.ts` (kiểu `WorkspaceTab`) để gỡ vòng `icons` ↔ màn Tổng quan. `state/savedPrompts.ts` đổi tên thành `features/agent/savedPromptsStore.ts`. Lý do: trên macOS và Windows, tên này trùng component `SavedPrompts.tsx` khi không phân biệt hoa thường. Luật mới: `renderer-shared-doc-lap`, `features-khong-import-app`. Tính năng vẫn import lẫn nhau (31 import), chưa có luật cho trường hợp này.
- **Pha 4b, gỡ vòng:** không tách hậu xử lý khỏi `Indexer`/`refresh_project`, vì tách sẽ đổi ranh giới giao dịch. Hai module được chuyển nguyên lên `pipeline/` (`legacy_indexer`, `legacy_refresh`); định nghĩa nhỏ mà tầng dưới cần thì tách xuống. Đồ thị trên 5 fixture × 2 chế độ pipeline giống hệt trước khi chuyển, nên **không cần đo lại** số liệu chương thực nghiệm (mục bổ sung 6).
- **Pha 4c:** `nexgraph_engine.cli` vẫn là điểm vào công khai (module mỏng gọi `interfaces/cli.py`). Lý do: desktop ở chế độ chạy từ mã nguồn, hook git và cấu hình MCP đã ghi vào máy người dùng đều gọi tên này.
- **Pha 4d:** test xếp theo đối tượng được test. Ngoài các thư mục kế hoạch đã nêu, thêm ba thư mục:
  - `pipeline/`: tầng điều phối;
  - `adapters/`: cổng và vendor;
  - `repo/`: CI, phát hành, phiên bản, `tools/`.
- **Pha 4e:** chế độ `rules:strict` coi cả cảnh báo vòng là vi phạm. Vì vậy gỡ thêm vòng `main/features/git/repo.ts` ↔ `operations.ts`: bỏ dòng xuất lại.
- **Review độc lập** (`/code-review`) cho cổng Graphify (#89): không có lỗi chặn merge. 4 điểm nhỏ sửa ở #90: ảnh chụp ghi giá trị hằng, test bắt import động, fixture, docstring.

## Kiểm chứng (PR #82, merge `399357e` ngày 27/11; CI PR run `45864433760`, CI commit merge run `45868807922` xanh 7/7)

Worktree từ `origin/main` `e0d118d`, macOS arm64, Python 3.12.16. Thay `engine/src/graphify/` và `engine/third_party/graphify/tests/` bằng tag `v0.9.120`; đối chiếu lại từng tệp, chỉ khác `extract.py` (bản sửa stderr đã áp lại). Sửa kèm: `VENDOR_COMMIT`, `test_vendor.py`, `UPSTREAM.md`, `THIRD_PARTY_LICENSES.md`, `checklist-graphify.md` mục 8.2, `KNOWN_FAILURES.txt`, `.gitignore`.

| Kiểm tra | Kết quả |
|---|---|
| Test engine (`env -u PYTHONPATH uv run --locked pytest -q`) | **1412 passed, 4 skipped**, 133 s. 60 cảnh báo, không cái nào do bản nâng (cảnh báo `stat index switched` có ở cả 0.9.112) |
| Tương đương 11 tool MCP (`test_mcp_parity_graphify.py` + `test_mcp_graphify_view.py` + `test_vendor.py`) | **39 passed**: văn bản ra vẫn khớp bản gốc 0.9.120 |
| Test gốc Graphify (`-p conftest_known`) | **11.110 passed**, 224 skipped, 1 xfailed, 2 failed → 2 test `test_serve_affected_seeds.py` đưa vào `KNOWN_FAILURES`: SDK `mcp` 1.30.0 trong lock kiểm `inputSchema` trước handler, đầu vào sai vẫn bị từ chối nhưng câu lỗi là của SDK |
| Lint (`ruff --select E9,F63,F7,F82`) | Đạt |
| Đồ thị TypeScript (`apps/desktop/src`, `graphify update --no-cluster`) | 3.749 nút, 11.344 cạnh: **giống hệt** 0.9.112 |
| Đồ thị Python (`nexgraph_engine`, giữ thư mục gói) | 2.070 nút không đổi; cạnh 6.723 → 6.715 (**mất 10, thêm 2**). Kiểm tay 10 cạnh mất: đều là cạnh sai của 0.9.112 (gọi qua tham số `allows`/`body` bị nối vào hàm cùng tên; `_is_sensitive` của `graphify.detect` bị nối vào `flows.build.is_sensitive`) |

Lưu ý khi đo: chép *nội dung* gói ra ngoài thư mục gói làm 0.9.120 mất 458 cạnh `calls` (import tuyệt đối `from nexgraph_engine.x import f` không còn khớp tệp; 0.9.115 bắt lời gọi phải khớp đúng module được import, #5229). Dự án thật giữ thư mục gói nên không bị, nhưng fixture/benchmark tự dựng phải giữ cấu trúc gói.

CI 7 check gồm smoke bộ cài macOS + Windows: xanh (PR và commit merge). Còn lại: đo lại NestJS/Albion và tầng S/L/XL trên commit merge.

CLI máy và đội bot (27/11): `uv tool install --force --python 3.12 'graphifyy[all]==0.9.120'` (receipt ghim `==0.9.120`; môi trường CLI có `mcp` 2.3.0, khác `mcp` 1.30.0 của engine); skill pi/opencode làm mới bằng `graphify install --platform pi|opencode`. `.bot/refresh-graph.sh` dừng nếu CLI khác 0.9.120 và tự dựng lại toàn bộ khi phiên bản CLI đổi (`graphify update` chỉ so nội dung tệp nên giữ đồ thị cũ). Đồ thị `graph-main` dựng lại trên `e0d118d`: 14.303 → 14.279 nút, 38.032 → 38.068 cạnh (`calls` INFERRED 1.129 → 1.108, `uses` INFERRED 714 → 774), 81 s.
