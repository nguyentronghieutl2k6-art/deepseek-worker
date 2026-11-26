---
name: handoff
description: Quy trình chuẩn 4 bước kết thúc phiên làm việc đa agent — kiểm chứng thực tế, commit gọn trên nhánh Git Worktree, cập nhật bảng tin dùng chung qua read_board + post_handoff, và báo cáo ngắn gọn cho người dùng.
---

# Skill `/handoff` — Bàn giao Phiên Đa Agent

Sử dụng skill này khi kết thúc phiên làm việc hoặc trước khi chuyển giao công việc giữa **Claude Code** và **Google Antigravity** trên cùng một dự án dùng Git Worktree.

## Giới hạn An toàn & Tuân thủ (Bắt buộc)

- **Không bọc CLI gói cá nhân:** Tuyệt đối **KHÔNG** chạy hoặc gợi ý tự động gọi `agy -p` hay `claude -p` trong bất kỳ bước nào. Con người là người chủ động chuyển phiên (Human-in-the-loop).
- **Không đụng tới thông tin xác thực:** Không đọc, sao chép hay ghi đè OAuth token, `.credentials.json`, hoặc các file `.env` chứa bí mật.
- **Đường dẫn tuyệt đối cho MCP:** Server `deepseek-worker` chạy toàn cục qua stdio nên luôn truyền **đường dẫn tuyệt đối** của thư mục worktree hiện tại vào `repo_path`.
- **Phân định bảng tin:**
  - `<git-common-dir>/multi-agent/` (`board.json` & `HANDOFF.live.md`): Bàn giao trạng thái tức thời xuyên mọi Git Worktree (tự động cập nhật qua `post_handoff`, không commit vào Git).
  - `progress/`: Lịch sử các mốc dài hạn trên nhánh `main` (chỉ cập nhật khi chốt mốc dự án theo skill `theo-doi-tien-do`).

## Quy trình 4 Bước Bắt buộc (SOP Cuối Phiên)

### Bước 1: Chạy lệnh kiểm chứng thực tế (Test / Lint / Build)
- Chạy trực tiếp lệnh kiểm thử hoặc build thực tế của dự án ngay trong worktree hiện tại (ví dụ `npm test`, `npm run build`, `pytest`, ...).
- Đối chiếu `exit code` và kết quả đầu ra thực tế.
- Nếu còn lỗi chưa xử lý xong trước khi bàn giao (ví dụ hết quota), **không** báo hoàn thành khống; ghi rõ lệnh lỗi và nguyên nhân vào mảng `blockers` ở Bước 3.

### Bước 2: Kiểm tra `git status` & Commit gọn trên nhánh Worktree
- Chạy `git status` và `git diff --stat` để rà soát danh sách file thay đổi (`changed_files`) cũng như các thay đổi hợp đồng dùng chung (`contracts_changed`: API, Schema, Types, OpenAPI).
- Đảm bảo không stage nhầm file nhạy cảm (`.env`, `.credentials.json`) hay thư mục tạm.
- Commit gọn gàng ngay trên nhánh worktree hiện tại (`feat/arch-*`, `feat/ui-*`, ...). Không tự ý merge thẳng vào `main` nếu chưa được người dùng yêu cầu (Single Merge Gate).

### Bước 3: Đọc `rev` mới nhất qua `read_board` rồi ghi `post_handoff`
1. Gọi MCP tool `read_board`:
   ```json
   {
     "repo_path": "/duong/dan/tuyet/doi/toi/worktree"
   }
   ```
2. Lấy giá trị `rev` hiện tại từ kết quả `read_board`, sau đó gọi MCP tool `post_handoff`:
   ```json
   {
     "repo_path": "/duong/dan/tuyet/doi/toi/worktree",
     "agent": "antigravity-hoac-claude-code",
     "worktree_branch": "feat/ten-nhanh-hien-tai",
     "rev": 0,
     "changed_files": ["src/api/schema.ts"],
     "contracts_changed": ["Updated UserResponse schema in src/api/schema.ts"],
     "next_tasks": ["Rebase main và cập nhật UI hiển thị trường mới"],
     "blockers": []
   }
   ```
3. Nếu nhận lỗi `REV_CONFLICT` (nhánh khác vừa cập nhật bảng tin trước đó), lấy `current_board.rev` mới nhất từ phản hồi lỗi (hoặc gọi lại `read_board`), rà lại xung đột hợp đồng nếu có, rồi gọi lại `post_handoff` với `rev` mới.

### Bước 4: In báo cáo bàn giao ≤ 5 dòng cho người dùng
Kết thúc phiên bằng báo cáo tối đa **5 dòng** để người dùng nắm trạng thái ngay lập tức:
1. **Nhánh & Bảng tin:** `<worktree_branch>` — đã ghi `HANDOFF.live.md` (`rev <mới>`).
2. **Kiểm chứng:** Kết quả lệnh test/build vừa chạy (pass / lỗi còn tồn đọng).
3. **Contracts thay đổi:** Có cần bên kia `git rebase main` không (`contracts_changed`).
4. **Việc tiếp theo:** 1–2 đầu việc ưu tiên cho agent kế tiếp (`next_tasks`).
5. **Vướng mắc (Blockers):** Không có, hoặc nêu ngắn gọn rủi ro cần lưu ý.
