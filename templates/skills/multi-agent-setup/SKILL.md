---
name: multi-agent-setup
description: Bật nhanh quy trình phối hợp đa Agent (Antigravity + Claude Code + DeepSeek Worker MCP) cho bất kỳ dự án Git nào và nhắc lại 4 câu lệnh ngắn hằng ngày. Trigger khi người dùng nói "bật phối hợp đa agent", "setup đa agent", "gắn deepseek-worker cho dự án này", hoặc hỏi lại "cách dùng đa agent / handoff".
---

# Bật nhanh Phối hợp Đa Agent cho Dự án (Zero-Memory Setup)

Mục tiêu: Giúp người dùng bật quy trình phối hợp 3 AI (`Antigravity` + `Claude Code` + `deepseek-worker`) cho bất kỳ thư mục dự án nào chỉ bằng 1 câu nói, không phải nhớ lệnh Terminal hay lục lại chat cũ.

## Chế độ 1: Bật cho dự án hiện tại ("Bật phối hợp đa agent cho dự án này")

Thực hiện tuần tự 4 bước an toàn (không ghi đè nội dung cũ):

1. **Kiểm tra gốc dự án:**
   - Xác định thư mục gốc dự án hiện tại (hoặc đường dẫn người dùng chỉ định).
   - Kiểm tra xem đã có `.git` chưa (`git rev-parse --is-inside-work-tree`). Nếu chưa có Git repo → nhắc người dùng chạy `git init` trước (vì sổ bàn giao `.git/multi-agent/` và Git Worktree cần Git).
2. **Cập nhật `AGENTS.md` (chống nhân đôi, không ghi đè):**
   - Nếu đã chứa tiêu đề `Quy tắc Phối hợp Đa Agent` → giữ nguyên, không nối thêm lần nữa.
   - Nếu đã có `AGENTS.md` nhưng chưa có mục này → nối thêm khối quy tắc bên dưới vào cuối file (ngăn cách bằng `---`).
   - Nếu chưa có `AGENTS.md` → tạo mới với khối quy tắc bên dưới.
3. **Đồng bộ `CLAUDE.md` (1 nguồn sự thật duy nhất):**
   - Nếu chưa có `CLAUDE.md` ở gốc dự án → tạo mới `CLAUDE.md` chứa đúng 1 dòng: `@AGENTS.md`.
   - Nếu đã có `CLAUDE.md` riêng (và chưa chứa `@AGENTS.md` hay `Quy tắc Phối hợp Đa Agent`) → hỏi người dùng hoặc nối thêm vào cuối, tuyệt đối không ghi đè nội dung cũ.
4. **Báo cáo ngắn gọn + In 4 câu nói hằng ngày** (xem Chế độ 2).

## Chế độ 2: Nhắc nhanh cách dùng ("cách dùng đa agent", "quên cách dùng handoff")

- **Mở dự án:** Bật chế độ **Worktree** trên cả **Claude Desktop (tab Code — chọn Local)** và **Antigravity**.
- **Chuyển ca sang AI kia:** Nhắn *"Đọc sổ bàn giao rồi làm tiếp cho mình."*
- **Gặp log/file lỗi dài (>300 dòng):** Nhắn *"Nhờ DeepSeek đọc file lỗi này xem bị gì."*
- **Cần viết nhiều test / dữ liệu mẫu (>100 dòng):** Nhắn *"Nhờ DeepSeek viết bộ test cho file này rồi chạy thử."*
- **Kết thúc ca làm việc:** Gõ `/handoff` (bên Claude) hoặc nhắn *"handoff"* (bên Antigravity).

---

## Khối quy tắc chuẩn dùng để nối vào `AGENTS.md`

```markdown
---

## Quy tắc Phối hợp Đa Agent (Antigravity + Claude Code + DeepSeek Worker)

### 1. Phân vai Mặc định, Contract-First & Quota Fallback
- **Claude Code (Claude Desktop tab Code — Local + Worktree):** Ưu tiên thiết kế cấu trúc, logic/script lõi và chốt hợp đồng dùng chung (schema/format/API).
- **Google Antigravity (chế độ Worktree):** Ưu tiên giao diện UI/Frontend, luồng tương tác và kiểm thử trực quan (Browser Use).
- **DeepSeek Worker (`deepseek-worker` MCP):** Gánh tác vụ nặng token hoặc lặp lại (đọc/tóm tắt file log hoặc tài liệu dài > 300 dòng, sinh unit test / mock data > 100 dòng).
- **Contract-First & Single Merge Gate:** Chốt cấu trúc dùng chung về `main` trước khi tách làm song song; không tự ý merge vào `main` nếu chưa được người dùng duyệt.
- **Quota Fallback:** Khi 1 bên chạm trần hạn mức thuê bao, bên còn hạn mức gọi `read_board` để tiếp quản trực tiếp việc đang dở.

### 2. Đường dẫn Tuyệt đối cho 4 MCP Tools (`deepseek-worker`)
Bắt buộc truyền **đường dẫn tuyệt đối** cho `repo_path`, `worktree_root`, `file_paths`:
1. `deepseek_analyze_files({ file_paths, question, thinking? })`
2. `deepseek_generate_to_file({ input_paths, output_path, instruction, worktree_root, thinking? })`
3. `read_board({ repo_path? })`
4. `post_handoff({ repo_path?, agent, worktree_branch, rev, changed_files, contracts_changed, next_tasks, blockers? })`

### 3. Quy trình Vận hành (SOP)
- **Đầu phiên:** Gọi `read_board` với đường dẫn tuyệt đối của worktree hiện tại để xem `rev`, `latest.changedFiles`, `latest.contractsChanged`, `latest.nextTasks`, `latest.blockers`.
- **Trong phiên:** Log/file > 300 dòng → gọi `deepseek_analyze_files` (tóm tắt ≤ 30 dòng); Unit test/mock > 100 dòng → gọi `deepseek_generate_to_file` ghi thẳng xuống đĩa rồi chạy test kiểm chứng.
- **Cuối phiên (`/handoff`):** Chạy kiểm chứng thực tế → commit gọn trên nhánh worktree → gọi `read_board` lấy `rev` mới nhất rồi `post_handoff` (truyền `"agent": "antigravity"` hoặc `"claude-code"`) → báo cáo ≤ 5 dòng.

### 4. Phân biệt `.git/multi-agent/` và `progress/`
- **`.git/multi-agent/` (`board.json` & `HANDOFF.live.md`):** Sổ bàn giao tức thời xuyên mọi Git Worktree của dự án, tốn $0, **không** commit vào Git.
- **`progress/`:** Lịch sử mốc tiến độ dài hạn theo đầu việc trên nhánh `main`.

### 5. Ràng buộc An toàn (Bắt buộc)
- Tuyệt đối không gọi tự động vòng lặp CLI gói cá nhân (`agy -p`, `claude -p`).
- Không đọc, xuất hoặc chỉnh sửa OAuth token, `.credentials.json` hay file `.env` chứa bí mật.
```
