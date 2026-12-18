# Phần mềm bên thứ ba

Mỗi mục ghi nguồn, giấy phép, commit được dùng và phần nào của NexGraph dùng nó. Cập nhật trong cùng PR với việc chép hoặc port mã.

## Graphify

- Nguồn: https://github.com/Graphify-Labs/graphify
- Commit: `16127eb30892f997d758efdd894e5e04264edbbb` (v0.9.120, 2026-11-25; trước 2026-11-26 là `c60eea0`, v0.9.112; trước 2026-11-20 là `86c57be`, v0.9.92)
- Giấy phép: Apache-2.0; phần đóng góp trước 2026-07-22 còn khả dụng theo MIT. Bản đầy đủ ở `engine/third_party/graphify/` (`LICENSE`, `NOTICE`, `LICENSE-MIT`).
- Dùng ở: `engine/src/graphify/` (bản vendor v0.9.120 đã gỡ đóng băng để nâng cấp/vá lỗi khi cần, giữ cổng `adapters/graphify/` và thông báo Apache-2.0 §4(b)).
- **Tệp đã sửa đổi hoặc kế thừa so với bản gốc (Apache-2.0 §4(b)):**
  - `engine/src/graphify/extract.py` — tệp vendor đã sửa đổi so với bản gốc: chuyển dòng "AST cache:" sang `stderr` để không làm hỏng JSON của `refresh` và kênh MCP stdio (commit `e484705`); giữ dòng đầu `# Modified by NexGraph contributors, 2026`.
  - `engine/src/graphify/detect.py` — bản vá bảo mật (SEC-02/H-01): ép `-c core.fsmonitor= -c core.hooksPath=/dev/null`, lọc token môi trường khi gọi `git`, và kiểm `_is_unc_path()` trên `core.excludesFile`/`XDG_CONFIG_HOME`; mang dòng đầu `# Modified by NexGraph contributors, 2026`.
  - `engine/src/graphify/export.py` — bản vá bảo mật (SEC-02/H-01): ép `-c core.fsmonitor= -c core.hooksPath=/dev/null` và lọc token môi trường trong `_git_head`; mang dòng đầu `# Modified by NexGraph contributors, 2026`.
  - `engine/src/graphify/extractors/fortran.py` — bản vá bảo mật (H-03): tắt gọi binary `cpp` hệ thống mặc định trên tệp Fortran `.F`/`.F90`, phân tích trực tiếp bằng Tree-sitter; mang dòng đầu `# Modified by NexGraph contributors, 2026`.
  - `engine/src/graphify/tree_html.py` — bản vá bảo mật (SEC-10): thay tải CDN `d3js.org` thiếu SRI bằng đường dẫn ngoại tuyến `/_libs/d3.v7.min.js` kèm fallback an toàn; mang dòng đầu `# Modified by NexGraph contributors, 2026`.
  - `engine/src/graphify/pg_introspect.py` — bổ sung trình kết nối dự phòng thuần Python `pg8000` (DB-API 2.0) song song `psycopg` cho nội soi lược đồ PostgreSQL; mang dòng đầu `# Modified by NexGraph contributors, 2026`.
  - `engine/src/nexgraph_engine/interfaces/mcp/graphify_view.py` — kế thừa và điều chỉnh hàm hiển thị/truy vấn đồ thị MCP từ `graphify/serve.py` (v0.9.120) sang `SourcePolicy`, SQLite và tuyến PR của NexGraph; có thông báo bản quyền và ghi chú sửa đổi Apache-2.0 §4(b) ở đầu tệp.
  - `apps/desktop/src/main/features/graph-pages/pages.ts` — kế thừa và điều chỉnh mẫu trang đồ thị HTML/CSS/JS từ `graphify/exporters/html.py` (v0.9.120) sang giao thức ngoại tuyến `nxpage://` không dùng CDN và CSP chặt; có thông báo bản quyền và ghi chú sửa đổi Apache-2.0 §4(b) ở đầu tệp.
  - `apps/desktop/src/main/features/integrations/integrations.ts` — kế thừa và mở rộng danh sách cấu hình tích hợp đa nền tảng (21 nền tảng) từ quy ước cấu hình của Graphify (v0.9.120, Apache-2.0) cho ứng dụng desktop NexGraph; mang ghi chú sửa đổi Apache-2.0 §4(b).
  - `apps/desktop/src/main/features/integrations/git-hook.ts` — kế thừa và mở rộng bộ cài đặt Git hook (4 hook + cơ chế nối chuỗi) từ `graphify/watch.py` / `graphify/cli.py` (v0.9.120, Apache-2.0) cho desktop NexGraph; mang ghi chú sửa đổi Apache-2.0 §4(b).
  - `engine/src/nexgraph_engine/interfaces/hook_guard.py` — port logic hook-guard từ `graphify/cli.py:1131-1290` (v0.9.112+, Apache-2.0) sang kiểm tra độ mới trên SQLite và dấu dự án riêng của NexGraph; có thông báo bản quyền và ghi chú sửa đổi Apache-2.0 §4(b) ở đầu tệp.
  - `engine/src/nexgraph_engine/analysis/semantic/prompt.py` — kế thừa và điều chỉnh mẫu prompt phân tích ngữ nghĩa/đặt nhãn/triage từ `graphify/llm.py` và `graphify/prs.py` (v0.9.120, Apache-2.0), bổ sung rào `<untrusted_source>` và đầu ra JSON kiểm chứng; có thông báo sửa đổi Apache-2.0 §4(b) ở đầu tệp.
  - `engine/src/nexgraph_engine/analysis/prs/listing.py` — kế thừa phân loại trạng thái PR và triage tất định từ `graphify/serve.py` và `graphify/prs.py` (v0.9.120, Apache-2.0), kết nối lan truyền ảnh hưởng trên đồ thị SQLite; có thông báo sửa đổi Apache-2.0 §4(b) ở đầu tệp.
  - `engine/src/nexgraph_engine/analysis/export/callflow_flow.py` — điều chỉnh dựng chuỗi luồng HTML callflow từ `graphify/callflow_html.py` (v0.9.120, Apache-2.0) để chỉ in cạnh có thật trong đồ thị; có thông báo sửa đổi Apache-2.0 §4(b) ở đầu tệp.
  - Dữ liệu kiểm thử `engine/tests/fixtures/mixed_corpus/`.
  - Mọi tệp vendor hoặc tệp kế thừa sửa tiếp đều phải mang dòng thông báo sửa đổi tương tự ở đầu tệp.

Tệp `NOTICE` nguyên văn (`engine/third_party/graphify/NOTICE`):

```text
Graphify
Copyright 2026 Safi Shamsi and the Graphify contributors.

This product is licensed under the Apache License, Version 2.0 (see LICENSE).

Portions of this software were contributed under the MIT License prior to the
relicensing and remain available under those terms. The original MIT license
text is retained in LICENSE-MIT.
```

Giấy phép Apache-2.0 nguyên văn (`engine/third_party/graphify/LICENSE`):

```text

                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

Phần MIT cũ nguyên văn (`engine/third_party/graphify/LICENSE-MIT`):

```text
MIT License

Copyright (c) 2026 Safi Shamsi

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## OpenCode

- Nguồn: https://github.com/anomalyco/opencode
- Phiên bản: `2.4.1` (binary chạy thành tiến trình con, không sửa mã).
- Giấy phép: MIT, Copyright (c) 2025 opencode. Bản đầy đủ nguyên văn từ `LICENSE` của gói `opencode` 2.4.1.
- Dùng ở: runtime agent tích hợp duy nhất **Nex** (Pi và Antigravity CLI đã gỡ bỏ hoàn toàn) — `apps/desktop/src/main/features/agent/nex/` khởi chạy `opencode serve` cục bộ với `HOME`/`XDG_*`/`OPENCODE_CONFIG_DIR` riêng; binary đóng gói sẵn trong bộ cài.

```text
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## code-review-graph
## faster-whisper-small (model Whisper đóng kèm)

- Nguồn: https://huggingface.co/Systran/faster-whisper-small — bản chuyển định dạng CTranslate2 INT8 của [openai/whisper-small](https://huggingface.co/openai/whisper-small).
- Revision ghim: `536b0662742c02347bc0e980a01041f333bce120`; SHA-256 từng tệp (`model.bin`, `config.json`, `tokenizer.json`, `vocabulary.txt`) nằm ở `apps/desktop/whisper-small.json`.
- Giấy phép: MIT. Model gốc OpenAI Whisper: MIT, Copyright (c) 2022 OpenAI. Bản chuyển của Systran: MIT theo model card (`license: mit`); thư viện `faster-whisper` 1.2.1: MIT, Copyright (c) 2023 SYSTRAN.
- Dùng ở: model `small` INT8 đóng sẵn trong bộ cài tại `resources/models/whisper/small/` (tải bằng `apps/desktop/scripts/fetch-whisper-model.mjs`, kiểm SHA-256 lúc build và lúc đóng gói); engine PyInstaller đọc model này để chép lời audio/video offline.

```text
MIT License

Copyright (c) 2022 OpenAI

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

```text
MIT License

Copyright (c) 2023 SYSTRAN

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```



- Nguồn: https://github.com/tirth8205/code-review-graph
- Commit: `29d8bd94312a02dc85b2f4e3e6c97ebe7e768fb8` (2026-11-10)
- Giấy phép: MIT, Copyright (c) 2026 Tirth Kanani. Bản đầy đủ ở `engine/third_party/code-review-graph/LICENSE`.
- Dùng ở:
  - `engine/src/nexgraph_engine/interfaces/mcp/server.py` — chép và rút gọn `_run_off_loop`, `_offload` (chạy tool ngoài vòng sự kiện, giới hạn thời gian) và cách viết hướng dẫn server định tuyến theo loại câu hỏi, từ `code_review_graph/main.py`. Đã sửa cho NexGraph.
  - `engine/src/nexgraph_engine/analysis/flows/build.py` — port thuật toán duyệt BFS, công thức chấm điểm criticality luồng và bộ 25 `SECURITY_KEYWORDS` từ `code_review_graph/flows.py`. Đã sửa cho NexGraph (bỏ hệ số external calls, chỉnh lại trọng số cho lược đồ SQLite v5+).
  - `engine/src/nexgraph_engine/analysis/impact/params.py` và `engine/src/nexgraph_engine/analysis/impact/analyze.py` — kế thừa bộ trọng số cạnh (`CALLS=1.0`, `INHERITS=0.9`, `IMPLEMENTS=0.9`, `TESTED_BY=0.7`, `REFERENCES=0.6`, `IMPORTS=0.5`), hệ số suy giảm `DECAY=0.6`, `MAX_DEPTH=2`, quy tắc lan truyền ngược/xuôi và tìm kiểm thử 2-hop từ `code_review_graph/constants.py` và phân tích ảnh hưởng của `code-review-graph`. Đã sửa cho lược đồ SQLite của NexGraph.

## multilingual-e5-small (model embedding tìm kiếm ngữ nghĩa theo yêu cầu)

- Nguồn gốc: https://huggingface.co/intfloat/multilingual-e5-small — model đa ngôn ngữ 384 chiều, giấy phép **MIT** (xác nhận `license: mit` trên trang model gốc ngày 2026-12-18).
- Bản ONNX INT8: https://huggingface.co/Xenova/multilingual-e5-small — bản chuyển ONNX/INT8 của cùng trọng số, revision ghim `761b726dd34fb83930e26aab4e9ac3899aa1fa78`; kế thừa giấy phép MIT của model gốc.
- Tệp và SHA-256 ghim trong `engine/src/nexgraph_engine/analysis/semantic_search/catalog.py`: `model.onnx` (từ `onnx/model_quantized.onnx`, 118.308.185 byte, `f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193`), `tokenizer.json` (17.082.730 byte, `0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39`), `config.json` (658 byte, `cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1`). Tổng ~129 MiB < 150 MB.
- Dùng ở: tìm kiếm ngữ nghĩa cục bộ opt-in (H2) — tải khi người dùng bấm trong Cài đặt dự án, kiểm SHA-256, lưu tại `<engine data>/models/embeddings/multilingual-e5-small/`; **không đóng gói sẵn** trong bộ cài. Engine chạy bằng `onnxruntime` (MIT, Microsoft) và `tokenizers` (Apache-2.0, Hugging Face) đóng kèm engine.

