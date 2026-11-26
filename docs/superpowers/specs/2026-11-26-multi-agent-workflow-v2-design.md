# KIẾN TRÚC PHỐI HỢP ĐA AGENT & QUY TẮC VẬN HÀNH — v2.0

## 1. Mục tiêu hệ thống
Tối ưu hóa tốc độ phát triển phần mềm và chi phí vận hành bằng cách kết hợp **3 AI coding agent độc lập** trên cùng một dự án:
- Tận dụng tối đa hạn mức (quota) của 2 gói thuê bao cá nhân (**Claude Pro** và **Google AI Pro**) đúng thế mạnh từng bên.
- Đẩy toàn bộ tác vụ tốn token, lặp lại hoặc chạy hàng loạt sang **DeepSeek API** trả theo mức sử dụng (`deepseek-flash`, context 1M token, chi phí thấp).
- Tuân thủ tuyệt đối Điều khoản dịch vụ (ToS) của Google và Anthropic, không để xảy ra xung đột code hay lệch trạng thái giữa các nhánh làm việc.

## 2. Nguyên tắc tuân thủ & Bảo vệ tài khoản (Bắt buộc)
1. **Không bọc CLI gói cá nhân (No CLI Wrapping):** Tuyệt đối không để agent này hoặc bất kỳ script nào tự động gọi vòng lặp CLI của gói cá nhân bên kia (không gọi tự động `agy -p` của Google Antigravity, không chạy vòng lặp `claude -p` trên gói Claude Pro).
2. **Không chia sẻ OAuth Token / Session:** Mỗi công cụ sử dụng duy nhất cơ chế đăng nhập hoặc API Key chính thức của riêng mình.
3. **Con người điều phối (Human-in-the-loop):** Việc chuyển giao phiên làm việc giữa Claude Code và Antigravity luôn do người dùng chủ động kích hoạt sau khi xem bảng tin bàn giao.
4. **Tự động hóa hoàn toàn qua API thương mại:** Mọi tác vụ chạy ngầm, quét hàng loạt, sinh dữ liệu lớn chỉ được phép đi qua **DeepSeek API** (`deepseek-worker` MCP Server hoặc CLI dùng API key trả phí).

## 3. Phân vai, Git Worktree & Cơ chế dự phòng
- **Claude Code (`../<repo>-arch`, `feat/arch-*`):** Kiến trúc sư & Backend lõi, chốt API/Schema/Types.
- **Antigravity (`../<repo>-ui`, `feat/ui-*`):** Kỹ sư UI & Kiểm thử trực quan (Browser Use, `/teamwork`).
- **DeepSeek Worker (`deepseek-worker` MCP):** Kỹ sư QA & Tự động hóa (đọc/tóm tắt log lớn, viết test hàng loạt, sinh mock data).
- **Contract-first:** Chốt Type/Schema/OpenAPI về `main` trước; các worktree `git rebase main` trước khi chạy song song.
- **Quota Fallback:** Bảng phân vai là mặc định ưu tiên, không khóa cứng; bên còn quota tiếp quản việc qua Shared Board khi bên kia chạm trần.
- **Single Merge Gate:** Chỉ người dùng (hoặc 1 agent duy nhất sau khi pass test/build) mới merge vào `main`.

## 4. Hạ tầng giao tiếp dùng chung (`deepseek-worker` MCP)
- **Endpoint:** `https://api.deepseek.com` (mặc định `DEEPSEEK_MODEL=deepseek-flash`, tắt thinking mặc định cho sinh code/mock, bật thinking tùy chọn khi phân tích sâu).
- **4 Tools chuẩn:**
  1. `deepseek_analyze_files(file_paths, question, thinking?)`: Đọc file/log trực tiếp từ đĩa, trả về bản tóm tắt tối đa 30 dòng.
  2. `deepseek_generate_to_file(input_paths, output_path, instruction, worktree_root)`: Đọc file đầu vào, gọi `deepseek-flash`, ghi thẳng ra `output_path` bên trong `worktree_root` (chặn ghi ngoài phạm vi và chặn file nhạy cảm), chỉ trả về báo cáo ngắn (đường dẫn, số dòng, dung lượng).
  3. `read_board(repo_path?)`: Đọc `<git-common-dir>/multi-agent/board.json` dùng chung giữa mọi Git Worktree.
  4. `post_handoff(repo_path?, agent, worktree_branch, rev, changed_files, contracts_changed, next_tasks, blockers?)`: Kiểm tra khóa lạc quan `rev`, lưu `board.json` và xuất `HANDOFF.live.md`.
- **Phân định với `progress/`:** `.git/multi-agent/` dùng cho bàn giao tức thời xuyên worktree; `progress/` (skill `theo-doi-tien-do`) dùng cho lịch sử mốc dài hạn trên `main`.

## 5. Quy trình vận hành chuẩn (SOP) & `/handoff`
- **Đầu phiên:** Gọi `read_board`, kiểm tra `contracts_changed` và rebase `main` nếu cần.
- **Trong phiên:** Log > 300 dòng → `deepseek_analyze_files`; Test/mock > 100 dòng → `deepseek_generate_to_file`.
- **Cuối phiên (`/handoff`):** Chạy lệnh kiểm chứng (test/lint/build) → commit nhánh worktree → `post_handoff` → báo cáo ≤ 5 dòng.
