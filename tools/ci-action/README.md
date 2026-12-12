# NexGraph reusable GitHub Action

Phân tích pull request bằng [NexGraph](https://github.com/twotnguyen/nexgraph) CLI và đăng
(cập nhật) **một** comment duy nhất trên PR: danh sách tệp đổi, chẩn đoán đồ thị
(`diagnose`), vùng ảnh hưởng của từng tệp đổi (`impact`).

## Workflow mẫu cho repo consumer

```yaml
name: NexGraph PR analysis

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  nexgraph:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # cần ref gốc để tính tệp đổi so với base-ref
      - uses: twotnguyen/nexgraph/tools/ci-action@<cli-ref>
        with:
          cli-ref: v0.4.0 # khuyến nghị pin theo tag phát hành cụ thể
```

> **Bảo mật:** action này lập chỉ mục và chạy `uv run` trên mã nguồn của PR nên nó thực thi
> code do PR mang tới. Chỉ dùng cho PR từ cùng repo (hoặc fork đã được kiểm soát chặt); tuyệt
> đối không gắn action lên sự kiện `pull_request_target` với checkout mã của fork. Token chỉ
> cần quyền `pull-requests: write` như trên — không cấp `contents: write`.

## Inputs

| Input | Mặc định | Ý nghĩa |
|---|---|---|
| `github-token` | `${{ github.token }}` | Token đăng comment lên PR |
| `cli-ref` | `main` | Nhánh/tag của `twotnguyen/nexgraph` dùng làm nguồn CLI (checkout vào `.nexgraph-action-src`) |
| `base-ref` | rỗng → `github.base_ref` | Ref để tính tệp đổi (`git diff --name-only <base-ref>`) |
| `dry-run` | `false` | `true` thì chỉ in comment ra stdout/log, không đăng |

## Hành vi

1. Lấy tệp đổi so với base-ref bằng `git diff --name-only` (không chạy qua shell; base-ref
   được validate bằng regex ref đơn giản).
2. Nếu kho chưa có `.nexgraph/graph.db` thì chạy `nexgraph index . --json` một lần.
3. Chạy `nexgraph diagnose . --json` (JSON một dòng: `files`, `nodes`, `edges`, `stale`,
   `import_cycles`, `warnings`, …) và `nexgraph impact <tệp> --project . --json` cho tối đa
   10 tệp đổi đầu.
4. Comment luôn mở đầu bằng marker `<!-- nexgraph-action -->`; chạy lại trên PR sẽ PATCH
   comment cũ chứa marker thay vì tạo comment mới.
5. Lỗi từng phần (git, index, diagnose, impact) không làm action fail: phần đó ghi
   `lỗi khi chạy: <dòng đầu của lỗi>` trong comment.

Mục **Test gaps / stale docs**: CLI chưa có lệnh riêng cho việc này nên comment ghi
"không áp dụng". Dữ kiện liên quan chỉ nằm trong JSON của `nexgraph impact` (không đích:
`tests`/`test_gaps`) và trường `stale`/`warnings` của `nexgraph diagnose`.

## Dry-run

```yaml
- uses: twotnguyen/nexgraph/tools/ci-action@v0.4.0
  with:
    cli-ref: v0.4.0
    dry-run: 'true'
```

Dry-run vẫn chạy git diff và các lệnh CLI như thật, chỉ khác là in comment ra log thay vì
đăng lên PR (kể cả khi git diff lỗi: danh sách tệp rỗng kèm ghi chú, vẫn thoát 0).

## Giới hạn

- Chỉ hỗ trợ GitHub Actions (chưa hỗ trợ GitLab CI hay hệ thống khác).
- Cần `fetch-depth: 0` ở bước checkout của consumer để ref gốc có mặt.
- `impact` chỉ chạy trên 10 tệp đổi đầu; danh sách hiển thị tối đa 100 tệp.
- Mỗi lệnh CLI bị timeout theo mặc định 60 giây (`NEXGRAPH_ACTION_TIMEOUT_MS` để đổi);
  đầu ra từng lệnh được cắt ở 64 KiB.
- Comment cũ chỉ được tìm trong 100 comment đầu của PR (`per_page=100`).
