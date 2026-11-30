# deepseek-worker (v2.3)

[![CI](https://github.com/nguyentronghieutl2k6-art/deepseek-worker/actions/workflows/ci.yml/badge.svg)](https://github.com/nguyentronghieutl2k6-art/deepseek-worker/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

🌐 [English](./README.md) | **Tiếng Việt**

MCP Server chạy qua `stdio` giúp phối hợp an toàn giữa **Claude Code**, **Google Antigravity** và **DeepSeek API** (`deepseek-flash` nhanh & `deepseek-v4-pro` suy luận sâu) trên nhiều **Git Worktree** — giữ gọn ngữ cảnh gói cá nhân, nén log luồng tới 50 MB, lập bản đồ mã nguồn cục bộ tốn \$0, đồng bộ trạng thái xuyên nhánh không xung đột và tuân thủ nghiêm ngặt Điều khoản dịch vụ (ToS).

## Tại sao cần `deepseek-worker`?

Khi kết hợp nhiều AI coding agent trên cùng một dự án, bạn thường gặp 3 vấn đề:
1. **Lệch trạng thái giữa các Git Worktree:** File `HANDOFF.md` nằm trong nhánh Git bị cũ khi hai agent code song song ở hai nhánh khác nhau.
2. **Tốn ngược hạn mức (quota) gói cá nhân:** Nếu một tool MCP chỉ trả về hàng trăm dòng code/log dưới dạng văn bản, agent chính vẫn phải nuốt hết vào ngữ cảnh của mình.
3. **Rủi ro khóa tài khoản Pro:** Tự động bọc vòng lặp CLI gói cá nhân (`agy -p`, `claude -p`) hoặc chia sẻ OAuth token vi phạm ToS.

`deepseek-worker` giải quyết cả 3 vấn đề bằng thiết kế **Path-based I/O + Nén log luồng + Bản đồ repo cục bộ \$0 + Shared Board trong `.git/multi-agent/` + Human-in-the-loop**.

## Kiến trúc tổng thể

```mermaid
flowchart TD
    User["Người dùng (Giao việc, chuyển ca & duyệt Merge)"]

    subgraph Worktrees["Git Worktrees tách biệt"]
        Main["main (Chốt Contract & Bản ổn định)"]
        Arch["Worktree Claude Code (Kiến trúc & Backend)"]
        UI["Worktree Antigravity (UI & Browser Use)"]
    end

    subgraph SharedGit["Thư mục Git dùng chung (.git/multi-agent/)"]
        Board["board.json + HANDOFF.live.md (Khóa board.lock + rev)"]
    end

    subgraph MCP["MCP Server: deepseek-worker v2.3.0"]
        Analyze["deepseek_analyze_files (preset + tier + nén log 50MB)"]
        Generate["deepseek_generate_to_file (tier + include_repo_map)"]
        RepoMap["repo_map (Quét cây + chữ ký hàm cục bộ $0)"]
        Sync["read_board / post_handoff"]
    end

    DS["DeepSeek API (deepseek-flash / deepseek-v4-pro)"]

    User --> Arch
    User --> UI
    Arch --> Main
    Main --> UI
    Arch --> MCP
    UI --> MCP
    Sync <--> Board
    RepoMap --> Worktrees
    Analyze --> DS
    Generate --> DS
    Generate --> Worktrees
```

## 5 MCP Tools cung cấp

| Tool | Mục đích | Điểm an toàn / tối ưu |
| :--- | :--- | :--- |
| `deepseek_analyze_files` | Đọc file/log trực tiếp từ đĩa qua DeepSeek; hỗ trợ `preset` (`general` / `qa_audit` / `log_root_cause`), `tier` (`fast` -> `deepseek-flash`, `deep` -> `deepseek-v4-pro` tự bật `thinking`), `compress_logs`, `max_lines` (mặc định 30, 80 cho `qa_audit`, tối đa 150), `worktree_root` và `redact_secrets` (mặc định `true`) | Khóa biên đọc trong cùng 1 Git repo (hoặc `worktree_root` / `DEEPSEEK_ALLOWED_READ_ROOTS`), tự che bí mật nội dòng, nén log luồng tới **50 MB** (`≤ 2 MB` gửi API), bọc dữ liệu trong `<untrusted_file_content>`, và tách riêng dòng `[usage: ... \| source=untrusted_file_data]` không làm vỡ bảng Markdown. |
| `deepseek_generate_to_file` | Đọc file tham chiếu, gọi DeepSeek (`tier: "fast" \| "deep"`) sinh unit test / mock data / boilerplate, hỗ trợ `include_repo_map: true` và `redact_secrets` (mặc định `true`) | Ghi nguyên tử trong biên `worktree_root` (chặn `..`, symlink thoát biên/cùng worktree, và các mục tiêu RCE bảo vệ như `package.json`, `.husky/**`, `.github/workflows/**`), che bí mật nội dòng, bóc vỏ code fence, **không đẩy code thô về ngữ cảnh chính**. |
| `repo_map` | Quét cục bộ cấu trúc thư mục và chữ ký hàm/class/export chính (`repo_path`, `max_depth`, `max_files`, `include_symbols`) | Chạy cục bộ qua `git ls-files` (hoặc duyệt thư mục bỏ qua thư mục rác), tuân thủ `DEEPSEEK_ALLOWED_READ_ROOTS` khi được cấu hình, lọc mọi file nhạy cảm qua `isSensitivePath`, **tốn \$0 API và không cần `DEEPSEEK_API_KEY`**. |
| `read_board` | Đọc bảng tin bàn giao mới nhất từ `<git-common-dir>/multi-agent/board.json` kèm `decisions` ghim và `worktreeStatus.behindMain` | Dùng chung tức thời giữa mọi Git Worktree của cùng dự án, tốn \$0 API. |
| `post_handoff` | Ghi trạng thái bàn giao (`changed_files`, `contracts_changed`, `next_tasks`, `blockers`, `decisions`) | Khóa file độc quyền `board.lock` + kiểm tra phiên bản lạc quan `rev` (`REV_CONFLICT`), tự xuất `HANDOFF.live.md`. |

## Cài đặt nhanh trong 3 bước

Yêu cầu: **Node.js >= 22**, **Git**, và API key từ [DeepSeek Platform](https://platform.deepseek.com).

### Bước 1: Clone & cài đặt phụ thuộc

```bash
git clone https://github.com/nguyentronghieutl2k6-art/deepseek-worker.git
cd deepseek-worker
npm install
npm test
```

### Bước 2: Chạy trình cài đặt không phá hủy

Xem trước các thay đổi (mặc định `--dry-run`, không ghi đĩa):

```bash
node scripts/install-customizations.js --dry-run
```

Áp dụng cài đặt (chép skill/lệnh `/handoff` cho Antigravity & Claude Code và gộp `deepseek-worker` vào `~/.gemini/config/mcp_config.json` mà giữ nguyên mọi MCP server và khóa sẵn có):

```bash
node scripts/install-customizations.js --apply
```

Sau đó:
1. Mở `~/.gemini/config/mcp_config.json`, thay `YOUR_DEEPSEEK_API_KEY` bằng khóa DeepSeek thật của bạn (`chmod 600 ~/.gemini/config/mcp_config.json`). Có thể cấu hình thêm `DEEPSEEK_PRO_MODEL` (mặc định `deepseek-v4-pro`) cạnh `DEEPSEEK_MODEL` (mặc định `deepseek-flash`).
2. Đăng ký cho Claude Code bằng lệnh mà trình cài đặt in ra (thay đường dẫn và khóa thật của bạn):
   ```bash
   claude mcp add-json --scope user deepseek-worker '{"command":"node","args":["/path/to/deepseek-worker/src/index.js"],"env":{"DEEPSEEK_API_KEY":"YOUR_DEEPSEEK_API_KEY","DEEPSEEK_MODEL":"deepseek-flash","DEEPSEEK_PRO_MODEL":"deepseek-v4-pro"}}'
   ```

### Bước 3: Chạy toàn cục cho mọi dự án (khỏi setup từng repo)

- **Cách nhanh nhất (cài 1 lần dùng mãi):** Dán đoạn quy tắc ngắn trong [templates/global-rules.md](./templates/global-rules.md) vào cuối `~/.gemini/GEMINI.md` (Antigravity) và `~/.claude/CLAUDE.md` (Claude Code). Từ phiên mới trở đi, mọi dự án và đoạn thoại đều tự động gọi 5 tools của `deepseek-worker` đúng ngưỡng.
- **Tùy chọn gắn riêng cho từng dự án:** Chép skill [templates/skills/multi-agent-setup/SKILL.md](./templates/skills/multi-agent-setup/SKILL.md) vào thư mục skills toàn cục (hoặc dán `templates/AGENTS.multi-agent.md` → `AGENTS.md` và `templates/CLAUDE.multi-agent.md` → `CLAUDE.md`).

## Cách dùng hằng ngày (đơn giản, không cần nhớ đường dẫn)

- Mở dự án ở chế độ **Worktree** trên **Claude Desktop (tab Code — chọn môi trường Local)** và **Antigravity**.
- Khi cần nắm nhanh cấu trúc dự án lớn → gọi `repo_map` (\$0 API).
- Khi làm xong một chặng ở Claude → gõ `/handoff` (Claude tự test → commit nhánh → ghi bảng tin bàn giao).
- Sang Antigravity → nhắn *"Đọc board làm tiếp"* → xong việc nhắn *"handoff"*.
- Khi gặp log lỗi dài (tới 50 MB), cần rà soát bảo mật (`qa_audit`) hoặc viết nhiều test → nhắn *"Nhờ DeepSeek phân tích log này"*, *"Nhờ DeepSeek audit bảo mật file này"* hoặc *"Nhờ DeepSeek viết unit test cho file này"*.

## Nguyên tắc An toàn & Bảo mật

Xem [SECURITY.md](./SECURITY.md) để đọc đầy đủ Threat Model (ranh giới tầng ứng dụng vs OS/kernel), 3 chế độ triển khai (Mặc định, Linux `bubblewrap`, Strict Mode), lưu ý dữ liệu cloud API & `git diff`, và quy trình báo cáo lỗ hổng.

- **Không bọc CLI gói cá nhân:** Không tự động chạy `agy -p` hay `claude -p`.
- **Phòng thủ nhiều lớp (v2.3):** Khóa biên đọc trong 1 Git repo (hoặc `worktree_root` / `DEEPSEEK_ALLOWED_READ_ROOTS`), chặn file/thư mục nhạy cảm (`.env`, `.credentials.json`, `oauth_creds.json`, `.ssh`, `.aws`, `.gemini/config`, `.claude`, `/etc`, v.v.), chặn ghi vào mục tiêu RCE (`package.json`, `.husky/**`, `.github/workflows/**`) và symlink, tự che bí mật nội dòng trước khi gửi API (`redact_secrets: true`), ép `DEEPSEEK_BASE_URL` chỉ dùng HTTPS (ngoại lệ loopback), bọc nội dung file chống prompt injection, và hỗ trợ cô lập Linux `bubblewrap` Whitelist `$HOME` qua `scripts/run-bwrap.sh` kèm Strict Mode (`DEEPSEEK_REQUIRE_OS_SANDBOX=1`).
- **Kiểm thử tự động:** `npm test` (76 bài kiểm thử gồm Git Worktree thật, symlink, khóa biên sandbox, che bí mật nội dòng, chuỗi kiểm thử bảo mật đầu-cuối, nén log luồng, `repo_map`, định tuyến model/preset, giao thức MCP qua `InMemoryTransport` + `StdioClientTransport` và trình cài đặt).

## Giấy phép

[MIT](./LICENSE)
