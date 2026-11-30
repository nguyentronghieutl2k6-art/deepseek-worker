import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from "node:fs";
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

test("caps history at 20 entries and renders HANDOFF.live.md metadata", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-board-cap-"));
  const repo = join(base, "repo");
  try {
    execFileSync("git", ["init", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "init"]);

    const empty = await readBoard(repo);
    assert.equal(empty.rev, 0);
    assert.equal(empty.updatedAt, null);
    assert.deepEqual(empty.decisions, {});
    assert.equal(empty.latest, null);
    assert.deepEqual(empty.history, []);
    assert.equal(empty.historyTotal, 0);
    assert.equal(empty.worktreeStatus.branch, "main");
    assert.equal(empty.worktreeStatus.behindMain, 0);

    for (let i = 0; i < 25; i++) {
      await postHandoff({
        repoPath: repo,
        agent: `agent-${i}`,
        worktreeBranch: `branch-${i}`,
        rev: i,
        changedFiles: [`file-${i}.js`],
        contractsChanged: [`contract-${i}`],
        nextTasks: [`task-${i}`],
        ...(i === 0 ? { decisions: { channel_voice: "am_fenrir:0.6,am_michael:0.4", ep01_script: "v2" } } : {}),
        ...(i === 24 ? { blockers: ["waiting-on-api"] } : {})
      });
    }

    const compactBoard = await readBoard(repo);
    assert.equal(compactBoard.rev, 25);
    assert.equal(compactBoard.history.length, 2);
    assert.equal(compactBoard.historyTotal, 20);
    assert.equal(compactBoard.history[0].rev, 24);
    assert.equal(compactBoard.history[1].rev, 25);
    assert.deepEqual(compactBoard.decisions, {
      channel_voice: "am_fenrir:0.6,am_michael:0.4",
      ep01_script: "v2"
    });

    const finalBoard = await readBoard(repo, { historyLimit: 20 });
    assert.equal(finalBoard.rev, 25);
    assert.equal(finalBoard.history.length, 20);
    assert.equal(finalBoard.history[0].rev, 6);
    assert.equal(finalBoard.history[19].rev, 25);
    assert.equal(finalBoard.latest.agent, "agent-24");
    assert.deepEqual(finalBoard.latest.blockers, ["waiting-on-api"]);

    const liveMd = readFileSync(
      join(resolveGitCommonDir(repo), "multi-agent", "HANDOFF.live.md"),
      "utf8"
    );
    assert.match(liveMd, /Pinned Decisions/);
    assert.match(liveMd, /channel_voice.*am_fenrir:0\.6,am_michael:0\.4/);
    assert.match(liveMd, /25/);
    assert.match(liveMd, /agent-24/);
    assert.match(liveMd, /branch-24/);
    assert.match(liveMd, /file-24\.js/);
    assert.match(liveMd, /contract-24/);
    assert.match(liveMd, /task-24/);
    assert.match(liveMd, /waiting-on-api/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("serializes concurrent postHandoff calls across worktrees via board.lock and cleans up stale locks", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-board-race-"));
  const mainRepo = join(base, "main");
  const uiWorktree = join(base, "wt-ui");
  try {
    execFileSync("git", ["init", "-b", "main", mainRepo]);
    execFileSync("git", ["-C", mainRepo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", mainRepo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", mainRepo, "commit", "--allow-empty", "-m", "init"]);
    execFileSync("git", ["-C", mainRepo, "worktree", "add", "-b", "feat/ui", uiWorktree]);

    const settle = (p) =>
      p.then(
        (value) => ({ status: "fulfilled", value }),
        (reason) => ({ status: "rejected", reason })
      );

    const results = await Promise.all([
      settle(
        postHandoff({
          repoPath: mainRepo,
          agent: "claude-code",
          worktreeBranch: "main",
          rev: 0,
          changedFiles: ["src/api.js"],
          contractsChanged: ["ApiV1"],
          nextTasks: ["Wire UI"]
        })
      ),
      settle(
        postHandoff({
          repoPath: uiWorktree,
          agent: "antigravity",
          worktreeBranch: "feat/ui",
          rev: 0,
          changedFiles: ["src/ui.js"],
          contractsChanged: ["UiProps"],
          nextTasks: ["Add tests"]
        })
      )
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(fulfilled[0].value.rev, 1);
    assert.equal(rejected[0].reason.code, "REV_CONFLICT");
    assert.equal(rejected[0].reason.board?.rev, 1);
    assert.equal(rejected[0].reason.board?.latest.agent, fulfilled[0].value.latest.agent);

    const multiAgentDir = join(resolveGitCommonDir(mainRepo), "multi-agent");
    const lockPath = join(multiAgentDir, "board.lock");
    assert.equal(existsSync(lockPath), false);

    const liveBoard = await readBoard(uiWorktree);
    const liveMd = readFileSync(join(multiAgentDir, "HANDOFF.live.md"), "utf8");
    assert.equal(liveBoard.rev, 1);
    assert.match(liveMd, new RegExp(liveBoard.latest.agent));

    // Verify stale lock (> 10s old) is reclaimed cleanly
    mkdirSync(multiAgentDir, { recursive: true });
    writeFileSync(lockPath, "stale-lock", "utf8");
    const staleDate = new Date(Date.now() - 15_000);
    utimesSync(lockPath, staleDate, staleDate);

    const afterStale = await postHandoff({
      repoPath: uiWorktree,
      agent: "antigravity",
      worktreeBranch: "feat/ui",
      rev: 1,
      changedFiles: ["src/recovered.js"],
      contractsChanged: [],
      nextTasks: []
    });
    assert.equal(afterStale.rev, 2);
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("reports worktreeStatus.behindMain, supports decision deletion via null, and omits full history from postHandoff response", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-board-behind-"));
  const mainRepo = join(base, "main");
  const uiWorktree = join(base, "wt-ui");
  try {
    execFileSync("git", ["init", "-b", "main", mainRepo]);
    execFileSync("git", ["-C", mainRepo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", mainRepo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", mainRepo, "commit", "--allow-empty", "-m", "init"]);
    execFileSync("git", ["-C", mainRepo, "worktree", "add", "-b", "feat/ui", uiWorktree]);

    // Advance main by 3 commits while wt-ui stays behind
    execFileSync("git", ["-C", mainRepo, "commit", "--allow-empty", "-m", "m1"]);
    execFileSync("git", ["-C", mainRepo, "commit", "--allow-empty", "-m", "m2"]);
    execFileSync("git", ["-C", mainRepo, "commit", "--allow-empty", "-m", "m3"]);

    const posted1 = await postHandoff({
      repoPath: mainRepo,
      agent: "claude-code",
      worktreeBranch: "main",
      rev: 0,
      changedFiles: ["a.md"],
      contractsChanged: [],
      nextTasks: ["rebase"],
      decisions: { script: "v2", temp_flag: "yes" }
    });
    assert.equal("history" in posted1, false);
    assert.deepEqual(posted1.decisions, { script: "v2", temp_flag: "yes" });

    const posted2 = await postHandoff({
      repoPath: mainRepo,
      agent: "claude-code",
      worktreeBranch: "main",
      rev: 1,
      changedFiles: [],
      contractsChanged: [],
      nextTasks: [],
      decisions: { temp_flag: null }
    });
    assert.deepEqual(posted2.decisions, { script: "v2" });

    const fromWt = await readBoard(uiWorktree, { historyLimit: 0 });
    assert.equal(fromWt.worktreeStatus.branch, "feat/ui");
    assert.equal(fromWt.worktreeStatus.baseBranch, "main");
    assert.equal(fromWt.worktreeStatus.behindMain, 3);
    assert.deepEqual(fromWt.history, []);
    assert.equal(fromWt.historyTotal, 2);
    assert.deepEqual(fromWt.decisions, { script: "v2" });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("postHandoff enforces POSIX 0o700 on .git/multi-agent and 0o600 on board.json and HANDOFF.live.md", async () => {
  if (process.platform === "win32") {
    return;
  }

  const base = mkdtempSync(join(tmpdir(), "ds-board-perms-"));
  const repo = join(base, "repo");
  try {
    execFileSync("git", ["init", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "init"]);

    await postHandoff({
      repoPath: repo,
      agent: "claude-code",
      worktreeBranch: "main",
      rev: 0,
      changedFiles: ["src/board.js"],
      contractsChanged: [],
      nextTasks: []
    });

    const multiAgentDir = join(resolveGitCommonDir(repo), "multi-agent");
    const boardJsonPath = join(multiAgentDir, "board.json");
    const handoffMdPath = join(multiAgentDir, "HANDOFF.live.md");

    assert.equal(statSync(multiAgentDir).mode & 0o777, 0o700);
    assert.equal(statSync(boardJsonPath).mode & 0o777, 0o600);
    assert.equal(statSync(handoffMdPath).mode & 0o777, 0o600);

    // Even if directory/files previously had overly permissive modes, postHandoff tightens them
    chmodSync(multiAgentDir, 0o755);
    chmodSync(boardJsonPath, 0o644);
    chmodSync(handoffMdPath, 0o644);

    await postHandoff({
      repoPath: repo,
      agent: "antigravity",
      worktreeBranch: "main",
      rev: 1,
      changedFiles: ["src/board.js"],
      contractsChanged: [],
      nextTasks: []
    });

    assert.equal(statSync(multiAgentDir).mode & 0o777, 0o700);
    assert.equal(statSync(boardJsonPath).mode & 0o777, 0o600);
    assert.equal(statSync(handoffMdPath).mode & 0o777, 0o600);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
