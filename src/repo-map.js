import { execFile } from "node:child_process";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { isSensitivePath } from "./sandbox.js";

const execFileAsync = promisify(execFile);

const MAX_SYMBOL_READ_BYTES = 16_384;
const MAX_SYMBOLS_PER_FILE = 8;
const MAX_SIGNATURE_LENGTH = 120;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "coverage",
  ".next",
  ".superpowers"
]);

const SYMBOL_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java"
]);

const JS_TS_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"]);

const JS_TS_PATTERNS = [
  /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:(?:async|abstract)\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+[A-Za-z_$][\w$]*/,
  /^\s*export\s+default\s+(?:async\s+)?(?:function|class)\b/,
  /^(?:async\s+)?function\*?\s+[A-Za-z_$][\w$]*/,
  /^(?:abstract\s+)?class\s+[A-Za-z_$][\w$]*/
];

const PY_PATTERNS = [
  /^\s*class\s+[A-Za-z_]\w*/,
  /^\s*(?:async\s+)?def\s+[A-Za-z_]\w*/
];

const GO_PATTERNS = [
  /^\s*func\s+(?:\([^)]+\)\s*)?[A-Za-z_]\w*/,
  /^\s*type\s+[A-Za-z_]\w*\s+(?:struct|interface)\b/
];

const RS_PATTERNS = [
  /^\s*pub(?:\([^)]*\))?\s+(?:(?:async|unsafe|const)\s+)*fn\s+[A-Za-z_]\w*/,
  /^\s*pub(?:\([^)]*\))?\s+(?:struct|enum|trait|type)\s+[A-Za-z_]\w*/
];

const JAVA_PATTERNS = [
  /^\s*(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed)\s+)*(?:class|interface|enum|record)\s+[A-Za-z_$][\w$]*/,
  /^\s*public\s+(?:(?:static|final|synchronized|abstract|default)\s+)*(?:<[^>]+>\s+)?[\w<>[\],.?]+\s+[A-Za-z_$][\w$]*\s*\(/
];

function createError(code, message, cause) {
  const err = cause ? new Error(message, { cause }) : new Error(message);
  err.code = code;
  return err;
}

function isIgnoredDirName(name) {
  return IGNORED_DIRS.has(name) || name.startsWith(".venv-");
}