```text
MIT License

Copyright (c) 2022 Beijing Academy of Artificial Intelligence (BAAI)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## CodeRAG

- Nguồn: https://github.com/galacticsurfer/coderag
- Commit: `a3b13ceac38dfd0f420e0dd9e94447675e1a4a69`
- Giấy phép: Apache-2.0. Bản đầy đủ và NOTICE ở `engine/third_party/coderag/`.
- Dùng ở: `engine/src/nexgraph_engine/analysis/query/context.py` — port ý tưởng hợp nhất xếp hạng Reciprocal Rank Fusion (`retrieval/fusion.py`) và dựng ngữ cảnh theo ngân sách token (`context/builder.py`). Viết lại cho NexGraph, không chép nguyên mã.

## Nguồn ý tưởng thiết kế Clean-room (MIT / Apache-2.0, v0.3.0–v0.3.2)

Các hạng mục dưới đây đều được thiết kế và viết mới hoàn toàn trên kiến trúc Tree-sitter + SQLite + Electron của NexGraph, tham khảo ý tưởng kiến trúc công khai từ các dự án giấy phép permissive:

- **Treeweft** — Nguồn: https://github.com/Treeweft/treeweft · Commit: `14bc027387530624da9b2ceba4ed3cdf476523de` · Giấy phép: MIT, Copyright (c) 2026 Rodger Brennan · Dùng ở: `engine/src/nexgraph_engine/indexing/preflight.py` (ước lượng thời gian/RAM lập chỉ mục) và định dạng Markdown gọn cho MCP.
- **codebase-memory-mcp** — Nguồn: https://github.com/DeusData/codebase-memory-mcp · Commit: `9a4da7a314833d8d965b74612e1f25fef5371861` · Giấy phép: MIT, Copyright (c) 2025 DeusData · Dùng ở: `engine/src/nexgraph_engine/indexing/routes/`, `analysis/global_graph/link.py`, `analysis/flows/build.py` và `analysis/impact/analyze.py` (ý tưởng liên kết xuyên dịch vụ `HTTP_CALLS`/`HANDLES` và chuẩn hóa đường dẫn URL).
- **Archify** — Nguồn: https://github.com/tt-a1i/archify · Commit: `3ca198d867ce4b616332f846ff66e5c8e5e60f95` · Giấy phép: Apache-2.0 / MIT, Copyright (c) 2026 tt-a1i (Archify) · Dùng ở: `engine/src/nexgraph_engine/analysis/arch/builder.py` và `analysis/arch/delta.py` (ảnh chụp kiến trúc gắn `commit_sha` và đối chiếu Architecture Delta).
- **Graphiti** — Nguồn: https://github.com/getzep/graphiti · Commit: `a61333edfa14cc483365ed7dd1e287ae6096db6c` · Giấy phép: Apache-2.0 · Dùng ở: `engine/src/nexgraph_engine/analysis/memory/__init__.py` (mô hình bộ nhớ hai trục thời gian `valid_from_commit`, `invalid_at`, `expired_at`, `superseded_by`).
- **code-graph-rag** — Nguồn: https://github.com/vitali87/code-graph-rag · Commit: `c43008407cfb3b35fd1859f39e625a0fb3b1c760` · Giấy phép: MIT, Copyright (c) 2025 Vitali Avagyan · Dùng ở: `engine/src/nexgraph_engine/analysis/changes/structural_delta.py` (kiểm tra bất biến cấu trúc sau chỉnh sửa: ký hiệu bị xóa, lời gọi treo, đổi chữ ký, vòng import mới).
- **arch-viewer** — Nguồn: https://github.com/axumquant/arch-viewer · Commit: `5c2cdf1a9093f53f4ddf70480f426b7f4752090b` · Giấy phép: MIT, Copyright (c) 2026 AxumQuant · Dùng ở: `engine/src/nexgraph_engine/analysis/report/health.py` (điểm sức khỏe kiến trúc ngoại tuyến 0–100 và phân loại anti-pattern).
- **diagram-design** — Nguồn: https://github.com/cathrynlavery/diagram-design · Commit: `0eeda75a708f419560d5e032693618bb9954f17b` · Giấy phép: MIT, Copyright (c) 2025 Cathryn Lavery · Dùng ở: `engine/src/nexgraph_engine/analysis/export/svg_deterministic.py` (bộ phát SVG tất định lưới trực giao 4px, ngân sách khối, kiểm hình học & a11y).
- **gitdiagram** — Nguồn: https://github.com/ahmedkhaleel2004/gitdiagram · Commit: `dae121cd2e52ecf28f58a77b65e776ad5cd092a2` · Giấy phép: MIT, Copyright (c) 2024 Ahmed Khaleel · Dùng ở: `engine/src/nexgraph_engine/analysis/export/mermaid_arch.py` và `analysis/semantic/narrative.py` (xuất Mermaid tất định và tường thuật kiến trúc kiểm chứng).
- **understand-anything** — Nguồn: https://github.com/Egonex-AI/Understand-Anything · Commit: `8ec75de1de8c9d2eef685d8d6cbc50782ad31fbb` · Giấy phép: MIT, Copyright (c) 2026 Yuxiang Lin & Infinite Universe, Inc. · Dùng ở: UX khám phá đồ thị (`Diff Overlay`, `Persona`, `Capability Lens`, `FlowPlayer`, tường thuật có trích dẫn kiểm chứng).
- **RepoTrace** — Nguồn: https://github.com/somcpp/RepoTrace · Commit: `a7c7cc5aa02358c64e693f73d44fae5820d2b524` · Giấy phép: MIT, Copyright (c) 2026 RepoTrace Contributors · Dùng ở: UX tô sáng incoming/outgoing, Focus 1-click trên `GraphCanvas` và thứ tự đọc Topo 2 chiều (`analysis/query/topo.py`).
- **codeview** — Nguồn: https://github.com/stonekey908/codeview · Commit: `56dc028bb46a60cd16286eeebbba0cbab1a498d1` · Giấy phép: MIT, Copyright (c) 2026 Nick Elias · Dùng ở: mở/thu gọn khối tại chỗ trên `ArchitectureCanvas` và thẻ tóm tắt có kiểm chứng bằng chứng.
- **LightRAG** — Nguồn: https://github.com/HKUDS/LightRAG · Commit: `7169588d0a27f86d30e5de48c60301a899e61b93` · Giấy phép: MIT, Copyright (c) 2025 LightRAG Team · Dùng ở: thiết kế định tuyến model theo vai trò (Role-specific Model Routing) giữa model nền và model Chat/Sửa.

## Monaco Editor

- Nguồn: https://github.com/microsoft/monaco-editor
- Phiên bản: `0.57.0` (gói npm `monaco-editor`, dùng qua API công khai, không chép mã)
- Giấy phép: MIT, Copyright (c) Microsoft Corporation.
- Dùng ở: `apps/desktop/src/renderer/src/features/editor/monaco.ts` — trình soạn thảo mã trong thẻ tệp của renderer, được Vite gói vào bản dựng.

```text
The MIT License (MIT)

Copyright (c) 2016 - present Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Bảng màu theme Wu, One, Catppuccin

- Nguồn: thư mục `assets/themes/` của Wu (https://github.com/dstrml/wu), commit `288f144420fc9f22016b6d65dacbd2a3d77842b3`. Mã chính của Wu là GPL-3.0, nhưng ba tệp theme có giấy phép MIT riêng; NexGraph chỉ chép giá trị màu, không chép mã.
- Giấy phép: MIT. Copyright (c) 2026 Wing (Wu Dark, Wu Light); Copyright (c) 2014 GitHub Inc. (One Dark, One Light); Copyright (c) 2021 Catppuccin (Latte, Frappé, Macchiato, Mocha).
- Dùng ở: `apps/desktop/src/renderer/src/styles.css` (khối `:root[data-theme='…']`), danh sách theme trong `apps/desktop/src/renderer/src/shared/lib/useTheme.ts`.

```text
MIT License

Copyright (c) 2026 Wing
Copyright (c) 2014 GitHub Inc.
Copyright (c) 2021 Catppuccin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Bộ icon tệp Symbols

- Nguồn: thư mục `assets/icon_themes/symbols/` của Wu (https://github.com/dstrml/wu), commit `288f144420fc9f22016b6d65dacbd2a3d77842b3`; gốc là bộ Symbols của Miguel Solorio.
- Giấy phép: MIT, Copyright (c) 2020-22 Miguel Solorio. Bản đầy đủ ở `apps/desktop/src/renderer/src/assets/file-icons/LICENSE` và nguyên văn bên dưới.
- Dùng ở: `apps/desktop/src/renderer/src/assets/file-icons/` (92 SVG chép nguyên, gồm các biến thể tối có hậu tố `.dark.svg`) và bảng tra đuôi tệp → icon trong `apps/desktop/src/renderer/src/shared/ui/FileTypeIcon.tsx` (phần con của `icon_theme.json`).

```text
MIT License

Copyright (c) 2020-22 Miguel Solorio

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## monaco-vim

- Nguồn: https://github.com/brijeshb42/monaco-vim
- Phiên bản: `0.4.4` (gói npm, dùng qua API công khai `initVimMode`, không chép mã; Vite đóng gói vào renderer)
- Giấy phép: MIT, Copyright (c) 2018 Brijesh Bittu; phần keymap Vim lấy từ CodeMirror (MIT). Bản đầy đủ trong gói (`LICENSE`, `LICENSE.codemirror.txt`) và nguyên văn MIT bên dưới.
- Dùng ở: `apps/desktop/src/renderer/src/features/editor/monaco.ts` — chế độ Vim của editor.

```text
The MIT License (MIT)

Copyright (c) 2018 Brijesh Bittu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## typescript-language-server và TypeScript

- Nguồn: https://github.com/typescript-language-server/typescript-language-server, https://github.com/microsoft/TypeScript
- Phiên bản: `6.1.0` và `5.9.3` (chạy thành tiến trình con, không sửa mã)
- Giấy phép: Apache-2.0 (typescript-language-server: Copyright (c) TypeFox và các tác giả; TypeScript: Copyright (c) Microsoft Corporation).
- Dùng ở: `apps/desktop/src/main/features/lsp/manager.ts` — định nghĩa, gợi ý, hover cho tệp TS/JS trong editor.

## Pyright

- Nguồn: https://github.com/microsoft/pyright
- Phiên bản: `1.1.414` (chạy `pyright-langserver` thành tiến trình con, không sửa mã)
- Giấy phép: MIT, Copyright (c) Microsoft Corporation.
- Dùng ở: `apps/desktop/src/main/features/lsp/manager.ts` — định nghĩa, gợi ý, hover cho tệp Python trong editor.

## xterm.js

- Nguồn: https://github.com/xtermjs/xterm.js
- Phiên bản: `@xterm/xterm` 6.0.0, `@xterm/addon-fit` 0.11.0, `@xterm/addon-search` 0.16.0, `@xterm/addon-web-links` 0.12.0 (dùng qua API công khai, không chép mã; Vite đóng gói vào renderer)
- Giấy phép: MIT, Copyright (c) 2017-2019 The xterm.js authors; Copyright (c) 2014-2016 SourceLair Private Company; Copyright (c) 2012-2013 Christopher Jeffrey.
- Dùng ở: `apps/desktop/src/renderer/src/features/terminal/TerminalPanel.tsx` — terminal tích hợp.

```text
MIT License

Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair, Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## node-pty

- Nguồn: https://github.com/microsoft/node-pty
- Phiên bản: `1.2.0-beta.18` (dùng qua API công khai, không chép mã; bản dựng N-API có sẵn trong gói)
- Giấy phép: MIT, Copyright (c) 2012-2015 Christopher Jeffrey, Copyright (c) 2016 Daniel Imms, Copyright (c) Microsoft Corporation.
- Dùng ở: `apps/desktop/src/main/features/terminal/manager.ts` — chạy shell cho terminal tích hợp.

## graspologic-native

- Nguồn: https://github.com/graspologic-org/graspologic-native (PyPI `graspologic-native`)
- Phiên bản: `1.3.1` (ghim trong `engine/uv.lock`; dùng qua API công khai, không chép mã; wheel `abi3` có phần mở rộng Rust biên dịch sẵn, đóng gói vào engine)
- Giấy phép: MIT, Copyright (c) Microsoft Corporation.
- Dùng ở: `engine/src/graphify/cluster.py` (`_native_leiden`) — phân cụm Leiden cho community, như graphify CLI khi cài kèm graspologic; thiếu gói thì lùi về Louvain của networkx.

## js-debug và debugpy (tải khi người dùng bấm "Tải về" trong bảng Gỡ lỗi, không đóng gói sẵn)

- js-debug: https://github.com/microsoft/vscode-js-debug, bản `js-debug-dap-v1.140.1` (MIT, Copyright (c) Microsoft Corporation). Chạy `dapDebugServer.js` bằng Node của Electron làm debug adapter cho Node.js.
- debugpy: https://github.com/microsoft/debugpy, bản `1.8.22` (wheel `py2.py3-none-any`, MIT, Copyright (c) Microsoft Corporation). Chạy `python -m debugpy.adapter` bằng Python của người dùng.
- Cả hai tải từ địa chỉ cố định, kiểm SHA-256 rồi giải nén vào thư mục dữ liệu của app (`debug-adapters/`); giấy phép đi kèm trong thư mục giải nén. Dùng ở `apps/desktop/src/main/features/debug/`.

## Yjs, y-monaco, y-protocols, ws

- Nguồn: https://github.com/yjs/yjs, https://github.com/yjs/y-monaco, https://github.com/yjs/y-protocols, https://github.com/websockets/ws
- Phiên bản: yjs `13.6.33`, y-monaco `0.1.6`, y-protocols `1.0.7`, ws `8.23.0` (dùng qua API công khai, không chép mã; Vite đóng gói vào renderer/main)
- Giấy phép: MIT (Yjs, y-monaco, y-protocols: Copyright (c) Kevin Jahns; ws: Copyright (c) Einar Otto Stangvik và các tác giả).
- Dùng ở: `apps/desktop/src/renderer/src/features/collab/collab.ts` (CRDT và con trỏ), `apps/desktop/src/main/features/collab/hub.ts` (WebSocket trong LAN).

```text
The MIT License (MIT)

Copyright (c) 2014 Kevin Jahns <kevin.jahns@pm.me> (yjs, y-monaco, y-protocols)
Copyright (c) 2011 Einar Otto Stangvik <einaros@gmail.com> (ws)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```


## React và React DOM

- Nguồn: https://github.com/facebook/react (`packages/react`, `packages/react-dom`)
- Phiên bản: `react` `19.3.1`, `react-dom` `19.3.1` (gói npm, Vite đóng gói vào renderer).
- Giấy phép: MIT, Copyright (c) Meta Platforms, Inc. and affiliates.
- Dùng ở: toàn bộ giao diện renderer trong `apps/desktop/src/renderer/src/`.

```text
MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## DOMPurify

- Nguồn: https://github.com/cure53/DOMPurify
- Phiên bản: `3.4.15` (phụ thuộc truyền tiếp của `monaco-editor` `0.57.0`, Vite đóng gói nguyên vẹn vào renderer).
- Giấy phép: kép `MPL-2.0 OR Apache-2.0` (`Copyright 2025 Dr.-Ing. Mario Heiderich, Cure53`); **NexGraph dùng theo Apache-2.0** (toàn văn Apache-2.0 tại `LICENSE` và mục Graphify ở trên; toàn văn MPL-2.0 cũng kèm tại `LICENSES/MPL-2.0.txt`).
- Dùng ở: làm sạch HTML nội bộ của trình soạn thảo Monaco (`monaco-editor`).

## react-markdown

- Nguồn: https://github.com/remarkjs/react-markdown
- Phiên bản: 10.1.0; MIT, Espen Hovlandsdal.
- Dùng ở: renderer chat — hiển thị Markdown với trích dẫn được xác minh.

The MIT License (MIT)

Copyright (c) Espen Hovlandsdal

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


## remark-gfm

- Nguồn: https://github.com/remarkjs/remark-gfm
- Phiên bản: 4.0.1; MIT, Titus Wormer.
- Dùng ở: renderer chat — bảng, danh sách và cú pháp GFM.

(The MIT License)

Copyright (c) Titus Wormer <tituswormer@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.


## electron-updater

- Nguồn: https://github.com/electron-userland/electron-builder (gói `electron-updater`)
- Phiên bản: 6.8.11; MIT, Loopline Systems.
- Dùng ở: main process — kiểm tra và cài bản cập nhật từ GitHub Releases trên Windows (`src/main/app/update/`). Kéo theo các thư viện MIT của chính gói (builder-util-runtime, fs-extra, js-yaml, lazy-val, lodash.escaperegexp, lodash.isequal, tiny-typed-emitter).

The MIT License (MIT)

Copyright (c) 2015 Loopline Systems

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## semver

- Nguồn: https://github.com/npm/node-semver
- Phiên bản: 7.8.5; ISC, Isaac Z. Schlueter và cộng sự.
- Dùng ở: main process — so phiên bản khi kiểm tra cập nhật.

The ISC License

Copyright (c) Isaac Z. Schlueter and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR
IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

## React Flow (@xyflow/react)

- Nguồn: https://github.com/xyflow/xyflow
- Phiên bản: `12.12.0` (gói npm `@xyflow/react`, kéo theo `@xyflow/system`; Vite đóng gói vào renderer).
- Giấy phép: MIT, Copyright (c) 2019-2025 webkid GmbH.
- Dùng ở: thẻ Graph (`features/graph/GraphCanvas.tsx`), thẻ Kiến trúc (`features/architecture/ArchitectureCanvas.tsx`) và thẻ Cơ sở dữ liệu (`features/database/`, không hiện dòng ghi công trên khung vẽ) của renderer.

```text
MIT License

Copyright (c) 2019-2025 webkid GmbH

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Sigma.js, Graphology, graphology-layout-forceatlas2

- Nguồn: https://github.com/jacomyal/sigma.js, https://github.com/graphology/graphology
- Phiên bản: `sigma` `3.0.3`; `graphology` `0.26.0`; `graphology-layout-forceatlas2` `0.10.1`; `graphology-types` `0.24.8` (chỉ kiểu, lúc build; Vite đóng gói vào renderer).
- Giấy phép: MIT. `sigma`: Copyright (C) 2013-2025, Alexis Jacomy, Guillaume Plique, Benoît Simard. `graphology`, `graphology-layout-forceatlas2`: Copyright (c) 2016-2021 Guillaume Plique (Yomguithereal); `graphology-types`: Copyright (c) 2020-2021 Guillaume Plique.
- Dùng ở: thẻ Bản đồ (`features/map/SigmaView.tsx`) — vẽ đồ thị WebGL và bố cục ForceAtlas2.

```text
The MIT License (MIT)

Copyright (C) 2013-2025, Alexis Jacomy, Guillaume Plique, Benoît Simard (sigma.js)
Copyright (c) 2016-2021 Guillaume Plique (Yomguithereal) (graphology)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## ELK (elkjs)

- Nguồn: https://github.com/kieler/elkjs
- Phiên bản: `0.12.0`.
- Giấy phép: kép EPL-2.0 hoặc GPL-3.0-or-later (`"license": "EPL-2.0 OR GPL-3.0-or-later"`); **NexGraph dùng theo EPL-2.0**. Gói được đóng nguyên vẹn, không sửa; mã nguồn công khai tại https://github.com/kieler/elkjs (theo điều 3.1(a) EPL-2.0). Bản văn EPL-2.0 đầy đủ lưu tại `LICENSES/EPL-2.0.txt` và chép nguyên văn bên dưới.
- Dùng ở: bố cục sơ đồ dạng lớp của thẻ Kiến trúc và chuỗi bước của thẻ Luồng (`features/architecture/layout/elk.worker.ts`, chạy trong Web Worker). Mermaid cũng kéo elkjs theo, xem mục Mermaid.

```text
Eclipse Public License - v 2.0

THE ACCOMPANYING PROGRAM IS PROVIDED UNDER THE TERMS OF THIS ECLIPSE
PUBLIC LICENSE ("AGREEMENT"). ANY USE, REPRODUCTION OR DISTRIBUTION OF
THE PROGRAM CONSTITUTES RECIPIENT'S ACCEPTANCE OF THIS AGREEMENT.

1. DEFINITIONS

"Contribution" means:

  a) in the case of the initial Contributor, the initial content
     Distributed under this Agreement, and

  b) in the case of each subsequent Contributor:
     i) changes to the Program, and
     ii) additions to the Program;

  where such changes and/or additions to the Program originate from
  and are Distributed by that particular Contributor. A Contribution
  "originates" from a Contributor if it was added to the Program by
  such Contributor itself or anyone acting on such Contributor's
  behalf. Contributions do not include changes or additions to the
  Program that are not Modified Works.

