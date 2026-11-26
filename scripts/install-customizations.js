#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const DEFAULT_SERVER_ENTRY = join(REPO_ROOT, "src", "index.js");
const PLACEHOLDER_API_KEY = "YOUR_DEEPSEEK_API_KEY";
const DEFAULT_MODEL = "deepseek-flash";

let tmpSeq = 0;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function writeFileAtomic(targetPath, content) {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const seq = ++tmpSeq;
  const tmpPath = join(dir, `.tmp-${process.pid}-${Date.now()}-${seq}-${basename(targetPath)}`);
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

async function loadExistingMcpConfig(mcpConfigPath) {
  let raw;
  try {
    raw = await readFile(mcpConfigPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, data: {} };
    }
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${mcpConfigPath}: ${err.message}`, { cause: err });
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid JSON root in ${mcpConfigPath}: expected an object`);
  }
  if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
    throw new Error(`Invalid mcpServers field in ${mcpConfigPath}: expected an object`);
  }

  return { exists: true, data: parsed };
}

export async function installCustomizations(opts = {}) {
  const {
    geminiConfigDir = join(homedir(), ".gemini", "config"),
    claudeDir = join(homedir(), ".claude"),
    serverEntryPath = DEFAULT_SERVER_ENTRY,
    dryRun = true
  } = opts;

  const resolvedGeminiDir = resolve(geminiConfigDir);
  const resolvedClaudeDir = resolve(claudeDir);
  const resolvedServerEntry =
    typeof serverEntryPath === "string" && serverEntryPath.trim().length > 0
      ? resolve(serverEntryPath.trim())
      : DEFAULT_SERVER_ENTRY;

  const templateCopies = [
    {
      src: join(REPO_ROOT, "templates", "skills", "handoff", "SKILL.md"),
      dest: join(resolvedGeminiDir, "skills", "handoff", "SKILL.md")
    },
    {
      src: join(REPO_ROOT, "templates", "skills", "handoff", "SKILL.md"),
      dest: join(resolvedClaudeDir, "skills", "handoff", "SKILL.md")
    },
    {
      src: join(REPO_ROOT, "templates", "commands", "handoff.md"),
      dest: join(resolvedClaudeDir, "commands", "handoff.md")
    }
  ];

  const loadedTemplates = await Promise.all(
    templateCopies.map(async (item) => ({
      ...item,
      content: await readFile(item.src, "utf8")
    }))
  );

  const mcpConfigPath = join(resolvedGeminiDir, "mcp_config.json");
  const existingConfig = await loadExistingMcpConfig(mcpConfigPath);
  const existingServers = isPlainObject(existingConfig.data.mcpServers)
    ? existingConfig.data.mcpServers
    : {};
  const prevWorker = isPlainObject(existingServers["deepseek-worker"])
    ? existingServers["deepseek-worker"]
    : {};
  const prevEnv = isPlainObject(prevWorker.env) ? prevWorker.env : {};

  const rawPrevKey = typeof prevEnv.DEEPSEEK_API_KEY === "string" ? prevEnv.DEEPSEEK_API_KEY.trim() : "";
  const hasRealApiKey = rawPrevKey.length > 0 && rawPrevKey !== PLACEHOLDER_API_KEY;
  const finalApiKey = hasRealApiKey ? rawPrevKey : PLACEHOLDER_API_KEY;

  const rawPrevModel = typeof prevEnv.DEEPSEEK_MODEL === "string" ? prevEnv.DEEPSEEK_MODEL.trim() : "";
  const finalModel = rawPrevModel.length > 0 ? rawPrevModel : DEFAULT_MODEL;

  const nextMcpConfig = {
    ...existingConfig.data,
    mcpServers: {
      ...existingServers,
      "deepseek-worker": {
        ...prevWorker,
        command: "node",
        args: [resolvedServerEntry],
        env: {
          ...prevEnv,
          DEEPSEEK_API_KEY: finalApiKey,
          DEEPSEEK_MODEL: finalModel
        }
      }
    }
  };

  const actions = [];
  const prefix = dryRun ? "[dry-run] Would" : "[applied]";

  for (const item of loadedTemplates) {
    if (!dryRun) {
      await writeFileAtomic(item.dest, item.content);
    }
    actions.push(
      dryRun
        ? `${prefix} write ${item.dest} (from ${item.src})`
        : `${prefix} Wrote ${item.dest}`
    );
  }

  const otherServerCount = Object.keys(existingServers).filter((k) => k !== "deepseek-worker").length;
  const maskedKeyStatus = hasRealApiKey
    ? "*** (preserved existing secret)"
    : `${PLACEHOLDER_API_KEY} (placeholder)`;

  if (!dryRun) {
    await writeFileAtomic(mcpConfigPath, `${JSON.stringify(nextMcpConfig, null, 2)}\n`);
  }

  actions.push(
    dryRun
      ? `${prefix} merge deepseek-worker into ${mcpConfigPath} (preserved ${otherServerCount} existing server(s), DEEPSEEK_API_KEY=${maskedKeyStatus})`
      : `${prefix} Merged deepseek-worker into ${mcpConfigPath} (preserved ${otherServerCount} existing server(s), DEEPSEEK_API_KEY=${maskedKeyStatus})`
  );

  const claudeServerPayload = JSON.stringify({
    command: "node",
    args: [resolvedServerEntry],
    env: {
      DEEPSEEK_API_KEY: PLACEHOLDER_API_KEY,
      DEEPSEEK_MODEL: finalModel
    }
  });
  const shellEscapedPayload = `'${claudeServerPayload.replace(/'/g, "'\\''")}'`;
  const claudeMcpCommand = `claude mcp add-json --scope user deepseek-worker ${shellEscapedPayload}`;

  return {
    actions,
    claudeMcpCommand
  };
}

