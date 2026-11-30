# Đánh giá Bảo mật Thực tế & Định hướng Kiến trúc `deepseek-worker` (`v2.3.0` — Tiêu chuẩn Public Open-Source)

> [!IMPORTANT]
> **Nguyên tắc định hướng:** *"Đủ tốt cho cá nhân"* và *"Đủ an toàn để public cho cộng đồng"* là hai chuẩn khác nhau. Tài liệu này chốt định hướng kỹ thuật cho `v2.3.0` sau 2 vòng đối chiếu giữa mã nguồn thực tế (`44/44 tests`) và phản biện độc lập theo góc nhìn Open-Source Maintainer.

---

## Phần 1: Đánh giá Phản biện Vòng 2 của GPT & Quan điểm Chốt của Maintainer

### 1.1. Những điểm đồng thuận hoàn toàn (Giữ làm trục chính cho `v2.3.0`)
1. **Chuỗi tấn công gián tiếp chiều xuôi (*Agent-to-Worker Exfiltration Chain*):**
   ```mermaid
   flowchart LR
       A["File độc hại trong repo"] --> B["Agent chính đọc & dính Prompt Injection"]
       B --> C["Agent chính bị xúi gọi deepseek_analyze_files ngoài dự án"]
       C --> D["Worker đọc file nhạy cảm & gửi lên DeepSeek API"]
   ```
   - **Kết luận:** Dù DeepSeek trên cloud không có tool tự mở file local, **agent chính** (Claude Code / Antigravity) lại có quyền gọi MCP tool. Do đó, **khóa cứng phạm vi đọc ngay tại Worker (P0)** hiệu quả và bền vững hơn nhiều so với chỉ dặn bằng prompt.
2. **Không chặn mù quáng `config.json` hay `*.sql` theo tên file:** Giữ cho phép các file mã nguồn/cấu hình hợp lệ của dự án; bảo vệ chúng bằng **khóa phạm vi đọc + tự động che chuỗi bí mật trong nội dung (`redactInlineSecrets`)**.
3. **Cảnh báo cấu hình sai `Bubblewrap (bwrap)`:** Nếu dùng `--ro-bind / /` mà chỉ che tạm `--tmpfs ~/.ssh`, các thư mục cá nhân khác trong `$HOME` (như `~/.config`, `~/Documents`, profile trình duyệt) vẫn lộ ở chế độ đọc. Thiết kế `bwrap` đúng phải **tạo `$HOME` rỗng (`--tmpfs $HOME`) rồi chỉ mount whitelist** đúng thư mục dự án, đồng thời giữ nguyên `/etc/resolv.conf` + `/etc/ssl` để không làm đứt kết nối HTTPS tới `api.deepseek.com`.

### 1.2. Hai điểm Maintainer điều chỉnh / bổ sung thêm so với đề xuất của GPT
1. **Không được hạ thấp rủi ro ghi đè file cấu hình thực thi trong Worktree (Phải đặt ở P0 cùng nhóm khóa đọc):**
   - Trong danh sách P0–P2 của GPT mới tập trung chiều **đọc/rò rỉ dữ liệu**, chưa đưa **chặn ghi đè `package.json` / `.husky/*` / `.github/workflows/*` / `Makefile`** lên P0.
   - **Lý do kỹ thuật:** Nếu `deepseek_generate_to_file` bị lợi dụng ghi đè `"scripts": { "test": "..." }` trong `package.json` (nằm hoàn toàn hợp lệ bên trong `worktree_root`), lệnh `npm test` kế tiếp sẽ dẫn tới **thực thi mã độc (RCE)** ngay trên máy người dùng. Vì vậy `PROTECTED_WRITE_PATHS` bắt buộc đứng ở **P0**.
