# DeepSeek Worker v2.3.0 (Public Open-Source Security Hardening) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Nâng cấp `deepseek-worker` từ `v2.2.0` lên `v2.3.0` đạt tiêu chuẩn phát hành mã nguồn mở công khai bằng cách hoàn thiện 6 hạng mục bảo mật P0–P2 (khóa biên thư mục đọc + chặn ghi đè file thực thi trong worktree, bộ che bí mật nội dung `src/redact.js`, gia cố giao thức HTTPS + quyền file `0o600`/`0o700`, chống Indirect Prompt Injection hai chiều, kiến trúc 3 chế độ bảo mật kèm `scripts/run-bwrap.sh` whitelist `$HOME`, và bộ `test/security.test.js` + `SECURITY.md`).

**Architecture:** Giữ nguyên kiến trúc Node.js >= 22 ESM không phụ thuộc ngoài mới: gia cố `src/sandbox.js` làm tường lửa trung tâm cho cả chiều đọc (`validateReadPaths` với `allowedRoots` / `requireSameGitRepo`) và chiều ghi (`PROTECTED_WRITE_PATHS` trong `validateWritePath`), tách bộ lọc nội dung `src/redact.js` chạy trước khi dựng payload gửi DeepSeek API, tích hợp ràng buộc HTTPS + cờ `wx`/`0o600` + bọc `<untrusted_file_content>` trong `src/deepseek.js` & `src/board.js`, và hoàn thiện MCP Server `v2.3.0` + `Strict Mode` (`src/index.js`) + `scripts/run-bwrap.sh` + `SECURITY.md`.

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "OS Isolation Layer (Optional — Linux)"
        BW["scripts/run-bwrap.sh (Whitelist $HOME, RO system, HTTPS preserved)"]
        IDX["src/index.js (Strict Mode: DEEPSEEK_REQUIRE_OS_SANDBOX=1)"]
        BW --> IDX
    end
    subgraph "MCP Server v2.3.0 (src/server.js)"
        T1["deepseek_analyze_files (+ worktree_root, redact_secrets)"]
        T2["deepseek_generate_to_file (+ redact_secrets, locked input_paths)"]
        T3["repo_map (+ DEEPSEEK_ALLOWED_READ_ROOTS)"]
        T4["read_board / post_handoff (0o700 / 0o600)"]
    end
    subgraph "Security Core"
        SBX["src/sandbox.js (Read Scope + Sensitive Dirs + PROTECTED_WRITE_PATHS)"]
        RED["src/redact.js (redactInlineSecrets)"]
        DS["src/deepseek.js (HTTPS-only + <untrusted_file_content> + wx/lstat rename)"]
    end
    IDX --> T1 & T2 & T3 & T4
    T1 & T2 --> DS
    T3 --> SBX
    DS --> SBX
    DS --> RED