"Contributor" means any person or entity that Distributes the Program.

"Licensed Patents" mean patent claims licensable by a Contributor which
are necessarily infringed by the use or sale of its Contribution alone
or when combined with the Program.

"Program" means the Contributions Distributed in accordance with this
Agreement.

"Recipient" means anyone who receives the Program under this Agreement
or any Secondary License (as applicable), including Contributors.

"Derivative Works" shall mean any work, whether in Source Code or other
form, that is based on (or derived from) the Program and for which the
editorial revisions, annotations, elaborations, or other modifications
represent, as a whole, an original work of authorship.

"Modified Works" shall mean any work in Source Code or other form that
results from an addition to, deletion from, or modification of the
contents of the Program, including, for purposes of clarity any new file
in Source Code form that contains any contents of the Program. Modified
Works shall not include works that contain only declarations,
interfaces, types, classes, structures, or files of the Program solely
in each case in order to link to, bind by name, or subclass the Program
or Modified Works thereof.

"Distribute" means the acts of a) distributing or b) making available in
any manner that enables the transfer of a copy.

"Source Code" means the form of a Program preferred for making
modifications, including but not limited to software source code,
documentation source, and configuration files.

"Secondary License" means either the GNU General Public License, Version
2.0, or any later versions of that license, including any exceptions or
additional permissions as identified by the initial Contributor.

2. GRANT OF RIGHTS

  a) Subject to the terms of this Agreement, each Contributor hereby
     grants Recipient a non-exclusive, worldwide, royalty-free copyright
     license to reproduce, prepare Derivative Works of, publicly display,
     publicly perform, Distribute and sublicense the Contribution of such
     Contributor, if any, and such Derivative Works.

  b) Subject to the terms of this Agreement, each Contributor hereby
     grants Recipient a non-exclusive, worldwide, royalty-free patent license
     under Licensed Patents to make, use, sell, offer to sell, import and
     otherwise transfer the Contribution of such Contributor, if any, in
     Source Code or other form. This patent license shall apply to the
     combination of the Contribution and the Program if, at the time the
     Contribution is added by the Contributor, such addition of the
     Contribution causes such combination to be covered by the
     Licensed Patents. The patent license shall not apply to any other
     combinations which include the Contribution. No hardware per se is
     licensed hereunder.

  c) Recipient understands that although each Contributor grants the
     licenses to its Contributions set forth herein, no assurances are
     provided by any Contributor that the Program does not infringe the
     patent or other intellectual property rights of any other entity. Each
     Contributor disclaims any liability to Recipient for claims brought by
     any other entity based on infringement of intellectual property rights
     or otherwise. As a condition to exercising the rights and licenses
     granted hereunder, each Recipient hereby assumes sole responsibility to
     secure any other intellectual property rights needed, if any. For
     example, if a third party patent license is required to allow Recipient
     to Distribute the Program, it is Recipient's responsibility to acquire
     that license before distributing the Program.

  d) Each Contributor represents that to its knowledge it has sufficient
     copyright rights in its Contribution, if any, to grant the copyright
     license set forth in this Agreement.

  e) Notwithstanding the terms of any Secondary License, no Contributor
     makes additional grants to any Recipient (other than those set forth in
     this Agreement) as a result of such Recipient's receipt of the Program
     under the terms of a Secondary License (if permitted under the terms of
     Section 3).

3. REQUIREMENTS

3.1 If a Contributor Distributes the Program in any form, then:

  a) the Program must also be made available as Source Code, in accordance
     with section 3.2, and the Contributor must accompany the Program with a
     statement that the Source Code for the Program is available under this
     Agreement, and informs Recipients how to obtain it in a reasonable
     manner on or through a medium customarily used for software exchange;
     and

  b) the Contributor may Distribute the Program under a license different
     than this Agreement, provided that such license:
     i) effectively disclaims on behalf of all other Contributors all
        warranties and conditions, express and implied, including warranties or
        conditions of title and non-infringement, and implied warranties or
        conditions of merchantability and fitness for a particular purpose;
     ii) effectively excludes on behalf of all other Contributors all
        liability for damages, including direct, indirect, special, incidental
        and consequential damages, such as lost profits;
     iii) does not attempt to limit or alter the recipients' rights in the
        Source Code under section 3.2; and
     iv) requires any subsequent distribution of the Program by any party to
        be under a license that satisfies the requirements of this section 3.

3.2 When the Program is Distributed as Source Code:

  a) it must be made available under this Agreement, or if the Program (i)
     is combined with other material in a separate file or files made
     available under a Secondary License, and (ii) the initial Contributor
     attached to the Source Code the notice described in Exhibit A of this
     Agreement, then the Program may be made available under the terms of
     such Secondary Licenses, and

  b) a copy of this Agreement must be included with each copy of
     the Program.

3.3 Contributors may not remove or alter any copyright, patent,
trademark, attribution notices, disclaimers of warranty, or limitations
of liability ('notices') contained within the Program from any copy of
the Program which they Distribute, provided that Contributors may add
their own appropriate notices.

4. COMMERCIAL DISTRIBUTION

Commercial distributors of software may accept certain responsibilities
with respect to end users, business partners and the like. While this
license is intended to facilitate the commercial use of the Program, the
Contributor who includes the Program in a commercial product offering
should do so in a manner which does not create potential liability for
other Contributors. Therefore, if a Contributor includes the Program in
a commercial product offering, such Contributor ("Commercial
Contributor") hereby agrees to defend and indemnify every other
Contributor ("Indemnified Contributor") against any losses, damages and
costs (collectively "Losses") arising from claims, lawsuits and other
legal actions brought by a third party against the Indemnified
Contributor to the extent caused by the acts or omissions of such
Commercial Contributor in connection with its distribution of the
Program in a commercial product offering. The obligations in this
section do not apply to any claims or Losses relating to any actual or
alleged intellectual property infringement. In order to qualify, an
Indemnified Contributor must: a) promptly notify the Commercial
Contributor in writing of such claim, and b) allow the Commercial
Contributor to control, and cooperate with the Commercial Contributor
in, the defense and any related settlement negotiations. The Indemnified
Contributor may participate in any such claim at its own expense.

For example, a Contributor might include the Program in a commercial
product offering, Product X. That Contributor is then a Commercial
Contributor. If that Commercial Contributor then makes performance
claims, or offers warranties related to Product X, those performance
claims and warranties are such Commercial Contributor's responsibility
alone. Under this section, the Commercial Contributor would have to
defend claims against the other Contributors related to those
performance claims and warranties, and if a court requires any other
Contributor to pay any damages as a result, the Commercial Contributor
must pay those damages.

5. NO WARRANTY

EXCEPT AS EXPRESSLY SET FORTH IN THIS AGREEMENT, AND TO THE EXTENT
PERMITTED BY APPLICABLE LAW, THE PROGRAM IS PROVIDED ON AN "AS IS"
BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, EITHER EXPRESS OR
IMPLIED INCLUDING, WITHOUT LIMITATION, ANY WARRANTIES OR CONDITIONS OF
TITLE, NON-INFRINGEMENT, MERCHANTABILITY OR FITNESS FOR A PARTICULAR
PURPOSE. Each Recipient is solely responsible for determining the
appropriateness of using and distributing the Program and assumes all
risks associated with its exercise of rights under this Agreement,
including but not limited to the risks and costs of program errors,
compliance with applicable laws, damage to or loss of data, programs or
equipment, and unavailability or interruption of operations.

6. DISCLAIMER OF LIABILITY

EXCEPT AS EXPRESSLY SET FORTH IN THIS AGREEMENT, AND TO THE EXTENT
PERMITTED BY APPLICABLE LAW, NEITHER RECIPIENT NOR ANY CONTRIBUTORS
SHALL HAVE ANY LIABILITY FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING WITHOUT LIMITATION LOST
PROFITS), HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OR DISTRIBUTION OF THE PROGRAM OR THE
EXERCISE OF ANY RIGHTS GRANTED HEREUNDER, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGES.

7. GENERAL

If any provision of this Agreement is invalid or unenforceable under
applicable law, it shall not affect the validity or enforceability of
the remainder of the terms of this Agreement, and without further action
by the parties hereto, such provision shall be reformed to the minimum
extent necessary to make such provision valid and enforceable.

If Recipient institutes patent litigation against any entity (including
a cross-claim or counterclaim in a lawsuit) alleging that the Program
itself (excluding combinations of the Program with other software or
hardware) infringes such Recipient's patent(s), then such Recipient's
rights granted under Section 2(b) shall terminate as of the date such
litigation is filed.

