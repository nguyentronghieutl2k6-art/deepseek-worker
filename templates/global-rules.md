# Đoạn Quy tắc Toàn cục (Cài 1 lần — Dùng cho mọi dự án & mọi đoạn thoại)

Dán đoạn bên dưới vào cuối file quy tắc toàn cục của bạn:
- **Antigravity:** `~/.gemini/GEMINI.md`
- **Claude Code:** `~/.claude/CLAUDE.md`

Sau khi dán xong, cả Antigravity lẫn Claude Code (chế độ Local) sẽ tự động biết khi nào nên đẩy việc sang 5 tools của `deepseek-worker` (`v2.2.0`) mà bạn **không cần cài đặt lại cho từng dự án mới**.

---

```markdown
## Ủy quyền tự động sang DeepSeek (`deepseek-worker` MCP v2.2)
Chủ động gọi MCP `deepseek-worker` (luôn truyền đường dẫn tuyệt đối) mà không cần đợi người dùng nhắc khi gặp các ngưỡng sau:
- **Khám phá nhanh cấu trúc dự án mới / repo lớn (tốn $0 API)**: gọi `repo_map` thay vì mở đọc hàng loạt file mã nguồn.
- **Đọc/tóm tắt file log, JSON hoặc dữ liệu thô > 300 dòng** (không phải đọc vài chục dòng để sửa code trực tiếp): gọi `deepseek_analyze_files` (dùng `preset: "log_root_cause"` cho log lặp lớn tới 50 MB; `preset: "qa_audit"` khi cần rà soát bảo mật/QA sâu bằng `deepseek-v4-pro`).
- **Viết unit test, mock data, fixture hoặc boilerplate > 100 dòng**: gọi `deepseek_generate_to_file` ghi thẳng xuống đĩa trong phạm vi worktree hiện tại (bật `include_repo_map: true` hoặc `tier: "deep"` khi cần ngữ cảnh toàn repo), sau đó chỉ chạy lệnh test kiểm chứng.
- **Đầu phiên ở dự án dùng nhiều Worktree**: gọi `read_board` kiểm tra bảng tin chung; cuối phiên (hoặc khi gõ `/handoff`) gọi `post_handoff`.
- **Không dùng DeepSeek** cho file chứa bí mật (`.env`, `.credentials.json`, `oauth_creds.json`, `.npmrc`, `.netrc`, khóa SSH/PEM) và tuyệt đối không bọc gọi CLI gói cá nhân (`agy -p` / `claude -p`).
```