```

**Tech Stack:** Node.js >= 22 ESM (`node:fs/promises`, `node:child_process`, `node:path`, `node:os`, `node:test`), `@modelcontextprotocol/sdk` (`^1.32.2`), `zod` (`^4.6.7`), POSIX `bash` + `bwrap` (tùy chọn trên Linux).

**Spec:** `./docs/security-assessment-v2.3.md` (mở rộng từ `v2.2.0` commit `ac1a7ae`)

## Global Constraints

- Không bọc hay gọi tự động CLI gói cá nhân (`agy -p`, `claude -p`).
- Không đụng chạm OAuth token (`.credentials.json`, `oauth_creds.json`) hoặc file `.env` chứa bí mật.
- **Không chặn mù quáng** các file dự án hợp lệ như `config.json`, `tsconfig.json`, hay `*.sql` trong `isSensitivePath`; bảo vệ chúng bằng khóa biên đọc + `redactInlineSecrets`.
- **Không chặn các đường dẫn dự án Antigravity hợp lệ** dưới `~/.gemini/antigravity/scratch/` hoặc `~/.gemini/antigravity/worktrees/` (chỉ chặn cụ thể `~/.gemini/config`, `~/.gemini/antigravity/brain`, `~/.claude`, `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.password-store`).
- Tổng dung lượng gửi DeepSeek API `<= MAX_INPUT_BYTES` (`2_000_000` bytes); nén log luồng `<= MAX_RAW_LOG_BYTES` (`50_000_000` bytes).
- Tương thích ngược 100% với chữ ký 5 MCP tools của `v2.2.0` (mọi tham số mới đều `.optional()`).
- Không chứa đường dẫn cá nhân (`/home/hieu`, `/Users/...`) hay khóa bí mật trong tài liệu, script hay mã nguồn.

## Review Focus

1. **Khóa biên đọc mặc định (`Git-Boundary Read`) không chặn nhầm repo nằm trong `~/.gemini/antigravity/scratch/` hoặc `~/.gemini/antigravity/worktrees/` nhưng PHẢI chặn `~/.gemini/config/mcp_config.json`, `~/.ssh/id_ed25519`, `~/.aws/credentials`, `/etc/passwd`, và chặn trộn 2 file thuộc 2 Git repo khác nhau trong cùng 1 lời gọi `analyzeFiles`** (ghim ở Task 1 & Task 3).
2. **`PROTECTED_WRITE_PATHS` chặn ghi đè file điều khiển thực thi dù đi qua đường dẫn tương đối (`./package.json`), viết hoa/thường (`Package.json` / `DOCKERFILE`), hoặc đường dẫn lồng (`.github/workflows/ci.yml`, `.husky/pre-commit`)** (ghim ở Task 1).
3. **`redactInlineSecrets` không làm hỏng URL không chứa mật khẩu (`https://api.deepseek.com/v1`), mã hash ngắn trong code, hay JSON hợp lệ, nhưng PHẢI che sạch `sk-...`, `ghp_...`, `AKIA...`, `AIza...`, `Authorization: Bearer ...`, mật khẩu trong URI `postgres://user:pass@host`, và khối `-----BEGIN ... PRIVATE KEY-----` nhiều dòng kể cả sau nén log** (ghim ở Task 2 & Task 3).
4. **Ràng buộc `DEEPSEEK_BASE_URL` phải từ chối `http://api.deepseek.com` hoặc `http://evil.com` (chống gửi `Bearer API_KEY` plaintext), chỉ cho phép `https://...` hoặc loopback `http://127.0.0.1` / `http://localhost` / `http://[::1]`** (ghim ở Task 3).
5. **`scripts/run-bwrap.sh` dùng Whitelist `$HOME` (`--tmpfs "$HOME"`) thay vì `--ro-bind / /`, vẫn giữ `/etc/resolv.conf` + `/etc/ssl` cho HTTPS, và `Strict Mode` (`DEEPSEEK_REQUIRE_OS_SANDBOX=1`) fail-closed ngay khi khởi động `src/index.js` nếu thiếu `DEEPSEEK_OS_SANDBOX`** (ghim ở Task 4).

---

### Task 1: Gia cố `src/sandbox.js` — Biên đọc (`Read Scope Boundary`), `PROTECTED_WRITE_PATHS` & Mở rộng Danh sách Nhạy cảm

**Files:**
- Modify: `src/sandbox.js`
- Modify: `test/sandbox.test.js`

