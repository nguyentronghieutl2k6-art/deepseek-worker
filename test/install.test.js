import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installCustomizations } from "../scripts/install-customizations.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const INSTALL_SCRIPT = join(REPO_ROOT, "scripts", "install-customizations.js");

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
    assert.equal(second.claudeMcpCommand.includes("sk-my-real-secret"), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("dry-run mode does not touch disk and masks existing API keys in output", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-dry-"));
  const geminiDir = join(base, "gemini-config");
  const claudeDir = join(base, "claude");
  try {
    mkdirSync(geminiDir, { recursive: true });
    const originalConfig = JSON.stringify({
      mcpServers: {
        "deepseek-worker": {
          command: "node",
          args: ["/old/path/index.js"],
          env: { DEEPSEEK_API_KEY: "sk-live-super-secret-value", DEEPSEEK_MODEL: "deepseek-flash" }
        }
      }
    }, null, 2);
    writeFileSync(join(geminiDir, "mcp_config.json"), originalConfig);

    const res = await installCustomizations({
      geminiConfigDir: geminiDir,
      claudeDir,
      dryRun: true
    });

    assert.equal(existsSync(join(geminiDir, "skills", "handoff", "SKILL.md")), false);
    assert.equal(existsSync(claudeDir), false);
    assert.equal(readFileSync(join(geminiDir, "mcp_config.json"), "utf8"), originalConfig);
    assert.ok(res.actions.length >= 4);

    const combinedOutput = [...res.actions, res.claudeMcpCommand].join("\n");
    assert.equal(combinedOutput.includes("sk-live-super-secret-value"), false);
    assert.match(combinedOutput, /\*\*\*/);

    const cliOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "--dry-run", "--gemini-config-dir", geminiDir, "--claude-dir", claudeDir],
      { encoding: "utf8" }
    );
    assert.equal(cliOut.includes("sk-live-super-secret-value"), false);
    assert.match(cliOut, /claude mcp add-json/);
    assert.equal(existsSync(claudeDir), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("normalizes empty or placeholder API key and refuses to clobber malformed mcp_config.json", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-edge-"));
  const geminiDir = join(base, "gemini-config");
  const claudeDir = join(base, "claude");
  try {
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(join(geminiDir, "mcp_config.json"), JSON.stringify({
      mcpServers: {
        "deepseek-worker": {
          command: "node",
          args: ["/old/index.js"],
          env: { DEEPSEEK_API_KEY: "   " }
        }
      }
    }));

    await installCustomizations({ geminiConfigDir: geminiDir, claudeDir, dryRun: false });
    const parsed = JSON.parse(readFileSync(join(geminiDir, "mcp_config.json"), "utf8"));
    assert.equal(parsed.mcpServers["deepseek-worker"].env.DEEPSEEK_API_KEY, "YOUR_DEEPSEEK_API_KEY");
    assert.equal(
      parsed.mcpServers["deepseek-worker"].args[0],
      join(REPO_ROOT, "src", "index.js")
    );

    // Malformed JSON should throw and remain untouched on disk
    const brokenRaw = "{ broken json";
    writeFileSync(join(geminiDir, "mcp_config.json"), brokenRaw);
    await assert.rejects(
      () => installCustomizations({ geminiConfigDir: geminiDir, claudeDir, dryRun: false }),
      /Invalid JSON/i
    );
    assert.equal(readFileSync(join(geminiDir, "mcp_config.json"), "utf8"), brokenRaw);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("CLI defaults to dry-run when no mode flag is passed and templates document required SOPs", () => {
  const base = mkdtempSync(join(tmpdir(), "ds-cli-def-"));
  const geminiDir = join(base, "gemini-config");
  const claudeDir = join(base, "claude");
  try {
    const out = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "--gemini-config-dir", geminiDir, "--claude-dir", claudeDir],
      { encoding: "utf8" }
    );
    assert.match(out, /DRY RUN/);
    assert.equal(existsSync(geminiDir), false);
    assert.equal(existsSync(claudeDir), false);

    // Apply via CLI inside temporary directories ONLY
    const applyOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "--apply", "--gemini-config-dir", geminiDir, "--claude-dir", claudeDir],
      { encoding: "utf8" }
    );
    assert.match(applyOut, /APPLIED/);
    assert.equal(existsSync(join(geminiDir, "skills", "handoff", "SKILL.md")), true);
    assert.equal(existsSync(join(claudeDir, "skills", "handoff", "SKILL.md")), true);
    assert.equal(existsSync(join(claudeDir, "commands", "handoff.md")), true);
    assert.equal(existsSync(join(geminiDir, "mcp_config.json")), true);

    const agentsRule = readFileSync(join(REPO_ROOT, "templates", "AGENTS.multi-agent.md"), "utf8");
    const claudeRule = readFileSync(join(REPO_ROOT, "templates", "CLAUDE.multi-agent.md"), "utf8");
    for (const ruleText of [agentsRule, claudeRule]) {
      assert.match(ruleText, /deepseek_analyze_files/);
      assert.match(ruleText, /deepseek_generate_to_file/);
      assert.match(ruleText, /read_board/);
      assert.match(ruleText, /post_handoff/);
      assert.match(ruleText, /300/);
      assert.match(ruleText, /100/);
      assert.match(ruleText, /progress\//);
      assert.match(ruleText, /\.git\/multi-agent\//);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

