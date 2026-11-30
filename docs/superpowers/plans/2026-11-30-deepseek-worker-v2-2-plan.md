# DeepSeek Worker v2.2 (Log Compression, Tier Routing, QA Presets & Repo Map) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Nâng cấp `deepseek-worker` từ `v2.1.0` lên `v2.2.0` bằng cách ghép 3 năng lực mới (nén log dòng trùng cho file tới 50 MB, định tuyến `tier: "fast" | "deep"` giữa `deepseek-flash` và `deepseek-v4-pro` kèm preset `qa_audit`/`log_root_cause`, và công cụ cục bộ `repo_map` tốn \$0) đồng thời vá 3 lỗi biên tiềm ẩn của `v2.1.0`.

**Architecture:** Giữ nguyên kiến trúc Node.js ESM không phụ thuộc ngoài mới: tách `src/log-compress.js` đọc luồng (`node:readline`) gom dòng log trùng trước khi nạp vào bộ nhớ, mở rộng `src/deepseek.js` với bộ chọn model theo `tier` (`deepseek-flash` vs `deepseek-v4-pro`) + bảng system prompt theo `preset`, và thêm `src/repo-map.js` dùng `git ls-files` + `isSensitivePath` trích xuất cây thư mục cùng chữ ký hàm/class chính với chi phí \$0 API.

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "MCP Tools (src/server.js v2.2.0)"
        T1["deepseek_analyze_files (preset + tier + compress_logs)"]
        T2["deepseek_generate_to_file (tier + include_repo_map)"]
        T3["read_board / post_handoff (v2.1.0)"]
        T4["repo_map (Local $0 Git + Symbol Scanner)"]
    end
    subgraph "Core Modules"
        T1 --> DS["src/deepseek.js (Tier Router: flash vs v4-pro)"]
        T2 --> DS
        DS --> LC["src/log-compress.js (50MB Stream Deduplicator)"]
        DS --> SBX["src/sandbox.js (Normalized Secret Guard)"]
        T4 --> RM["src/repo-map.js (git ls-files + Export Signatures)"]
        T2 --> RM
        RM --> SBX
    end
```

**Tech Stack:** Node.js >= 22 ESM (`node:readline`, `node:fs`, `node:child_process`, `node:test`), `@modelcontextprotocol/sdk` (`^1.32.2`), `zod` (`^4.6.7`).

**Spec:** `./docs/superpowers/specs/2026-11-26-multi-agent-workflow-v2-design.md` (mở rộng từ `v2.1.0` commit `ec04cb2`)

## Global Constraints

- Không bọc hay gọi tự động CLI gói cá nhân (`agy -p`, `claude -p`).
- Không đụng chạm OAuth token (`.credentials.json`, `oauth_creds.json`) hoặc file `.env` chứa bí mật.
- Model định tuyến thực tế đã xác minh trên `GET https://api.deepseek.com/models`: `tier: "fast"` dùng `DEEPSEEK_MODEL` (mặc định `deepseek-flash`), `tier: "deep"` dùng `DEEPSEEK_PRO_MODEL` (mặc định `deepseek-v4-pro`, tự bật `thinking: true` trừ khi truyền rõ `thinking: false`).
- Tổng dung lượng văn bản thực tế gửi lên DeepSeek API không vượt quá `MAX_INPUT_BYTES` (`2_000_000` bytes), trong khi chế độ nén log trên đĩa cho phép đọc luồng tối đa `MAX_RAW_LOG_BYTES` (`50_000_000` bytes).
- Tương thích ngược 100% với mọi lệnh gọi 4 MCP tools cũ của `v2.0` / `v2.1`.

## Review Focus

1. **Vượt rào `isSensitivePath` bằng dấu chấm cuối đường dẫn (`/repo/.env/.`) hoặc đọc nhầm `oauth_creds.json` / `.npmrc` / `.netrc`**: phải chuẩn hóa dot-segments trước khi so tên file và bổ sung các tên file thông tin xác thực vào `EXACT_SENSITIVE_NAMES` (ghim ở Task 1).
2. **Nổ RAM (OOM) khi nén file log 30–50 MB bằng `readFile`**: `compressLogFile` bắt buộc đọc theo luồng từng dòng (`createReadStream` + `readline`) thay vì nạp nguyên chuỗi 50 MB vào RAM, và từ chối ngay file > `MAX_RAW_LOG_BYTES` hoặc file nhị phân có byte `\0` (ghim ở Task 1).
3. **Hỏng dòng thứ 30 của bảng Markdown khi `summary` dài đúng `maxLines` mà không bị cắt**: `formatAnalyzeOutput` không được nối ` | [usage: ...]` vào đuôi dòng nội dung hợp lệ cuối cùng làm vỡ bảng `qa_audit` (ghim ở Task 4).
4. **Xung đột ưu tiên giữa `tier` và `thinking` / `preset`**: khi `preset: "qa_audit"` mà người dùng không truyền `tier`, mặc định nâng lên `tier: "deep"` (`deepseek-v4-pro` + `thinking: true`), nhưng nếu người dùng truyền tường minh `tier: "fast"` hoặc `thinking: false` thì phải tôn trọng lựa chọn tường minh đó (ghim ở Task 2).
5. **`repo_map` làm lộ tên/chữ ký trong file nhạy cảm được Git theo dõi nhầm (vd commit nhầm `id_rsa` hoặc `.env.production`)**: dù lấy danh sách từ `git ls-files`, `repo_map` vẫn bắt buộc lọc từng đường dẫn qua `isSensitivePath` trước khi đưa vào cây hoặc mở đọc chữ ký hàm (ghim ở Task 3).

