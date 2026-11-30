import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readBoard, postHandoff } from "./board.js";
import { analyzeFiles, generateToFile } from "./deepseek.js";
import { buildRepoMap } from "./repo-map.js";
import { parseAllowedReadRoots } from "./sandbox.js";

function createError(code, message, cause) {
  const err = cause ? new Error(message, { cause }) : new Error(message);
  err.code = code;
  return err;
}

function isSameOrInsideDirectory(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

async function resolveNearestRealPath(targetPath) {
  const resolved = resolve(targetPath);
  try {
    return { realPath: await realpath(resolved), exists: true };
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
      throw err;
    }
  }
  const tail = [];
  let current = resolved;
  while (true) {
    const parent = dirname(current);
    if (parent === current) {
      return { realPath: resolved, exists: false };
    }
    tail.unshift(basename(current));
    current = parent;
    try {
      const realAncestor = await realpath(current);
      return { realPath: join(realAncestor, ...tail), exists: false };
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
        throw err;
      }
    }
  }
}

async function assertRepoPathAllowed(repoPathArg, env) {
  const envRoots = await parseAllowedReadRoots(env);
  if (envRoots.length === 0) {
    return;
  }

  const candidate = repoPathArg === undefined ? process.cwd() : repoPathArg;
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    throw createError("INVALID_REPO_PATH", "repoPath must be a non-empty directory path");
  }

  const { realPath, exists } = await resolveNearestRealPath(candidate);
  const isAllowed = envRoots.some((root) => isSameOrInsideDirectory(root, realPath));
  if (!isAllowed) {
    throw createError(
      "OUTSIDE_ALLOWED_ROOT",
      `repo_path is outside DEEPSEEK_ALLOWED_READ_ROOTS: ${candidate}`
    );
  }
  if (!exists) {
    throw createError("INVALID_REPO_PATH", `Invalid repoPath: ${candidate}`);
  }
}

function formatToolError(err) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            error: err?.code || "INTERNAL_ERROR",
            message: err?.message ?? String(err),
            ...(err?.board ? { current_board: err.board } : {})
          },
          null,
          2
        )
      }
    ]
  };
}

function formatAnalyzeOutput(result) {
  const inTok = typeof result.usage?.prompt_tokens === "number" ? result.usage.prompt_tokens : 0;
  const outTok = typeof result.usage?.completion_tokens === "number" ? result.usage.completion_tokens : 0;
  const durationMs = typeof result.durationMs === "number" ? result.durationMs : 0;
  const redactedSegment =
    typeof result.redactedCount === "number" && result.redactedCount > 0
      ? ` | redacted=${result.redactedCount}`
      : "";
  const footer = `[usage: model=${result.model} in=${inTok} out=${outTok} time=${durationMs}ms${redactedSegment} | source=untrusted_file_data]`;
  const summary = result.summary ?? "";
  const lines = summary.length > 0 ? summary.split("\n") : [];
  if (lines.length === 0) {
    return footer;
  }
  const cap = typeof result.maxLines === "number" ? result.maxLines : 30;
  const lastLine = lines[lines.length - 1];
  const isTruncated = /^\.\.\. \[truncated to \d+ lines\]$/.test(lastLine);
  if (isTruncated && lines.length >= cap && cap >= 2) {
    return [...lines.slice(0, cap - 2), lastLine, footer].join("\n");
  }
  return `${summary}\n${footer}`;
}

function formatRepoMapOutput(result) {
  const header = `[repo_map: root=${result.root} shown=${result.shownFiles}/${result.totalFiles} truncated=${result.truncated}]`;
  return result.mapText ? `${header}\n${result.mapText}` : header;
}