All Recipient's rights under this Agreement shall terminate if it fails
to comply with any of the material terms or conditions of this Agreement
and does not cure such failure in a reasonable period of time after
becoming aware of such noncompliance. If all Recipient's rights under
this Agreement terminate, Recipient agrees to cease use and distribution
of the Program as soon as reasonably practicable. However, Recipient's
obligations under this Agreement and any licenses granted by Recipient
relating to the Program shall continue and survive.

Everyone is permitted to copy and distribute copies of this Agreement,
but in order to avoid inconsistency the Agreement is copyrighted and may
only be modified in the following manner. The Agreement Steward reserves
the right to publish new versions (including revisions) of this
Agreement from time to time. No one other than the Agreement Steward has
the right to modify this Agreement. The Eclipse Foundation is the
initial Agreement Steward. The Eclipse Foundation may assign the
responsibility to serve as the Agreement Steward to a suitable separate
entity. Each new version of the Agreement will be given a distinguishing
version number. The Program (including Contributions) may always be
Distributed subject to the version of the Agreement under which it was
received. In addition, after a new version of the Agreement is
published, Contributor may elect to Distribute the Program (including
its Contributions) under the new version.

Except as expressly stated in Sections 2(a) and 2(b) above, Recipient
receives no rights or licenses to the intellectual property of any
Contributor under this Agreement, whether expressly, by implication,
estoppel or otherwise. All rights in the Program not expressly granted
under this Agreement are reserved. Nothing in this Agreement is intended
to be enforceable by any entity that is not a Contributor or Recipient.
No third-party beneficiary rights are created under this Agreement.

Exhibit A - Form of Secondary Licenses Notice

"This Source Code may also be made available under the following
Secondary Licenses when the conditions for such availability set forth
in the Eclipse Public License, v. 2.0 are satisfied: GNU General Public
License v3.0 or later"
```

## diagram-design (chuẩn trình bày sơ đồ)

- Nguồn: https://github.com/cathrynlavery/diagram-design (Cathryn Lavery); trang giới thiệu https://diagramdesign.dev/
- Giấy phép: MIT (nguyên văn bên dưới).
- Cách dùng: thẻ **Cơ sở dữ liệu** và bản xuất Diagram Paper làm theo bộ quy tắc trình bày của dự án này (bảng màu một điểm nhấn, ngân sách số nút và cột, đường nối vuông góc bo góc, nhãn bản số bằng chữ). NexGraph không nhúng gói hay mã chạy của dự án nguồn; giấy phép được ghi ở đây để ghi công đúng nguồn và để giữ thông báo bản quyền nếu phần nào được dùng lại.
- Dùng ở: `apps/desktop/src/renderer/src/features/database/`, `engine/src/nexgraph_engine/analysis/export/db_html.py`.

```text
MIT License

Copyright (c) 2025 Cathryn Lavery

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## vis-network

- Nguồn: https://github.com/visjs/vis-network
- Phiên bản: `9.1.6` — tệp `vis-network-9.1.6.min.js` giữ nguyên byte so với bản phát hành (trang HTML có SRI, sửa tệp là script không chạy).
- Giấy phép: kép Apache-2.0 hoặc MIT (`"license": "(Apache-2.0 OR MIT)"` trong `package.json`); NexGraph dùng theo MIT. Giấy phép Apache-2.0 cùng nội dung chuẩn ở mục Graphify; bản gốc của gói là `LICENSE-APACHE-2.0`.
- Dùng ở: `apps/desktop/resources/graph-pages/vis-network-9.1.6.min.js` — trang đồ thị `.nexgraph/` nhúng offline (N1-D1).

Thông báo giấy phép kép nguyên văn trong bundle:

```text
/**
 * vis-network
 * https://visjs.github.io/vis-network/
 *
 * A dynamic, browser-based visualization library.
 *
 * @version 9.1.6
 * @date    2023-03-23T21:31:19.223Z
 *
 * @copyright (c) 2011-2017 Almende B.V, http://almende.com
 * @copyright (c) 2017-2019 visjs contributors, https://github.com/visjs
 *
 * @license
 * vis.js is dual licensed under both
 *
 *   1. The Apache 2.0 License
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 *   and
 *
 *   2. The MIT License
 *      http://opensource.org/licenses/MIT
 *
 * vis.js may be distributed under either license.
 */
```

Giấy phép MIT nguyên văn (`LICENSE-MIT` của gói 9.1.6):

```text
The MIT License (MIT)

Copyright (c) 2014-2017 Almende B.V.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## d3

- Nguồn: https://github.com/d3/d3
- Phiên bản: `7.9.2` (tệp `d3.v7.min.js`).
- Giấy phép: ISC. Nguyên văn:

```text
Copyright 2010-2026 Mike Bostock

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

- Dùng ở: `apps/desktop/resources/graph-pages/d3.v7.min.js` — trang cây `GRAPH_TREE.html` của đồ thị (N1-D1).

## Mermaid

- Nguồn: https://github.com/mermaid-js/mermaid
- Phiên bản: 11.17.2 (`apps/desktop/resources/graph-pages/mermaid-11.min.js`, tải từ `cdn.jsdelivr.net/npm/mermaid@11`), giấy phép MIT (Knut Sveidqvist). Dùng chung một bản duy nhất cho cả xem trước Markdown và trang Luồng gọi (đã loại bỏ bản npm trùng lặp 12.3.0 để giảm dung lượng bộ cài).
- Dùng ở: `apps/desktop/resources/graph-pages/mermaid-11.min.js` — nạp ngoại tuyến bởi `apps/desktop/src/renderer/src/features/viewers/MermaidBlock.tsx` (`mermaidLoader.ts`, `securityLevel: 'strict'`) cho xem trước Markdown trong editor và phục vụ ngoại tuyến qua `nxpage://` cho các trang `*-callflow.html`.

The MIT License (MIT)

Copyright (c) 2014 - 2022 Knut Sveidqvist

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.


## @fontsource/be-vietnam-pro

- Nguồn: https://github.com/bettergui/BeVietnamPro (đóng gói qua https://github.com/fontsource/font-files, thư mục `fonts/google/be-vietnam-pro`)
- Phiên bản: `5.3.0` (gói npm `@fontsource/be-vietnam-pro`, dùng qua CSS/font tĩnh cục bộ, không chép mã)
- Giấy phép: SIL Open Font License, Version 1.1 (`OFL-1.1`). Bản quyền: `Copyright 2021 The Be Vietnam Pro Project Authors (https://github.com/bettergui/BeVietnamPro)`.
- Dùng ở: `apps/desktop/src/renderer/src/main.tsx` và `apps/desktop/src/renderer/src/app/hosted/AgentView.tsx` — nạp phông chữ giao diện tiếng Việt ngoại tuyến (trọng lượng 400–700).

## @fontsource/jetbrains-mono

- Nguồn: https://github.com/JetBrains/JetBrainsMono (đóng gói qua https://github.com/fontsource/font-files, thư mục `fonts/google/jetbrains-mono`)
- Phiên bản: `5.3.0` (gói npm `@fontsource/jetbrains-mono`, dùng qua CSS/font tĩnh cục bộ, không chép mã)
- Giấy phép: SIL Open Font License, Version 1.1 (`OFL-1.1`). Bản quyền: `Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono)`.
- Dùng ở: `apps/desktop/src/renderer/src/main.tsx` và `apps/desktop/src/renderer/src/app/hosted/AgentView.tsx` — nạp phông chữ đơn rộng (monospace) cho trình soạn thảo mã nguồn ngoại tuyến (trọng lượng 400, 600).

Giấy phép SIL Open Font License, Version 1.1 nguyên văn (áp dụng chung cho `@fontsource/be-vietnam-pro` và `@fontsource/jetbrains-mono`):

```text
-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s) and clearly marked as such.

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the fonts or their derivatives.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE FONT SOFTWARE.
```

## ignore

- Nguồn: https://github.com/kaelzhang/node-ignore
- Phiên bản: `7.0.8` (gói npm `ignore`, dùng qua API công khai, không chép mã)
- Giấy phép: MIT. Dùng ở: `apps/desktop/src/main/features/agent/file-scope.ts` — lọc đường dẫn theo luật `.gitignore` khi trợ lý AI đọc/tìm tệp trong dự án.

Giấy phép MIT nguyên văn (`LICENSE-MIT`):

```text
Copyright (c) 2013 Kael Zhang <i@kael.me>, contributors
http://kael.me/

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
```

## pathspec và certifi (MPL-2.0)

Hai thư viện Python sau được đóng gói nguyên vẹn (không sửa đổi mã nguồn) vào bản đóng gói PyInstaller của engine theo giấy phép **Mozilla Public License, Version 2.0 (`MPL-2.0`)**. Theo điều 3.2 của MPL-2.0, mã nguồn tương ứng sẵn có công khai tại kho gốc của từng dự án và bản văn đầy đủ MPL-2.0 đi kèm bộ cài tại `LICENSES/MPL-2.0.txt`:

- **pathspec** — phiên bản `1.1.1`, nguồn: https://github.com/cpburnz/python-pathspec, tác giả: Caleb P. Burns (`Copyright (c) Caleb P. Burns`). Dùng ở `engine/src/nexgraph_engine/analysis/query/source_policy.py` và `engine/src/graphify/detect.py` để khớp mẫu `.gitignore` và danh sách loại trừ.
- **certifi** — phiên bản `2026.10.23`, nguồn: https://github.com/certifi/python-certifi, tác giả: Kenneth Reitz và cộng sự (gói chứng thư gốc CA của Mozilla trích từ `certdata.txt`). Dùng làm phụ thuộc TLS của `httpx`/`httpcore`.

Thông báo bản quyền nguyên văn của `certifi` (`certifi-2026.10.23.dist-info/licenses/LICENSE`):

```text
This package contains a modified version of ca-bundle.crt:

ca-bundle.crt -- Bundle of CA Root Certificates

This is a bundle of X.509 certificates of public Certificate Authorities
(CA). These were automatically extracted from Mozilla's root certificates
file (certdata.txt).  This file can be found in the mozilla source tree:
https://hg.mozilla.org/mozilla-central/file/tip/security/nss/lib/ckfw/builtins/certdata.txt
It contains the certificates in PEM format and therefore
can be directly used with curl / libcurl / php_curl, or with
an Apache+mod_ssl webserver for SSL client authentication.
Just configure this file as the SSLCACertificateFile.#

***** BEGIN LICENSE BLOCK *****
This Source Code Form is subject to the terms of the Mozilla Public License,
v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain
one at http://mozilla.org/MPL/2.0/.

***** END LICENSE BLOCK *****
@(#) $RCSfile: certdata.txt,v $ $Revision: 1.80 $ $Date: 2011/11/03 15:11:58 $
```

## neo4j (Python Driver)

- Nguồn: https://github.com/neo4j/neo4j-python-driver
- Phiên bản: `6.4.1` (đóng gói trong PyInstaller cho chức năng xuất đồ thị tùy chọn sang Neo4j của Graphify).
- Giấy phép: `Apache-2.0 AND Python-2.0`. Tệp `NOTICE.txt` nguyên văn (`neo4j-6.4.1.dist-info/licenses/NOTICE.txt`, chuyển tiếp theo Apache-2.0 §4(d) cả ở đây lẫn trong `NOTICE`):

```text
Neo4j
Copyright (c) Neo4j Sweden AB (referred to in this notice as "Neo4j") [https://neo4j.com]

This product includes software ("Software") developed by Neo4j
```

## tree-sitter-elixir

- Nguồn: https://github.com/elixir-lang/tree-sitter-elixir
- Phiên bản: `0.3.5` (đóng gói trong PyInstaller cho bộ trích xuất AST ngôn ngữ Elixir).
- Giấy phép: Apache-2.0 (và MIT cho tệp sinh bởi `tree-sitter-cli`). Tệp `NOTICE` nguyên văn (`tree_sitter_elixir-0.3.5.dist-info/licenses/NOTICE`, chuyển tiếp theo Apache-2.0 §4(d) cả ở đây lẫn trong `NOTICE`):