---

### Task 1: Gia cố `sandbox.js` & Bộ Nén Log Luồng 50 MB (`src/log-compress.js`)

**Files:**
- Modify: `src/sandbox.js`
- Create: `src/log-compress.js`
- Modify: `test/sandbox.test.js`
- Create: `test/log-compress.test.js`

**Interfaces:**
- Consumes: `isSensitivePath` from `./sandbox.js`
- Produces:
  - `MAX_RAW_LOG_BYTES = 50_000_000` exported from `src/sandbox.js`
  - `validateReadPaths(filePaths, maxBytes = MAX_INPUT_BYTES, { perFileMaxBytes } = {})`: hỗ trợ kiểm tra trần riêng khi bật chế độ nén luồng
  - `normalizeLogSignature(line: string): string` và `compressLogStream(filePath: string, opts?: { maxOutputBytes?: number, contextLines?: number }): Promise<{ compressedText: string, rawBytes: number, compressedBytes: number, totalLines: number, keptLines: number, dedupedGroups: number }>` trong `src/log-compress.js` (ném `BINARY_FILE_NOT_SUPPORTED` nếu phát hiện byte `\0` trong 4 KB đầu)

- [ ] **Step 1: Viết failing tests trong `test/sandbox.test.js` và `test/log-compress.test.js`**

Kiểm tra:
1. `isSensitivePath("/repo/.env/.") === true`, `isSensitivePath("/repo/oauth_creds.json") === true`, `isSensitivePath("/repo/.npmrc") === true`.
2. `compressLogStream` nén 10.000 dòng log lặp lại (khác nhau mỗi timestamp ISO `2026-11-30T08:00:01Z`, IP, request UUID, PID) xuống còn vài dòng có nhãn `[×10000]`, giữ nguyên toàn bộ khối `ERROR` / stack trace liền kề, và ném `BINARY_FILE_NOT_SUPPORTED` với file nhị phân chứa `\0`.

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `npm test`
Expected: FAIL (`Cannot find module '../src/log-compress.js'` và fail assertion `.env/.`)

- [ ] **Step 3: Cài đặt cập nhật `src/sandbox.js` và tạo `src/log-compress.js`**

1. Trong `src/sandbox.js`: chuẩn hóa các segment `.` và `..` trước khi xét `lowerBase`; thêm `"oauth_creds.json"`, `".npmrc"`, `".netrc"` vào `EXACT_SENSITIVE_NAMES`; export `MAX_RAW_LOG_BYTES = 50_000_000`.
2. Trong `src/log-compress.js`: đọc 4 KB đầu kiểm tra byte `0x00`; dùng `createReadStream` + `readline.createInterface({ crlfDelay: Infinity })` gom các dòng có cùng chữ ký chuẩn hóa (thay timestamp ISO/epoch, UUID, hex dài ≥8 ký tự, số nguyên đứng rời bằng `<TS>`, `<UUID>`, `<HEX>`, `<NUM>`), luôn giữ dòng khớp `/\b(error|fatal|exception|traceback|panic|fail(?:ed|ure)?)\b/i` kèm `contextLines = 3` dòng sau đó (stack trace), và dừng cắt an toàn ở `maxOutputBytes`.

- [ ] **Step 4: Chạy test xác nhận pass & commit**

Run: `npm test`
Expected: PASS
Commit: `feat(logs): add streaming log deduplicator and harden sandbox path normalization`

---

### Task 2: Module Bản đồ Cấu trúc Dự án Cục bộ (`src/repo-map.js`)

**Files:**
- Create: `src/repo-map.js`
- Create: `test/repo-map.test.js`