export function createMcpServer(deps = {}) {
  const { env = process.env, fetchImpl = globalThis.fetch } = deps;

  const server = new McpServer({
    name: "deepseek-worker",
    version: "2.3.0"
  });

  server.registerTool(
    "deepseek_analyze_files",
    {
      description:
        "Read files or logs directly from disk via DeepSeek (fast/deep tier, qa_audit/log_root_cause presets, auto log deduplication up to 50MB raw) and return a concise summary plus a separate token usage footer line.",
      inputSchema: {
        file_paths: z
          .array(z.string())
          .describe("Paths to files or logs on disk to analyze (sensitive secret files are blocked)."),
        question: z.string().describe("Specific question or analysis task to answer about the files."),
        preset: z
          .enum(["general", "qa_audit", "log_root_cause"])
          .optional()
          .describe(
            "Optional analysis preset: 'general' (default), 'qa_audit' (security/QA table, defaults to tier='deep' and 80 lines), or 'log_root_cause' (incident analysis with auto log compression)."
          ),
        tier: z
          .enum(["fast", "deep"])
          .optional()
          .describe(
            "Optional model tier: 'fast' (DEEPSEEK_MODEL, default deepseek-flash) or 'deep' (DEEPSEEK_PRO_MODEL, default deepseek-v4-pro with thinking auto-enabled)."
          ),
        thinking: z
          .boolean()
          .optional()
          .describe("Optional flag to enable or disable DeepSeek reasoning mode (defaults to false for fast, true for deep)."),
        compress_logs: z
          .boolean()
          .optional()
          .describe(
            "Optional flag to force (true) or disable (false) streaming log deduplication (auto-enabled for log_root_cause or inputs > 2MB, up to 50MB raw)."
          ),
        max_lines: z
          .number()
          .int()
          .min(1)
          .max(150)
          .optional()
          .describe("Optional maximum number of output lines (default 30, 80 for qa_audit, max 150)."),
        worktree_root: z
          .string()
          .optional()
          .describe("Optional root directory to confine file reads to (must also stay within DEEPSEEK_ALLOWED_READ_ROOTS if configured)."),
        redact_secrets: z
          .boolean()
          .optional()
          .describe("Optional flag to redact inline secrets before sending content to DeepSeek API (default true).")
      }
    },
    async (args) => {
      try {
        const result = await analyzeFiles({
          filePaths: args.file_paths,
          question: args.question,
          preset: args.preset,
          tier: args.tier,
          thinking: args.thinking,
          compressLogs: args.compress_logs,
          maxLines: args.max_lines,
          worktreeRoot: args.worktree_root,
          redactSecrets: args.redact_secrets,
          env,
          fetchImpl
        });
        return {
          content: [{ type: "text", text: formatAnalyzeOutput(result) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "deepseek_generate_to_file",
    {
      description:
        "Read reference files, generate new files/code/data/tests/fixtures (>100 lines) with DeepSeek directly to output_path inside worktree_root, and return only a short metadata report.",
      inputSchema: {
        input_paths: z
          .array(z.string())
          .default([])
          .describe(
            "Reference input file paths (absolute or relative to worktree_root). Pass [] when generating from scratch."
          ),
        output_path: z
          .string()
          .describe("Destination file path inside worktree_root where generated content is written."),
        instruction: z.string().describe("Detailed generation instructions for the target file."),
        worktree_root: z
          .string()
          .describe("Root directory of the active git worktree; writes outside this root are blocked."),
        tier: z
          .enum(["fast", "deep"])
          .optional()
          .describe(
            "Optional model tier: 'fast' (DEEPSEEK_MODEL, default deepseek-flash) or 'deep' (DEEPSEEK_PRO_MODEL, default deepseek-v4-pro with thinking auto-enabled)."
          ),
        thinking: z
          .boolean()
          .optional()
          .describe("Optional flag to enable or disable DeepSeek reasoning mode (defaults to false for fast, true for deep)."),
        include_repo_map: z
          .boolean()
          .optional()
          .describe("Optional flag to include a local repository map of worktree_root in the prompt context (defaults to false)."),
        redact_secrets: z
          .boolean()
          .optional()
          .describe("Optional flag to redact inline secrets from reference inputs and repository map before sending to DeepSeek API (default true).")
      }
    },
    async (args) => {
      try {
        const result = await generateToFile({
          inputPaths: args.input_paths,
          outputPath: args.output_path,
          instruction: args.instruction,
          worktreeRoot: args.worktree_root,
          tier: args.tier,
          thinking: args.thinking,
          includeRepoMap: args.include_repo_map,
          redactSecrets: args.redact_secrets,
          env,
          fetchImpl
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "repo_map",
    {
      description:
        "Scan a local repository or directory at $0 API cost and return a filtered file tree with top-level function/class/export signatures (sensitive files and ignored directories are excluded).",
      inputSchema: {
        repo_path: z
          .string()
          .optional()
          .describe("Optional path to the repository or directory to scan (defaults to server working directory)."),
        max_depth: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("Optional maximum directory depth to include (default 4, max 20)."),
        max_files: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe("Optional maximum number of files to include in the map (default 200, max 1000)."),
        include_symbols: z
          .boolean()
          .optional()
          .describe("Optional flag to extract top-level symbol signatures per source file (default true).")
      }
    },
    async (args) => {
      try {
        await assertRepoPathAllowed(args.repo_path, env);
        const result = await buildRepoMap({
          repoPath: args.repo_path,
          maxDepth: args.max_depth,
          maxFiles: args.max_files,
          includeSymbols: args.include_symbols
        });
        return {
          content: [{ type: "text", text: formatRepoMapOutput(result) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "read_board",
    {
      description:
        "Read the shared multi-agent handoff board (<git-common-dir>/multi-agent/board.json) with pinned decisions, worktreeStatus (behindMain), latest handoff, and recent history.",
      inputSchema: {
        repo_path: z
          .string()
          .optional()
          .describe("Optional path to the git repository or worktree (defaults to server working directory)."),
        history_limit: z
          .number()
          .int()
          .min(0)
          .max(20)
          .optional()
          .describe("Optional max number of recent history entries to return (default 2, max 20).")
      }
    },
    async (args) => {
      try {
        const board = await readBoard(args.repo_path, { historyLimit: args.history_limit });
        return {
          content: [{ type: "text", text: JSON.stringify(board, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "post_handoff",
    {
      description:
        "Atomically record a session handoff and optional pinned decisions on the shared git-common-dir board with optimistic rev locking and regenerate HANDOFF.live.md.",
      inputSchema: {
        repo_path: z
          .string()
          .optional()
          .describe("Optional path to the git repository or worktree (defaults to server working directory)."),
        agent: z.string().min(1).describe("Identifier of the agent posting the handoff (e.g. claude-code, antigravity)."),
        worktree_branch: z.string().min(1).describe("Active git branch or worktree name."),
        rev: z
          .number()
          .int()
          .nonnegative()
          .describe("Expected current board revision for optimistic concurrency check."),
        changed_files: z.array(z.string()).describe("List of files created or modified in this session."),
        contracts_changed: z
          .array(z.string())
          .describe("Shared APIs, types, or schemas changed that other worktrees must rebase on."),
        next_tasks: z.array(z.string()).describe("Actionable next tasks for the receiving agent."),
        blockers: z.array(z.string()).optional().describe("Optional list of open blockers or risks."),
        decisions: z
          .record(z.string(), z.string().nullable())
          .optional()
          .describe("Optional pinned key-value decisions preserved across history trimming; pass null to remove a key.")
      }
    },
    async (args) => {
      try {
        const board = await postHandoff({
          repoPath: args.repo_path,
          agent: args.agent,
          worktreeBranch: args.worktree_branch,
          rev: args.rev,
          changedFiles: args.changed_files,
          contractsChanged: args.contracts_changed,
          nextTasks: args.next_tasks,
          blockers: args.blockers,
          decisions: args.decisions
        });
        return {
          content: [{ type: "text", text: JSON.stringify(board, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  return server;
}
