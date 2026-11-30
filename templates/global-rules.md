# Đoạn Quy tắc Toàn cục (Cài 1 lần — Dùng cho mọi dự án & mọi đoạn thoại)

Dán đoạn bên dưới vào cuối file quy tắc toàn cục của bạn:
- **Antigravity:** `~/.gemini/GEMINI.md`
- **Claude Code:** `~/.claude/CLAUDE.md`

Sau khi dán xong, cả Antigravity lẫn Claude Code (chế độ Local) sẽ tự động biết khi nào nên đẩy việc sang `deepseek-worker` mà bạn **không cần cài đặt lại cho từng dự án mới**.

---

```markdown
## Ủy quyền tự động sang DeepSeek (`deepseek-worker` MCP)
Chủ động gọi MCP `deepseek-worker` (luôn truyền đường dẫn tuyệt đối) mà không cần đợi người dùng nhắc khi gặp các ngưỡng sau:
- **Đọc/tóm tắt file log, JSON hoặc dữ liệu thô > 300 dòng** (không phải đọc vài chục dòng để sửa code trực tiếp): gọi `deepseek_analyze_files` thay vì đọc nguyên file vào ngữ cảnh chính.
- **Viết unit test, mock data, fixture hoặc boilerplate > 100 dòng**: gọi `deepseek_generate_to_file` ghi thẳng xuống đĩa trong phạm vi worktree hiện tại, sau đó chỉ chạy lệnh test kiểm chứng.
- **Đầu phiên ở dự án dùng nhiều Worktree**: gọi `read_board` kiểm tra bảng tin chung; cuối phiên (hoặc khi gõ `/handoff`) gọi `post_handoff`.
- **Không dùng DeepSeek** cho file chứa bí mật (`.env`, `.credentials.json`, khóa SSH/PEM) và tuyệt đối không bọc gọi CLI gói cá nhân (`agy -p` / `claude -p`).
```