**Interfaces:**
- Consumes: `isSensitivePath` from `./sandbox.js`
- Produces:
  - `buildRepoMap(opts: { repoPath?: string, maxDepth?: number, maxFiles?: number, includeSymbols?: boolean }): Promise<{ root: string, totalFiles: number, shownFiles: number, truncated: boolean, mapText: string }>` (ném `NOT_GIT_REPO` hoặc fallback `readdir` an toàn nếu thư mục hợp lệ nhưng chưa `git init`? Quy định rõ: hỗ trợ cả Git repo qua `git ls-files --cached --others --exclude-standard` lẫn thư mục thường qua quét bỏ qua `node_modules`, `.git`, `.venv`, `dist`, `build`, `coverage`)

- [ ] **Step 1: Viết failing tests trong `test/repo-map.test.js`**

Kiểm tra:
1. Tạo repo Git tạm có `.gitignore` bỏ qua `dist/`, có 1 file `.env.production` bị `git add -f` nhầm, và 2 file `src/auth.js` (`export async function verifyToken(tok)`), `tool/worker.py` (`class FlowRunner:`, `def run_batch(items):`).
2. `buildRepoMap({ repoPath, includeSymbols: true })` loại bỏ cả `dist/` lẫn `.env.production` (nhờ `isSensitivePath`), trả về `mapText` chứa `src/auth.js` kèm chữ ký `verifyToken` và `tool/worker.py` kèm `FlowRunner` / `run_batch`.
3. Tuân thủ `maxDepth` và `maxFiles` (`truncated: true` khi vượt trần).

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `npm test`
Expected: FAIL (`Cannot find module '../src/repo-map.js'`)

- [ ] **Step 3: Cài đặt `src/repo-map.js`**

Dùng `git -C <root> ls-files -z --cached --others --exclude-standard` khi nằm trong Git repo (fallback sang duyệt cây bỏ qua thư mục rác chuẩn khi ngoài Git repo). Lọc bỏ mọi đường dẫn khớp `isSensitivePath(relPath)`. Khi `includeSymbols: true`, chỉ đọc tối đa `16 KB` đầu của các file mã nguồn (`.js`, `.mjs`, `.ts`, `.tsx`, `.py`, `.go`, `.rs`, `.java`), trích xuất tối đa 8 dòng khai báo `export ... function/class/const/interface/type`, `def `, `class `, `func `, `pub fn ` cho mỗi file.

- [ ] **Step 4: Chạy test xác nhận pass & commit**

Run: `npm test`
Expected: PASS
Commit: `feat(repo-map): add zero-cost local repository structure and symbol scanner`

---

### Task 3: Định tuyến Model (`tier`), Presets (`qa_audit` / `log_root_cause`) & Tích hợp Nén Log trong `src/deepseek.js`

**Files:**
- Modify: `src/deepseek.js`
- Modify: `test/deepseek.test.js`

**Interfaces:**
- Consumes: `MAX_INPUT_BYTES`, `MAX_RAW_LOG_BYTES`, `validateReadPaths`, `validateWritePath` from `./sandbox.js`; `compressLogStream` from `./log-compress.js`; `buildRepoMap` from `./repo-map.js`
- Produces:
  - `resolveModelAndThinking({ tier, thinking, preset, env }): { model: string, thinking: boolean, tier: "fast" | "deep" }`
    - `preset === "qa_audit"` mặc định `tier = "deep"` nếu `tier` chưa truyền; các trường hợp khác mặc định `tier = "fast"`.
    - `tier === "deep"` chọn `env.DEEPSEEK_PRO_MODEL || "deepseek-v4-pro"` và mặc định `thinking = true` (nếu `thinking === undefined`).
    - `tier === "fast"` chọn `env.DEEPSEEK_MODEL || "deepseek-flash"` và mặc định `thinking = false` (nếu `thinking === undefined`).
  - Mở rộng `analyzeFiles({ filePaths, question, preset = "general", tier, thinking, compressLogs, maxLines, env, fetchImpl })`
    - `preset`: `"general" | "qa_audit" | "log_root_cause"` (`qa_audit` dùng system prompt checklist SQLi / command injection / path traversal / race condition / unhandled errors / resource leak trả bảng `file:line | severity | issue`, mặc định `maxLines = 80` nếu người dùng không truyền `maxLines`; `log_root_cause` mặc định bật `compressLogs = true`).
    - Tự động bật `compressLogs` khi `compressLogs === true`, `preset === "log_root_cause"`, hoặc tổng kích thước file > `MAX_INPUT_BYTES` (tối đa `MAX_RAW_LOG_BYTES`). Ghi cả `rawInputBytes` và `inputBytes` vào `usage.jsonl`.
  - Mở rộng `generateToFile({ inputPaths, outputPath, instruction, worktreeRoot, tier, thinking, includeRepoMap = false, env, fetchImpl })`

- [ ] **Step 1: Viết failing tests trong `test/deepseek.test.js`**