```text
LEGAL NOTICE INFORMATION
------------------------

All the files in this distribution are copyright to the terms below.

== All files in src/ except scanner.cc (generated by tree-sitter-cli)

Copyright (c) 2018-2021 Max Brunsfeld

The MIT License (MIT)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

== Some file fragments in test/corpus/

Copyright (c) 2021 Anantha Kumaran

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

== All other files

Copyright 2021 The Elixir Team

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

   http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

## ast-grep (`ast-grep-py`)

- Nguồn: https://github.com/ast-grep/ast-grep (bản Python `ast-grep-py` trên PyPI)
- Phiên bản: `0.51.3` (đóng gói trong PyInstaller; dùng làm thư viện đọc AST, chỉ gọi API tìm kiếm `find_all`, không ghi tệp).
- Giấy phép: MIT. Copyright (c) ast-grep contributors; xem `ast_grep_py-*.dist-info/licenses/LICENSE` trong môi trường đóng gói để đối chiếu nguyên văn.
- Dùng ở: `engine/src/nexgraph_engine/analysis/query/ast_search.py` (tìm kiếm AST qua HTTP/MCP) và luật YAML trong `engine/src/nexgraph_engine/analysis/prs/review.py`.

## PyAV (`av` 18.1.1) và FFmpeg 8.1.3 đóng kèm trong wheel

Mục này ghi đúng các thư viện native có trong wheel nhị phân PyAV 18.1.1 mà bộ cài H1 dùng cho chép lời audio/video (không phải chỉ metadata phân phối của gói PyPI).

- **PyAV (`av`)** 18.1.1: nguồn https://github.com/PyAV-Org/PyAV/tree/v18.1.1 · giấy phép BSD-3-Clause (`LICENSE.txt` trong `av-18.1.1.dist-info/licenses/`). Wheel macOS arm64 `av-18.1.1-cp311-abi3-macosx_14_0_arm64.whl` sha256 `bf001d2390ac0f7d58b252109e130b2042da0bdcd887c0e41425b96dd9859f32`; wheel Windows x64 `av-18.1.1-cp311-abi3-win_amd64.whl` sha256 `2f93f859e0705abe2958889ef08699db44a3ff11964e1bbe2a6beb95a680e248` (PyPI 18.1.1, tải 2026-12-18).
- **FFmpeg 8.1.3** đóng kèm hai wheel trên: nguồn https://github.com/FFmpeg/FFmpeg/tree/n8.1.3 (commit `23151b11c75aa44d9ab8db796a53c76acf00f6c0`, tarball https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz), build bởi PyAV tại https://github.com/PyAV-Org/pyav-ffmpeg/releases/tag/8.1.3-1.
- **Phiên bản & giấy phép thực của thư viện FFmpeg (đã dò chuỗi nhúng trong từng `.dylib`/`.dll` và đối chiếu configure của pyav-ffmpeg 8.1.3-1):** cả 7 thư viện lõi trên macOS arm64 và Windows x64 đều tự khai `LGPL version 3 or later`, tức **LGPL-3.0-or-later** (FFmpeg tự thân mặc định LGPL-2.1-or-later; build này bật `--enable-version3` nên chuyển lên LGPLv3+ — không phải LGPL-2.1+ như giả định ban đầu).
- **Thành phần GPL đi kèm (không phải LGPL):** wheel còn chứa `libx264.165.dylib` / `libx264-165-*.dll` (x264 commit `b35605ace3ddf7c1a5d67a2eb553f034aef41d55`, https://code.videolan.org/videolan/x264) và `libx265.217.dylib` / `libx265-02d87303*.dll` (x265 4.3, https://github.com/Multicorewareinc/x265/releases/tag/4.3). Cả hai là **GPL-2.0-or-later** (có giấy phép thương mại riêng). `libavcodec` liên kết trực tiếp cả hai trên cả hai nền tảng. `pyav-ffmpeg` có bản vá `patches/ffmpeg.patch` chuyển `libx264`/`libx265` từ `EXTERNAL_LIBRARY_GPL_LIST` sang `EXTERNAL_LIBRARY_VERSION3_LIST` để configure không bật GPL, nhưng điều đó không đổi giấy phép gốc của x264/x265. **Hệ quả:** bản phân phối wheel/bộ cài này mang thành phần GPL-2.0-or-later, không đáp ứng tiêu chí giấy phép sạch AGPL/GPL của dự án; cần chủ dự án quyết định thay build PyAV/FFmpeg không GPL hoặc chấp nhận ngoại lệ (xem báo cáo 2026-12-18).

### Thư viện native trong wheel macOS arm64 (thư mục `av/.dylibs/`)

| Tệp trong wheel | Phiên bản | Giấy phép |
|---|---|---|
| `libavcodec.62.28.103.dylib`, `libavdevice.62.3.103.dylib`, `libavfilter.11.14.103.dylib`, `libavformat.62.12.103.dylib`, `libavutil.60.26.103.dylib`, `libswresample.6.3.103.dylib`, `libswscale.9.5.103.dylib` | FFmpeg 8.1.3 | LGPL-3.0-or-later |
| `libx264.165.dylib` | x264 b35605a | GPL-2.0-or-later |
| `libx265.217.dylib` | x265 4.3 | GPL-2.0-or-later |
| `libSvtAv1Enc.4.3.0.dylib` | SVT-AV1 4.3.0 | BSD-3-Clause Clear |
| `libdav1d.7.dylib` | dav1d 1.5.4 | BSD-2-Clause |
| `libvmaf.3.dylib` | VMAF 3.2.1 | BSD-2-Clause-Patent |
| `libvpx.12.dylib` | libvpx 1.17.0 | BSD-3-Clause |
| `libopus.0.dylib` | opus 1.6.1 | BSD-3-Clause |
| `libwebp.7.2.0.dylib`, `libwebpmux.3.1.2.dylib`, `libsharpyuv.0.1.2.dylib` | libwebp 1.6.0 | BSD-3-Clause |

### Thư viện native trong wheel Windows x64 (thư mục `av.libs/`)

| Tệp trong wheel | Phiên bản | Giấy phép |
|---|---|---|
| `avcodec-62-*.dll`, `avdevice-62-*.dll`, `avfilter-11-*.dll`, `avformat-62-*.dll`, `avutil-60-*.dll`, `swresample-6-*.dll`, `swscale-9-*.dll` | FFmpeg 8.1.3 | LGPL-3.0-or-later |
| `libx264-165-*.dll` | x264 b35605a | GPL-2.0-or-later |
| `libx265-*.dll` | x265 4.3 | GPL-2.0-or-later |
| `libSvtAv1Enc-*.dll`, `libdav1d-*.dll`, `libvmaf-*.dll`, `libvpx-1-*.dll`, `libopus-0-*.dll`, `libwebp-*.dll`, `libwebpmux-*.dll`, `libsharpyuv-*.dll` | như bảng macOS | BSD (như trên) |
| `libvpl-*.dll` | oneVPL 2.17.0 | MIT |
| `libiconv-2-*.dll` (toolchain mingw-w64), `libgcc_s_seh-1-*.dll`, `libstdc++-6-*.dll`, `libwinpthread-1-*.dll`, `zlib1-*.dll` | runtime bổ trợ của toolchain | libiconv LGPL-2.1+; libgcc/libstdc++ GPL-3.0-or-later WITH GCC-exception-3.1; libwinpthread MIT; zlib Zlib |

Nguồn & giấy phép gốc của các thư viện codec: SVT-AV1 https://gitlab.com/AOMediaCodec/SVT-AV1/-/tree/v4.3.0 (`LICENSE.md`); dav1d https://code.videolan.org/videolan/dav1d/-/tree/1.5.4 (`COPYING`); VMAF https://github.com/Netflix/vmaf/tree/v3.2.1 (`LICENSE`); libvpx https://github.com/webmproject/libvpx/tree/v1.17.0; opus https://ftp.osuosl.org/pub/xiph/releases/opus/opus-1.6.1.tar.gz; libwebp https://github.com/webmproject/libwebp/tree/v1.6.0; x264 https://code.videolan.org/videolan/x264/-/tree/b35605ace3ddf7c1a5d67a2eb553f034aef41d55 (`COPYING`); x265 https://github.com/Multicorewareinc/x265/releases/tag/4.3 (`COPYING`); oneVPL https://github.com/intel/libvpl/tree/v2.17.0. Mã nguồn FFmpeg 8.1.3 và các bản vá/build script đầy đủ nằm tại các URL ở trên (PyAV-Org/pyav-ffmpeg `8.1.3-1`, FFmpeg `n8.1.3`).

### Giấy phép FFmpeg áp dụng cho binary: LGPL-3.0-or-later (toàn văn)

Văn bản gốc `COPYING.LGPLv3` của FFmpeg `n8.1.3`. Bản upstream mặc định LGPL-2.1-or-later nâng lên LGPLv3+ khi build `--enable-version3`; văn bản LGPL-2.1 đính kèm phía sau để tham chiếu (không phải giấy phép của binary đã build).

```text
GNU LESSER GENERAL PUBLIC LICENSE
                       Version 3, 29 June 2007

 Copyright (C) 2007 Free Software Foundation, Inc. <http://fsf.org/>
 Everyone is permitted to copy and distribute verbatim copies
 of this license document, but changing it is not allowed.


  This version of the GNU Lesser General Public License incorporates
the terms and conditions of version 3 of the GNU General Public
License, supplemented by the additional permissions listed below.

  0. Additional Definitions.

  As used herein, "this License" refers to version 3 of the GNU Lesser
General Public License, and the "GNU GPL" refers to version 3 of the GNU
General Public License.

  "The Library" refers to a covered work governed by this License,
other than an Application or a Combined Work as defined below.

  An "Application" is any work that makes use of an interface provided
by the Library, but which is not otherwise based on the Library.
Defining a subclass of a class defined by the Library is deemed a mode
of using an interface provided by the Library.

  A "Combined Work" is a work produced by combining or linking an
Application with the Library.  The particular version of the Library
with which the Combined Work was made is also called the "Linked
Version".

  The "Minimal Corresponding Source" for a Combined Work means the
Corresponding Source for the Combined Work, excluding any source code
for portions of the Combined Work that, considered in isolation, are
based on the Application, and not on the Linked Version.

  The "Corresponding Application Code" for a Combined Work means the
object code and/or source code for the Application, including any data
and utility programs needed for reproducing the Combined Work from the
Application, but excluding the System Libraries of the Combined Work.

  1. Exception to Section 3 of the GNU GPL.

  You may convey a covered work under sections 3 and 4 of this License
without being bound by section 3 of the GNU GPL.

  2. Conveying Modified Versions.

  If you modify a copy of the Library, and, in your modifications, a
facility refers to a function or data to be supplied by an Application
that uses the facility (other than as an argument passed when the
facility is invoked), then you may convey a copy of the modified
version:

   a) under this License, provided that you make a good faith effort to
   ensure that, in the event an Application does not supply the
   function or data, the facility still operates, and performs
   whatever part of its purpose remains meaningful, or

   b) under the GNU GPL, with none of the additional permissions of
   this License applicable to that copy.

  3. Object Code Incorporating Material from Library Header Files.

  The object code form of an Application may incorporate material from
a header file that is part of the Library.  You may convey such object
code under terms of your choice, provided that, if the incorporated
material is not limited to numerical parameters, data structure
layouts and accessors, or small macros, inline functions and templates
(ten or fewer lines in length), you do both of the following:

   a) Give prominent notice with each copy of the object code that the
   Library is used in it and that the Library and its use are
   covered by this License.

   b) Accompany the object code with a copy of the GNU GPL and this license
   document.

  4. Combined Works.

  You may convey a Combined Work under terms of your choice that,
taken together, effectively do not restrict modification of the
portions of the Library contained in the Combined Work and reverse
engineering for debugging such modifications, if you also do each of
the following:

   a) Give prominent notice with each copy of the Combined Work that
   the Library is used in it and that the Library and its use are
   covered by this License.

   b) Accompany the Combined Work with a copy of the GNU GPL and this license
   document.

   c) For a Combined Work that displays copyright notices during
   execution, include the copyright notice for the Library among
   these notices, as well as a reference directing the user to the
   copies of the GNU GPL and this license document.

   d) Do one of the following:

       0) Convey the Minimal Corresponding Source under the terms of this
       License, and the Corresponding Application Code in a form
       suitable for, and under terms that permit, the user to
       recombine or relink the Application with a modified version of
       the Linked Version to produce a modified Combined Work, in the
       manner specified by section 6 of the GNU GPL for conveying
       Corresponding Source.

       1) Use a suitable shared library mechanism for linking with the
       Library.  A suitable mechanism is one that (a) uses at run time
       a copy of the Library already present on the user's computer
       system, and (b) will operate properly with a modified version
       of the Library that is interface-compatible with the Linked
       Version.

   e) Provide Installation Information, but only if you would otherwise
   be required to provide such information under section 6 of the
   GNU GPL, and only to the extent that such information is
   necessary to install and execute a modified version of the
   Combined Work produced by recombining or relinking the
   Application with a modified version of the Linked Version. (If
   you use option 4d0, the Installation Information must accompany
   the Minimal Corresponding Source and Corresponding Application
   Code. If you use option 4d1, you must provide the Installation
   Information in the manner specified by section 6 of the GNU GPL
   for conveying Corresponding Source.)

  5. Combined Libraries.

  You may place library facilities that are a work based on the
Library side by side in a single library together with other library
facilities that are not Applications and are not covered by this
License, and convey such a combined library under terms of your
choice, if you do both of the following:

   a) Accompany the combined library with a copy of the same work based
   on the Library, uncombined with any other library facilities,
   conveyed under the terms of this License.

   b) Give prominent notice with the combined library that part of it
   is a work based on the Library, and explaining where to find the
   accompanying uncombined form of the same work.

  6. Revised Versions of the GNU Lesser General Public License.

  The Free Software Foundation may publish revised and/or new versions
of the GNU Lesser General Public License from time to time. Such new
versions will be similar in spirit to the present version, but may
differ in detail to address new problems or concerns.

  Each version is given a distinguishing version number. If the
Library as you received it specifies that a certain numbered version
of the GNU Lesser General Public License "or any later version"
applies to it, you have the option of following the terms and
conditions either of that published version or of any later version
published by the Free Software Foundation. If the Library as you
received it does not specify a version number of the GNU Lesser
General Public License, you may choose any version of the GNU Lesser
General Public License ever published by the Free Software Foundation.

  If the Library as you received it specifies that a proxy can decide
whether future versions of the GNU Lesser General Public License shall
apply, that proxy's public statement of acceptance of any version is
permanent authorization for you to choose that version for the
Library.
```

### Giấy phép LGPL-2.1-or-later gốc của FFmpeg (tham chiếu upstream, không áp dụng riêng cho binary build `--enable-version3`)

```text
GNU LESSER GENERAL PUBLIC LICENSE
                       Version 2.1, February 1999

 Copyright (C) 1991, 1999 Free Software Foundation, Inc.
 51 Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA
 Everyone is permitted to copy and distribute verbatim copies
 of this license document, but changing it is not allowed.

[This is the first released version of the Lesser GPL.  It also counts
 as the successor of the GNU Library Public License, version 2, hence
 the version number 2.1.]

                            Preamble

  The licenses for most software are designed to take away your
freedom to share and change it.  By contrast, the GNU General Public
Licenses are intended to guarantee your freedom to share and change
free software--to make sure the software is free for all its users.

  This license, the Lesser General Public License, applies to some
specially designated software packages--typically libraries--of the
Free Software Foundation and other authors who decide to use it.  You
can use it too, but we suggest you first think carefully about whether
this license or the ordinary General Public License is the better
strategy to use in any particular case, based on the explanations below.

  When we speak of free software, we are referring to freedom of use,