function parseCliArgs(argv) {
  let applyRequested = false;
  let dryRunRequested = false;
  let geminiConfigDir;
  let claudeDir;
  let serverEntryPath;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") {
      applyRequested = true;
    } else if (arg === "--dry-run") {
      dryRunRequested = true;
    } else if (arg === "--gemini-config-dir") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --gemini-config-dir");
      }
      geminiConfigDir = argv[++i];
    } else if (arg === "--claude-dir") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --claude-dir");
      }
      claudeDir = argv[++i];
    } else if (arg === "--server-entry") {
      if (i + 1 >= argv.length) {
        throw new Error("Missing value for --server-entry");
      }
      serverEntryPath = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(`Unknown CLI flag: ${arg}`);
    }
  }

  const dryRun = dryRunRequested || !applyRequested;
  return { dryRun, geminiConfigDir, claudeDir, serverEntryPath, help };
}

async function runCli() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(
      [
        "Usage: node scripts/install-customizations.js [--dry-run | --apply] [options]",
        "",
        "Options:",
        "  --dry-run                  Preview planned file updates without modifying disk (default)",
        "  --apply                    Write skills, slash command, and non-destructive mcp_config.json merge",
        "  --gemini-config-dir <dir>  Override ~/.gemini/config directory",
        "  --claude-dir <dir>         Override ~/.claude directory",
        "  --server-entry <path>      Override path to src/index.js"
      ].join("\n")
    );
    return;
  }

  const result = await installCustomizations({
    dryRun: parsed.dryRun,
    ...(parsed.geminiConfigDir ? { geminiConfigDir: parsed.geminiConfigDir } : {}),
    ...(parsed.claudeDir ? { claudeDir: parsed.claudeDir } : {}),
    ...(parsed.serverEntryPath ? { serverEntryPath: parsed.serverEntryPath } : {})
  });

  console.log(
    parsed.dryRun
      ? "=== deepseek-worker Customization Installer (DRY RUN — no files modified) ==="
      : "=== deepseek-worker Customization Installer (APPLIED) ==="
  );
  for (const action of result.actions) {
    console.log(`- ${action}`);
  }
  console.log("\nClaude Code MCP registration command (replace YOUR_DEEPSEEK_API_KEY before running):");
  console.log(`  ${result.claudeMcpCommand}`);
  console.log(
    `\nProject rule templates available to paste into your repo:\n  - ${join(REPO_ROOT, "templates", "AGENTS.multi-agent.md")}\n  - ${join(REPO_ROOT, "templates", "CLAUDE.multi-agent.md")}`
  );
  if (parsed.dryRun) {
    console.log("\nRe-run with --apply when ready to write changes.");
  }
}

function isExecutedDirectly() {
  if (typeof process.argv[1] !== "string") {
    return false;
  }
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(process.argv[1]) === realpathSync(selfPath);
  } catch {
    return resolve(process.argv[1]) === selfPath;
  }
}

if (isExecutedDirectly()) {
  runCli().catch((err) => {
    console.error(`[install-customizations] Error: ${err?.message || String(err)}`);
    process.exit(1);
  });
}