function isInsideDirectory(dirPath, targetPath) {
  const rel = relative(dirPath, targetPath);
  return (
    rel.length > 0 &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

async function isInsideGitWorkTree(realRoot) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", realRoot, "rev-parse", "--is-inside-work-tree"],
      { encoding: "utf8" }
    );
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

async function listGitCandidatePaths(realRoot) {
  const { stdout } = await execFileAsync(
    "git",
    ["-C", realRoot, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { encoding: "buffer", maxBuffer: GIT_MAX_BUFFER }
  );
  return stdout
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.split("\\").join("/"));
}

async function walkNonGitCandidatePaths(realRoot) {
  const relPaths = [];
  const visitedDirs = new Set([realRoot]);

  async function walk(currentAbsDir, currentRelPosix) {
    let entries;
    try {
      entries = await readdir(currentAbsDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const name = entry.name;
      const entryRelPosix = currentRelPosix ? `${currentRelPosix}/${name}` : name;
      const entryAbs = join(currentAbsDir, name);

      if (entry.isDirectory()) {
        if (isIgnoredDirName(name) || isSensitivePath(entryRelPosix)) {
          continue;
        }
        visitedDirs.add(entryAbs);
        await walk(entryAbs, entryRelPosix);
        continue;
      }

      if (entry.isSymbolicLink()) {
        if (isIgnoredDirName(name) || isSensitivePath(entryRelPosix) || isSensitivePath(entryAbs)) {
          continue;
        }
        let targetReal;
        let targetStat;
        try {
          targetReal = await realpath(entryAbs);
          targetStat = await stat(targetReal);
        } catch {
          continue;
        }
        if (!isInsideDirectory(realRoot, targetReal)) {
          continue;
        }
        const targetRel = relative(realRoot, targetReal).split(sep).join("/");
        if (isSensitivePath(targetRel) || isSensitivePath(targetReal)) {
          continue;
        }
        if (targetStat.isDirectory()) {
          const targetBase = targetRel.split("/").pop() || "";
          if (isIgnoredDirName(targetBase) || visitedDirs.has(targetReal)) {
            continue;
          }
          visitedDirs.add(targetReal);
          await walk(targetReal, entryRelPosix);
        } else if (targetStat.isFile()) {
          relPaths.push(entryRelPosix);
        }
        continue;
      }

      if (entry.isFile()) {
        relPaths.push(entryRelPosix);
      }
    }
  }

  await walk(realRoot, "");
  return relPaths;
}

async function validateCandidateFile(realRoot, relPosixPath) {
  if (!relPosixPath || isSensitivePath(relPosixPath)) {
    return null;
  }

  const candidateAbsPath = resolve(realRoot, relPosixPath);
  if (!isInsideDirectory(realRoot, candidateAbsPath) || isSensitivePath(candidateAbsPath)) {
    return null;
  }

  let fileRealPath;
  let st;
  try {
    fileRealPath = await realpath(candidateAbsPath);
    st = await stat(fileRealPath);
  } catch {
    return null;
  }

  if (!st.isFile() || !isInsideDirectory(realRoot, fileRealPath)) {
    return null;
  }

  const realRelPosix = relative(realRoot, fileRealPath).split(sep).join("/");
  if (isSensitivePath(realRelPosix) || isSensitivePath(fileRealPath)) {
    return null;
  }

  return {
    relPath: relPosixPath,
    realPath: fileRealPath
  };
}

function getPatternsForExt(ext) {
  if (JS_TS_EXTS.has(ext)) return JS_TS_PATTERNS;
  if (ext === ".py") return PY_PATTERNS;
  if (ext === ".go") return GO_PATTERNS;
  if (ext === ".rs") return RS_PATTERNS;
  if (ext === ".java") return JAVA_PATTERNS;
  return [];
}

function formatSignature(rawLine, ext) {
  let sig = rawLine.trim();
  if (ext === ".py") {
    sig = sig.replace(/:\s*#.*$/, ":");
  } else {
    sig = sig
      .replace(/\s*(?:=>\s*)?\{\s*\}?\s*;?\s*(?:\/\/.*)?$/, "")
      .replace(/\s*;\s*(?:\/\/.*)?$/, "")
      .replace(/\s*=\s*$/, "")
      .trim();
  }
  if (sig.length > MAX_SIGNATURE_LENGTH) {
    sig = `${sig.slice(0, MAX_SIGNATURE_LENGTH - 3)}...`;
  }
  return sig;
}

async function extractFileSymbols(fileRealPath, relPosixPath) {
  const ext = extname(relPosixPath).toLowerCase();
  if (!SYMBOL_EXTENSIONS.has(ext)) {
    return [];
  }

  let fh;
  let slice;
  try {
    fh = await open(fileRealPath, "r");
    const buf = Buffer.allocUnsafe(MAX_SYMBOL_READ_BYTES);
    const { bytesRead } = await fh.read(buf, 0, MAX_SYMBOL_READ_BYTES, 0);
    if (bytesRead === 0) {
      return [];
    }
    slice = buf.subarray(0, bytesRead);
  } catch {
    return [];
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }

  if (slice.includes(0x00)) {
    return [];
  }

  const patterns = getPatternsForExt(ext);
  const lines = slice.toString("utf8").split(/\r?\n/);
  const matched = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("/*") ||
      trimmed.startsWith("*")
    ) {
      continue;
    }

    if (patterns.some((re) => re.test(line))) {
      const sig = formatSignature(line, ext);
      if (sig) {
        matched.push({
          idx,
          sig,
          primary: JS_TS_EXTS.has(ext) ? /^export\b/.test(sig) : true
        });
      }
    }
  }

  if (matched.length <= MAX_SYMBOLS_PER_FILE) {
    return matched.map((item) => item.sig);
  }

  const primaries = matched.filter((item) => item.primary).slice(0, MAX_SYMBOLS_PER_FILE);
  const remainingSlots = MAX_SYMBOLS_PER_FILE - primaries.length;
  const secondaries =
    remainingSlots > 0
      ? matched.filter((item) => !item.primary).slice(0, remainingSlots)
      : [];

  return [...primaries, ...secondaries]
    .sort((a, b) => a.idx - b.idx)
    .map((item) => item.sig);
}

export async function buildRepoMap(opts = {}) {
  const {
    repoPath = process.cwd(),
    maxDepth = 4,
    maxFiles = 200,
    includeSymbols = true
  } = opts || {};

  if (typeof repoPath !== "string" || repoPath.trim().length === 0) {
    throw createError("INVALID_REPO_PATH", "repoPath must be a non-empty directory path");
  }

  let realRoot;
  try {
    realRoot = await realpath(resolve(repoPath));
    const rootStat = await stat(realRoot);
    if (!rootStat.isDirectory()) {
      throw createError("INVALID_REPO_PATH", `repoPath is not a directory: ${repoPath}`);
    }
  } catch (err) {
    if (err?.code === "INVALID_REPO_PATH") {
      throw err;
    }
    throw createError("INVALID_REPO_PATH", `Invalid repoPath: ${repoPath}`, err);
  }

  const normalizedMaxDepth = Number.isFinite(Number(maxDepth))
    ? Math.max(0, Math.floor(Number(maxDepth)))
    : 4;
  const normalizedMaxFiles = Number.isFinite(Number(maxFiles))
    ? Math.max(0, Math.floor(Number(maxFiles)))
    : 200;

  let candidatePaths;
  if (await isInsideGitWorkTree(realRoot)) {
    try {
      candidatePaths = await listGitCandidatePaths(realRoot);
    } catch {
      candidatePaths = await walkNonGitCandidatePaths(realRoot);
    }
  } else {
    candidatePaths = await walkNonGitCandidatePaths(realRoot);
  }

  const uniqueSortedCandidates = Array.from(new Set(candidatePaths)).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  );

  const validFiles = [];
  for (const relPosixPath of uniqueSortedCandidates) {
    const validated = await validateCandidateFile(realRoot, relPosixPath);
    if (validated) {
      validFiles.push(validated);
    }
  }

  const totalFiles = validFiles.length;
  const depthFiltered = validFiles.filter(({ relPath }) => {
    const depth = relPath.split("/").filter(Boolean).length;
    return depth <= normalizedMaxDepth;
  });

  const shownEntries = depthFiltered.slice(0, normalizedMaxFiles);
  const shownFiles = shownEntries.length;
  const truncated = totalFiles > shownFiles;

  const mapLines = [];
  for (const entry of shownEntries) {
    mapLines.push(entry.relPath);
    if (includeSymbols) {
      const symbols = await extractFileSymbols(entry.realPath, entry.relPath);
      for (const sym of symbols) {
        mapLines.push(`  ${sym}`);
      }
    }
  }

  if (truncated) {
    mapLines.push(`... (${totalFiles - shownFiles} more files truncated)`);
  }

  return {
    root: realRoot,
    totalFiles,
    shownFiles,
    truncated,
    mapText: mapLines.join("\n")
  };
}
