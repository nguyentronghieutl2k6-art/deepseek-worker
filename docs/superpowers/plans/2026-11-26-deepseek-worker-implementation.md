# DeepSeek Worker MCP & Multi-Agent Workflow v2.0 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Xây dựng trọn bộ MCP Server `deepseek-worker` (path-based file I/O + bảng tin xuyên Git Worktree có khóa `rev`), bộ lệnh `/handoff` và trình cài đặt cấu hình an toàn cho Antigravity và Claude Code.

**Architecture:** Một gói Node.js ESM gọn nhẹ (`deepseek-worker`) giao tiếp qua Stdio MCP, tách làm 3 lõi độc lập: `board.js` quản lý trạng thái bàn giao nguyên tử trong `<git-common-dir>/multi-agent/`, `sandbox.js` kiểm soát biên an toàn đường dẫn đọc/ghi theo `worktree_root`, và `deepseek.js` gọi `deepseek-flash` trực tiếp từ đĩa ra đĩa để không làm phình ngữ cảnh của Claude Code / Antigravity. Đi kèm là bộ mẫu skill/command `/handoff`, rule dự án và script gộp cấu hình không phá hủy (`install-customizations.js`).

**Architecture Diagram:**

```mermaid
graph TD
    subgraph "MCP Entry (Stdio)"
        IDX["src/index.js"] --> SRV["src/server.js (4 MCP Tools)"]
    end
    subgraph "Core Engines"
        SRV --> BRD["src/board.js (git-common-dir + rev lock)"]
        SRV --> DS["src/deepseek.js (analyzeFiles & generateToFile)"]
        DS --> SBX["src/sandbox.js (realpath & secret guard)"]
    end
    subgraph "Customizations & Setup"
        INST["scripts/install-customizations.js"] --> TPL["templates/ (handoff skill + rules)"]
    end
```

**Tech Stack:** Node.js >= 22 ESM (`node:test`, built-in `fetch`, `node:fs/promises`, `node:child_process`), `@modelcontextprotocol/sdk` (`^1.32.2`), `zod` (`^4.6.7`).

