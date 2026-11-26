---
description: Thực hiện quy trình 4 bước bàn giao cuối phiên lên bảng tin dùng chung xuyên Git Worktree (test/build thực tế -> commit nhánh worktree -> read_board + post_handoff -> báo cáo <= 5 dòng).
---

# Lệnh `/handoff` — Bàn giao Phiên Làm việc Đa Agent

Thực hiện đầy đủ và đúng thứ tự **4 bước SOP cuối phiên** dưới đây cho thư mục Git Worktree hiện tại:

1. **Chạy lệnh test/lint/build thực tế:**
   - Thực thi bộ kiểm thử hoặc lệnh build của dự án và kiểm tra `exit code` thực tế.
   - Nếu có lỗi chưa kịp khắc phục, ghi nhận chính xác vào `blockers` (tuyệt đối không kết luận pass khi chưa chạy lệnh thực tế).

2. **Kiểm tra `git status` & commit gọn trên nhánh worktree:**
   - Chạy `git status` để xác nhận danh sách `changed_files`, kiểm tra không lọt `.env` hay `.credentials.json`.
   - Tạo commit gọn trên nhánh worktree hiện tại (`feat/arch-*`, `feat/ui-*`, ...). Không tự ý merge vào `main` khi người dùng chưa yêu cầu.

3. **Gọi `read_board` lấy `rev` mới nhất rồi gọi `post_handoff`:**
   - Luôn truyền **đường dẫn tuyệt đối** của worktree hiện tại cho tham số `repo_path` (do MCP server `deepseek-worker` chạy toàn cục qua stdio).
   - Gọi `read_board({ repo_path })` để lấy số `rev` hiện hành.
   - Gọi `post_handoff({ repo_path, agent: "claude-code", worktree_branch, rev, changed_files, contracts_changed, next_tasks, blockers })`.
   - Nếu gặp `REV_CONFLICT`, đọc `current_board.rev` trả về và thực hiện `post_handoff` lại với `rev` mới nhất.

4. **In báo cáo bàn giao ≤ 5 dòng cho người dùng:**
   - Tóm tắt ngắn gọn trong tối đa 5 dòng: nhánh + `rev` mới, kết quả test/build, `contracts_changed` (nhánh kia có cần `git rebase main` không), `next_tasks`, và `blockers` (nếu có).

**Ràng buộc bắt buộc:** Tuyệt đối **KHÔNG** gọi tự động CLI gói cá nhân (`agy -p` hoặc `claude -p`) và không đụng chạm tới OAuth token hay `.credentials.json`. Việc mở phiên tiếp theo trên agent kia do người dùng chủ động điều phối.
