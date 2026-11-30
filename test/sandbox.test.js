import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  MAX_INPUT_BYTES,
  MAX_RAW_LOG_BYTES,
  isProtectedWritePath,
  isSensitivePath,
  parseAllowedReadRoots,
  resolveGitToplevel,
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

test("isSensitivePath blocks expanded credential dirs, system roots, and secret files while allowing scratch/worktrees and normal project files", () => {
  for (const sensitive of [
    "credentials.json",
    "/repo/credentials.json",
    "/home/u/.ssh/id_rsa",
    "/home/u/.ssh/config",
    "/home/u/.aws/credentials",
    "/home/u/.gnupg/secring.gpg",
    "/home/u/.kube/config",
    "/home/u/.docker/config.json",
    "/home/u/.password-store/work.gpg",
    "/home/u/.gemini/config/mcp_config.json",
    "/home/u/.gemini/antigravity/brain/session-1/notes.md",
    "/home/u/.claude/settings.json",
    "/home/u/.config/gcloud/application_default_credentials.json",
    "/home/u/.config/gh/hosts.yml",
    "/home/u/.config/op/config",
    "/etc/passwd",
    "/private/etc/hosts",
    "/proc/self/environ",
    "/sys/class/net",
    "/dev/null",
    "/boot/grub/grub.cfg",
    "/root/.bashrc",
    "c:/windows/win.ini",
    "C:\\Windows\\System32\\drivers\\etc\\hosts",
    "/repo/.pypirc",
    "/repo/.pgpass",
    "/repo/.my.cnf",
    "client_secret_123.json",
    "/repo/client_secret.json",
    "service-account-prod.json",
    "/repo/service-account.json",
    "cert.p12",
    "cert.pfx",
    "vault.kdbx",
    "app.keystore",
    "trust.jks"
  ]) {
    assert.equal(isSensitivePath(sensitive), true, `expected sensitive: ${sensitive}`);
  }

  for (const safe of [
    "/home/u/.gemini/antigravity/scratch/app/src/index.js",
    "/home/u/.gemini/antigravity/worktrees/app/feat/a.js",
    "config.json",
    "/repo/config.json",
    "tsconfig.json",
    "migrations/001_init.sql",
    "/repo/etc/config.json",
    "/repo/dev/server.js",
    "/repo/root/index.js",
    ".env.example",
    ".env.sample",
    ".env.template"
  ]) {
    assert.equal(isSensitivePath(safe), false, `expected safe: ${safe}`);
  }
});