not price.  Our General Public Licenses are designed to make sure that
you have the freedom to distribute copies of free software (and charge
for this service if you wish); that you receive source code or can get
it if you want it; that you can change the software and use pieces of
it in new free programs; and that you are informed that you can do
these things.

  To protect your rights, we need to make restrictions that forbid
distributors to deny you these rights or to ask you to surrender these
rights.  These restrictions translate to certain responsibilities for
you if you distribute copies of the library or if you modify it.

  For example, if you distribute copies of the library, whether gratis
or for a fee, you must give the recipients all the rights that we gave
you.  You must make sure that they, too, receive or can get the source
code.  If you link other code with the library, you must provide
complete object files to the recipients, so that they can relink them
with the library after making changes to the library and recompiling
it.  And you must show them these terms so they know their rights.

  We protect your rights with a two-step method: (1) we copyright the
library, and (2) we offer you this license, which gives you legal
permission to copy, distribute and/or modify the library.

  To protect each distributor, we want to make it very clear that
there is no warranty for the free library.  Also, if the library is
modified by someone else and passed on, the recipients should know
that what they have is not the original version, so that the original
author's reputation will not be affected by problems that might be
introduced by others.

  Finally, software patents pose a constant threat to the existence of
any free program.  We wish to make sure that a company cannot
effectively restrict the users of a free program by obtaining a
restrictive license from a patent holder.  Therefore, we insist that
any patent license obtained for a version of the library must be
consistent with the full freedom of use specified in this license.

  Most GNU software, including some libraries, is covered by the
ordinary GNU General Public License.  This license, the GNU Lesser
General Public License, applies to certain designated libraries, and
is quite different from the ordinary General Public License.  We use
this license for certain libraries in order to permit linking those
libraries into non-free programs.

  When a program is linked with a library, whether statically or using
a shared library, the combination of the two is legally speaking a
combined work, a derivative of the original library.  The ordinary
General Public License therefore permits such linking only if the
entire combination fits its criteria of freedom.  The Lesser General
Public License permits more lax criteria for linking other code with
the library.

  We call this license the "Lesser" General Public License because it
does Less to protect the user's freedom than the ordinary General
Public License.  It also provides other free software developers Less
of an advantage over competing non-free programs.  These disadvantages
are the reason we use the ordinary General Public License for many
libraries.  However, the Lesser license provides advantages in certain
special circumstances.

  For example, on rare occasions, there may be a special need to
encourage the widest possible use of a certain library, so that it becomes
a de-facto standard.  To achieve this, non-free programs must be
allowed to use the library.  A more frequent case is that a free
library does the same job as widely used non-free libraries.  In this
case, there is little to gain by limiting the free library to free
software only, so we use the Lesser General Public License.

  In other cases, permission to use a particular library in non-free
programs enables a greater number of people to use a large body of
free software.  For example, permission to use the GNU C Library in
non-free programs enables many more people to use the whole GNU
operating system, as well as its variant, the GNU/Linux operating
system.

  Although the Lesser General Public License is Less protective of the
users' freedom, it does ensure that the user of a program that is
linked with the Library has the freedom and the wherewithal to run
that program using a modified version of the Library.

  The precise terms and conditions for copying, distribution and
modification follow.  Pay close attention to the difference between a
"work based on the library" and a "work that uses the library".  The
former contains code derived from the library, whereas the latter must
be combined with the library in order to run.

                  GNU LESSER GENERAL PUBLIC LICENSE
   TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION

  0. This License Agreement applies to any software library or other
program which contains a notice placed by the copyright holder or
other authorized party saying it may be distributed under the terms of
this Lesser General Public License (also called "this License").
Each licensee is addressed as "you".

  A "library" means a collection of software functions and/or data
prepared so as to be conveniently linked with application programs
(which use some of those functions and data) to form executables.

  The "Library", below, refers to any such software library or work
which has been distributed under these terms.  A "work based on the
Library" means either the Library or any derivative work under
copyright law: that is to say, a work containing the Library or a
portion of it, either verbatim or with modifications and/or translated
straightforwardly into another language.  (Hereinafter, translation is
included without limitation in the term "modification".)

  "Source code" for a work means the preferred form of the work for
making modifications to it.  For a library, complete source code means
all the source code for all modules it contains, plus any associated
interface definition files, plus the scripts used to control compilation
and installation of the library.

  Activities other than copying, distribution and modification are not
covered by this License; they are outside its scope.  The act of
running a program using the Library is not restricted, and output from
such a program is covered only if its contents constitute a work based
on the Library (independent of the use of the Library in a tool for
writing it).  Whether that is true depends on what the Library does
and what the program that uses the Library does.

  1. You may copy and distribute verbatim copies of the Library's
complete source code as you receive it, in any medium, provided that
you conspicuously and appropriately publish on each copy an
appropriate copyright notice and disclaimer of warranty; keep intact
all the notices that refer to this License and to the absence of any
warranty; and distribute a copy of this License along with the
Library.

  You may charge a fee for the physical act of transferring a copy,
and you may at your option offer warranty protection in exchange for a
fee.

  2. You may modify your copy or copies of the Library or any portion
of it, thus forming a work based on the Library, and copy and
distribute such modifications or work under the terms of Section 1
above, provided that you also meet all of these conditions:

    a) The modified work must itself be a software library.

    b) You must cause the files modified to carry prominent notices
    stating that you changed the files and the date of any change.

    c) You must cause the whole of the work to be licensed at no
    charge to all third parties under the terms of this License.

    d) If a facility in the modified Library refers to a function or a
    table of data to be supplied by an application program that uses
    the facility, other than as an argument passed when the facility
    is invoked, then you must make a good faith effort to ensure that,
    in the event an application does not supply such function or
    table, the facility still operates, and performs whatever part of
    its purpose remains meaningful.

    (For example, a function in a library to compute square roots has
    a purpose that is entirely well-defined independent of the
    application.  Therefore, Subsection 2d requires that any
    application-supplied function or table used by this function must
    be optional: if the application does not supply it, the square
    root function must still compute square roots.)

These requirements apply to the modified work as a whole.  If
identifiable sections of that work are not derived from the Library,
and can be reasonably considered independent and separate works in
themselves, then this License, and its terms, do not apply to those
sections when you distribute them as separate works.  But when you
distribute the same sections as part of a whole which is a work based
on the Library, the distribution of the whole must be on the terms of
this License, whose permissions for other licensees extend to the
entire whole, and thus to each and every part regardless of who wrote
it.

Thus, it is not the intent of this section to claim rights or contest
your rights to work written entirely by you; rather, the intent is to
exercise the right to control the distribution of derivative or
collective works based on the Library.

In addition, mere aggregation of another work not based on the Library
with the Library (or with a work based on the Library) on a volume of
a storage or distribution medium does not bring the other work under
the scope of this License.

  3. You may opt to apply the terms of the ordinary GNU General Public
License instead of this License to a given copy of the Library.  To do
this, you must alter all the notices that refer to this License, so
that they refer to the ordinary GNU General Public License, version 2,
instead of to this License.  (If a newer version than version 2 of the
ordinary GNU General Public License has appeared, then you can specify
that version instead if you wish.)  Do not make any other change in
these notices.

  Once this change is made in a given copy, it is irreversible for
that copy, so the ordinary GNU General Public License applies to all
subsequent copies and derivative works made from that copy.

  This option is useful when you wish to copy part of the code of
the Library into a program that is not a library.

  4. You may copy and distribute the Library (or a portion or
derivative of it, under Section 2) in object code or executable form
under the terms of Sections 1 and 2 above provided that you accompany
it with the complete corresponding machine-readable source code, which
must be distributed under the terms of Sections 1 and 2 above on a
medium customarily used for software interchange.

  If distribution of object code is made by offering access to copy
from a designated place, then offering equivalent access to copy the
source code from the same place satisfies the requirement to
distribute the source code, even though third parties are not
compelled to copy the source along with the object code.

  5. A program that contains no derivative of any portion of the
Library, but is designed to work with the Library by being compiled or
linked with it, is called a "work that uses the Library".  Such a
work, in isolation, is not a derivative work of the Library, and
therefore falls outside the scope of this License.

  However, linking a "work that uses the Library" with the Library
creates an executable that is a derivative of the Library (because it
contains portions of the Library), rather than a "work that uses the
library".  The executable is therefore covered by this License.
Section 6 states terms for distribution of such executables.

  When a "work that uses the Library" uses material from a header file
that is part of the Library, the object code for the work may be a
derivative work of the Library even though the source code is not.
Whether this is true is especially significant if the work can be
linked without the Library, or if the work is itself a library.  The
threshold for this to be true is not precisely defined by law.

  If such an object file uses only numerical parameters, data
structure layouts and accessors, and small macros and small inline
functions (ten lines or less in length), then the use of the object
file is unrestricted, regardless of whether it is legally a derivative
work.  (Executables containing this object code plus portions of the
Library will still fall under Section 6.)

  Otherwise, if the work is a derivative of the Library, you may
distribute the object code for the work under the terms of Section 6.
Any executables containing that work also fall under Section 6,
whether or not they are linked directly with the Library itself.

  6. As an exception to the Sections above, you may also combine or
link a "work that uses the Library" with the Library to produce a
work containing portions of the Library, and distribute that work
under terms of your choice, provided that the terms permit
modification of the work for the customer's own use and reverse
engineering for debugging such modifications.

  You must give prominent notice with each copy of the work that the
Library is used in it and that the Library and its use are covered by
this License.  You must supply a copy of this License.  If the work
during execution displays copyright notices, you must include the
copyright notice for the Library among them, as well as a reference
directing the user to the copy of this License.  Also, you must do one
of these things:

    a) Accompany the work with the complete corresponding
    machine-readable source code for the Library including whatever
    changes were used in the work (which must be distributed under
    Sections 1 and 2 above); and, if the work is an executable linked
    with the Library, with the complete machine-readable "work that
    uses the Library", as object code and/or source code, so that the
    user can modify the Library and then relink to produce a modified
    executable containing the modified Library.  (It is understood
    that the user who changes the contents of definitions files in the
    Library will not necessarily be able to recompile the application
    to use the modified definitions.)

    b) Use a suitable shared library mechanism for linking with the
    Library.  A suitable mechanism is one that (1) uses at run time a
    copy of the library already present on the user's computer system,
    rather than copying library functions into the executable, and (2)
    will operate properly with a modified version of the library, if
    the user installs one, as long as the modified version is
    interface-compatible with the version that the work was made with.

    c) Accompany the work with a written offer, valid for at
    least three years, to give the same user the materials
    specified in Subsection 6a, above, for a charge no more
    than the cost of performing this distribution.

    d) If distribution of the work is made by offering access to copy
    from a designated place, offer equivalent access to copy the above
    specified materials from the same place.

    e) Verify that the user has already received a copy of these
    materials or that you have already sent this user a copy.

  For an executable, the required form of the "work that uses the
Library" must include any data and utility programs needed for
reproducing the executable from it.  However, as a special exception,
the materials to be distributed need not include anything that is
normally distributed (in either source or binary form) with the major
components (compiler, kernel, and so on) of the operating system on
which the executable runs, unless that component itself accompanies
the executable.

  It may happen that this requirement contradicts the license
restrictions of other proprietary libraries that do not normally
accompany the operating system.  Such a contradiction means you cannot
use both them and the Library together in an executable that you
distribute.

  7. You may place library facilities that are a work based on the
Library side-by-side in a single library together with other library
facilities not covered by this License, and distribute such a combined
library, provided that the separate distribution of the work based on
the Library and of the other library facilities is otherwise
permitted, and provided that you do these two things:

    a) Accompany the combined library with a copy of the same work
    based on the Library, uncombined with any other library
    facilities.  This must be distributed under the terms of the
    Sections above.

    b) Give prominent notice with the combined library of the fact
    that part of it is a work based on the Library, and explaining
    where to find the accompanying uncombined form of the same work.

  8. You may not copy, modify, sublicense, link with, or distribute
the Library except as expressly provided under this License.  Any
attempt otherwise to copy, modify, sublicense, link with, or
distribute the Library is void, and will automatically terminate your
rights under this License.  However, parties who have received copies,
or rights, from you under this License will not have their licenses
terminated so long as such parties remain in full compliance.

  9. You are not required to accept this License, since you have not
signed it.  However, nothing else grants you permission to modify or
distribute the Library or its derivative works.  These actions are
prohibited by law if you do not accept this License.  Therefore, by
modifying or distributing the Library (or any work based on the
Library), you indicate your acceptance of this License to do so, and
all its terms and conditions for copying, distributing or modifying
the Library or works based on it.

  10. Each time you redistribute the Library (or any work based on the
Library), the recipient automatically receives a license from the
original licensor to copy, distribute, link with or modify the Library
subject to these terms and conditions.  You may not impose any further
restrictions on the recipients' exercise of the rights granted herein.
You are not responsible for enforcing compliance by third parties with
this License.

  11. If, as a consequence of a court judgment or allegation of patent
infringement or for any other reason (not limited to patent issues),
conditions are imposed on you (whether by court order, agreement or
otherwise) that contradict the conditions of this License, they do not
excuse you from the conditions of this License.  If you cannot
distribute so as to satisfy simultaneously your obligations under this
License and any other pertinent obligations, then as a consequence you
may not distribute the Library at all.  For example, if a patent
license would not permit royalty-free redistribution of the Library by
all those who receive copies directly or indirectly through you, then
the only way you could satisfy both it and this License would be to
refrain entirely from distribution of the Library.

If any portion of this section is held invalid or unenforceable under any
particular circumstance, the balance of the section is intended to apply,
and the section as a whole is intended to apply in other circumstances.

It is not the purpose of this section to induce you to infringe any
patents or other property right claims or to contest validity of any
such claims; this section has the sole purpose of protecting the
integrity of the free software distribution system which is
implemented by public license practices.  Many people have made
generous contributions to the wide range of software distributed
through that system in reliance on consistent application of that
system; it is up to the author/donor to decide if he or she is willing
to distribute software through any other system and a licensee cannot
impose that choice.