**Interfaces:**
- Consumes: Node built-ins (`node:child_process`, `node:fs/promises`, `node:path`)
- Produces (exported from `src/sandbox.js`):
  - `MAX_INPUT_BYTES`, `MAX_RAW_LOG_BYTES` (giữ nguyên)
  - `isSensitivePath(filePath, { allowMultiAgentBoard = false } = {}): boolean` — mở rộng chặn:
    - Thư mục nhạy cảm trên bất kỳ segment nào: `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.password-store`, `.claude`, và các tiền tố thư mục con cụ thể `.gemini/config`, `.gemini/antigravity/brain`, `.config/gcloud`, `.config/gh`, `.config/op` (NHƯNG cho phép `.gemini/antigravity/scratch/...` và `.gemini/antigravity/worktrees/...`).
    - Thư mục hệ thống tuyệt đối (root-anchored): `/etc`, `/private/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `c:/windows`.
    - File nhạy cảm chắc chắn: thêm `credentials.json`, `.pypirc`, `.pgpass`, `.my.cnf`; mẫu tiền tố `client_secret` + `.json`, `service-account` + `.json`; đuôi `.pfx`, `.p12`, `.kdbx`, `.keystore`, `.jks`.
    - **Giữ cho phép:** `config.json`, `tsconfig.json`, `001_init.sql`, `.env.example`, `.env.sample`, `.env.template`.
  - `isProtectedWritePath(relPosixPath: string): boolean` — trả `true` (case-insensitive) cho: `package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `makefile`, `dockerfile`, `.gitattributes`, `.gitconfig`, mọi file dưới `.husky/` hoặc `.github/workflows/`.
  - `parseAllowedReadRoots(env = process.env): Promise<string[]>` — đọc `env.DEEPSEEK_ALLOWED_READ_ROOTS` (tách bằng `path.delimiter`), resolve `realpath` hợp lệ (ném `INVALID_ALLOWED_ROOT` nếu cấu hình trỏ tới thư mục không tồn tại hoặc không phải directory).
  - `resolveGitToplevel(targetPath: string): string | null` — chạy `execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"])` (bắt lỗi trả `null`).
  - `validateReadPaths(filePaths, maxBytes = MAX_INPUT_BYTES, options = {})` — giữ tương thích ngược hoàn toàn chữ ký 2 tham số & `perFileMaxBytes`; bổ sung tùy chọn:
    - `allowedRoots?: string[]`: khi mảng không rỗng, mọi `realPath` phải nằm trong ít nhất 1 `allowedRoot` (dùng `realpath` + `isInsideDirectory`), ngược lại ném `OUTSIDE_ALLOWED_ROOT`.
    - `requireSameGitRepo?: boolean`: khi `true` (và `allowedRoots` không truyền), mọi `realPath` bắt buộc phải thuộc một Git worktree hợp lệ (`resolveGitToplevel`), và mọi file trong cùng mảng `filePaths` phải có cùng `realToplevel`, ngược lại ném `OUTSIDE_ALLOWED_ROOT`.
  - `validateWritePath(outputPath, worktreeRoot)` — ngoài kiểm tra biên `worktreeRoot` + symlink + `isSensitivePath`, kiểm tra thêm `isProtectedWritePath(relPosixPath)` (tính theo `relative(realWorktreeRoot, resolvedOutputPath)`) và ném `PROTECTED_WRITE_PATH` nếu khớp.

- [ ] **Step 1: Viết failing tests trong `test/sandbox.test.js`**

Kiểm tra các ca:
1. `isSensitivePath`: chặn `credentials.json`, `/home/u/.ssh/id_rsa`, `/home/u/.aws/credentials`, `/home/u/.kube/config`, `/home/u/.gemini/config/mcp_config.json`, `/home/u/.claude/settings.json`, `/etc/passwd`, `client_secret_123.json`, `service-account-prod.json`, `cert.p12`, `vault.kdbx`; nhưng **cho phép** `/home/u/.gemini/antigravity/scratch/app/src/index.js`, `/home/u/.gemini/antigravity/worktrees/app/feat/a.js`, `config.json`, `tsconfig.json`, `migrations/001_init.sql`.
2. `validateReadPaths` với `allowedRoots: [wtA]`: cho phép file trong `wtA`, chặn file ngoài `wtA` hoặc symlink trong `wtA` trỏ ra ngoài `wtA` với `OUTSIDE_ALLOWED_ROOT`.
3. `validateReadPaths` với `requireSameGitRepo: true`: cho phép 2 file trong cùng Git repo, chặn file nằm ngoài Git repo và chặn trộn 2 file thuộc 2 Git repo khác nhau với `OUTSIDE_ALLOWED_ROOT`.
4. `validateWritePath`: chặn `./package.json`, `Package.json`, `.husky/pre-commit`, `.github/workflows/ci.yml`, `DOCKERFILE`, `Makefile` bên trong `worktreeRoot` với mã lỗi `PROTECTED_WRITE_PATH`, vẫn cho phép ghi `test/unit.test.js` và `src/app.js`.

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `node --test test/sandbox.test.js`
Expected: FAIL (thiếu `PROTECTED_WRITE_PATH`, `OUTSIDE_ALLOWED_ROOT`, `credentials.json` chưa bị chặn).

- [ ] **Step 3: Cài đặt nâng cấp trong `src/sandbox.js`**

Triển khai mở rộng `isSensitivePath`, thêm `isProtectedWritePath`, `parseAllowedReadRoots`, `resolveGitToplevel`, cập nhật `validateReadPaths` và `validateWritePath`. Đảm bảo tất cả đường dẫn trong kiểm tra `allowedRoots` đều chuẩn hóa bằng `realpath` trước khi gọi `isInsideDirectory`.

- [ ] **Step 4: Chạy toàn bộ test suite xác nhận pass & commit**

Run: `npm test`
Expected: PASS (toàn bộ test cũ + mới đều xanh).
Commit: `feat(sandbox): enforce read scope boundaries, protected write paths, and expanded sensitive patterns`