**Spec:** [2026-11-26-multi-agent-workflow-v2-design.md](file:///home/hieu/.gemini/antigravity/scratch/deepseek-worker/docs/superpowers/specs/2026-11-26-multi-agent-workflow-v2-design.md)

## Global Constraints

- Không bọc hay gọi tự động CLI gói cá nhân (`agy -p`, `claude -p`) trong bất kỳ đoạn code, script hay template nào.
- Không đọc, ghi đè hoặc đụng chạm tới OAuth token / `.credentials.json` của người dùng.
- Endpoint mặc định: `https://api.deepseek.com` (đọc từ `DEEPSEEK_BASE_URL`), model mặc định: `deepseek-flash` (đọc từ `DEEPSEEK_MODEL`), tắt `thinking` mặc định trừ khi `thinking: true`.
- `deepseek_analyze_files` trả về bản tóm tắt tối đa 30 dòng; `deepseek_generate_to_file` ghi thẳng ra `output_path` trong `worktree_root` và không bao giờ trả toàn bộ nội dung file vừa sinh về ngữ cảnh agent chính.
- Shared Board lưu tại `<git-common-dir>/multi-agent/board.json` kèm bản đọc được `<git-common-dir>/multi-agent/HANDOFF.live.md`, có kiểm tra khóa `rev`.

## Review Focus

1. **Symlink trỏ ra ngoài `worktree_root` khi ghi file** (`worktree_root/sublink/out.test.js` trỏ sang `/tmp/outside`): `validateWritePath` phải phân giải `realpath` của thư mục cha gần nhất đang tồn tại và từ chối với mã `OUTSIDE_WORKTREE` (ghim ở Task 2).
2. **Đọc nhầm file chứa bí mật qua `deepseek_analyze_files`** (`.env`, `.env.local`, `.credentials.json`, `id_rsa`, `.git/config`): `validateReadPaths` phải chặn ngay với mã `SENSITIVE_PATH` trước khi đọc nội dung (ghim ở Task 2).
3. **Hai Git Worktree cùng gọi `post_handoff` với cùng số `rev` cũ**: lượt ghi sau phải bị từ chối với mã `REV_CONFLICT` kèm trạng thái `board` mới nhất, tuyệt đối không ghi đè mất dữ liệu của lượt trước (ghim ở Task 1).
4. **Model `deepseek-flash` bọc code sinh ra trong cặp dấu ```` ```lang ... ``` ```` hoặc trả bản phân tích dài quá 30 dòng**: `generateToFile` phải bóc vỏ code fence ngoài cùng trước khi ghi xuống đĩa, và `analyzeFiles` phải cắt đúng trần 30 dòng (ghim ở Task 3).
5. **File `~/.gemini/config/mcp_config.json` đã có sẵn MCP khác (`zalo`, `google-classroom`) hoặc đã điền `DEEPSEEK_API_KEY` thật**: `install-customizations.js` phải giữ nguyên mọi server khác và không ghi đè khóa thật bằng chuỗi placeholder (ghim ở Task 5).

---

### Task 1: Khởi tạo Package & Module Shared Board xuyên Git Worktree

**Files:**
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/package.json`
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/.gitignore`
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/src/board.js`
- Test: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/test/board.test.js`

**Interfaces:**
- Consumes: none
- Produces:
  - `resolveGitCommonDir(repoPath?: string): string` (ném lỗi `err.code = "NOT_GIT_REPO"` nếu ngoài Git repo)
  - `readBoard(repoPath?: string): Promise<{ rev: number, updatedAt: string | null, latest: object | null, history: object[] }>`
  - `postHandoff(input: { repoPath?: string, agent: string, worktreeBranch: string, rev: number, changedFiles: string[], contractsChanged: string[], nextTasks: string[], blockers?: string[] }): Promise<{ rev: number, updatedAt: string, latest: object, history: object[] }>` (ném lỗi `err.code = "REV_CONFLICT"` kèm `err.board` nếu `input.rev !== current.rev`)

- [ ] **Step 1: Tạo `package.json`, `.gitignore` và cài đặt dependencies**

Trong `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/package.json`: khai báo `"name": "deepseek-worker"`, `"version": "2.0.0"`, `"type": "module"`, `"bin": { "deepseek-worker": "./src/index.js" }`, `"scripts": { "test": "node --test test/*.test.js", "start": "node src/index.js" }`, `"dependencies": { "@modelcontextprotocol/sdk": "^1.32.2", "zod": "^4.6.7" }`. Tạo `.gitignore` bỏ qua `node_modules/`. Chạy `npm install`.

- [ ] **Step 2: Viết failing test trong `test/board.test.js`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { resolveGitCommonDir, readBoard, postHandoff } from "../src/board.js";

test("shares live board across main repo and secondary git worktree with rev locking", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-board-"));
  const mainRepo = join(base, "main");
  const uiWorktree = join(base, "wt-ui");
  try {
    execFileSync("git", ["init", "-b", "main", mainRepo]);
    execFileSync("git", ["-C", mainRepo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", mainRepo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", mainRepo, "commit", "--allow-empty", "-m", "init"]);
    execFileSync("git", ["-C", mainRepo, "worktree", "add", "-b", "feat/ui", uiWorktree]);

    assert.equal(resolveGitCommonDir(mainRepo), resolveGitCommonDir(uiWorktree));
    const initial = await readBoard(uiWorktree);
    assert.equal(initial.rev, 0);

    const afterFirst = await postHandoff({
      repoPath: mainRepo,
      agent: "claude-code",
      worktreeBranch: "main",
      rev: 0,
      changedFiles: ["src/types.ts"],
      contractsChanged: ["UserDTO added"],
      nextTasks: ["Build profile UI"],
      blockers: []
    });
    assert.equal(afterFirst.rev, 1);

    const seenByWorktree = await readBoard(uiWorktree);
    assert.equal(seenByWorktree.rev, 1);
    assert.deepEqual(seenByWorktree.latest.contractsChanged, ["UserDTO added"]);

    const liveMd = join(resolveGitCommonDir(uiWorktree), "multi-agent", "HANDOFF.live.md");
    assert.equal(existsSync(liveMd), true);
    assert.match(readFileSync(liveMd, "utf8"), /UserDTO added/);

    await assert.rejects(
      () => postHandoff({
        repoPath: uiWorktree,
        agent: "antigravity",
        worktreeBranch: "feat/ui",
        rev: 0,
        changedFiles: ["src/App.tsx"],
        contractsChanged: [],
        nextTasks: [],
      }),
      (err) => err.code === "REV_CONFLICT" && err.board?.rev === 1
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("rejects non-git directory with NOT_GIT_REPO", () => {
  const nonGit = mkdtempSync(join(tmpdir(), "ds-nongit-"));
  try {
    assert.throws(() => resolveGitCommonDir(nonGit), (err) => err.code === "NOT_GIT_REPO");
  } finally {
    rmSync(nonGit, { recursive: true, force: true });
  }
});
```

- [ ] **Step 3: Chạy test xác nhận fail**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test`
Expected: FAIL (`Cannot find module '../src/board.js'`)

- [ ] **Step 4: Cài đặt `src/board.js`**

Dùng `execFileSync("git", ["-C", targetPath, "rev-parse", "--path-format=absolute", "--git-common-dir"])` để lấy đường dẫn tuyệt đối của `.git` chung. Lưu `board.json` nguyên tử qua file tạm `.tmp-${process.pid}-${Date.now()}` rồi `rename`, giữ tối đa 20 mục trong `history`, và kết xuất `HANDOFF.live.md` rõ ràng (rev, thời gian, agent, nhánh, file đổi, contract đổi, việc tiếp, blockers).

- [ ] **Step 5: Chạy test xác nhận pass & commit**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test`
Expected: PASS (2/2 tests)
Commit vào git repo `/home/hieu/.gemini/antigravity/scratch/deepseek-worker`: `feat(board): add shared git-common-dir board with optimistic rev locking`

---

### Task 2: Module Rào chắn Đường dẫn & Bảo vệ Bí mật (`sandbox.js`)

**Files:**
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/src/sandbox.js`
- Test: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/test/sandbox.test.js`

**Interfaces:**
- Consumes: none
- Produces:
  - `MAX_INPUT_BYTES = 2_000_000`
  - `isSensitivePath(filePath: string): boolean`
  - `validateReadPaths(filePaths: string[], maxBytes?: number): Promise<Array<{ requestedPath: string, realPath: string, size: number }>>` (mã lỗi: `"EMPTY_PATHS" | "SENSITIVE_PATH" | "FILE_NOT_FOUND" | "NOT_A_FILE" | "INPUT_TOO_LARGE"`)
  - `validateWritePath(outputPath: string, worktreeRoot: string): Promise<{ realWorktreeRoot: string, resolvedOutputPath: string }>` (mã lỗi: `"INVALID_WORKTREE" | "OUTSIDE_WORKTREE" | "SENSITIVE_PATH"`)

- [ ] **Step 1: Viết failing test trong `test/sandbox.test.js`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateReadPaths, validateWritePath } from "../src/sandbox.js";

test("blocks reading sensitive files (.env, .credentials.json, .git/config) but allows .env.example", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-sbx-"));
  try {
    writeFileSync(join(dir, ".env"), "SECRET=1");
    writeFileSync(join(dir, ".env.local"), "SECRET=2");
    writeFileSync(join(dir, ".credentials.json"), "{}");
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "config"), "[core]");
    writeFileSync(join(dir, ".env.example"), "SECRET=");

    for (const bad of [".env", ".env.local", ".credentials.json", ".git/config"]) {
      await assert.rejects(
        () => validateReadPaths([join(dir, bad)]),
        (err) => err.code === "SENSITIVE_PATH"
      );
    }
    const ok = await validateReadPaths([join(dir, ".env.example")]);
    assert.equal(ok.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("blocks path traversal, symlink escape outside worktreeRoot, and sensitive output paths", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-wt-"));
  const wt = join(base, "wt");
  const outside = join(base, "outside");
  mkdirSync(wt);
  mkdirSync(outside);
  symlinkSync(outside, join(wt, "escape-link"));
  try {
    await assert.rejects(
      () => validateWritePath(join(wt, "..", "outside", "pwn.js"), wt),
      (err) => err.code === "OUTSIDE_WORKTREE"
    );
    await assert.rejects(
      () => validateWritePath(join(wt, "escape-link", "newdir", "out.test.js"), wt),
      (err) => err.code === "OUTSIDE_WORKTREE"
    );
    await assert.rejects(
      () => validateWritePath(join(wt, ".env"), wt),
      (err) => err.code === "SENSITIVE_PATH"
    );
    const valid = await validateWritePath(join(wt, "tests", "unit", "user.test.js"), wt);
    assert.match(valid.resolvedOutputPath, /tests\/unit\/user\.test\.js$/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("rejects total input bytes exceeding maxBytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-size-"));
  try {
    writeFileSync(join(dir, "big.log"), "x".repeat(500));
    await assert.rejects(
      () => validateReadPaths([join(dir, "big.log")], 100),
      (err) => err.code === "INPUT_TOO_LARGE"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test`
Expected: FAIL (`Cannot find module '../src/sandbox.js'`)

- [ ] **Step 3: Cài đặt `src/sandbox.js`**

Trong `validateWritePath(outputPath, worktreeRoot)`: phân giải `realpath(worktreeRoot)`; đi ngược từ `path.resolve(worktreeRoot, outputPath)` lên thư mục cha gần nhất đã tồn tại trên đĩa, gọi `realpath` lên thư mục cha đó rồi nối lại phần đuôi chưa tạo để phát hiện mọi symlink trỏ ra ngoài `realWorktreeRoot`. Kiểm tra cả `requestedPath` lẫn đường dẫn đã phân giải qua `isSensitivePath` (chặn `.env`, `.env.*` trừ `.env.example`/`.env.sample`/`.env.template`, `.credentials.json`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`, và mọi đường dẫn có thành phần `.git`).

- [ ] **Step 4: Chạy test xác nhận pass & commit**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test`
Expected: PASS
Commit: `feat(sandbox): enforce worktree write boundary, symlink check, and secret guard`

---

### Task 3: Module DeepSeek Path-Based Engine (`deepseek.js`)

**Files:**
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/src/deepseek.js`
- Test: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/test/deepseek.test.js`

**Interfaces:**
- Consumes: `validateReadPaths`, `validateWritePath` from `./sandbox.js`
- Produces:
  - `stripCodeFences(text: string): string`
  - `capLines(text: string, maxLines?: number): string`
  - `callDeepSeek(opts: { messages: Array<{role: string, content: string}>, thinking?: boolean, env?: object, fetchImpl?: Function, timeoutMs?: number }): Promise<{ content: string, model: string, usage: object }>`
  - `analyzeFiles(opts: { filePaths: string[], question: string, thinking?: boolean, env?: object, fetchImpl?: Function }): Promise<{ summary: string, model: string, filesRead: string[], usage: object }>`
  - `generateToFile(opts: { inputPaths: string[], outputPath: string, instruction: string, worktreeRoot: string, thinking?: boolean, env?: object, fetchImpl?: Function }): Promise<{ outputPath: string, lineCount: number, byteCount: number, model: string, usage: object }>`

- [ ] **Step 1: Viết failing test trong `test/deepseek.test.js`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeFiles, generateToFile, stripCodeFences } from "../src/deepseek.js";

test("analyzeFiles sends file contents to deepseek-flash and caps summary at 30 lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-api-"));
  const logFile = join(dir, "app.log");
  writeFileSync(logFile, "ERROR at line 1\nOK at line 2\n");

  let capturedBody;
  const fakeFetch = async (url, init) => {
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    capturedBody = JSON.parse(init.body);
    const fortyLines = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}`).join("\n");
    return new Response(JSON.stringify({
      model: "deepseek-flash",
      choices: [{ message: { content: fortyLines } }],
      usage: { prompt_tokens: 50, completion_tokens: 40 }
    }), { status: 200 });
  };

  try {
    const res = await analyzeFiles({
      filePaths: [logFile],
      question: "Find errors",
      thinking: true,
      env: { DEEPSEEK_API_KEY: "sk-test-real" },
      fetchImpl: fakeFetch
    });
    assert.equal(capturedBody.model, "deepseek-flash");
    assert.deepEqual(capturedBody.thinking, { type: "enabled" });
    assert.equal(res.summary.split("\n").length, 30);
    assert.match(res.summary, /truncated to 30 lines/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generateToFile strips markdown code fences, writes directly to disk, and omits raw code from return object", async () => {
  const wt = mkdtempSync(join(tmpdir(), "ds-gen-"));
  const srcFile = join(wt, "math.js");
  const outFile = join(wt, "test", "math.test.js");
  writeFileSync(srcFile, "export const add = (a, b) => a + b;\n");

  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body.thinking, { type: "disabled" });
    return new Response(JSON.stringify({
      model: "deepseek-flash",
      choices: [{ message: { content: "```js\nimport assert from 'node:assert';\nassert.equal(1 + 1, 2);\n```" } }],
      usage: { prompt_tokens: 30, completion_tokens: 20 }
    }), { status: 200 });
  };

  try {
    const result = await generateToFile({
      inputPaths: [srcFile],
      outputPath: outFile,
      instruction: "Write unit tests",
      worktreeRoot: wt,
      env: { DEEPSEEK_API_KEY: "sk-test-real" },
      fetchImpl: fakeFetch
    });
    const written = readFileSync(outFile, "utf8");
    assert.equal(written.includes("```"), false);
    assert.match(written, /assert\.equal\(1 \+ 1, 2\)/);
    assert.equal("content" in result, false);
    assert.equal(result.lineCount, 2);
  } finally {
    rmSync(wt, { recursive: true, force: true });
  }
});

