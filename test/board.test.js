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

test("caps history at 20 entries and renders HANDOFF.live.md metadata", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-board-cap-"));
  const repo = join(base, "repo");
  try {
    execFileSync("git", ["init", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", repo, "commit", "--allow-empty", "-m", "init"]);

    const empty = await readBoard(repo);
    assert.deepEqual(empty, {
      rev: 0,
      updatedAt: null,
      latest: null,
      history: []
    });

    for (let i = 0; i < 25; i++) {
      await postHandoff({
        repoPath: repo,
        agent: `agent-${i}`,
        worktreeBranch: `branch-${i}`,
        rev: i,
        changedFiles: [`file-${i}.js`],
        contractsChanged: [`contract-${i}`],
        nextTasks: [`task-${i}`],
        ...(i === 24 ? { blockers: ["waiting-on-api"] } : {})
      });
    }

    const finalBoard = await readBoard(repo);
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
