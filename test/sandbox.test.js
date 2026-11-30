import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_INPUT_BYTES,
  MAX_RAW_LOG_BYTES,
  isSensitivePath,
  validateReadPaths,
  validateWritePath
} from "../src/sandbox.js";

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

test("exports MAX_INPUT_BYTES and classifies secret patterns accurately in isSensitivePath", () => {
  assert.equal(MAX_INPUT_BYTES, 2_000_000);

  for (const sensitive of [
    "/repo/.env",
    "/repo/.env.production",
    "/repo/.credentials.json",
    "/repo/certs/tls.pem",
    "/repo/certs/server.key",
    "/home/user/.ssh/id_rsa",
    "/home/user/.ssh/id_ed25519",
    "/repo/.git/HEAD",
    "/repo/.git"
  ]) {
    assert.equal(isSensitivePath(sensitive), true, `expected sensitive: ${sensitive}`);
  }

  for (const safe of [
    "/repo/.env.example",
    "/repo/.env.sample",
    "/repo/.env.template",
    "/repo/.gitignore",
    "/repo/.github/workflows/ci.yml",
    "/repo/src/index.js"
  ]) {
    assert.equal(isSensitivePath(safe), false, `expected safe: ${safe}`);
  }
});

test("validateReadPaths enforces EMPTY_PATHS, FILE_NOT_FOUND, NOT_A_FILE, symlinked secrets, and cumulative size", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-read-"));
  try {
    await assert.rejects(
      () => validateReadPaths([]),
      (err) => err.code === "EMPTY_PATHS"
    );

    await assert.rejects(
      () => validateReadPaths([join(dir, "missing.txt")]),
      (err) => err.code === "FILE_NOT_FOUND"
    );

    mkdirSync(join(dir, "subdir"));
    await assert.rejects(
      () => validateReadPaths([join(dir, "subdir")]),
      (err) => err.code === "NOT_A_FILE"
    );

    writeFileSync(join(dir, "private.key"), "KEYDATA");
    symlinkSync(join(dir, "private.key"), join(dir, "harmless.txt"));
    await assert.rejects(
      () => validateReadPaths([join(dir, "harmless.txt")]),
      (err) => err.code === "SENSITIVE_PATH"
    );

    writeFileSync(join(dir, "part1.log"), "a".repeat(60));
    writeFileSync(join(dir, "part2.log"), "b".repeat(60));
    await assert.rejects(
      () => validateReadPaths([join(dir, "part1.log"), join(dir, "part2.log")], 100),
      (err) => err.code === "INPUT_TOO_LARGE"
    );

    const ok = await validateReadPaths([join(dir, "part1.log"), join(dir, "part2.log")], 120);
    assert.equal(ok.length, 2);
    assert.equal(ok[0].size, 60);
    assert.equal(ok[1].size, 60);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateWritePath handles INVALID_WORKTREE, sibling prefix collision, dangling symlinks, and relative output paths", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-wt-edge-"));
  const wt = join(base, "wt");
  const wtSibling = join(base, "wt-evil");
  const outside = join(base, "outside");
  mkdirSync(wt);
  mkdirSync(wtSibling);
  mkdirSync(outside);
  writeFileSync(join(base, "not-a-dir"), "file");
  symlinkSync(join(outside, "dangling-target.js"), join(wt, "dangling-out.js"));

  try {
    await assert.rejects(
      () => validateWritePath("out.js", join(base, "does-not-exist")),
      (err) => err.code === "INVALID_WORKTREE"
    );
    await assert.rejects(
      () => validateWritePath("out.js", join(base, "not-a-dir")),
      (err) => err.code === "INVALID_WORKTREE"
    );
    await assert.rejects(
      () => validateWritePath(join(wtSibling, "pwn.js"), wt),
      (err) => err.code === "OUTSIDE_WORKTREE"
    );
    await assert.rejects(
      () => validateWritePath(wt, wt),
      (err) => err.code === "OUTSIDE_WORKTREE"
    );
    await assert.rejects(
      () => validateWritePath(join(wt, "dangling-out.js"), wt),
      (err) => err.code === "OUTSIDE_WORKTREE"
    );

    const relValid = await validateWritePath("src/generated/helper.js", wt);
    assert.equal(relValid.resolvedOutputPath, join(relValid.realWorktreeRoot, "src", "generated", "helper.js"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("resolves dangling relative symlinks against realpath of symlinked parent directory", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-wt-relsym-"));
  const wt = join(base, "wt");
  const outside = join(base, "outside");
  mkdirSync(join(wt, "a", "b"), { recursive: true });
  mkdirSync(outside);

  // wt/a/b/rootlink -> wt, and wt/escape -> ../outside/pwn.js (dangling)
  symlinkSync(wt, join(wt, "a", "b", "rootlink"));
  symlinkSync("../outside/pwn.js", join(wt, "escape"));

  // wt/shortcut -> wt/a/b, and wt/a/b/rel -> ../../inside.js (dangling, resolves inside wt)
  symlinkSync(join(wt, "a", "b"), join(wt, "shortcut"));
  symlinkSync("../../inside.js", join(wt, "a", "b", "rel"));

  try {
    await assert.rejects(
      () => validateWritePath(join(wt, "a", "b", "rootlink", "escape"), wt),
      (err) => err.code === "OUTSIDE_WORKTREE"
    );

    const allowed = await validateWritePath(join(wt, "shortcut", "rel"), wt);
    assert.equal(allowed.resolvedOutputPath, join(allowed.realWorktreeRoot, "inside.js"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("allows reading .git/multi-agent board artifacts while still blocking writes and other .git files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-sbx-board-"));
  const multiAgentDir = join(dir, ".git", "multi-agent");
  mkdirSync(multiAgentDir, { recursive: true });
  const handoffMd = join(multiAgentDir, "HANDOFF.live.md");
  const boardJson = join(multiAgentDir, "board.json");
  const usageJsonl = join(multiAgentDir, "usage.jsonl");
  const gitConfig = join(dir, ".git", "config");
  const nestedBoard = join(multiAgentDir, "sub", "board.json");
  mkdirSync(join(multiAgentDir, "sub"), { recursive: true });
  writeFileSync(handoffMd, "# Handoff\n");
  writeFileSync(boardJson, "{}\n");
  writeFileSync(usageJsonl, "{}\n");
  writeFileSync(gitConfig, "[core]\n");
  writeFileSync(nestedBoard, "{}\n");

  try {
    const ok = await validateReadPaths([handoffMd, boardJson, usageJsonl]);
    assert.equal(ok.length, 3);

    await assert.rejects(
      () => validateReadPaths([gitConfig]),
      (err) => err.code === "SENSITIVE_PATH"
    );
    await assert.rejects(
      () => validateReadPaths([nestedBoard]),
      (err) => err.code === "SENSITIVE_PATH"
    );
    // Writing directly to .git/multi-agent/* must stay blocked
    await assert.rejects(
      () => validateWritePath(handoffMd, dir),
      (err) => err.code === "SENSITIVE_PATH"
    );
    await assert.rejects(
      () => validateWritePath(boardJson, dir),
      (err) => err.code === "SENSITIVE_PATH"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hardens isSensitivePath against dot-segments and credential files, and exports MAX_RAW_LOG_BYTES", () => {
  assert.equal(MAX_RAW_LOG_BYTES, 50_000_000);

  for (const sensitive of [
    "/repo/.env/.",
    "/repo/.env/./.",
    "/repo/id_rsa/.",
    "/repo/sub/../.env",
    "/repo/oauth_creds.json",
    "/repo/.npmrc",
    "/repo/.netrc",
    "/repo/.npmrc/."
  ]) {
    assert.equal(isSensitivePath(sensitive), true, `expected sensitive: ${sensitive}`);
  }

  assert.equal(
    isSensitivePath("/repo/.git/multi-agent/../config", { allowMultiAgentBoard: true }),
    true
  );
  assert.equal(
    isSensitivePath("/repo/.git/multi-agent/board.json/../../HEAD", { allowMultiAgentBoard: true }),
    true
  );
  assert.equal(
    isSensitivePath("/repo/.git/multi-agent/./board.json", { allowMultiAgentBoard: true }),
    false
  );
});

test("validateReadPaths enforces optional perFileMaxBytes while preserving 2-arg signature", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-perfile-"));
  try {
    const f1 = join(dir, "a.log");
    const f2 = join(dir, "b.log");
    writeFileSync(f1, "a".repeat(80));
    writeFileSync(f2, "b".repeat(80));

    const ok = await validateReadPaths([f1, f2], 200, { perFileMaxBytes: 100 });
    assert.equal(ok.length, 2);

    await assert.rejects(
      () => validateReadPaths([f1, f2], 200, { perFileMaxBytes: 70 }),
      (err) => err.code === "INPUT_TOO_LARGE"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
