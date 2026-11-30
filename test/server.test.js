import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createMcpServer } from "../src/server.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENTRY_SCRIPT = resolve(__dirname, "..", "src", "index.js");

test("exposes all 5 spec tools over MCP protocol and handles round-trip calls & structured errors", async () => {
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
    assert.equal(client.getServerVersion()?.version, "2.3.0");

    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["deepseek_analyze_files", "deepseek_generate_to_file", "post_handoff", "read_board", "repo_map"]
    );

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.deepEqual(
      Object.keys(byName.deepseek_analyze_files.inputSchema.properties).sort(),
      ["compress_logs", "file_paths", "max_lines", "preset", "question", "redact_secrets", "thinking", "tier", "worktree_root"]
    );
    assert.deepEqual(
      Object.keys(byName.deepseek_generate_to_file.inputSchema.properties).sort(),
      ["include_repo_map", "input_paths", "instruction", "output_path", "redact_secrets", "thinking", "tier", "worktree_root"]
    );
    assert.deepEqual(
      Object.keys(byName.read_board.inputSchema.properties).sort(),
      ["history_limit", "repo_path"]
    );
    assert.deepEqual(
      Object.keys(byName.post_handoff.inputSchema.properties).sort(),
      ["agent", "blockers", "changed_files", "contracts_changed", "decisions", "next_tasks", "repo_path", "rev", "worktree_branch"]
    );
    assert.deepEqual(
      Object.keys(byName.repo_map.inputSchema.properties).sort(),
      ["include_symbols", "max_depth", "max_files", "repo_path"]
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
        next_tasks: ["Add tests"],
        decisions: { voice: "am_fenrir:0.6,am_michael:0.4" }
      }
    });
    assert.equal(postRes.isError, undefined);
    const postedPayload = JSON.parse(postRes.content[0].text);
    assert.equal("history" in postedPayload, false);
    assert.deepEqual(postedPayload.decisions, { voice: "am_fenrir:0.6,am_michael:0.4" });

    const boardRes = await client.callTool({
      name: "read_board",
      arguments: { repo_path: repo, history_limit: 1 }
    });
    const parsedBoard = JSON.parse(boardRes.content[0].text);
    assert.equal(parsedBoard.rev, 1);
    assert.equal(parsedBoard.history.length, 1);
    assert.equal(parsedBoard.historyTotal, 1);
    assert.deepEqual(parsedBoard.decisions, { voice: "am_fenrir:0.6,am_michael:0.4" });
    assert.equal(parsedBoard.worktreeStatus.behindMain, 0);

    const analyzeRes = await client.callTool({
      name: "deepseek_analyze_files",
      arguments: { file_paths: [join(repo, "sample.log")], question: "Summarize warnings", max_lines: 60 }
    });
    assert.match(analyzeRes.content[0].text, /1 warning found/);
    assert.match(
      analyzeRes.content[0].text,
      /\[usage: model=deepseek-flash in=10 out=8 time=\d+ms \| source=untrusted_file_data\]/
    );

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