test("validateReadPaths enforces allowedRoots (with symlink escape check) and parseAllowedReadRoots validates env roots", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-roots-"));
  const wtA = join(base, "wtA");
  const wtB = join(base, "wtB");
  const outside = join(base, "outside");
  mkdirSync(wtA);
  mkdirSync(wtB);
  mkdirSync(outside);

  const fileInA = join(wtA, "a.js");
  const fileInB = join(wtB, "b.js");
  const fileOutside = join(outside, "secret.txt");
  writeFileSync(fileInA, "const a = 1;\n");
  writeFileSync(fileInB, "const b = 2;\n");
  writeFileSync(fileOutside, "outside\n");
  symlinkSync(fileOutside, join(wtA, "escape.txt"));

  try {
    const okSingle = await validateReadPaths([fileInA], MAX_INPUT_BYTES, {
      allowedRoots: [wtA]
    });
    assert.equal(okSingle.length, 1);

    await assert.rejects(
      () => validateReadPaths([fileOutside], MAX_INPUT_BYTES, { allowedRoots: [wtA] }),
      (err) => err.code === "OUTSIDE_ALLOWED_ROOT"
    );

    await assert.rejects(
      () =>
        validateReadPaths([join(wtA, "escape.txt")], MAX_INPUT_BYTES, {
          allowedRoots: [wtA]
        }),
      (err) => err.code === "OUTSIDE_ALLOWED_ROOT"
    );

    const parsedEmpty = await parseAllowedReadRoots({});
    assert.deepEqual(parsedEmpty, []);

    const parsed = await parseAllowedReadRoots({
      DEEPSEEK_ALLOWED_READ_ROOTS: `${wtA}${delimiter}${wtB}`
    });
    assert.deepEqual(parsed, [realpathSync(wtA), realpathSync(wtB)]);

    const okMulti = await validateReadPaths([fileInA, fileInB], MAX_INPUT_BYTES, {
      allowedRoots: parsed
    });
    assert.equal(okMulti.length, 2);

    await assert.rejects(
      () =>
        parseAllowedReadRoots({
          DEEPSEEK_ALLOWED_READ_ROOTS: join(base, "missing-dir")
        }),
      (err) => err.code === "INVALID_ALLOWED_ROOT"
    );

    await assert.rejects(
      () =>
        parseAllowedReadRoots({
          DEEPSEEK_ALLOWED_READ_ROOTS: fileInA
        }),
      (err) => err.code === "INVALID_ALLOWED_ROOT"
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("validateReadPaths with requireSameGitRepo allows same-repo files and blocks non-git or cross-repo files", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-git-scope-"));
  const repoA = join(base, "repoA");
  const repoB = join(base, "repoB");
  const nonGit = join(base, "non-git");
  mkdirSync(repoA);
  mkdirSync(repoB);
  mkdirSync(nonGit);

  execFileSync("git", ["init", "-b", "main", repoA], { stdio: "ignore" });
  execFileSync("git", ["init", "-b", "main", repoB], { stdio: "ignore" });

  const fileA1 = join(repoA, "a1.js");
  const fileA2 = join(repoA, "a2.js");
  const fileB1 = join(repoB, "b1.js");
  const fileNonGit = join(nonGit, "plain.txt");
  writeFileSync(fileA1, "export const a1 = 1;\n");
  writeFileSync(fileA2, "export const a2 = 2;\n");
  writeFileSync(fileB1, "export const b1 = 1;\n");
  writeFileSync(fileNonGit, "plain\n");
  symlinkSync(fileNonGit, join(repoA, "link-outside.txt"));

  try {
    assert.equal(resolveGitToplevel(fileA1), realpathSync(repoA));
    assert.equal(resolveGitToplevel(repoA), realpathSync(repoA));
    assert.equal(resolveGitToplevel(fileNonGit), null);

    const okSameRepo = await validateReadPaths([fileA1, fileA2], MAX_INPUT_BYTES, {
      requireSameGitRepo: true
    });
    assert.equal(okSameRepo.length, 2);

    await assert.rejects(
      () =>
        validateReadPaths([fileNonGit], MAX_INPUT_BYTES, {
          requireSameGitRepo: true
        }),
      (err) => err.code === "OUTSIDE_ALLOWED_ROOT"
    );

    await assert.rejects(
      () =>
        validateReadPaths([fileA1, fileB1], MAX_INPUT_BYTES, {
          requireSameGitRepo: true
        }),
      (err) => err.code === "OUTSIDE_ALLOWED_ROOT"
    );

    await assert.rejects(
      () =>
        validateReadPaths([join(repoA, "link-outside.txt")], MAX_INPUT_BYTES, {
          requireSameGitRepo: true
        }),
      (err) => err.code === "OUTSIDE_ALLOWED_ROOT"
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("validateWritePath blocks PROTECTED_WRITE_PATH targets case-insensitively while allowing normal source/test files", async () => {
  const wt = mkdtempSync(join(tmpdir(), "ds-prot-write-"));
  writeFileSync(join(wt, "package.json"), "{}\n");
  symlinkSync(join(wt, "package.json"), join(wt, "safe-alias.json"));

  try {
    for (const protectedPath of [
      "./package.json",
      "Package.json",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      ".husky/pre-commit",
      ".github/workflows/ci.yml",
      "DOCKERFILE",
      "Makefile",
      ".gitattributes",
      ".gitconfig",
      "safe-alias.json"
    ]) {
      await assert.rejects(
        () => validateWritePath(protectedPath, wt),
        (err) => err.code === "PROTECTED_WRITE_PATH",
        `expected PROTECTED_WRITE_PATH for ${protectedPath}`
      );
    }

    assert.equal(isProtectedWritePath("Package.json"), true);
    assert.equal(isProtectedWritePath(".husky/pre-commit"), true);
    assert.equal(isProtectedWritePath(".github/workflows/ci.yml"), true);
    assert.equal(isProtectedWritePath("test/unit.test.js"), false);
    assert.equal(isProtectedWritePath("src/app.js"), false);

    const okTest = await validateWritePath("test/unit.test.js", wt);
    assert.match(okTest.resolvedOutputPath, /test\/unit\.test\.js$/);

    const okSrc = await validateWritePath("src/app.js", wt);
    assert.match(okSrc.resolvedOutputPath, /src\/app\.js$/);
  } finally {
    rmSync(wt, { recursive: true, force: true });
  }
});

test("validateReadPaths rejects non-array allowedRoots with INVALID_ALLOWED_ROOT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-nonarr-roots-"));
  const f = join(dir, "a.js");
  writeFileSync(f, "export const a = 1;\n");

  try {
    for (const badRoots of [dir, 123, { root: dir }, true]) {
      await assert.rejects(
        () => validateReadPaths([f], MAX_INPUT_BYTES, { allowedRoots: badRoots }),
        (err) => err.code === "INVALID_ALLOWED_ROOT",
        `expected INVALID_ALLOWED_ROOT for allowedRoots=${JSON.stringify(badRoots)}`
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateReadPaths preserves .git/multi-agent board carve-out under requireSameGitRepo and blocks cross-repo or fake .git", async () => {
  const base = mkdtempSync(join(tmpdir(), "ds-git-board-scope-"));
  const repoA = join(base, "repoA");
  const repoB = join(base, "repoB");
  const nonGit = join(base, "non-git");
  mkdirSync(repoA);
  mkdirSync(repoB);
  mkdirSync(nonGit);

  execFileSync("git", ["init", "-b", "main", repoA], { stdio: "ignore" });
  execFileSync("git", ["init", "-b", "main", repoB], { stdio: "ignore" });

  const boardDirA = join(repoA, ".git", "multi-agent");
  mkdirSync(boardDirA, { recursive: true });
  const handoffA = join(boardDirA, "HANDOFF.live.md");
  const fileA = join(repoA, "a.js");
  const fileB = join(repoB, "b.js");
  writeFileSync(handoffA, "# Handoff\n");
  writeFileSync(fileA, "export const a = 1;\n");
  writeFileSync(fileB, "export const b = 2;\n");

  const fakeBoardDir = join(nonGit, ".git", "multi-agent");
  mkdirSync(fakeBoardDir, { recursive: true });
  const fakeHandoff = join(fakeBoardDir, "HANDOFF.live.md");
  writeFileSync(fakeHandoff, "# Fake\n");

  try {
    const okBoardOnly = await validateReadPaths([handoffA], MAX_INPUT_BYTES, {
      requireSameGitRepo: true
    });
    assert.equal(okBoardOnly.length, 1);

    const okBoardAndFile = await validateReadPaths([handoffA, fileA], MAX_INPUT_BYTES, {
      requireSameGitRepo: true
    });
    assert.equal(okBoardAndFile.length, 2);

    await assert.rejects(
      () =>
        validateReadPaths([handoffA, fileB], MAX_INPUT_BYTES, {
          requireSameGitRepo: true
        }),
      (err) => err.code === "OUTSIDE_ALLOWED_ROOT"
    );

    await assert.rejects(
      () =>
        validateReadPaths([fakeHandoff], MAX_INPUT_BYTES, {
          requireSameGitRepo: true
        }),
      (err) => err.code === "OUTSIDE_ALLOWED_ROOT"
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("resolveGitToplevel resolves symlinks before taking dirname", () => {
  const base = mkdtempSync(join(tmpdir(), "ds-git-symlink-"));
  const repoA = join(base, "repoA");
  const repoB = join(base, "repoB");
  const nonGit = join(base, "non-git");
  mkdirSync(repoA);
  mkdirSync(repoB);
  mkdirSync(nonGit);

  execFileSync("git", ["init", "-b", "main", repoA], { stdio: "ignore" });
  execFileSync("git", ["init", "-b", "main", repoB], { stdio: "ignore" });

  const nonGitFile = join(nonGit, "plain.txt");
  const repoBFile = join(repoB, "b.js");
  writeFileSync(nonGitFile, "outside\n");
  writeFileSync(repoBFile, "export const b = 1;\n");

  const linkToNonGit = join(repoA, "link-outside.txt");
  const linkToRepoB = join(repoA, "link-repoB.js");
  symlinkSync(nonGitFile, linkToNonGit);
  symlinkSync(repoBFile, linkToRepoB);

  try {
    assert.equal(resolveGitToplevel(linkToNonGit), null);
    assert.equal(resolveGitToplevel(linkToRepoB), realpathSync(repoB));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
