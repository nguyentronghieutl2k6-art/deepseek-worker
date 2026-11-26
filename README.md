# deepseek-worker (v2.0)

MCP Server chạy qua `stdio` giúp phối hợp an toàn giữa **Claude Code**, **Google Antigravity** và **DeepSeek API** (`deepseek-flash`) trên nhiều Git Worktree mà không làm tràn ngữ cảnh hay vi phạm điều khoản dịch vụ của các gói cá nhân.

## Bắt đầu nhanh trong 3 bước

### Bước 1: Cài đặt cấu hình & điền `DEEPSEEK_API_KEY`

Xem trước các thay đổi dự kiến (mặc định `--dry-run`, không chạm vào đĩa):

```bash
node scripts/install-customizations.js --dry-run
```

Áp dụng cài đặt không phá hủy (gộp thêm `deepseek-worker` vào `~/.gemini/config/mcp_config.json` mà vẫn giữ nguyên mọi MCP server và API key sẵn có, đồng thời chép skill/command `/handoff` vào `~/.gemini/config` và `~/.claude`):

```bash
node scripts/install-customizations.js --apply
```

Sau đó:
1. Mở `~/.gemini/config/mcp_config.json`, thay `YOUR_DEEPSEEK_API_KEY` bằng API key thật từ `https://platform.deepseek.com`.
2. Đăng ký MCP cho Claude Code bằng lệnh được trình cài đặt in ra (nhớ thay `YOUR_DEEPSEEK_API_KEY`):
   ```bash
   claude mcp add-json --scope user deepseek-worker '{"command":"node","args":["/home/hieu/.gemini/antigravity/scratch/deepseek-worker/src/index.js"],"env":{"DEEPSEEK_API_KEY":"YOUR_DEEPSEEK_API_KEY","DEEPSEEK_MODEL":"deepseek-flash"}}'
   ```

### Bước 2: Khởi tạo Git Worktree cho dự án & dán Rule mẫu

Tách nhánh làm việc độc lập từ kho mã chính để Claude Code và Antigravity không sửa đè file của nhau:

```bash
cd /duong/dan/toi/my-repo
git worktree add ../my-repo-arch -b feat/arch-core
git worktree add ../my-repo-ui -b feat/ui-shell
```

Dán nội dung quy tắc vận hành từ thư mục `templates/` vào gốc dự án:
- `templates/AGENTS.multi-agent.md` → `AGENTS.md`
- `templates/CLAUDE.multi-agent.md` → `CLAUDE.md`

### Bước 3: Phối hợp qua 4 MCP Tools & bàn giao bằng `/handoff`

- **Đầu phiên:** Agent gọi `read_board({ repo_path: "/duong/dan/tuyet/doi/worktree" })` để đọc trạng thái mới nhất từ `<git-common-dir>/multi-agent/board.json` và `git rebase main` nếu hợp đồng (`contracts_changed`) vừa thay đổi.
- **Trong phiên:**
  - File/log > 300 dòng → gọi `deepseek_analyze_files({ file_paths, question, thinking? })` (trả về bản tóm tắt ≤ 30 dòng).
  - Unit test/mock > 100 dòng → gọi `deepseek_generate_to_file({ input_paths, output_path, instruction, worktree_root, thinking? })` (ghi trực tiếp xuống đĩa trong phạm vi `worktree_root`).
- **Cuối phiên (`/handoff`):** Gõ `/handoff` để agent chạy kiểm chứng thực tế (test/build) → commit gọn trên nhánh worktree → cập nhật `read_board` + `post_handoff` (sinh kèm `.git/multi-agent/HANDOFF.live.md`) → báo cáo ≤ 5 dòng cho bạn trước khi chuyển phiên.

## Nguyên tắc An toàn & Bảo mật

- **Không bọc CLI gói cá nhân:** Không gọi tự động `agy -p` hay `claude -p`.
- **Không đụng chạm OAuth / Bí mật:** Sandbox tự động chặn đọc/ghi `.env` (trừ `.env.example`), `.credentials.json`, khóa SSH/PEM, `.git/config`, cũng như chặn ghi ra ngoài `worktree_root` hoặc qua symlink thoát biên.
- **Chạy bộ kiểm thử:** `npm test`