This section is intended to make thoroughly clear what is believed to
be a consequence of the rest of this License.

  12. If the distribution and/or use of the Library is restricted in
certain countries either by patents or by copyrighted interfaces, the
original copyright holder who places the Library under this License may add
an explicit geographical distribution limitation excluding those countries,
so that distribution is permitted only in or among countries not thus
excluded.  In such case, this License incorporates the limitation as if
written in the body of this License.

  13. The Free Software Foundation may publish revised and/or new
versions of the Lesser General Public License from time to time.
Such new versions will be similar in spirit to the present version,
but may differ in detail to address new problems or concerns.

Each version is given a distinguishing version number.  If the Library
specifies a version number of this License which applies to it and
"any later version", you have the option of following the terms and
conditions either of that version or of any later version published by
the Free Software Foundation.  If the Library does not specify a
license version number, you may choose any version ever published by
the Free Software Foundation.

  14. If you wish to incorporate parts of the Library into other free
programs whose distribution conditions are incompatible with these,
write to the author to ask for permission.  For software which is
copyrighted by the Free Software Foundation, write to the Free
Software Foundation; we sometimes make exceptions for this.  Our
decision will be guided by the two goals of preserving the free status
of all derivatives of our free software and of promoting the sharing
and reuse of software generally.

                            NO WARRANTY

  15. BECAUSE THE LIBRARY IS LICENSED FREE OF CHARGE, THERE IS NO
WARRANTY FOR THE LIBRARY, TO THE EXTENT PERMITTED BY APPLICABLE LAW.
EXCEPT WHEN OTHERWISE STATED IN WRITING THE COPYRIGHT HOLDERS AND/OR
OTHER PARTIES PROVIDE THE LIBRARY "AS IS" WITHOUT WARRANTY OF ANY
KIND, EITHER EXPRESSED OR IMPLIED, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
PURPOSE.  THE ENTIRE RISK AS TO THE QUALITY AND PERFORMANCE OF THE
LIBRARY IS WITH YOU.  SHOULD THE LIBRARY PROVE DEFECTIVE, YOU ASSUME
THE COST OF ALL NECESSARY SERVICING, REPAIR OR CORRECTION.

  16. IN NO EVENT UNLESS REQUIRED BY APPLICABLE LAW OR AGREED TO IN
WRITING WILL ANY COPYRIGHT HOLDER, OR ANY OTHER PARTY WHO MAY MODIFY
AND/OR REDISTRIBUTE THE LIBRARY AS PERMITTED ABOVE, BE LIABLE TO YOU
FOR DAMAGES, INCLUDING ANY GENERAL, SPECIAL, INCIDENTAL OR
CONSEQUENTIAL DAMAGES ARISING OUT OF THE USE OR INABILITY TO USE THE
LIBRARY (INCLUDING BUT NOT LIMITED TO LOSS OF DATA OR DATA BEING
RENDERED INACCURATE OR LOSSES SUSTAINED BY YOU OR THIRD PARTIES OR A
FAILURE OF THE LIBRARY TO OPERATE WITH ANY OTHER SOFTWARE), EVEN IF
SUCH HOLDER OR OTHER PARTY HAS BEEN ADVISED OF THE POSSIBILITY OF SUCH
DAMAGES.

                     END OF TERMS AND CONDITIONS

           How to Apply These Terms to Your New Libraries

  If you develop a new library, and you want it to be of the greatest
possible use to the public, we recommend making it free software that
everyone can redistribute and change.  You can do so by permitting
redistribution under these terms (or, alternatively, under the terms of the
ordinary General Public License).

  To apply these terms, attach the following notices to the library.  It is
safest to attach them to the start of each source file to most effectively
convey the exclusion of warranty; and each file should have at least the
"copyright" line and a pointer to where the full notice is found.

    <one line to give the library's name and a brief idea of what it does.>
    Copyright (C) <year>  <name of author>

    This library is free software; you can redistribute it and/or
    modify it under the terms of the GNU Lesser General Public
    License as published by the Free Software Foundation; either
    version 2.1 of the License, or (at your option) any later version.

    This library is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
    Lesser General Public License for more details.

    You should have received a copy of the GNU Lesser General Public
    License along with this library; if not, write to the Free Software
    Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA

Also add information on how to contact you by electronic and paper mail.

You should also get your employer (if you work as a programmer) or your
school, if any, to sign a "copyright disclaimer" for the library, if
necessary.  Here is a sample; alter the names:

  Yoyodyne, Inc., hereby disclaims all copyright interest in the
  library `Frob' (a library for tweaking knobs) written by James Random Hacker.

  <signature of Ty Coon>, 1 April 1990
  Ty Coon, President of Vice

That's all there is to it!
```

### Giấy phép GPL-2.0-or-later của x264 và x265 (toàn văn)

Văn bản gốc `COPYING.GPLv2` của FFmpeg `n8.1.3`, khớp `COPYING` của x264 (b35605a) và x265 4.3; x264/x265 cũng có giấy phép thương mại riêng từ chủ dự án. Binary `libx264`/`libx265` được liên kết bởi FFmpeg trong wheel như nêu trên.

```text
GNU GENERAL PUBLIC LICENSE
                       Version 2, June 1991

 Copyright (C) 1989, 1991 Free Software Foundation, Inc.,
 51 Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA
 Everyone is permitted to copy and distribute verbatim copies
 of this license document, but changing it is not allowed.

                            Preamble

  The licenses for most software are designed to take away your
freedom to share and change it.  By contrast, the GNU General Public
License is intended to guarantee your freedom to share and change free
software--to make sure the software is free for all its users.  This
General Public License applies to most of the Free Software
Foundation's software and to any other program whose authors commit to
using it.  (Some other Free Software Foundation software is covered by
the GNU Lesser General Public License instead.)  You can apply it to
your programs, too.

  When we speak of free software, we are referring to freedom, not
price.  Our General Public Licenses are designed to make sure that you
have the freedom to distribute copies of free software (and charge for
this service if you wish), that you receive source code or can get it
if you want it, that you can change the software or use pieces of it
in new free programs; and that you know you can do these things.

  To protect your rights, we need to make restrictions that forbid
anyone to deny you these rights or to ask you to surrender the rights.
These restrictions translate to certain responsibilities for you if you
distribute copies of the software, or if you modify it.

  For example, if you distribute copies of such a program, whether
gratis or for a fee, you must give the recipients all the rights that
you have.  You must make sure that they, too, receive or can get the
source code.  And you must show them these terms so they know their
rights.

  We protect your rights with two steps: (1) copyright the software, and
(2) offer you this license which gives you legal permission to copy,
distribute and/or modify the software.

  Also, for each author's protection and ours, we want to make certain
that everyone understands that there is no warranty for this free
software.  If the software is modified by someone else and passed on, we
want its recipients to know that what they have is not the original, so
that any problems introduced by others will not reflect on the original
authors' reputations.

  Finally, any free program is threatened constantly by software
patents.  We wish to avoid the danger that redistributors of a free
program will individually obtain patent licenses, in effect making the
program proprietary.  To prevent this, we have made it clear that any
patent must be licensed for everyone's free use or not licensed at all.

  The precise terms and conditions for copying, distribution and
modification follow.

                    GNU GENERAL PUBLIC LICENSE
   TERMS AND CONDITIONS FOR COPYING, DISTRIBUTION AND MODIFICATION

  0. This License applies to any program or other work which contains
a notice placed by the copyright holder saying it may be distributed
under the terms of this General Public License.  The "Program", below,
refers to any such program or work, and a "work based on the Program"
means either the Program or any derivative work under copyright law:
that is to say, a work containing the Program or a portion of it,
either verbatim or with modifications and/or translated into another
language.  (Hereinafter, translation is included without limitation in
the term "modification".)  Each licensee is addressed as "you".

Activities other than copying, distribution and modification are not
covered by this License; they are outside its scope.  The act of
running the Program is not restricted, and the output from the Program
is covered only if its contents constitute a work based on the
Program (independent of having been made by running the Program).
Whether that is true depends on what the Program does.

  1. You may copy and distribute verbatim copies of the Program's
source code as you receive it, in any medium, provided that you
conspicuously and appropriately publish on each copy an appropriate
copyright notice and disclaimer of warranty; keep intact all the
notices that refer to this License and to the absence of any warranty;
and give any other recipients of the Program a copy of this License
along with the Program.

You may charge a fee for the physical act of transferring a copy, and
you may at your option offer warranty protection in exchange for a fee.

  2. You may modify your copy or copies of the Program or any portion
of it, thus forming a work based on the Program, and copy and
distribute such modifications or work under the terms of Section 1
above, provided that you also meet all of these conditions:

    a) You must cause the modified files to carry prominent notices
    stating that you changed the files and the date of any change.

    b) You must cause any work that you distribute or publish, that in
    whole or in part contains or is derived from the Program or any
    part thereof, to be licensed as a whole at no charge to all third
    parties under the terms of this License.

    c) If the modified program normally reads commands interactively
    when run, you must cause it, when started running for such
    interactive use in the most ordinary way, to print or display an
    announcement including an appropriate copyright notice and a
    notice that there is no warranty (or else, saying that you provide
    a warranty) and that users may redistribute the program under
    these conditions, and telling the user how to view a copy of this
    License.  (Exception: if the Program itself is interactive but
    does not normally print such an announcement, your work based on
    the Program is not required to print an announcement.)

These requirements apply to the modified work as a whole.  If
identifiable sections of that work are not derived from the Program,
and can be reasonably considered independent and separate works in
themselves, then this License, and its terms, do not apply to those
sections when you distribute them as separate works.  But when you
distribute the same sections as part of a whole which is a work based
on the Program, the distribution of the whole must be on the terms of
this License, whose permissions for other licensees extend to the
entire whole, and thus to each and every part regardless of who wrote it.

Thus, it is not the intent of this section to claim rights or contest
your rights to work written entirely by you; rather, the intent is to
exercise the right to control the distribution of derivative or
collective works based on the Program.

In addition, mere aggregation of another work not based on the Program
with the Program (or with a work based on the Program) on a volume of
a storage or distribution medium does not bring the other work under
the scope of this License.

  3. You may copy and distribute the Program (or a work based on it,
under Section 2) in object code or executable form under the terms of
Sections 1 and 2 above provided that you also do one of the following:

    a) Accompany it with the complete corresponding machine-readable
    source code, which must be distributed under the terms of Sections
    1 and 2 above on a medium customarily used for software interchange; or,

    b) Accompany it with a written offer, valid for at least three
    years, to give any third party, for a charge no more than your
    cost of physically performing source distribution, a complete
    machine-readable copy of the corresponding source code, to be
    distributed under the terms of Sections 1 and 2 above on a medium
    customarily used for software interchange; or,

    c) Accompany it with the information you received as to the offer
    to distribute corresponding source code.  (This alternative is
    allowed only for noncommercial distribution and only if you
    received the program in object code or executable form with such
    an offer, in accord with Subsection b above.)

The source code for a work means the preferred form of the work for
making modifications to it.  For an executable work, complete source
code means all the source code for all modules it contains, plus any
associated interface definition files, plus the scripts used to
control compilation and installation of the executable.  However, as a
special exception, the source code distributed need not include
anything that is normally distributed (in either source or binary
form) with the major components (compiler, kernel, and so on) of the
operating system on which the executable runs, unless that component
itself accompanies the executable.

If distribution of executable or object code is made by offering
access to copy from a designated place, then offering equivalent
access to copy the source code from the same place counts as
distribution of the source code, even though third parties are not
compelled to copy the source along with the object code.

  4. You may not copy, modify, sublicense, or distribute the Program
except as expressly provided under this License.  Any attempt
otherwise to copy, modify, sublicense or distribute the Program is
void, and will automatically terminate your rights under this License.
However, parties who have received copies, or rights, from you under
this License will not have their licenses terminated so long as such
parties remain in full compliance.

  5. You are not required to accept this License, since you have not
signed it.  However, nothing else grants you permission to modify or
distribute the Program or its derivative works.  These actions are
prohibited by law if you do not accept this License.  Therefore, by
modifying or distributing the Program (or any work based on the
Program), you indicate your acceptance of this License to do so, and
all its terms and conditions for copying, distributing or modifying
the Program or works based on it.

  6. Each time you redistribute the Program (or any work based on the
Program), the recipient automatically receives a license from the
original licensor to copy, distribute or modify the Program subject to
these terms and conditions.  You may not impose any further
restrictions on the recipients' exercise of the rights granted herein.
You are not responsible for enforcing compliance by third parties to
this License.

  7. If, as a consequence of a court judgment or allegation of patent
infringement or for any other reason (not limited to patent issues),
conditions are imposed on you (whether by court order, agreement or
otherwise) that contradict the conditions of this License, they do not
excuse you from the conditions of this License.  If you cannot
distribute so as to satisfy simultaneously your obligations under this
License and any other pertinent obligations, then as a consequence you
may not distribute the Program at all.  For example, if a patent
license would not permit royalty-free redistribution of the Program by
all those who receive copies directly or indirectly through you, then
the only way you could satisfy both it and this License would be to
refrain entirely from distribution of the Program.

If any portion of this section is held invalid or unenforceable under
any particular circumstance, the balance of the section is intended to
apply and the section as a whole is intended to apply in other
circumstances.

It is not the purpose of this section to induce you to infringe any
patents or other property right claims or to contest validity of any
such claims; this section has the sole purpose of protecting the
integrity of the free software distribution system, which is
implemented by public license practices.  Many people have made
generous contributions to the wide range of software distributed
through that system in reliance on consistent application of that
system; it is up to the author/donor to decide if he or she is willing
to distribute software through any other system and a licensee cannot
impose that choice.

This section is intended to make thoroughly clear what is believed to
be a consequence of the rest of this License.

  8. If the distribution and/or use of the Program is restricted in
certain countries either by patents or by copyrighted interfaces, the
original copyright holder who places the Program under this License
may add an explicit geographical distribution limitation excluding
those countries, so that distribution is permitted only in or among
countries not thus excluded.  In such case, this License incorporates
the limitation as if written in the body of this License.

  9. The Free Software Foundation may publish revised and/or new versions
of the General Public License from time to time.  Such new versions will
be similar in spirit to the present version, but may differ in detail to
address new problems or concerns.

Each version is given a distinguishing version number.  If the Program
specifies a version number of this License which applies to it and "any
later version", you have the option of following the terms and conditions
either of that version or of any later version published by the Free
Software Foundation.  If the Program does not specify a version number of
this License, you may choose any version ever published by the Free Software
Foundation.

  10. If you wish to incorporate parts of the Program into other free
programs whose distribution conditions are different, write to the author
to ask for permission.  For software which is copyrighted by the Free
Software Foundation, write to the Free Software Foundation; we sometimes
make exceptions for this.  Our decision will be guided by the two goals
of preserving the free status of all derivatives of our free software and
of promoting the sharing and reuse of software generally.

                            NO WARRANTY

  11. BECAUSE THE PROGRAM IS LICENSED FREE OF CHARGE, THERE IS NO WARRANTY
FOR THE PROGRAM, TO THE EXTENT PERMITTED BY APPLICABLE LAW.  EXCEPT WHEN
OTHERWISE STATED IN WRITING THE COPYRIGHT HOLDERS AND/OR OTHER PARTIES
PROVIDE THE PROGRAM "AS IS" WITHOUT WARRANTY OF ANY KIND, EITHER EXPRESSED
OR IMPLIED, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE.  THE ENTIRE RISK AS
TO THE QUALITY AND PERFORMANCE OF THE PROGRAM IS WITH YOU.  SHOULD THE
PROGRAM PROVE DEFECTIVE, YOU ASSUME THE COST OF ALL NECESSARY SERVICING,
REPAIR OR CORRECTION.

  12. IN NO EVENT UNLESS REQUIRED BY APPLICABLE LAW OR AGREED TO IN WRITING
WILL ANY COPYRIGHT HOLDER, OR ANY OTHER PARTY WHO MAY MODIFY AND/OR
REDISTRIBUTE THE PROGRAM AS PERMITTED ABOVE, BE LIABLE TO YOU FOR DAMAGES,
INCLUDING ANY GENERAL, SPECIAL, INCIDENTAL OR CONSEQUENTIAL DAMAGES ARISING
OUT OF THE USE OR INABILITY TO USE THE PROGRAM (INCLUDING BUT NOT LIMITED
TO LOSS OF DATA OR DATA BEING RENDERED INACCURATE OR LOSSES SUSTAINED BY
YOU OR THIRD PARTIES OR A FAILURE OF THE PROGRAM TO OPERATE WITH ANY OTHER
PROGRAMS), EVEN IF SUCH HOLDER OR OTHER PARTY HAS BEEN ADVISED OF THE
POSSIBILITY OF SUCH DAMAGES.

                     END OF TERMS AND CONDITIONS

            How to Apply These Terms to Your New Programs

  If you develop a new program, and you want it to be of the greatest
possible use to the public, the best way to achieve this is to make it
free software which everyone can redistribute and change under these terms.

  To do so, attach the following notices to the program.  It is safest
to attach them to the start of each source file to most effectively
convey the exclusion of warranty; and each file should have at least
the "copyright" line and a pointer to where the full notice is found.

    <one line to give the program's name and a brief idea of what it does.>
    Copyright (C) <year>  <name of author>

    This program is free software; you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation; either version 2 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License along
    with this program; if not, write to the Free Software Foundation, Inc.,
    51 Franklin Street, Fifth Floor, Boston, MA 02110-1301 USA.

Also add information on how to contact you by electronic and paper mail.

If the program is interactive, make it output a short notice like this
when it starts in an interactive mode:

    Gnomovision version 69, Copyright (C) year name of author
    Gnomovision comes with ABSOLUTELY NO WARRANTY; for details type `show w'.
    This is free software, and you are welcome to redistribute it
    under certain conditions; type `show c' for details.

The hypothetical commands `show w' and `show c' should show the appropriate
parts of the General Public License.  Of course, the commands you use may
be called something other than `show w' and `show c'; they could even be
mouse-clicks or menu items--whatever suits your program.