Kiểm tra:
1. `resolveModelAndThinking`: `tier: "fast"` -> `deepseek-flash` + `thinking: false`; `tier: "deep"` -> `deepseek-v4-pro` + `thinking: true`; `preset: "qa_audit"` tự chọn `deepseek-v4-pro` nhưng nếu truyền `tier: "fast", thinking: false` thì tôn trọng `deepseek-flash` + `thinking: false`.
2. `analyzeFiles` với file log假 2.5 MB (> `MAX_INPUT_BYTES` 2 MB nhưng < 50 MB) chứa dòng lặp tự động nén qua `compressLogStream`, gửi thành công lên DeepSeek (< 2 MB), và ghi `rawInputBytes > 2_500_000` + `inputBytes < 50_000` + `tier` + `preset` vào `usage.jsonl`.
3. `generateToFile` với `includeRepoMap: true` đính kèm `Repository map:` vào prompt tham chiếu và hỗ trợ `tier: "deep"`.

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `npm test`
Expected: FAIL

- [ ] **Step 3: Cài đặt nâng cấp trong `src/deepseek.js`**

Triển khai `resolveModelAndThinking`, bảng `PRESET_PROMPTS`, tích hợp `compressLogStream` khi `shouldCompress` bật (đảm bảo tổng `compressedBytes` gửi đi vẫn `<= MAX_INPUT_BYTES`, nếu sau nén vẫn > 2 MB thì ném `INPUT_TOO_LARGE`), và tích hợp `buildRepoMap` khi `includeRepoMap: true`.

- [ ] **Step 4: Chạy test xác nhận pass & commit**

Run: `npm test`
Expected: PASS
Commit: `feat(deepseek): add fast/deep model routing, qa_audit/log presets, and auto log compression`

---

### Task 4: Nâng cấp MCP Server lên `v2.2.0`, Vá lỗi Footer Dòng 30 & Cập nhật Tài liệu

**Files:**
- Modify: `package.json`
- Modify: `src/server.js`
- Modify: `test/server.test.js`
- Modify: `README.md`
- Modify: `templates/global-rules.md`

**Interfaces:**
- Consumes: `analyzeFiles`, `generateToFile` from `./deepseek.js`; `buildRepoMap` from `./repo-map.js`; `readBoard`, `postHandoff` from `./board.js`
- Produces:
  - MCP Server `v2.2.0` với **5 tools**: `deepseek_analyze_files`, `deepseek_generate_to_file`, `read_board`, `post_handoff`, `repo_map`

- [ ] **Step 1: Viết failing tests trong `test/server.test.js`**

Kiểm tra:
1. `listTools()` trả về đúng 5 tools (`deepseek_analyze_files`, `deepseek_generate_to_file`, `post_handoff`, `read_board`, `repo_map`).
2. Gọi `deepseek_analyze_files` với `preset: "qa_audit"` chuyển đúng sang `deepseek-v4-pro`; khi model trả về đúng `30` dòng bảng Markdown (không bị cắt), dòng thứ 30 của bảng **không bị nối dính** chuỗi ` | [usage: ...]` làm hỏng cột Markdown (footer đặt ở dòng riêng hoặc chỉ nối trên dòng `... [truncated ...]`).
3. Gọi tool `repo_map` qua giao thức MCP trả về cây thư mục + chữ ký hàm hợp lệ mà không cần `DEEPSEEK_API_KEY`.

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `npm test`
Expected: FAIL

- [ ] **Step 3: Cập nhật `package.json`, `src/server.js`, `README.md` và `templates/global-rules.md`**

1. Nâng version lên `2.2.0` ở `package.json` và `src/server.js`.
2. Sửa `formatAnalyzeOutput` trong `src/server.js`: luôn đặt footer `[usage: ...]` trên dòng riêng cuối cùng, và khi truyền `maxLines` xuống `capLines` dùng `cap` cho phần nội dung (hoặc nếu cần tổng số dòng trả về `<= cap` khi bị cắt thì dành `cap - 1` dòng nội dung + 1 dòng footer riêng biệt — không bao giờ nối ` | [usage: ...]` vào đuôi một dòng nội dung thật!).
3. Mở rộng schema `deepseek_analyze_files` (`preset`, `tier`, `compress_logs`), `deepseek_generate_to_file` (`tier`, `include_repo_map`), và đăng ký tool `repo_map` (`repo_path?`, `max_depth?`, `max_files?`, `include_symbols?`).
4. Cập nhật `README.md` và `templates/global-rules.md` ngắn gọn theo 5 tools của `v2.2.0` (không chứa đường dẫn cá nhân).

- [ ] **Step 4: Chạy toàn bộ test suite & quét bảo mật trước khi hoàn tất**

Run: `npm test`
Expected: Toàn bộ test suite PASS (0 lỗi).
Commit: `feat(mcp): release v2.2.0 with repo_map tool, tier/preset schemas, and clean footer formatting`
