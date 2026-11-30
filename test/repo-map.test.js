import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, unlinkSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRepoMap } from "../src/repo-map.js";

function git(cwd, args) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

test("buildRepoMap scans Git repo, excludes gitignored/sensitive/deleted/escaping files, and extracts symbols", async () => {
  const outer = mkdtempSync(join(tmpdir(), "ds-repomap-outer-"));
  const repo = join(outer, "repo");
  mkdirSync(repo);
  try {
    writeFileSync(join(outer, "outside.js"), "export function leaked() {}\n");
    git(repo, ["init"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "Test"]);

    writeFileSync(join(repo, ".gitignore"), "dist/\n");
    mkdirSync(join(repo, "dist"), { recursive: true });
    writeFileSync(join(repo, "dist", "bundle.js"), "export function bundled() {}\n");
    writeFileSync(join(repo, ".env.production"), "API_KEY=super-secret\n");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "auth.js"), 'export const AUTH_URL = "https://auth.example.com/v1";\nexport async function verifyToken(tok) {\n  return Boolean(tok);\n}\n');
    writeFileSync(join(repo, "src", "deleted.js"), "export function gone() {}\n");
    mkdirSync(join(repo, "tool"), { recursive: true });
    writeFileSync(join(repo, "tool", "worker.py"), "class FlowRunner:\n    pass\n\ndef run_batch(items):\n    return items\n");
    symlinkSync(join(outer, "outside.js"), join(repo, "src", "escape.js"));
    symlinkSync(join(repo, ".env.production"), join(repo, "src", "env-alias.js"));
    git(repo, ["add", ".gitignore", "src/auth.js", "src/deleted.js", "tool/worker.py"]);
    git(repo, ["add", "-f", ".env.production"]);
    git(repo, ["commit", "-m", "init"]);
    unlinkSync(join(repo, "src", "deleted.js"));

    const res = await buildRepoMap({ repoPath: repo, includeSymbols: true });
    assert.equal(res.root, realpathSync(repo));
    assert.deepEqual([res.totalFiles, res.shownFiles, res.truncated], [3, 3, false]);
    assert.doesNotMatch(res.mapText, /dist\/|\.env\.production|API_KEY|deleted\.js|escape\.js|env-alias\.js|leaked/);
    assert.match(res.mapText, /src\/auth\.js\n  export const AUTH_URL = "https:\/\/auth\.example\.com\/v1"\n  export async function verifyToken\(tok\)/);
    assert.match(res.mapText, /tool\/worker\.py\n  class FlowRunner:\n  def run_batch\(items\):/);

    const noSym = await buildRepoMap({ repoPath: repo, includeSymbols: false });
    assert.match(noSym.mapText, /src\/auth\.js/);
    assert.doesNotMatch(noSym.mapText, /verifyToken|FlowRunner/);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test("buildRepoMap falls back to non-Git walk, skips ignored dirs & binary NULs, and caps at 8 symbols / 16KB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-repomap-nogit-"));
  try {
    for (const ignored of ["node_modules", ".venv", ".venv-312", "venv", "__pycache__", "dist", "build", "coverage", ".next", ".superpowers"]) {
      mkdirSync(join(dir, ignored), { recursive: true });
      writeFileSync(join(dir, ignored, "skip.js"), "export function skipMe() {}\n");
    }
    writeFileSync(join(dir, ".credentials.json"), '{"token":"secret"}');
    mkdirSync(join(dir, "pkg"), { recursive: true });
    const manyFns = Array.from({ length: 10 }, (_, i) => `pub fn fn_${i}() {}`).join("\n");
    writeFileSync(join(dir, "pkg", "lib.rs"), `pub struct Core {}\n${manyFns}\n${" ".repeat(17000)}\npub struct TooFar {}\n`);
    const helpers = Array.from({ length: 9 }, (_, i) => `function helper_${i}() {}`).join("\n");
    writeFileSync(join(dir, "pkg", "mod.js"), `${helpers}\nexport async function publicEntry(ctx) {}\n`);
    writeFileSync(join(dir, "pkg", "bin.js"), Buffer.from("export function bad() {}\0binary"));

    const res = await buildRepoMap({ repoPath: dir, includeSymbols: true });
    assert.deepEqual([res.totalFiles, res.shownFiles], [3, 3]);
    assert.doesNotMatch(res.mapText, /skip\.js|\.credentials\.json|fn_7|TooFar|bad/);
    assert.match(res.mapText, /pkg\/lib\.rs\n  pub struct Core/);
    assert.match(res.mapText, /pub fn fn_6\(\)/);
    assert.match(res.mapText, /pkg\/mod\.js[\s\S]*export async function publicEntry\(ctx\)/);
    assert.match(res.mapText, /pkg\/bin\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildRepoMap enforces maxDepth, maxFiles truncation, and INVALID_REPO_PATH", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-repomap-limits-"));
  try {
    writeFileSync(join(dir, "README.md"), "# Root\n");
    mkdirSync(join(dir, "a", "b", "c"), { recursive: true });
    writeFileSync(join(dir, "a", "one.ts"), "export type ID = string;\n");
    writeFileSync(join(dir, "a", "b", "two.go"), "func Run() {}\n");
    writeFileSync(join(dir, "a", "b", "c", "three.js"), "async function deep() {}\n");

    const depthRes = await buildRepoMap({ repoPath: dir, maxDepth: 2 });
    assert.deepEqual([depthRes.totalFiles, depthRes.shownFiles, depthRes.truncated], [4, 2, true]);
    assert.match(depthRes.mapText, /README\.md/);
    assert.match(depthRes.mapText, /a\/one\.ts\n  export type ID = string/);
    assert.doesNotMatch(depthRes.mapText, /two\.go|three\.js/);

    const maxFilesRes = await buildRepoMap({ repoPath: dir, maxDepth: 5, maxFiles: 3 });
    assert.deepEqual([maxFilesRes.totalFiles, maxFilesRes.shownFiles, maxFilesRes.truncated], [4, 3, true]);

    await assert.rejects(() => buildRepoMap({ repoPath: join(dir, "missing") }), (e) => e.code === "INVALID_REPO_PATH");
    await assert.rejects(() => buildRepoMap({ repoPath: join(dir, "README.md") }), (e) => e.code === "INVALID_REPO_PATH");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