You should also get your employer (if you work as a programmer) or your
school, if any, to sign a "copyright disclaimer" for the program, if
necessary.  Here is a sample; alter the names:

  Yoyodyne, Inc., hereby disclaims all copyright interest in the program
  `Gnomovision' (which makes passes at compilers) written by James Hacker.

  <signature of Ty Coon>, 1 April 1989
  Ty Coon, President of Vice

This General Public License does not permit incorporating your program into
proprietary programs.  If your program is a subroutine library, you may
consider it more useful to permit linking proprietary applications with the
library.  If this is what you want to do, use the GNU Lesser General
Public License instead of this License.
```

## Các gói phụ thuộc Python runtime (đóng gói qua PyInstaller)

Toàn bộ phụ thuộc runtime của `engine/pyproject.toml` (ghim trong `engine/uv.lock`, kiểm tra tự động bằng `tools/ci/check-licenses.mjs` để chặn AGPL/GPL/SSPL/PolyForm) dùng giấy phép permissive (MIT, BSD, Apache-2.0, PSF-2.0, ISC/0BSD/Zlib/CC0-1.0) hoặc weak copyleft MPL-2.0 (`pathspec`, `certifi`) — **ngoại lệ là wheel `av`**: bản thân PyAV BSD-3-Clause nhưng wheel đóng kèm FFmpeg 8.1.3 và `libx264`/`libx265` GPL-2.0-or-later (xem mục PyAV/FFmpeg ở trên). Gói `tree-sitter-pascal` (`AGPL-3.0-only`) **không** được cài đặt hay đóng gói; ngôn ngữ Pascal/Delphi dùng bộ trích xuất dự phòng bằng regex thuần Python trong `engine/src/graphify/extractors/pascal.py`.

| Gói Python | Phiên bản (`uv.lock`) | Giấy phép |
|---|---|---|
| `annotated-doc` | `0.0.5` | MIT |
| `annotated-types` | `0.8.0` | MIT |
| `anyio` | `4.15.1` | MIT |
| `ast-grep-py` | `0.51.3` | MIT (xem mục riêng ở trên) |
| `attrs` | `26.1.0` | MIT |
| `av` | `18.1.1` | BSD-3-Clause (wheel còn có FFmpeg LGPL-3.0-or-later + x264/x265 GPL-2.0-or-later — xem mục PyAV/FFmpeg) |
| `certifi` | `2026.10.23` | MPL-2.0 (xem mục riêng & `LICENSES/MPL-2.0.txt`) |
| `cffi` | `2.1.1` | MIT-0 |
| `click` | `8.5.0` | BSD-3-Clause |
| `colorama` | `0.4.6` | BSD-3-Clause (chỉ Windows) |
| `ctranslate2` | `4.9.0` | MIT |
| `contourpy` | `1.4.0` | BSD-3-Clause |
| `cryptography` | `50.0.2` | Apache-2.0 OR BSD-3-Clause |
| `cycler` | `0.12.1` | BSD-3-Clause |
| `et_xmlfile` | `2.0.0` | MIT |
| `faster-whisper` | `1.2.1` | MIT (xem mục riêng) |
| `filelock` | `4.2.10` | MIT |
| `flatbuffers` | `25.12.19` | Apache-2.0 |
| `fsspec` | `2026.9.0` | BSD-3-Clause |
| `FalkorDB` | `1.8.2` | MIT |
| `fastapi` | `0.162.0` | MIT |
| `fonttools` | `4.68.0` | MIT |
| `graspologic-native` | `1.3.1` | MIT |
| `h11` | `0.16.0` | MIT |
| `hf-xet` | `1.8.0` | Apache-2.0 |
| `httpcore` | `1.0.9` | BSD-3-Clause |
| `httpcore2` | `2.16.0` | BSD-3-Clause |
| `httpx` | `0.28.1` | BSD-3-Clause |
| `httpx2` | `2.16.0` | BSD-3-Clause |
| `httpx2-jsfetch` | `1.0` | BSD-3-Clause (chỉ emscripten, không đóng gói) |
| `huggingface_hub` | `2.4.0` | Apache-2.0 |
| `httpx-sse` | `0.4.3` | MIT |
| `idna` | `3.20` | BSD-3-Clause |
| `jsonschema` | `4.26.0` | MIT |
| `jsonschema-specifications` | `2025.9.1` | MIT |
| `kiwisolver` | `1.5.1` | BSD-3-Clause |
| `lxml` | `6.1.3` | BSD-3-Clause |
| `matplotlib` | `3.11.2` | PSF-based (Matplotlib License) |
| `mcp` | `1.30.0` | MIT |
| `neo4j` | `6.4.1` | Apache-2.0 AND Python-2.0 (xem `NOTICE`) |
| `networkx` | `3.7` | BSD-3-Clause |
| `onnxruntime` | `1.31.1` | MIT |
| `numpy` | `2.5.4` | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 |
| `openpyxl` | `3.1.5` | MIT |
| `opentelemetry-api` | `1.46.1` | Apache-2.0 |
| `packaging` | `26.3` | Apache-2.0 OR BSD-2-Clause |
| `pathspec` | `1.1.1` | MPL-2.0 (xem mục riêng & `LICENSES/MPL-2.0.txt`) |
| `pg8000` | `1.31.8` | BSD-3-Clause |
| `pillow` | `13.0.0` | MIT-CMU |
| `protobuf` | `7.36.2` | BSD-3-Clause |
| `pycparser` | `3.12` | BSD-3-Clause |
| `pydantic` | `2.14.1` | MIT |
| `pydantic-settings` | `2.16.2` | MIT |
| `pydantic_core` | `2.50.1` | MIT |
| `PyJWT` | `2.15.1` | MIT |
| `pyparsing` | `3.3.3` | MIT |
| `pypdf` | `7.0.1` | BSD-3-Clause |
| `python-dateutil` | `3.0.0` | Apache-2.0 OR BSD-3-Clause |
| `python-docx` | `1.2.0` | MIT |
| `python-dotenv` | `1.2.4` | BSD-3-Clause |
| `python-multipart` | `0.0.33` | Apache-2.0 |
| `pytz` | `2026.6` | MIT |
| `pywin32` *(chỉ Windows)* | `312` | PSF-2.0 |
| `PyYAML` | `6.0.3` | MIT |
| `RapidFuzz` | `3.14.6` | MIT |
| `redis` | `8.1.0` | MIT |
| `referencing` | `0.37.0` | MIT |
| `robotframework` | `7.5.1` | Apache-2.0 |
| `rpds-py` | `2026.9.1` | MIT |
| `scipy` | `1.18.1` | BSD-3-Clause |
| `six` | `1.17.0` | MIT |
| `sse-starlette` | `3.7.0` | BSD-3-Clause |
| `starlette` | `1.10.0` | BSD-3-Clause |
| `tokenizers` | `0.23.3` | Apache-2.0 |
| `tqdm` | `4.70.1` | MPL-2.0 AND MIT |
| `tree-sitter` | `0.25.2` | MIT |
| `truststore` | `0.10.5` | MIT |
| `tree-sitter-bash` | `0.25.1` | MIT |
| `tree-sitter-c` | `0.24.2` | MIT |
| `tree-sitter-c-sharp` | `0.23.5` | MIT |
| `tree-sitter-commonlisp` | `0.4.1` | MIT |
| `tree-sitter-cpp` | `0.23.4` | MIT |
| `tree-sitter-dart` | `0.1.0` | MIT |
| `tree-sitter-dm` | `0.25.4` | MIT |
| `tree-sitter-elixir` | `0.3.5` | Apache-2.0 / MIT (xem `NOTICE`) |
| `tree-sitter-embedded-template` | `0.25.0` | MIT |
| `tree-sitter-fortran` | `0.6.0` | MIT |
| `tree-sitter-go` | `0.25.0` | MIT |
| `tree-sitter-groovy` | `0.1.2` | MIT |
| `tree-sitter-hcl` | `1.2.0` | Apache-2.0 |
| `tree-sitter-java` | `0.23.5` | MIT |
| `tree-sitter-javascript` | `0.25.0` | MIT |
| `tree-sitter-json` | `0.24.8` | MIT |
| `tree-sitter-julia` | `0.23.1` | MIT |
| `tree-sitter-kotlin` | `1.1.0` | MIT |
| `tree-sitter-language-pack` | `0.11.0` | MIT OR Apache-2.0 |
| `tree-sitter-lua` | `0.5.0` | MIT |
| `tree-sitter-objc` | `3.0.2` | MIT |
| `tree-sitter-ocaml` | `0.26.0` | MIT |
| `tree-sitter-php` | `0.24.1` | MIT |
| `tree-sitter-powershell` | `0.26.4` | MIT |
| `tree-sitter-python` | `0.25.0` | MIT |
| `tree-sitter-ruby` | `0.23.1` | MIT |
| `tree-sitter-rust` | `0.24.2` | MIT |
| `tree-sitter-scala` | `0.26.3` | MIT |
| `tree-sitter-solidity` | `1.2.13` | MIT |
| `tree-sitter-sql` | `0.3.11` | MIT |
| `tree-sitter-swift` | `0.7.4` | MIT |
| `tree-sitter-typescript` | `0.23.2` | MIT |
| `tree-sitter-vb-dotnet` | `0.3.0` | MIT |
| `tree-sitter-verilog` | `1.0.3` | MIT |
| `tree-sitter-yaml` | `0.7.2` | MIT |
| `tree-sitter-zig` | `1.1.2` | MIT |
| `typing-inspection` | `0.4.4` | MIT |
| `typing_extensions` | `4.16.0` | PSF-2.0 |
| `tzdata` | `2026.6` | Apache-2.0 |
| `uvicorn` | `0.54.0` | BSD-3-Clause |