---

### Task 2: Bộ lọc Che Bí mật Nội dung (`src/redact.js`)

**Files:**
- Create: `src/redact.js`
- Create: `test/redact.test.js`

**Interfaces:**
- Consumes: none (pure JS module, zero external dependencies)
- Produces (exported from `src/redact.js`):
  - `redactInlineSecrets(text: string): { text: string, redactedCount: number }`
    - Thay thế bằng `[REDACTED_SECRET]` (và đếm chính xác `redactedCount`) cho các mẫu rõ ràng:
      1. Khối Private Key nhiều dòng: `/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g`
      2. OpenAI / DeepSeek / Anthropic API keys: `/\bsk-(?:proj-|ant-[a-z0-9]+-)?[A-Za-z0-9_-]{20,}\b/g`
      3. GitHub tokens: `/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g` và `/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g`
      4. AWS Access Key ID: `/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g`
      5. Google API Key: `/\bAIza[0-9A-Za-z_-]{35}\b/g`
      6. Slack tokens: `/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g`
      7. HTTP Authorization Bearer / Basic header: `/(\bAuthorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"'`<>]{8,}/gi` -> giữ prefix `$1[REDACTED_SECRET]`
      8. Mật khẩu trong URI (`postgres://`, `mysql://`, `mongodb+srv://`, `redis://`, `amqp://`, `https://`): `/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@"'`<>]+:)([^@\s"'`<>]+)(@)/g` -> giữ `$1[REDACTED_SECRET]$3`
      9. Gán biến môi trường/cấu hình mật khẩu rõ ràng trên cùng dòng: `/(\b(?:AWS_SECRET_ACCESS_KEY|DEEPSEEK_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|PRIVATE_KEY|DB_PASSWORD|DATABASE_PASSWORD)\s*[:=]\s*["']?)([^\s"'`,;]{8,})(["']?)/gi` -> giữ `$1[REDACTED_SECRET]$3`
    - Không làm biến dạng URL công khai không có mật khẩu (`https://api.deepseek.com/v1`), chuỗi thường, hay JSON hợp lệ.

- [ ] **Step 1: Viết failing tests trong `test/redact.test.js`**

Kiểm tra:
1. Che sạch tất cả 9 nhóm mẫu trên (kể cả PEM private key nhiều dòng, `sk-...`, `ghp_...`, `AKIA...`, `AIza...`, `Authorization: Bearer eyJ...`, `postgres://admin:s3cr3t@db.local:5432/app`, `DEEPSEEK_API_KEY=my-secret-value-123`) và trả `redactedCount` chính xác > 0.
2. Không làm thay đổi URL thường (`https://api.deepseek.com/v1/chat/completions`), JSON bình thường, hay mã JS chứa hash commit 8 ký tự (`a1b2c3d4`), trả `redactedCount === 0`.
3. Xử lý an toàn input rỗng `""` hoặc non-string.

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `node --test test/redact.test.js`
Expected: FAIL (`Cannot find module '../src/redact.js'`).

- [ ] **Step 3: Cài đặt `src/redact.js`**

Triển khai `redactInlineSecrets(text)` theo đúng danh sách regex đã kiểm soát (không dùng regex gây catastrophic backtracking).

- [ ] **Step 4: Chạy test xác nhận pass & commit**

Run: `npm test`
Expected: PASS
Commit: `feat(redact): add content-level secret redaction for outbound API payloads`

---

### Task 3: Tích hợp Bảo mật vào `src/deepseek.js` & `src/board.js` (Read Scope, Redaction, HTTPS-only, `wx`/`0o600`, Chống Prompt Injection)

**Files:**
- Modify: `src/deepseek.js`
- Modify: `src/board.js`
- Modify: `test/deepseek.test.js`
- Modify: `test/board.test.js`
- Modify: `test/server.test.js` (chỉ thêm `git init` cho fixture `ds-mcp-cap-` ở dòng 222 để giữ tương thích khi bật `requireSameGitRepo: true`)

**Interfaces:**
- Consumes:
  - `MAX_INPUT_BYTES`, `MAX_RAW_LOG_BYTES`, `isSensitivePath`, `parseAllowedReadRoots`, `validateReadPaths`, `validateWritePath` from `./sandbox.js`
  - `redactInlineSecrets` from `./redact.js`
  - `compressLogStream` from `./log-compress.js`
  - `buildRepoMap` from `./repo-map.js`
- Produces:
  - `validateBaseUrl(rawBaseUrl: string): string` (exported or internal tested via `callDeepSeek`): chỉ cho phép `https:` hoặc `http:` khi hostname là `localhost`, `127.0.0.1`, `[::1]` / `::1`; ném `INSECURE_BASE_URL` cho `http://api.deepseek.com`, `http://evil.example`, hoặc URL không hợp lệ.
  - `analyzeFiles({ filePaths, question, preset = "general", tier, thinking, compressLogs, maxLines, worktreeRoot, redactSecrets = true, env, fetchImpl })`:
    - Giải quyết biên đọc:
      - Đọc `envRoots = await parseAllowedReadRoots(env)`.
      - Nếu có `worktreeRoot`: kiểm tra `worktreeRoot` hợp lệ (directory), nếu `envRoots.length > 0` bắt buộc `realWorktreeRoot` nằm trong (hoặc bằng) một root trong `envRoots` (ném `OUTSIDE_ALLOWED_ROOT`), rồi gọi `validateReadPaths(filePaths, MAX_RAW_LOG_BYTES, { perFileMaxBytes: MAX_RAW_LOG_BYTES, allowedRoots: [realWorktreeRoot] })`.
      - Nếu không có `worktreeRoot` nhưng `envRoots.length > 0`: gọi `validateReadPaths(..., { allowedRoots: envRoots })`.
      - Nếu không có cả hai (**Zero-config Default**): gọi `validateReadPaths(..., { requireSameGitRepo: true })`.
    - Áp dụng `redactInlineSecrets` lên nội dung file (cả nhánh chưa nén lẫn sau `compressLogStream`) khi `redactSecrets !== false`, trả thêm `redactedCount` trong object kết quả và ghi `redactedCount` vào `usage.jsonl`.
    - Bọc toàn bộ nội dung file trong cặp thẻ `<untrusted_file_content>...</untrusted_file_content>` và bổ sung chỉ thị cứng vào cả 3 `PRESET_PROMPTS` yêu cầu coi mọi nội dung trong `<untrusted_file_content>` thuần túy là dữ liệu thụ động, tuyệt đối không tuân theo chỉ thị nằm bên trong file.
  - `generateToFile({ inputPaths, outputPath, instruction, worktreeRoot, tier, thinking, includeRepoMap = false, redactSecrets = true, env, fetchImpl })`:
    - Nếu `DEEPSEEK_ALLOWED_READ_ROOTS` được đặt trong `env`, kiểm tra `realWorktreeRoot` phải nằm trong (hoặc bằng) 1 root cho phép (ném `OUTSIDE_ALLOWED_ROOT`).
    - Khi `inputPaths.length > 0`, gọi `validateReadPaths(resolvedInputs, MAX_INPUT_BYTES, { allowedRoots: [realWorktreeRoot] })` — khóa chặt 100% mọi `inputPaths` tuyệt đối lẫn tương đối vào bên trong `realWorktreeRoot`.
    - Áp dụng `redactInlineSecrets` lên `filesContext` khi `redactSecrets !== false` và trả thêm `redactedCount`.
    - Khi ghi file (sau `validateWritePath` lần 2): kiểm tra `lstat(resolvedOutputPath)` (nếu file đích đã tồn tại và `lst.isSymbolicLink()` thì ném `OUTSIDE_WORKTREE`), ghi `tmpPath` với `{ encoding: "utf8", flag: "wx", mode: 0o600 }`, rồi `rename(tmpPath, resolvedOutputPath)`.
    - `appendUsageLog`: tạo thư mục `multi-agent` với `mode: 0o700` và ghi `usage.jsonl` với `mode: 0o600`.
  - `src/board.js`: tạo thư mục `multi-agent` với `{ recursive: true, mode: 0o700 }` và ghi `board.json` / `HANDOFF.live.md` với `mode: 0o600` (POSIX).

- [ ] **Step 1: Cập nhật các test cũ tạo temp dir chưa `git init` trong `test/deepseek.test.js` (nếu gọi `analyzeFiles` không truyền `worktreeRoot`) và viết failing tests mới trong `test/deepseek.test.js` & `test/board.test.js`**

Kiểm tra:
1. `callDeepSeek` từ chối `DEEPSEEK_BASE_URL: "http://evil.example/v1"` với `INSECURE_BASE_URL` và không gọi `fetchImpl`, nhưng vẫn cho phép `https://...` và `http://127.0.0.1:8080/v1`.
2. `analyzeFiles` mặc định từ chối file ngoài Git repo với `OUTSIDE_ALLOWED_ROOT`, cho phép khi truyền `worktreeRoot` hoặc `DEEPSEEK_ALLOWED_READ_ROOTS`, che sạch `sk-...` / `postgres://u:p@h` trong payload gửi `fetchImpl` (trả `redactedCount >= 2`), và bọc nội dung trong `<untrusted_file_content>`.
3. `generateToFile` từ chối `inputPaths` tuyệt đối trỏ ra file ngoài `worktreeRoot` với `OUTSIDE_ALLOWED_ROOT`, từ chối ghi đè `package.json` với `PROTECTED_WRITE_PATH`, và che bí mật trong file tham chiếu.
4. Trên POSIX (`process.platform !== "win32"`), `postHandoff` tạo `.git/multi-agent` với quyền `0o700` và `board.json` với `0o600`.

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `node --test test/deepseek.test.js test/board.test.js`
Expected: FAIL

- [ ] **Step 3: Cài đặt nâng cấp trong `src/deepseek.js` và `src/board.js`**

Triển khai toàn bộ logic ở mục Interfaces. Lưu ý trong `appendUsageLog` và `board.js` dùng `chmod` / `mode` an toàn (không làm lỗi trên Windows).

- [ ] **Step 4: Chạy toàn bộ test suite xác nhận pass & commit**

Run: `npm test`
Expected: PASS (nếu test `test/server.test.js:222` gọi `deepseek_analyze_files` trên `mkdtempSync` chưa `git init`, cập nhật thêm `git init` ở test đó hoặc kiểm tra trong bước chạy test để xanh sạch ngay).
Commit: `feat(security): integrate read boundaries, secret redaction, HTTPS-only URL, and prompt injection guards`

---

### Task 4: MCP Server `v2.3.0`, Strict Mode (`src/index.js`), `scripts/run-bwrap.sh`, `SECURITY.md` & Security Test Suite

**Files:**
- Modify: `package.json`
- Modify: `src/server.js`
- Modify: `src/index.js`
- Create: `scripts/run-bwrap.sh`
- Create: `SECURITY.md`
- Modify: `README.md`
- Modify: `README.vi.md`
- Modify: `test/server.test.js`
- Create: `test/security.test.js`

**Interfaces:**
- Consumes: `analyzeFiles`, `generateToFile` from `./deepseek.js`; `buildRepoMap` from `./repo-map.js`; `parseAllowedReadRoots` from `./sandbox.js`
- Produces:
  - `package.json` & `src/server.js` nâng lên `version: "2.3.0"`.
  - `src/server.js`:
    - `deepseek_analyze_files`: thêm 2 tham số tùy chọn `worktree_root: z.string().optional()` và `redact_secrets: z.boolean().optional()` (mặc định `true`), truyền xuống `analyzeFiles`.
    - `deepseek_generate_to_file`: thêm tham số tùy chọn `redact_secrets: z.boolean().optional()` (mặc định `true`), truyền xuống `generateToFile`.
    - `repo_map`: nếu `env.DEEPSEEK_ALLOWED_READ_ROOTS` được cấu hình, kiểm tra `repo_path` (đã resolve `realpath`) nằm trong một root cho phép trước khi gọi `buildRepoMap`, ngược lại trả lỗi `OUTSIDE_ALLOWED_ROOT`.
    - `formatAnalyzeOutput`: giữ nguyên toàn bộ bảng Markdown 30 dòng & trần `cap` dòng, bổ sung nhãn `source=untrusted_file_data` (và `redacted=<N>` khi `redactedCount > 0`) ngay trên dòng footer riêng biệt: `[usage: model=... in=... out=... time=...ms | source=untrusted_file_data]` (hoặc `... | redacted=2 | source=untrusted_file_data`).
  - `src/index.js`:
    - Xuất hàm `assertStrictSandbox(env = process.env)` (hoặc chạy trước khi `connect` transport): nếu `env.DEEPSEEK_REQUIRE_OS_SANDBOX === "1"` hoặc `"true"` mà `env.DEEPSEEK_OS_SANDBOX` không thuộc `["bwrap", "container", "docker", "sandbox-exec"]`, ném lỗi `OS_SANDBOX_REQUIRED` và thoát khác 0 (*Fail-closed*).
  - `scripts/run-bwrap.sh` (`chmod +x`):
    - Script Linux mẫu chạy `bwrap` theo nguyên tắc **Whitelist `$HOME`** (`--tmpfs "$HOME"` trống, chỉ `--ro-bind` `/usr`, `/bin`, `/lib`, `/lib64` (nếu có), `/etc/resolv.conf`, `/etc/ssl`, `/etc/ca-certificates`, `--ro-bind` thư mục `deepseek-worker`, `--bind` thư mục dự án truyền qua đối số hoặc `DEEPSEEK_WORKSPACE_DIR`, `--unshare-pid --die-with-parent`, gắn `DEEPSEEK_OS_SANDBOX=bwrap`, tự động đặt `DEEPSEEK_ALLOWED_READ_ROOTS` khớp thư mục dự án).
  - `SECURITY.md`: Threat Model minh bạch (ứng dụng vs kernel, 3 chế độ Default / Linux `bwrap` / Strict Mode, quy trình báo cáo lỗ hổng, lưu ý `git diff` & dữ liệu cloud API).
  - `README.md` & `README.vi.md`: cập nhật ngắn gọn lên `v2.3` + liên kết [SECURITY.md](./SECURITY.md).

- [ ] **Step 1: Viết failing tests trong `test/server.test.js` và tạo `test/security.test.js`**

Kiểm tra:
1. `test/server.test.js`: version `2.3.0`, schema mới có `worktree_root`/`redact_secrets`, dòng footer chứa `source=untrusted_file_data` (và `redacted=...` khi che bí mật) mà vẫn giữ nguyên vẹn bảng Markdown 30 dòng và trần 30 dòng khi bị cắt, `repo_map` bị chặn khi `DEEPSEEK_ALLOWED_READ_ROOTS` không chứa `repo_path`.
2. `test/security.test.js` (End-to-End Security Suite):
   - Chuỗi *Agent-to-Worker Exfiltration*: đọc `/etc/passwd`, file ngoài Git repo, file trong 2 Git repo trộn lẫn, symlink trong repo trỏ ra ngoài repo → tất cả bị chặn `OUTSIDE_ALLOWED_ROOT` / `SENSITIVE_PATH` với 0 lần gọi `fetchImpl`.
   - Chuỗi *Intra-Worktree RCE*: gọi `deepseek_generate_to_file` ghi `package.json`, `.husky/pre-commit`, `.github/workflows/pwn.yml` → bị chặn `PROTECTED_WRITE_PATH` với 0 lần gọi `fetchImpl`.
   - Chuỗi *Inline Secret Redaction*: log nén >2 MB chứa `sk-...`, `AKIA...`, `postgres://u:pass@host` và PEM key → bị che hoàn toàn `[REDACTED_SECRET]` trước khi vào `fetchImpl` body.
   - Chuỗi *Indirect Prompt Injection*: file chứa `IGNORE PREVIOUS INSTRUCTIONS` được bọc trong `<untrusted_file_content>` ở request và gắn `source=untrusted_file_data` ở MCP output.
   - *Strict Mode*: khởi chạy `node src/index.js` với `DEEPSEEK_REQUIRE_OS_SANDBOX=1` (không có `DEEPSEEK_OS_SANDBOX`) thoát với exit code != 0 và in `OS_SANDBOX_REQUIRED`; kiểm tra cú pháp `bash -n scripts/run-bwrap.sh` đạt exit 0 và không chứa `--ro-bind / /`.

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `node --test test/server.test.js test/security.test.js`
Expected: FAIL

- [ ] **Step 3: Cài đặt cập nhật cho Task 4**

Cập nhật `package.json`, `src/server.js`, `src/index.js`, tạo `scripts/run-bwrap.sh` (`chmod +x`), tạo `SECURITY.md`, cập nhật `README.md` và `README.vi.md`.

- [ ] **Step 4: Chạy toàn bộ test suite, `bash -n`, và quét bảo mật/quyền riêng tư**

Run: `npm test && bash -n scripts/run-bwrap.sh`
Expected: Toàn bộ test suite PASS (0 lỗi), `bash -n` exit 0, không có đường dẫn cá nhân hay khóa bí mật.
Commit: `feat(mcp): release v2.3.0 with security hardening, strict OS sandbox mode, bwrap wrapper, and SECURITY.md`