test("handles deepseek_generate_to_file without leaking generated code and returns current_board on REV_CONFLICT", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ds-mcp-gen-"));
  execFileSync("git", ["init", "-b", "main", repo]);
  const srcFile = join(repo, "sum.js");
  const outFile = join(repo, "test", "sum.test.js");
  writeFileSync(srcFile, "export const sum = (a, b) => a + b;\n");

  const secretGeneratedMarker = "UNIQUE_GENERATED_TEST_BODY_DO_NOT_ECHO_TO_AGENT";
  const fakeFetch = async () => new Response(JSON.stringify({
    model: "deepseek-flash",
    choices: [{
      message: {
        content: `\`\`\`js\n// ${secretGeneratedMarker}\nimport assert from "node:assert";\nassert.equal(2 + 2, 4);\n\`\`\``
      }
    }],
    usage: { prompt_tokens: 24, completion_tokens: 18 }
  }), { status: 200 });

  const server = createMcpServer({ env: { DEEPSEEK_API_KEY: "sk-ok" }, fetchImpl: fakeFetch });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const genRes = await client.callTool({
      name: "deepseek_generate_to_file",
      arguments: {
        input_paths: [srcFile],
        output_path: outFile,
        instruction: "Write unit tests for sum",
        worktree_root: repo
      }
    });
    assert.equal(genRes.isError, undefined);
    const genText = genRes.content[0].text;
    assert.equal(genText.includes(secretGeneratedMarker), false);
    const genReport = JSON.parse(genText);
    assert.equal(genReport.lineCount, 3);
    assert.equal(genReport.model, "deepseek-flash");

    const diskContent = readFileSync(outFile, "utf8");
    assert.match(diskContent, new RegExp(secretGeneratedMarker));
    assert.equal(diskContent.includes("```"), false);

    // Outside-worktree write is blocked with structured JSON error
    const escapeRes = await client.callTool({
      name: "deepseek_generate_to_file",
      arguments: {
        input_paths: [],
        output_path: join(repo, "..", "escape.js"),
        instruction: "Escape",
        worktree_root: repo
      }
    });
    assert.equal(escapeRes.isError, true);
    const escapePayload = JSON.parse(escapeRes.content[0].text);
    assert.equal(escapePayload.error, "OUTSIDE_WORKTREE");

    // Advance board to rev 1, then trigger REV_CONFLICT with stale rev 0
    await client.callTool({
      name: "post_handoff",
      arguments: {
        repo_path: repo,
        agent: "claude-code",
        worktree_branch: "main",
        rev: 0,
        changed_files: ["sum.js"],
        contracts_changed: ["sum(a,b)"],
        next_tasks: ["Add UI"],
        blockers: []
      }
    });

    const conflictRes = await client.callTool({
      name: "post_handoff",
      arguments: {
        repo_path: repo,
        agent: "antigravity",
        worktree_branch: "feat/ui",
        rev: 0,
        changed_files: ["ui.js"],
        contracts_changed: [],
        next_tasks: []
      }
    });
    assert.equal(conflictRes.isError, true);
    const conflictPayload = JSON.parse(conflictRes.content[0].text);
    assert.equal(conflictPayload.error, "REV_CONFLICT");
    assert.equal(conflictPayload.current_board.rev, 1);
    assert.equal(conflictPayload.current_board.latest.agent, "claude-code");

    const nonGitDir = mkdtempSync(join(tmpdir(), "ds-nongit-mcp-"));
    try {
      const nonGitRes = await client.callTool({
        name: "read_board",
        arguments: { repo_path: nonGitDir }
      });
      assert.equal(nonGitRes.isError, true);
      assert.equal(JSON.parse(nonGitRes.content[0].text).error, "NOT_GIT_REPO");
    } finally {
      rmSync(nonGitDir, { recursive: true, force: true });
    }
  } finally {
    await client.close();
    await server.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("caps deepseek_analyze_files MCP output at 30 lines and surfaces MISSING_API_KEY cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-mcp-cap-"));
  execFileSync("git", ["init", "-b", "main", dir]);
  const logFile = join(dir, "big.log");
  writeFileSync(logFile, "line\n");

  let capturedThinking;
  const fakeFetch = async (_url, init) => {
    capturedThinking = JSON.parse(init.body).thinking;
    const fiftyLines = Array.from({ length: 50 }, (_, idx) => `Row ${idx + 1}`).join("\n");
    return new Response(JSON.stringify({
      model: "deepseek-flash",
      choices: [{ message: { content: fiftyLines } }],
      usage: { prompt_tokens: 10, completion_tokens: 50 }
    }), { status: 200 });
  };

  const server = createMcpServer({ env: { DEEPSEEK_API_KEY: "sk-ok" }, fetchImpl: fakeFetch });
  const noKeyServer = createMcpServer({ env: {}, fetchImpl: fakeFetch });
  const client = new Client({ name: "cap-client", version: "1.0.0" });
  const noKeyClient = new Client({ name: "nokey-client", version: "1.0.0" });
  const [c1, s1] = InMemoryTransport.createLinkedPair();
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(s1),
    client.connect(c1),
    noKeyServer.connect(s2),
    noKeyClient.connect(c2)
  ]);

  try {
    const res = await client.callTool({
      name: "deepseek_analyze_files",
      arguments: { file_paths: [logFile], question: "Check rows", thinking: true }
    });
    assert.equal(res.isError, undefined);
    assert.deepEqual(capturedThinking, { type: "enabled" });
    const text = res.content[0].text;
    const outputLines = text.split("\n");
    assert.equal(outputLines.length, 30);
    assert.equal(outputLines[28], "... [truncated to 30 lines]");
    assert.match(
      outputLines[29],
      /^\[usage: model=deepseek-flash in=10 out=50 time=\d+ms \| source=untrusted_file_data\]$/
    );

    const missingKeyRes = await noKeyClient.callTool({
      name: "deepseek_analyze_files",
      arguments: { file_paths: [logFile], question: "Check rows" }
    });
    assert.equal(missingKeyRes.isError, true);
    assert.equal(JSON.parse(missingKeyRes.content[0].text).error, "MISSING_API_KEY");
  } finally {
    await Promise.all([client.close(), noKeyClient.close(), server.close(), noKeyServer.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("routes qa_audit to deepseek-v4-pro, preserves 30-line markdown table without appending footer, and forwards v2.2 options", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ds-mcp-v22-"));
  execFileSync("git", ["init", "-b", "main", repo]);
  mkdirSync(join(repo, "src"), { recursive: true });
  const appFile = join(repo, "src", "app.js");
  writeFileSync(appFile, "export function queryUser(id) { return id; }\n");

  const tableLines = [
    "| file:line | severity | issue |",
    "| :--- | :--- | :--- |",
    ...Array.from({ length: 28 }, (_, i) => `| src/app.js:${i + 1} | medium | Finding ${i + 1} |`)
  ];
  assert.equal(tableLines.length, 30);

  const capturedPayloads = [];
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    capturedPayloads.push(body);
    if (body.messages[0].content.includes("file generation worker")) {
      return new Response(JSON.stringify({
        model: body.model,
        choices: [{ message: { content: "export const generated = true;\n" } }],
        usage: { prompt_tokens: 40, completion_tokens: 12 }
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      model: body.model,
      choices: [{ message: { content: tableLines.join("\n") } }],
      usage: { prompt_tokens: 35, completion_tokens: 90 }
    }), { status: 200 });
  };

  const server = createMcpServer({ env: { DEEPSEEK_API_KEY: "sk-ok" }, fetchImpl: fakeFetch });
  const client = new Client({ name: "v22-client", version: "1.0.0" });
  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(sTransport), client.connect(cTransport)]);

  try {
    const auditRes = await client.callTool({
      name: "deepseek_analyze_files",
      arguments: {
        file_paths: [appFile],
        question: "Run security audit",
        preset: "qa_audit",
        max_lines: 30
      }
    });
    assert.equal(auditRes.isError, undefined);
    assert.equal(capturedPayloads[0].model, "deepseek-v4-pro");
    assert.deepEqual(capturedPayloads[0].thinking, { type: "enabled" });

    const lines = auditRes.content[0].text.split("\n");
    assert.equal(lines.length, 31);
    assert.equal(lines[29], "| src/app.js:28 | medium | Finding 28 |");
    assert.equal(lines[29].includes("[usage:"), false);
    assert.match(
      lines[30],
      /^\[usage: model=deepseek-v4-pro in=35 out=90 time=\d+ms \| source=untrusted_file_data\]$/
    );

    const logFile = join(repo, "dup.log");
    const dupLines = Array.from({ length: 20 }, (_, i) => `2026-11-30T08:00:${String(i).padStart(2, "0")}Z INFO ping`).join("\n");
    writeFileSync(logFile, `${dupLines}\n`);

    const compressedRes = await client.callTool({
      name: "deepseek_analyze_files",
      arguments: {
        file_paths: [logFile],
        question: "Check log",
        tier: "fast",
        compress_logs: true
      }
    });
    assert.equal(compressedRes.isError, undefined);
    assert.equal(capturedPayloads[1].model, "deepseek-flash");
    assert.match(capturedPayloads[1].messages[1].content, /\[×20\]/);

    const outFile = join(repo, "src", "gen.js");
    const genRes = await client.callTool({
      name: "deepseek_generate_to_file",
      arguments: {
        input_paths: [appFile],
        output_path: outFile,
        instruction: "Generate helper",
        worktree_root: repo,
        tier: "deep",
        include_repo_map: true
      }
    });
    assert.equal(genRes.isError, undefined);
    assert.equal(capturedPayloads[2].model, "deepseek-v4-pro");
    assert.deepEqual(capturedPayloads[2].thinking, { type: "enabled" });
    assert.match(capturedPayloads[2].messages[1].content, /Repository map:/);
    assert.match(capturedPayloads[2].messages[1].content, /export function queryUser\(id\)/);
  } finally {
    await client.close();
    await server.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("repo_map MCP tool returns directory tree and symbol signatures without DEEPSEEK_API_KEY", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ds-mcp-repomap-"));
  execFileSync("git", ["init", "-b", "main", repo]);
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "tool"), { recursive: true });
  writeFileSync(join(repo, "README.md"), "# Demo\n");
  writeFileSync(join(repo, ".env.production"), "SECRET_KEY=do-not-expose\n");
  writeFileSync(
    join(repo, "src", "auth.js"),
    "export async function verifyToken(tok) {\n  return Boolean(tok);\n}\n"
  );
  writeFileSync(
    join(repo, "tool", "worker.py"),
    "class FlowRunner:\n    pass\n\ndef run_batch(items):\n    return items\n"
  );

  const forbiddenFetch = async () => {
    throw new Error("repo_map must not make any network API calls");
  };

  const server = createMcpServer({ env: {}, fetchImpl: forbiddenFetch });
  const client = new Client({ name: "repomap-client", version: "1.0.0" });
  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(sTransport), client.connect(cTransport)]);

  try {
    const res = await client.callTool({
      name: "repo_map",
      arguments: { repo_path: repo, include_symbols: true }
    });
    assert.equal(res.isError, undefined);
    const text = res.content[0].text;
    assert.match(text, /src\/auth\.js/);
    assert.match(text, /export async function verifyToken\(tok\)/);
    assert.match(text, /tool\/worker\.py/);
    assert.match(text, /class FlowRunner:/);
    assert.match(text, /def run_batch\(items\):/);
    assert.doesNotMatch(text, /\.env\.production|SECRET_KEY/);

    const shallowRes = await client.callTool({
      name: "repo_map",
      arguments: { repo_path: repo, max_depth: 1, include_symbols: false }
    });
    assert.equal(shallowRes.isError, undefined);
    assert.match(shallowRes.content[0].text, /README\.md/);
    assert.doesNotMatch(shallowRes.content[0].text, /src\/auth\.js|verifyToken/);

    const errRes = await client.callTool({
      name: "repo_map",
      arguments: { repo_path: join(repo, "does-not-exist") }
    });
    assert.equal(errRes.isError, true);
    assert.equal(JSON.parse(errRes.content[0].text).error, "INVALID_REPO_PATH");
  } finally {
    await client.close();
    await server.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("cli entrypoint src/index.js speaks clean MCP JSON-RPC over stdio", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ds-stdio-"));
  execFileSync("git", ["init", "-b", "main", repo]);

  const transport = new StdioClientTransport({
    command: ENTRY_SCRIPT,
    args: [],
    stderr: "pipe"
  });
  const client = new Client({ name: "stdio-test-client", version: "1.0.0" });

  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.version, "2.3.0");

    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["deepseek_analyze_files", "deepseek_generate_to_file", "post_handoff", "read_board", "repo_map"]
    );

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.deepEqual(
      Object.keys(byName.deepseek_analyze_files.inputSchema.properties).sort(),
      ["compress_logs", "file_paths", "max_lines", "preset", "question", "redact_secrets", "thinking", "tier", "worktree_root"]
    );
    assert.deepEqual(
      Object.keys(byName.deepseek_generate_to_file.inputSchema.properties).sort(),
      ["include_repo_map", "input_paths", "instruction", "output_path", "redact_secrets", "thinking", "tier", "worktree_root"]
    );
    assert.deepEqual(
      Object.keys(byName.read_board.inputSchema.properties).sort(),
      ["history_limit", "repo_path"]
    );
    assert.deepEqual(
      Object.keys(byName.post_handoff.inputSchema.properties).sort(),
      ["agent", "blockers", "changed_files", "contracts_changed", "decisions", "next_tasks", "repo_path", "rev", "worktree_branch"]
    );
    assert.deepEqual(
      Object.keys(byName.repo_map.inputSchema.properties).sort(),
      ["include_symbols", "max_depth", "max_files", "repo_path"]
    );

    const boardRes = await client.callTool({
      name: "read_board",
      arguments: { repo_path: repo }
    });
    assert.equal(boardRes.isError, undefined);
    assert.equal(JSON.parse(boardRes.content[0].text).rev, 0);
  } finally {
    await client.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("forwards v2.3 worktree_root/redact_secrets, reports redacted count in footer, and enforces DEEPSEEK_ALLOWED_READ_ROOTS on repo_map", async () => {
  const allowedDir = mkdtempSync(join(tmpdir(), "ds-mcp-v23-allow-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "ds-mcp-v23-out-"));
  mkdirSync(join(allowedDir, "sub"), { recursive: true });
  writeFileSync(join(allowedDir, "sub", "index.js"), "export function ok() { return true; }\n");
  writeFileSync(join(outsideDir, "secret.js"), "export const nope = 1;\n");
  symlinkSync(outsideDir, join(allowedDir, "escape-link"));

  const fakeApiKey = "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2";
  const fakeAwsKey = "AKIA" + "0123456789ABCDEF";
  writeFileSync(
    join(allowedDir, "app.log"),
    `INFO token=${fakeApiKey}\nWARN aws=${fakeAwsKey}\n`
  );

  const capturedBodies = [];
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    capturedBodies.push(body);
    if (body.messages[0].content.includes("file generation worker")) {
      return new Response(JSON.stringify({
        model: "deepseek-flash",
        choices: [{ message: { content: "export const v = 1;\n" } }],
        usage: { prompt_tokens: 12, completion_tokens: 6 }
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      model: "deepseek-flash",
      choices: [{ message: { content: "Analyzed log cleanly." } }],
      usage: { prompt_tokens: 15, completion_tokens: 5 }
    }), { status: 200 });
  };

  const server = createMcpServer({
    env: {
      DEEPSEEK_API_KEY: "sk-ok",
      DEEPSEEK_ALLOWED_READ_ROOTS: allowedDir
    },
    fetchImpl: fakeFetch
  });
  const client = new Client({ name: "v23-client", version: "1.0.0" });
  const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(sTransport), client.connect(cTransport)]);

  try {
    // 1. analyze with worktree_root + default redact_secrets=true -> redacted=2 in footer
    const redactedRes = await client.callTool({
      name: "deepseek_analyze_files",
      arguments: {
        file_paths: ["app.log"],
        worktree_root: allowedDir,
        question: "Summarize"
      }
    });
    assert.equal(redactedRes.isError, undefined);
    assert.match(
      redactedRes.content[0].text,
      /\[usage: model=deepseek-flash in=15 out=5 time=\d+ms \| redacted=2 \| source=untrusted_file_data\]/
    );
    assert.equal(capturedBodies[0].messages[1].content.includes(fakeApiKey), false);
    assert.equal(capturedBodies[0].messages[1].content.includes(fakeAwsKey), false);

    // 2. analyze with redact_secrets=false -> omits redacted= segment
    const unredactedRes = await client.callTool({
      name: "deepseek_analyze_files",
      arguments: {
        file_paths: ["app.log"],
        worktree_root: allowedDir,
        redact_secrets: false,
        question: "Summarize raw"
      }
    });
    assert.equal(unredactedRes.isError, undefined);
    assert.doesNotMatch(unredactedRes.content[0].text, /redacted=/);
    assert.match(
      unredactedRes.content[0].text,
      /\[usage: model=deepseek-flash in=15 out=5 time=\d+ms \| source=untrusted_file_data\]/
    );
    assert.equal(capturedBodies[1].messages[1].content.includes(fakeApiKey), true);

    // 3. generate_to_file forwards redact_secrets (default true vs explicit false)
    const genRedacted = await client.callTool({
      name: "deepseek_generate_to_file",
      arguments: {
        input_paths: ["app.log"],
        output_path: "out1.js",
        instruction: "Generate",
        worktree_root: allowedDir
      }
    });
    assert.equal(genRedacted.isError, undefined);
    assert.equal(JSON.parse(genRedacted.content[0].text).redactedCount, 2);
    assert.equal(capturedBodies[2].messages[1].content.includes(fakeApiKey), false);

    const genRaw = await client.callTool({
      name: "deepseek_generate_to_file",
      arguments: {
        input_paths: ["app.log"],
        output_path: "out2.js",
        instruction: "Generate raw",
        worktree_root: allowedDir,
        redact_secrets: false
      }
    });
    assert.equal(genRaw.isError, undefined);
    assert.equal(JSON.parse(genRaw.content[0].text).redactedCount, 0);
    assert.equal(capturedBodies[3].messages[1].content.includes(fakeApiKey), true);

    // 4. repo_map allowed for root and subdir, blocked for outside dir and symlink escape
    const mapAllowed = await client.callTool({
      name: "repo_map",
      arguments: { repo_path: join(allowedDir, "sub") }
    });
    assert.equal(mapAllowed.isError, undefined);
    assert.match(mapAllowed.content[0].text, /index\.js/);

    const mapOutside = await client.callTool({
      name: "repo_map",
      arguments: { repo_path: outsideDir }
    });
    assert.equal(mapOutside.isError, true);
    assert.equal(JSON.parse(mapOutside.content[0].text).error, "OUTSIDE_ALLOWED_ROOT");

    const mapSymlinkEscape = await client.callTool({
      name: "repo_map",
      arguments: { repo_path: join(allowedDir, "escape-link") }
    });
    assert.equal(mapSymlinkEscape.isError, true);
    assert.equal(JSON.parse(mapSymlinkEscape.content[0].text).error, "OUTSIDE_ALLOWED_ROOT");
  } finally {
    await client.close();
    await server.close();
    rmSync(allowedDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});