test("rejects missing or placeholder DEEPSEEK_API_KEY with MISSING_API_KEY", async () => {
  const wt = mkdtempSync(join(tmpdir(), "ds-key-"));
  const f = join(wt, "a.txt");
  writeFileSync(f, "hi");
  try {
    await assert.rejects(
      () => analyzeFiles({ filePaths: [f], question: "?", env: { DEEPSEEK_API_KEY: "YOUR_DEEPSEEK_API_KEY" } }),
      (err) => err.code === "MISSING_API_KEY"
    );
  } finally {
    rmSync(wt, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test`
Expected: FAIL (`Cannot find module '../src/deepseek.js'`)

- [ ] **Step 3: Cài đặt `src/deepseek.js`**

Thực thi `callDeepSeek`, `stripCodeFences`, `capLines`, `analyzeFiles`, `generateToFile` đúng chữ ký ở mục Interfaces. Trong `generateToFile`: cho phép `inputPaths` rỗng `[]` (ví dụ khi sinh mock data thuần túy từ mô tả schema), chỉ gọi `validateReadPaths` khi `inputPaths.length > 0`, luôn gọi `validateWritePath(outputPath, worktreeRoot)`, tạo thư mục cha bằng `mkdir(..., { recursive: true })`, ghi nguyên tử qua file tạm và chỉ trả về `{ outputPath, lineCount, byteCount, model, usage }`.

- [ ] **Step 4: Chạy test xác nhận pass & commit**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test`
Expected: PASS
Commit: `feat(deepseek): add path-based analyzeFiles and generateToFile with fence stripping`

---

### Task 4: Đóng gói MCP Server (`server.js` & `index.js`) và Kiểm thử Giao thức MCP

**Files:**
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/src/server.js`
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/src/index.js`
- Test: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/test/server.test.js`

**Interfaces:**
- Consumes: `readBoard`, `postHandoff` from `./board.js`; `analyzeFiles`, `generateToFile` from `./deepseek.js`
- Produces:
  - `createMcpServer(deps?: { env?: object, fetchImpl?: Function }): McpServer` đăng ký đúng 4 MCP tools:
    1. `deepseek_analyze_files`
    2. `deepseek_generate_to_file`
    3. `read_board`
    4. `post_handoff`
  - CLI entrypoint `src/index.js` chạy `StdioServerTransport`

- [ ] **Step 1: Viết failing integration test qua `InMemoryTransport` trong `test/server.test.js`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/server.js";

test("exposes all 4 spec tools over MCP protocol and handles round-trip calls & structured errors", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ds-mcp-"));
  execFileSync("git", ["init", "-b", "main", repo]);
  writeFileSync(join(repo, "sample.log"), "WARN slow query\n");

  const fakeFetch = async () => new Response(JSON.stringify({
    model: "deepseek-flash",
    choices: [{ message: { content: "1 warning found at sample.log:1" } }],
    usage: { prompt_tokens: 10, completion_tokens: 8 }
  }), { status: 200 });

  const server = createMcpServer({ env: { DEEPSEEK_API_KEY: "sk-ok" }, fetchImpl: fakeFetch });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["deepseek_analyze_files", "deepseek_generate_to_file", "post_handoff", "read_board"]
    );

    const postRes = await client.callTool({
      name: "post_handoff",
      arguments: {
        repo_path: repo,
        agent: "antigravity",
        worktree_branch: "feat/ui",
        rev: 0,
        changed_files: ["ui.tsx"],
        contracts_changed: [],
        next_tasks: ["Add tests"]
      }
    });
    assert.equal(postRes.isError, undefined);

    const boardRes = await client.callTool({ name: "read_board", arguments: { repo_path: repo } });
    const parsedBoard = JSON.parse(boardRes.content[0].text);
    assert.equal(parsedBoard.rev, 1);

    const analyzeRes = await client.callTool({
      name: "deepseek_analyze_files",
      arguments: { file_paths: [join(repo, "sample.log")], question: "Summarize warnings" }
    });
    assert.match(analyzeRes.content[0].text, /1 warning found/);

    const errRes = await client.callTool({
      name: "deepseek_analyze_files",
      arguments: { file_paths: [join(repo, ".env")], question: "Leak?" }
    });
    assert.equal(errRes.isError, true);
    assert.match(errRes.content[0].text, /SENSITIVE_PATH/);
  } finally {
    await client.close();
    await server.close();
    rmSync(repo, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test`
Expected: FAIL (`Cannot find module '../src/server.js'`)

- [ ] **Step 3: Cài đặt `src/server.js` và `src/index.js`**

Sử dụng `McpServer.registerTool` với schema `zod` cho cả 4 công cụ đúng tên tham số snake_case trong Spec v2.0. Mọi handler bọc `try / catch`, khi có lỗi trả `{ isError: true, content: [{ type: "text", text: JSON.stringify({ error: err.code || "INTERNAL_ERROR", message: err.message, ...(err.board ? { current_board: err.board } : {}) }, null, 2) }] }`. Trong `src/index.js`: thêm shebang `#!/usr/bin/env node`, kết nối `StdioServerTransport` và `chmod +x src/index.js`.

- [ ] **Step 4: Chạy test xác nhận pass & commit**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test`
Expected: PASS
Commit: `feat(mcp): wire 4 MCP tools over stdio and add protocol integration tests`

---

### Task 5: Bộ Skill `/handoff`, Rule Mẫu & Trình Gắn Cấu hình Không Phá hủy

**Files:**
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/templates/skills/handoff/SKILL.md`
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/templates/commands/handoff.md`
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/templates/AGENTS.multi-agent.md`
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/templates/CLAUDE.multi-agent.md`
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/scripts/install-customizations.js`
- Create: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/README.md`
- Test: `/home/hieu/.gemini/antigravity/scratch/deepseek-worker/test/install.test.js`

**Interfaces:**
- Consumes: đường dẫn thực thi `src/index.js` từ Task 4
- Produces:
  - `installCustomizations(opts: { geminiConfigDir: string, claudeDir: string, serverEntryPath?: string, dryRun?: boolean }): Promise<{ actions: string[], claudeMcpCommand: string }>`

- [ ] **Step 1: Viết failing test trong `test/install.test.js`**

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCustomizations } from "../scripts/install-customizations.js";

test("merges deepseek-worker into mcp_config.json without clobbering existing servers or real API keys", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-inst-"));
  const geminiDir = join(base, "gemini-config");
  const claudeDir = join(base, "claude");
  try {
    writeFileSync(join(base, "init"), "");
    await installCustomizations({ geminiConfigDir: geminiDir, claudeDir, dryRun: false });

    assert.equal(existsSync(join(geminiDir, "skills", "handoff", "SKILL.md")), true);
    assert.equal(existsSync(join(claudeDir, "skills", "handoff", "SKILL.md")), true);
    assert.equal(existsSync(join(claudeDir, "commands", "handoff.md")), true);

    // Simulate existing servers + already-filled user API key
    writeFileSync(join(geminiDir, "mcp_config.json"), JSON.stringify({
      mcpServers: {
        zalo: { command: "npx", args: ["@ardennguyen/zalo-mcp"] },
        "deepseek-worker": {
          command: "node",
          args: ["/old/path/index.js"],
          env: { DEEPSEEK_API_KEY: "sk-my-real-secret", DEEPSEEK_MODEL: "deepseek-flash" }
        }
      }
    }, null, 2));

    const second = await installCustomizations({
      geminiConfigDir: geminiDir,
      claudeDir,
      serverEntryPath: "/new/path/index.js",
      dryRun: false
    });

    const merged = JSON.parse(readFileSync(join(geminiDir, "mcp_config.json"), "utf8"));
    assert.deepEqual(merged.mcpServers.zalo, { command: "npx", args: ["@ardennguyen/zalo-mcp"] });
    assert.deepEqual(merged.mcpServers["deepseek-worker"].args, ["/new/path/index.js"]);
    assert.equal(merged.mcpServers["deepseek-worker"].env.DEEPSEEK_API_KEY, "sk-my-real-secret");
    assert.match(second.claudeMcpCommand, /claude mcp add-json/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Chạy test xác nhận fail**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test`
Expected: FAIL (`Cannot find module '../scripts/install-customizations.js'`)

- [ ] **Step 3: Tạo bộ `templates/`, `scripts/install-customizations.js` và `README.md`**

1. `templates/skills/handoff/SKILL.md` và `templates/commands/handoff.md`: quy định đúng 4 bước SOP cuối phiên (chạy lệnh test/build thực tế → kiểm tra `git status` & commit gọn trên nhánh worktree → gọi `read_board` lấy `rev` mới nhất rồi `post_handoff` → in báo cáo ≤ 5 dòng cho người dùng; tuyệt đối không gọi CLI `agy -p` hay `claude -p`).
2. `templates/AGENTS.multi-agent.md` và `templates/CLAUDE.multi-agent.md`: quy tắc dán vào dự án (Đầu phiên `read_board`, ngưỡng >300 dòng log dùng `deepseek_analyze_files`, >100 dòng test/mock dùng `deepseek_generate_to_file`, Contract-first, Quota fallback, phân biệt `.git/multi-agent/` với `progress/`).
3. `scripts/install-customizations.js`: gộp an toàn vào `<geminiConfigDir>/mcp_config.json` (giữ nguyên mọi server khác và giữ nguyên `DEEPSEEK_API_KEY` nếu khác rỗng và khác `"YOUR_DEEPSEEK_API_KEY"`), sao chép skill/command `/handoff`, và in lệnh `claude mcp add-json` chuẩn cho người dùng tự chạy hoặc áp dụng. Hỗ trợ chạy từ dòng lệnh với `--dry-run` (mặc định khi không truyền cờ) và `--apply`.
4. `README.md`: hướng dẫn nhanh 3 bước (điền `DEEPSEEK_API_KEY`, khởi tạo Git Worktree cho dự án, dùng `/handoff`).

- [ ] **Step 4: Chạy toàn bộ test suite & chạy thử `--dry-run`, sau đó commit**

Run: `npm --prefix /home/hieu/.gemini/antigravity/scratch/deepseek-worker test && node /home/hieu/.gemini/antigravity/scratch/deepseek-worker/scripts/install-customizations.js --dry-run`
Expected: Toàn bộ 5 file test PASS (exit code 0), `--dry-run` liệt kê đúng các file dự kiến cập nhật mà không sửa đĩa.
Commit: `feat(setup): add /handoff skill, project rule templates, and safe installer`
