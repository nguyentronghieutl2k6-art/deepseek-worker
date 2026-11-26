import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readBoard, postHandoff } from "./board.js";
import { analyzeFiles, generateToFile } from "./deepseek.js";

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

export function createMcpServer(deps = {}) {
  const { env = process.env, fetchImpl = globalThis.fetch } = deps;

  const server = new McpServer({
    name: "deepseek-worker",
    version: "2.0.0"
  });

  server.registerTool(
    "deepseek_analyze_files",
    {
      description:
        "Read files or logs directly from disk via DeepSeek and return a concise summary capped at 30 lines.",
      inputSchema: {
        file_paths: z
          .array(z.string())
          .describe("Paths to files or logs on disk to analyze (sensitive secret files are blocked)."),
        question: z.string().describe("Specific question or analysis task to answer about the files."),
        thinking: z
          .boolean()
          .optional()
          .describe("Optional flag to enable DeepSeek reasoning mode (defaults to false).")
      }
    },
    async (args) => {
      try {
        const result = await analyzeFiles({
          filePaths: args.file_paths,
          question: args.question,
          thinking: args.thinking,
          env,
          fetchImpl
        });
        return {
          content: [{ type: "text", text: result.summary }]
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
        "Read reference files, generate code/tests/fixtures with DeepSeek directly to output_path inside worktree_root, and return only a short metadata report.",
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
        thinking: z
          .boolean()
          .optional()
          .describe("Optional flag to enable DeepSeek reasoning mode (defaults to false).")
      }
    },
    async (args) => {
      try {
        const result = await generateToFile({
          inputPaths: args.input_paths,
          outputPath: args.output_path,
          instruction: args.instruction,
          worktreeRoot: args.worktree_root,
          thinking: args.thinking,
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
    "read_board",
    {
      description:
        "Read the shared multi-agent handoff board (<git-common-dir>/multi-agent/board.json) across all git worktrees.",
      inputSchema: {
        repo_path: z
          .string()
          .optional()
          .describe("Optional path to the git repository or worktree (defaults to server working directory).")
      }
    },
    async (args) => {
      try {
        const board = await readBoard(args.repo_path);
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
        "Atomically record a session handoff on the shared git-common-dir board with optimistic rev locking and regenerate HANDOFF.live.md.",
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
        blockers: z.array(z.string()).optional().describe("Optional list of open blockers or risks.")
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
          blockers: args.blockers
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
