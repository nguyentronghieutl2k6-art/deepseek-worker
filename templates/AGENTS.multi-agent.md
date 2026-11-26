# Quy tắc Phối hợp Đa Agent (Antigravity + Claude Code + DeepSeek Worker)

> Dán nội dung này vào file `AGENTS.md` ở thư mục gốc của dự án.

## 1. Phân vai Mặc định, Contract-First & Quota Fallback

- **Claude Code (`../<repo>-arch`, nhánh `feat/arch-*`):** Ưu tiên thiết kế kiến trúc, Backend lõi, cơ sở dữ liệu và chốt hợp đồng giao tiếp (API / Schema / Types / OpenAPI).
- **Google Antigravity (`../<repo>-ui`, nhánh `feat/ui-*`):** Ưu tiên giao diện UI/Frontend, luồng tương tác người dùng và kiểm thử trực quan (Browser Use).
- **DeepSeek Worker (`deepseek-worker` MCP):** Xử lý tác vụ tốn token hoặc lặp lại (đọc/tóm tắt log lớn, sinh unit test, viết fixture/mock data hàng loạt).
- **Contract-First & Single Merge Gate:** Mọi thay đổi API/Schema/Types dùng chung phải được chốt và đưa về `main` trước; các worktree chạy `git rebase main` trước khi phát triển song song. Không tự ý merge chéo nhánh nếu chưa được người dùng yêu cầu.
- **Quota Fallback (Tiếp quản linh hoạt):** Bảng phân vai là mặc định ưu tiên, không khóa cứng. Khi một bên chạm trần hạn mức thuê bao, bên còn quota gọi `read_board` để nắm bối cảnh và tiếp quản trực tiếp `nextTasks`.

## 2. Quy định Đường dẫn Tuyệt đối cho 4 MCP Tools (`deepseek-worker`)

Vì MCP Server `deepseek-worker` chạy toàn cục qua giao thức `stdio` (thư mục làm việc của server không tự bám theo từng worktree), agent **bắt buộc truyền đường dẫn tuyệt đối** cho `repo_path`, `worktree_root`, `file_paths` (và ưu tiên đường dẫn tuyệt đối cho `input_paths`, `output_path`):

1. `deepseek_analyze_files({ file_paths, question, thinking? })`
2. `deepseek_generate_to_file({ input_paths, output_path, instruction, worktree_root, thinking? })`
3. `read_board({ repo_path? })`
4. `post_handoff({ repo_path?, agent, worktree_branch, rev, changed_files, contracts_changed, next_tasks, blockers? })`

## 3. Quy trình Vận hành Chuẩn (SOP)

### Đầu phiên làm việc
1. Gọi `read_board({ repo_path: "<đường_dẫn_tuyệt_đối_worktree>" })` ngay đầu phiên để kiểm tra `rev`, `latest.changedFiles`, `latest.contractsChanged`, `latest.nextTasks` và `latest.blockers`.
2. Nếu `latest.contractsChanged` không rỗng hoặc `main` đã có cập nhật hợp đồng mới, chạy `git rebase main` trên worktree hiện tại trước khi sửa code.

### Trong phiên làm việc (Ngưỡng tiết kiệm Quota)
- **Log hoặc file > 300 dòng:** Không đọc thẳng toàn bộ vào ngữ cảnh chính; gọi `deepseek_analyze_files` để nhận bản tóm tắt tối đa 30 dòng (bật `thinking: true` khi cần truy vết lỗi sâu).
- **Unit test, fixture hoặc mock data > 100 dòng:** Không tự sinh trực tiếp bằng quota chính; gọi `deepseek_generate_to_file` để DeepSeek ghi thẳng xuống `output_path` bên trong `worktree_root` (truyền `input_paths: []` nếu sinh từ đầu), sau đó chỉ chạy lệnh test để kiểm chứng.

### Cuối phiên làm việc (`/handoff`)
Thực hiện skill `/handoff` theo đúng 4 bước:
1. Chạy lệnh test/lint/build thực tế và đối chiếu exit code.
2. Kiểm tra `git status` và commit gọn trên nhánh worktree hiện tại.
3. Gọi `read_board` lấy `rev` mới nhất rồi gọi `post_handoff` (`agent: "antigravity"`).
4. In báo cáo bàn giao ≤ 5 dòng cho người dùng.

## 4. Phân biệt `.git/multi-agent/` và `progress/`

- **`.git/multi-agent/` (`<git-common-dir>/multi-agent/board.json` & `HANDOFF.live.md`):** Bảng tin trạng thái tức thời dùng chung xuyên mọi Git Worktree, cập nhật nguyên tử qua `post_handoff`, **không** commit vào Git.
- **`progress/` (skill `theo-doi-tien-do`):** Hồ sơ lưu lịch sử các mốc tiến độ dài hạn của dự án được theo dõi và commit trên nhánh `main`.

## 5. Ràng buộc An toàn & Bảo vệ Tài khoản (Bắt buộc)

- **Không bọc CLI gói cá nhân:** Tuyệt đối không gọi tự động `agy -p` hay `claude -p` trong bất kỳ script, hook hay phiên làm việc nào.
- **Không đụng chạm thông tin xác thực:** Không đọc, xuất hoặc chỉnh sửa OAuth token, `.credentials.json`, hay các file `.env` chứa bí mật.