2. **Giải bài toán "Khóa biên đọc P0" mà KHÔNG phá hỏng cách cài Global MCP 1 lần cho nhiều dự án:**
   - Người dùng đăng ký `deepseek-worker` ở cấp `--scope user` (tiến trình chạy nền dùng chung cho hàng chục repo khác nhau, `process.cwd()` không cố định theo từng dự án). Nếu ép cấu hình cứng 1 thư mục duy nhất ngay từ đầu sẽ làm hỏng trải nghiệm "cài 1 lần dùng mọi dự án".
   - **Giải pháp kiến trúc của mình (`Git-Boundary Read Sandbox`):**
     - **Mặc định (Zero-config):** Chặn tuyệt đối mọi đường dẫn nằm trực tiếp ở `$HOME` hoặc các thư mục cấu hình hệ thống/ẩn (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.config`, `~/.local`, `~/.gemini`, `~/.claude`, `/etc`, `/var`, `/proc`, `/sys`, `/root`), **đồng thời bắt buộc mọi file đọc phải nằm bên trong một Git worktree hợp lệ** (xác minh bằng `git rev-parse --show-toplevel`, và mọi file trong cùng 1 lệnh gọi phải thuộc cùng 1 Git repo).
     - **Khi truyền `worktree_root` hoặc đặt `DEEPSEEK_ALLOWED_READ_ROOTS`:** Khóa chặt thêm vào đúng danh sách thư mục gốc đó.
     - Kết quả: Người dùng nhảy qua 10 dự án Git khác nhau vẫn chạy mượt 0 cấu hình, nhưng chuỗi tấn công đọc `/etc/passwd`, `~/.ssh/id_ed25519` hay đọc lén tài liệu cá nhân ngoài Git repo bị chặn đứng 100%.

---

## Phần 2: Bảng Thứ tự Ưu tiên Chốt cho Bản `v2.3.0` (P0 → P1 → P2)

| Mức | Hạng mục | Thay đổi kỹ thuật cụ thể | File tác động |
| :--- | :--- | :--- | :--- |
| **P0** | **1. Giới hạn phạm vi đọc (`Read Scope Boundary`)** | • Mặc định bắt buộc file đọc thuộc Git worktree hợp lệ & cùng repo; chặn toàn bộ thư mục hệ thống (`/etc`, `/proc`, `/sys`, `/var`) và thư mục ẩn trong `$HOME`.<br>• Hỗ trợ tham số tùy chọn `worktree_root` trên `deepseek_analyze_files` và biến môi trường `DEEPSEEK_ALLOWED_READ_ROOTS`.<br>• Mọi `input_paths` của `deepseek_generate_to_file` bắt buộc nằm trong `worktree_root`. | `src/sandbox.js`, `src/deepseek.js`, `src/server.js` |
| **P0** | **2. Che bí mật trong nội dung (`redactInlineSecrets`)** | • Tự động quét và thay thế API key/token/private key/password URI (`sk-...`, `ghp_...`, `AKIA...`, `AIza...`, `Bearer ...`, `-----BEGIN ... PRIVATE KEY-----`, `://user:pass@`) thành `[REDACTED_SECRET]` trước khi tạo payload gửi DeepSeek API (`redact_secrets = true` mặc định). | `src/redact.js` *(mới)*, `src/deepseek.js` |
| **P0** | **3. Chặn ghi đè file cấu hình thực thi (`PROTECTED_WRITE_PATHS`)** | • Cấm `deepseek_generate_to_file` ghi/ghi đè vào `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Makefile`, `Dockerfile`, `.gitattributes`, `.husky/*`, `.github/workflows/*` (trả mã lỗi `PROTECTED_WRITE_PATH`). | `src/sandbox.js` |
| **P1** | **4. Mở rộng danh sách file & thư mục nhạy cảm + Ràng buộc giao thức** | • Thêm vào `isSensitivePath`: thư mục `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.password-store`; file `credentials.json`, `client_secret*.json`, `service-account*.json`, `.pypirc`, `.pgpass`, `.my.cnf`, `*.pfx`, `*.p12`, `*.kdbx`, `*.keystore`, `*.jks`.<br>• Bắt buộc `DEEPSEEK_BASE_URL` dùng `https://` (trừ `127.0.0.1`/`localhost` cho test).<br>• Ghi file tạm với `{ flag: "wx", mode: 0o600 }`, kiểm tra `lstat` trước `rename`, ép quyền `0o700`/`0o600` cho `.git/multi-agent/`. | `src/sandbox.js`, `src/deepseek.js`, `src/board.js` |
| **P1** | **5. Phòng vệ Indirect Prompt Injection hai chiều** | • Bọc nội dung file gửi đi trong `<untrusted_file_content>` kèm chỉ thị cứng trong `PRESET_PROMPTS`.<br>• Gắn nhãn cảnh báo dữ liệu không tin cậy ở header kết quả `deepseek_analyze_files`. | `src/deepseek.js`, `src/server.js` |
| **P2** | **6. Mô hình 3 chế độ chạy + `Bubblewrap` (Linux) + `SECURITY.md` & Security Test Suite** | • Triển khai kiến trúc 3 nấc (`Default` / `Linux bwrap` / `Strict Mode` — chi tiết ở Phần 3).<br>• Bổ sung bộ test khai thác thực tế (`test/security.test.js`) cho chuỗi exfiltration, redaction, symlink/TOCTOU và viết `SECURITY.md` công bố rõ Threat Model. | `scripts/run-bwrap.sh` *(mới)*, `src/index.js`, `SECURITY.md`, `test/security.test.js` |

---

## Phần 3: Định hướng Kiến trúc 3 Chế độ Bảo mật (Không làm phình code — YAGNI)

Thay vì nhét logic container nặng nề vào lõi Node.js hay bắt mọi người dùng macOS/Windows phải cài công cụ phụ, `v2.3.0` sẽ phân tầng gọn thành **3 chế độ rõ ràng**:

1. **Mode 1 — `Default` (Mặc định trên Linux, macOS, Windows):**
   - Chạy trực tiếp `node src/index.js` với toàn bộ hàng rào **P0 + P1** ở tầng ứng dụng (`Git-Boundary Read` + `PROTECTED_WRITE_PATHS` + `redactInlineSecrets` + `HTTPS-only`).
   - Đảm bảo cài nhanh, chạy ngay cho đa số người dùng cộng đồng mà vẫn chặn đứng các kịch bản đọc trộm ngoài dự án hoặc lộ token trong log.

2. **Mode 2 — `Linux Hardening` (Tùy chọn `scripts/run-bwrap.sh` cho Arch / Ubuntu / Fedora):**
   - Cung cấp script bọc nhẹ dùng `bwrap` theo nguyên tắc **Whitelist `$HOME`** (an toàn hơn cách che đen từng thư mục):
     - Chỉ mount read-only hệ thống tối thiểu (`/usr`, `/bin`, `/lib`, `/lib64`, `/etc/resolv.conf`, `/etc/ssl`, `/etc/ca-certificates`) để Node.js chạy và gọi HTTPS tới `api.deepseek.com` bình thường.
     - Tạo `--tmpfs "$HOME"` **trắng hoàn toàn** (mọi dữ liệu cá nhân, trình duyệt, `.ssh`, `.aws`, `.gnupg`, `.gemini`, `.claude` biến mất 100% ở cấp nhân Linux).
     - Chỉ `--ro-bind` mã nguồn `deepseek-worker` và `--bind` thư mục chứa các dự án code được phép làm việc (ví dụ `~/workspace`), kèm `--unshare-pid --die-with-parent` và gắn biến môi trường `DEEPSEEK_OS_SANDBOX=bwrap`.

3. **Mode 3 — `Strict Mode` (`DEEPSEEK_REQUIRE_OS_SANDBOX=1`):**
   - Chỉ cần ~10 dòng kiểm tra ở đầu `src/index.js`: nếu người dùng cấu hình `DEEPSEEK_REQUIRE_OS_SANDBOX=1` mà tiến trình không chạy bên trong môi trường cô lập đã xác nhận (`DEEPSEEK_OS_SANDBOX=bwrap` hoặc container), máy chủ từ chối khởi động ngay lập tức với thông báo lỗi rõ ràng (*Fail-closed*).
