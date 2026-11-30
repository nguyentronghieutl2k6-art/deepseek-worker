import { execFileSync } from "node:child_process";
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const MAX_HISTORY = 20;
const DEFAULT_HISTORY_LIMIT = 2;
const STALE_LOCK_MS = 10_000;
const LOCK_WAIT_TIMEOUT_MS = 5_000;
let tmpSeq = 0;

function gitTry(targetPath, args) {
  try {
    return execFileSync("git", ["-C", targetPath, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
  } catch {
    return null;
  }
}

export function inspectWorktreeStatus(repoPath = process.cwd()) {
  const targetPath = resolve(repoPath);
  const branch =
    gitTry(targetPath, ["symbolic-ref", "--short", "HEAD"]) ??
    gitTry(targetPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = gitTry(targetPath, ["rev-parse", "--short", "HEAD"]);

  let baseBranch = null;
  for (const candidate of ["main", "master"]) {
    if (gitTry(targetPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`])) {
      baseBranch = candidate;
      break;
    }
  }

  const baseHead = baseBranch ? gitTry(targetPath, ["rev-parse", "--short", baseBranch]) : null;
  let behindMain = 0;
  if (head && baseBranch) {
    const rawCount = gitTry(targetPath, ["rev-list", "--count", `HEAD..${baseBranch}`]);
    const parsedCount = Number(rawCount);
    if (Number.isFinite(parsedCount) && parsedCount >= 0) {
      behindMain = parsedCount;
    }
  }

  return {
    branch: branch || null,
    head: head || null,
    baseBranch,
    baseHead,
    behindMain
  };
}

function normalizeDecisions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const clean = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key === "string" && key.trim().length > 0 && value !== null && value !== undefined) {
      clean[key] = String(value);
    }
  }
  return clean;
}

function mergeDecisions(currentDecisions, patch) {
  const next = normalizeDecisions(currentDecisions);
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return next;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (typeof key !== "string" || key.trim().length === 0) {
      continue;
    }
    if (value === null) {
      delete next[key];
    } else if (value !== undefined) {
      next[key] = String(value);
    }
  }
  return next;
}

export function resolveGitCommonDir(repoPath = process.cwd()) {
  const targetPath = resolve(repoPath);
  try {
    const out = execFileSync(
      "git",
      ["-C", targetPath, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    return out.trim();
  } catch (cause) {
    const err = new Error(`Not a git repository: ${targetPath}`, { cause });
    err.code = "NOT_GIT_REPO";
    throw err;
  }
}

function emptyBoard() {
  return {
    rev: 0,
    updatedAt: null,
    decisions: {},
    latest: null,
    history: []
  };
}

async function readBoardFromCommonDir(commonDir) {
  const boardPath = join(commonDir, "multi-agent", "board.json");
  try {
    const raw = await readFile(boardPath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      rev: typeof parsed.rev === "number" ? parsed.rev : 0,
      updatedAt: parsed.updatedAt ?? null,
      decisions: normalizeDecisions(parsed.decisions),
      latest: parsed.latest ?? null,
      history: Array.isArray(parsed.history) ? parsed.history : []
    };
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return emptyBoard();
    }
    throw err;
  }
}

export async function readBoard(repoPath, options = {}) {
  const commonDir = resolveGitCommonDir(repoPath);
  const fullBoard = await readBoardFromCommonDir(commonDir);
  const limit =
    typeof options?.historyLimit === "number" && Number.isFinite(options.historyLimit)
      ? Math.min(Math.max(0, Math.floor(options.historyLimit)), MAX_HISTORY)
      : DEFAULT_HISTORY_LIMIT;
  const slicedHistory = limit === 0 ? [] : fullBoard.history.slice(-limit);
  const worktreeStatus = inspectWorktreeStatus(repoPath);

  return {
    rev: fullBoard.rev,
    updatedAt: fullBoard.updatedAt,
    decisions: fullBoard.decisions,
    latest: fullBoard.latest,
    history: slicedHistory,
    historyTotal: fullBoard.history.length,
    worktreeStatus
  };
}

function formatList(items) {
  if (!items || items.length === 0) {
    return "- (none)";
  }
  return items.map((item) => `- ${item}`).join("\n");
}

function formatDecisions(decisions) {
  const entries = Object.entries(normalizeDecisions(decisions));
  if (entries.length === 0) {
    return [];
  }
  return [
    ``,
    `## Pinned Decisions`,
    ...entries.map(([key, value]) => `- **${key}:** ${value}`)
  ];
}

function renderHandoffMarkdown(board) {
  const { rev, updatedAt, decisions, latest } = board;
  if (!latest) {
    return `# Live Handoff Board (rev ${rev})\n\nNo handoffs recorded yet.\n`;
  }
  return [
    `# Live Handoff Board`,
    ``,
    `- **Revision:** ${rev}`,
    `- **Updated At:** ${updatedAt}`,
    `- **Agent:** ${latest.agent}`,
    `- **Branch / Worktree:** ${latest.worktreeBranch}`,
    ...formatDecisions(decisions),
    ``,
    `## Changed Files`,
    formatList(latest.changedFiles),
    ``,
    `## Contracts Changed`,
    formatList(latest.contractsChanged),
    ``,
    `## Next Tasks`,
    formatList(latest.nextTasks),
    ``,
    `## Blockers`,
    formatList(latest.blockers),
    ``
  ].join("\n");
}

async function ensurePosixMode(targetPath, mode) {
  if (process.platform !== "win32") {
    await chmod(targetPath, mode);
  }
}

async function writeAtomic(dir, filename, content) {
  const seq = ++tmpSeq;
  const tmpPath = join(dir, `.tmp-${process.pid}-${Date.now()}-${seq}-${filename}`);
  const finalPath = join(dir, filename);
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await ensurePosixMode(tmpPath, 0o600);
    await rename(tmpPath, finalPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function withBoardLock(multiAgentDir, fn) {
  const lockPath = join(multiAgentDir, "board.lock");
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  let attempt = 0;
  let handle;

  while (true) {
    try {
      handle = await open(lockPath, "wx", 0o600);
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw err;
      }
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch (statErr) {
        if (statErr?.code === "ENOENT") {
          continue;
        }
      }
      if (Date.now() >= deadline) {
        const timeoutErr = new Error(`Timed out waiting for board lock: ${lockPath}`);
        timeoutErr.code = "BOARD_LOCK_TIMEOUT";
        throw timeoutErr;
      }
      const delayMs = Math.min(5 + attempt * 5, 50) + Math.floor(Math.random() * 5);
      attempt += 1;
      await sleep(delayMs);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const [ownedStat, currentStat] = await Promise.all([handle.stat(), stat(lockPath)]);
      if (ownedStat.ino === currentStat.ino) {
        await unlink(lockPath);
      }
    } catch {
      // Preserve primary outcome from fn()
    }
    await handle.close().catch(() => {});
  }
}

export async function postHandoff(input) {
  const commonDir = resolveGitCommonDir(input.repoPath);
  const multiAgentDir = join(commonDir, "multi-agent");
  await mkdir(multiAgentDir, { recursive: true, mode: 0o700 });
  await ensurePosixMode(multiAgentDir, 0o700);

  return withBoardLock(multiAgentDir, async () => {
    const current = await readBoardFromCommonDir(commonDir);
    if (input.rev !== current.rev) {
      const err = new Error(
        `Board revision conflict: expected rev ${current.rev}, received rev ${input.rev}`
      );
      err.code = "REV_CONFLICT";
      err.board = {
        rev: current.rev,
        updatedAt: current.updatedAt,
        decisions: current.decisions,
        latest: current.latest
      };
      throw err;
    }

    const nextRev = current.rev + 1;
    const updatedAt = new Date().toISOString();
    const decisions = mergeDecisions(current.decisions, input.decisions);
    const entry = {
      rev: nextRev,
      updatedAt,
      agent: input.agent,
      worktreeBranch: input.worktreeBranch,
      changedFiles: [...(input.changedFiles ?? [])],
      contractsChanged: [...(input.contractsChanged ?? [])],
      nextTasks: [...(input.nextTasks ?? [])],
      blockers: [...(input.blockers ?? [])]
    };

    const history = [...current.history, entry].slice(-MAX_HISTORY);
    const nextBoard = {
      rev: nextRev,
      updatedAt,
      decisions,
      latest: entry,
      history
    };

    await writeAtomic(multiAgentDir, "board.json", `${JSON.stringify(nextBoard, null, 2)}\n`);
    await writeAtomic(multiAgentDir, "HANDOFF.live.md", renderHandoffMarkdown(nextBoard));

    return {
      rev: nextRev,
      updatedAt,
      decisions,
      latest: entry
    };
  });
}
