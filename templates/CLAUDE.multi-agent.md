# Quy tắc Phối hợp Đa Agent cho Claude Code (`CLAUDE.md`)

> Dán nội dung này vào file `CLAUDE.md` ở thư mục gốc của dự án.

## 1. Vai trò, Git Worktree, Contract-First & Quota Fallback

- **Nhánh ưu tiên của Claude Code:** Worktree `../<repo>-arch` (nhánh `feat/arch-*`), phụ trách kiến trúc hệ thống, Backend lõi, thuật toán phức tạp và định nghĩa API / Schema / Types.
- **Nhánh phối hợp của Antigravity:** Worktree `../<repo>-ui` (nhánh `feat/ui-*`), phụ trách UI/Frontend và kiểm thử trình duyệt.
- **Contract-First:** Chốt các thay đổi Type/Schema/OpenAPI dùng chung và đưa về `main` trước; ghi rõ vào `contracts_changed` khi bàn giao để worktree bên kia `git rebase main`.
- **Quota Fallback:** Phân vai không khóa cứng. Khi Antigravity hết quota, Claude Code đọc bảng tin qua `read_board` để tiếp quản phần việc UI/test đang dở (và ngược lại).
- **Single Merge Gate:** Chỉ merge vào `main` khi test/build đã pass và được người dùng xác nhận.

## 2. Chữ ký 4 MCP Tools & Quy tắc Đường dẫn Tuyệt đối

Server `deepseek-worker` chạy toàn cục qua `stdio`, do đó **luôn truyền đường dẫn tuyệt đối** của worktree/file cho `repo_path`, `worktree_root`, `file_paths` (và ưu tiên đường dẫn tuyệt đối cho `input_paths`, `output_path`):

1. `deepseek_analyze_files({ file_paths, question, thinking? })`
2. `deepseek_generate_to_file({ input_paths, output_path, instruction, worktree_root, thinking? })`
3. `read_board({ repo_path? })`
4. `post_handoff({ repo_path?, agent, worktree_branch, rev, changed_files, contracts_changed, next_tasks, blockers? })`

## 3. Quy trình Đầu Phiên — Trong Phiên — Cuối Phiên

- **Đầu phiên (`read_board`):** Luôn gọi `read_board({ repo_path: "<đường_dẫn_tuyệt_đối_worktree>" })` đầu tiên. Nếu có `contractsChanged` mới trên `main`, thực hiện `git rebase main` trước khi bắt đầu code.
- **Trong phiên (Ủy quyền sang `deepseek-worker`):**
  - File nguồn hoặc log > **300 dòng** cần phân tích/tóm tắt → dùng `deepseek_analyze_files` (trả về tối đa 30 dòng; truyền `thinking: true` nếu cần suy luận sâu).
  - File unit test, integration test, fixture hoặc mock data > **100 dòng** → dùng `deepseek_generate_to_file` ghi trực tiếp vào `output_path` trong `worktree_root` (truyền `input_paths: []` nếu không cần file tham chiếu), sau đó chạy test thực tế để kiểm tra.
- **Cuối phiên (`/handoff`):** Chạy lệnh `/handoff` để thực hiện đủ 4 bước:
  1. Chạy test/lint/build thực tế và kiểm tra exit code.
  2. Kiểm tra `git status` & commit gọn trên nhánh worktree hiện tại.
  3. Gọi `read_board` lấy `rev` mới nhất rồi gọi `post_handoff` với `agent: "claude-code"`.
  4. Báo cáo kết quả bàn giao ≤ 5 dòng cho người dùng.

## 4. Phân định `.git/multi-agent/` với `progress/`

- **`.git/multi-agent/` (`<git-common-dir>/multi-agent/board.json` & `HANDOFF.live.md`):** Dùng riêng cho bàn giao tức thời xuyên các Git Worktree (không đưa vào Git commit).
- **`progress/`:** Dùng cho ghi chép lịch sử các mốc tiến độ dài hạn trên nhánh `main` (theo quy trình `theo-doi-tien-do`).

## 5. Giới hạn Tuân thủ & Bảo mật

- Tuyệt đối **không** bọc hay gọi tự động CLI gói cá nhân (`agy -p`, `claude -p`).
- Tuyệt đối **không** đọc, ghi đè hoặc trích xuất OAuth token, `.credentials.json`, hay các file `.env` nhạy cảm.
