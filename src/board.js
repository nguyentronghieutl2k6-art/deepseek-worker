import { execFileSync } from "node:child_process";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const MAX_HISTORY = 20;
const STALE_LOCK_MS = 10_000;
const LOCK_WAIT_TIMEOUT_MS = 5_000;
let tmpSeq = 0;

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

export async function readBoard(repoPath) {
  const commonDir = resolveGitCommonDir(repoPath);
  return readBoardFromCommonDir(commonDir);
}

function formatList(items) {
  if (!items || items.length === 0) {
    return "- (none)";
  }
  return items.map((item) => `- ${item}`).join("\n");
}

function renderHandoffMarkdown(board) {
  const { rev, updatedAt, latest } = board;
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

async function writeAtomic(dir, filename, content) {
  const seq = ++tmpSeq;
  const tmpPath = join(dir, `.tmp-${process.pid}-${Date.now()}-${seq}-${filename}`);
  const finalPath = join(dir, filename);
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, finalPath);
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
      handle = await open(lockPath, "wx");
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
  await mkdir(multiAgentDir, { recursive: true });

  return withBoardLock(multiAgentDir, async () => {
    const current = await readBoardFromCommonDir(commonDir);
    if (input.rev !== current.rev) {
      const err = new Error(
        `Board revision conflict: expected rev ${current.rev}, received rev ${input.rev}`
      );
      err.code = "REV_CONFLICT";
      err.board = current;
      throw err;
    }

    const nextRev = current.rev + 1;
    const updatedAt = new Date().toISOString();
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
      latest: entry,
      history
    };

    await writeAtomic(multiAgentDir, "board.json", `${JSON.stringify(nextBoard, null, 2)}\n`);
    await writeAtomic(multiAgentDir, "HANDOFF.live.md", renderHandoffMarkdown(nextBoard));

    return nextBoard;
  });
}
