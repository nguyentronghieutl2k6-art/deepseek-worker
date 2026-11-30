import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const MAX_INPUT_BYTES = 2_000_000;
export const MAX_RAW_LOG_BYTES = 50_000_000;

const ALLOWED_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template"
]);

const EXACT_SENSITIVE_NAMES = new Set([
  ".env",
  ".credentials.json",
  "credentials.json",
  "oauth_creds.json",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  "id_rsa",
  "id_ed25519"
]);

const SENSITIVE_EXTENSIONS = [
  ".pem",
  ".key",
  ".pfx",
  ".p12",
  ".kdbx",
  ".keystore",
  ".jks"
];

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".password-store",
  ".claude"
]);

const SENSITIVE_DIR_SEQUENCES = [
  [".gemini", "config"],
  [".gemini", "antigravity", "brain"],
  [".config", "gcloud"],
  [".config", "gh"],
  [".config", "op"]
];

const ROOT_SENSITIVE_POSIX_PREFIXES = [
  ["etc"],
  ["private", "etc"],
  ["proc"],
  ["sys"],
  ["dev"],
  ["boot"],
  ["root"]
];

const PROTECTED_WRITE_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "makefile",
  "dockerfile",
  ".gitattributes",
  ".gitconfig"
]);

const ALLOWED_MULTI_AGENT_FILES = new Set([
  "handoff.live.md",
  "board.json",
  "usage.jsonl"
]);

const MAX_SYMLINK_HOPS = 40;

function createError(code, message, cause) {
  const err = cause ? new Error(message, { cause }) : new Error(message);
  err.code = code;
  return err;
}

function normalizePathSegments(filePath) {
  const rawSegments = filePath.split(/[\\/]+/).filter(Boolean);
  const isRooted =
    filePath.startsWith("/") ||
    filePath.startsWith("\\") ||
    /^[a-zA-Z]:[\\/]/.test(filePath);
  const minPopIndex = /^[a-zA-Z]:$/.test(rawSegments[0] || "") ? 1 : 0;

  const segments = [];
  for (const seg of rawSegments) {
    if (seg === ".") {
      continue;
    }
    if (seg === "..") {
      if (segments.length > minPopIndex && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!isRooted) {
        segments.push("..");
      }
      continue;
    }
    segments.push(seg);
  }
  return segments;
}

function startsWithSegmentSequence(lowerSegments, prefix) {
  if (lowerSegments.length < prefix.length) {
    return false;
  }
  for (let i = 0; i < prefix.length; i += 1) {
    if (lowerSegments[i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

function hasSegmentSequence(lowerSegments, seq) {
  if (lowerSegments.length < seq.length) {
    return false;
  }
  for (let i = 0; i <= lowerSegments.length - seq.length; i += 1) {
    let matched = true;
    for (let j = 0; j < seq.length; j += 1) {
      if (lowerSegments[i + j] !== seq[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return true;
    }
  }
  return false;
}

export function isSensitivePath(filePath, { allowMultiAgentBoard = false } = {}) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    return false;
  }

  const segments = normalizePathSegments(filePath);
  if (segments.length === 0) {
    return false;
  }

  const lowerSegments = segments.map((seg) => seg.toLowerCase());
  const isPosixRooted = filePath.startsWith("/") || filePath.startsWith("\\");
  const isWindowsDriveRooted = /^[a-zA-Z]:[\\/]/.test(filePath);

  if (
    isPosixRooted &&
    ROOT_SENSITIVE_POSIX_PREFIXES.some((prefix) =>
      startsWithSegmentSequence(lowerSegments, prefix)
    )
  ) {
    return true;
  }

  if (
    isWindowsDriveRooted &&
    startsWithSegmentSequence(lowerSegments, ["c:", "windows"])
  ) {
    return true;
  }

  for (let i = 0; i < lowerSegments.length; i += 1) {
    if (lowerSegments[i] === ".git") {
      const isAllowedBoardFile =
        allowMultiAgentBoard &&
        lowerSegments.length === i + 3 &&
        lowerSegments[i + 1] === "multi-agent" &&
        ALLOWED_MULTI_AGENT_FILES.has(lowerSegments[i + 2]);
      if (!isAllowedBoardFile) {
        return true;
      }
    }
  }

  if (lowerSegments.some((seg) => SENSITIVE_DIR_SEGMENTS.has(seg))) {
    return true;
  }

  if (SENSITIVE_DIR_SEQUENCES.some((seq) => hasSegmentSequence(lowerSegments, seq))) {
    return true;
  }

  const lowerBase = lowerSegments[lowerSegments.length - 1];
  if (EXACT_SENSITIVE_NAMES.has(lowerBase)) {
    return true;
  }
  if (lowerBase.startsWith(".env.")) {
    return !ALLOWED_ENV_TEMPLATES.has(lowerBase);
  }
  if (
    (lowerBase.startsWith("client_secret") || lowerBase.startsWith("service-account")) &&
    lowerBase.endsWith(".json")
  ) {
    return true;
  }
  if (SENSITIVE_EXTENSIONS.some((ext) => lowerBase.endsWith(ext))) {
    return true;
  }

  return false;
}

export function isProtectedWritePath(relPosixPath) {
  if (typeof relPosixPath !== "string" || relPosixPath.trim().length === 0) {
    return false;
  }

  const segments = normalizePathSegments(relPosixPath);
  if (segments.length === 0) {
    return false;
  }

  const lowerSegments = segments.map((seg) => seg.toLowerCase());
  if (lowerSegments[0] === ".husky") {
    return true;
  }
  if (lowerSegments[0] === ".github" && lowerSegments[1] === "workflows") {
    return true;
  }

  const lowerBase = lowerSegments[lowerSegments.length - 1];
  return PROTECTED_WRITE_BASENAMES.has(lowerBase);
}

async function normalizeAllowedRoots(roots) {
  const normalized = [];
  for (const root of roots) {
    if (typeof root !== "string" || root.trim().length === 0) {
      throw createError(
        "INVALID_ALLOWED_ROOT",
        "Allowed read root must be a non-empty directory path"
      );
    }

    let realRoot;
    try {
      realRoot = await realpath(resolve(root));
      const st = await stat(realRoot);
      if (!st.isDirectory()) {
        throw createError(
          "INVALID_ALLOWED_ROOT",
          `Allowed read root is not a directory: ${root}`
        );
      }
    } catch (err) {
      if (err?.code === "INVALID_ALLOWED_ROOT") {
        throw err;
      }
      throw createError("INVALID_ALLOWED_ROOT", `Invalid allowed read root: ${root}`, err);
    }

    if (!normalized.includes(realRoot)) {
      normalized.push(realRoot);
    }
  }
  return normalized;
}

export async function parseAllowedReadRoots(env = process.env) {
  const raw = env?.DEEPSEEK_ALLOWED_READ_ROOTS;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return [];
  }

  const entries = raw
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    return [];
  }

  return normalizeAllowedRoots(entries);
}

function isAllowedMultiAgentBoardPath(filePath) {
  const lowerSegments = normalizePathSegments(filePath).map((seg) => seg.toLowerCase());
  if (lowerSegments.length < 3) {
    return false;
  }
  const gitIndex = lowerSegments.indexOf(".git");
  return (
    gitIndex !== -1 &&
    lowerSegments.length === gitIndex + 3 &&
    lowerSegments[gitIndex + 1] === "multi-agent" &&
    ALLOWED_MULTI_AGENT_FILES.has(lowerSegments[gitIndex + 2])
  );
}

export function resolveGitToplevel(targetPath) {
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    return null;
  }

  let resolved = resolve(targetPath);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Fall back to resolved path when targetPath does not exist yet
  }

  let dir;
  try {
    const st = statSync(resolved);
    dir = st.isDirectory() ? resolved : dirname(resolved);
  } catch {
    dir = dirname(resolved);
  }

  try {
    const toplevel = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (!toplevel) {
      return null;
    }
    try {
      return realpathSync(toplevel);
    } catch {
      return resolve(toplevel);
    }
  } catch {
    return null;
  }
}

export async function validateReadPaths(
  filePaths,
  maxBytes = MAX_INPUT_BYTES,
  options = {}
) {
  const { perFileMaxBytes, allowedRoots, requireSameGitRepo = false } = options || {};
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw createError("EMPTY_PATHS", "At least one file path is required");
  }

  if (allowedRoots !== undefined && allowedRoots !== null && !Array.isArray(allowedRoots)) {
    throw createError("INVALID_ALLOWED_ROOT", "allowedRoots must be an array of directory paths");
  }

  const hasAllowedRoots = Array.isArray(allowedRoots) && allowedRoots.length > 0;
  const normalizedAllowedRoots = hasAllowedRoots
    ? await normalizeAllowedRoots(allowedRoots)
    : [];
  let expectedGitToplevel = null;

  const results = [];
  let totalBytes = 0;

  for (const rawPath of filePaths) {
    if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
      throw createError("EMPTY_PATHS", "File path must be a non-empty string");
    }

    const requestedPath = resolve(rawPath);
    if (
      isSensitivePath(rawPath, { allowMultiAgentBoard: true }) ||
      isSensitivePath(requestedPath, { allowMultiAgentBoard: true })
    ) {
      throw createError("SENSITIVE_PATH", `Blocked sensitive path: ${rawPath}`);
    }

    let realPath;
    try {
      realPath = await realpath(requestedPath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw createError("FILE_NOT_FOUND", `File not found: ${rawPath}`, err);
      }
      throw err;
    }

    if (isSensitivePath(realPath, { allowMultiAgentBoard: true })) {
      throw createError("SENSITIVE_PATH", `Blocked symlink to sensitive path: ${rawPath}`);
    }

    if (normalizedAllowedRoots.length > 0) {
      const isAllowed = normalizedAllowedRoots.some((root) =>
        isInsideDirectory(root, realPath)
      );
      if (!isAllowed) {
        throw createError(
          "OUTSIDE_ALLOWED_ROOT",
          `Path is outside allowed read roots: ${rawPath}`
        );
      }
    } else if (requireSameGitRepo) {
      let realToplevel = resolveGitToplevel(realPath);
      if (!realToplevel && isAllowedMultiAgentBoardPath(realPath)) {
        const candidateRepoRoot = dirname(dirname(dirname(realPath)));
        const candidateToplevel = resolveGitToplevel(candidateRepoRoot);
        if (candidateToplevel && candidateToplevel === candidateRepoRoot) {
          realToplevel = candidateToplevel;
        }
      }
      if (!realToplevel || !isInsideDirectory(realToplevel, realPath)) {
        throw createError(
          "OUTSIDE_ALLOWED_ROOT",
          `Path is not inside a Git repository worktree: ${rawPath}`
        );
      }
      if (expectedGitToplevel === null) {
        expectedGitToplevel = realToplevel;
      } else if (realToplevel !== expectedGitToplevel) {
        throw createError(
          "OUTSIDE_ALLOWED_ROOT",
          `All input paths must belong to the same Git repository (${expectedGitToplevel}): ${rawPath}`
        );
      }
    }

    let st;
    try {
      st = await stat(realPath);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw createError("FILE_NOT_FOUND", `File not found: ${rawPath}`, err);
      }
      throw err;
    }

    if (!st.isFile()) {
      throw createError("NOT_A_FILE", `Path is not a regular file: ${rawPath}`);
    }

    if (
      perFileMaxBytes !== undefined &&
      perFileMaxBytes !== null &&
      !(st.size <= perFileMaxBytes)
    ) {
      throw createError(
        "INPUT_TOO_LARGE",
        `File size (${st.size} bytes) exceeds per-file limit (${perFileMaxBytes} bytes): ${rawPath}`
      );
    }

    totalBytes += st.size;
    if (!(totalBytes <= maxBytes)) {
      throw createError(
        "INPUT_TOO_LARGE",
        `Total input size (${totalBytes} bytes) exceeds limit (${maxBytes} bytes)`
      );
    }

    results.push({
      requestedPath,
      realPath,
      size: st.size
    });
  }

  return results;
}

async function resolveTargetRealPath(initialPath) {
  let candidate = resolve(initialPath);
  let hops = 0;

  while (true) {
    if (hops > MAX_SYMLINK_HOPS) {
      throw createError("OUTSIDE_WORKTREE", `Too many symbolic link levels: ${initialPath}`);
    }

    const tail = [];
    let current = candidate;
    let restarted = false;

    while (true) {
      try {
        const realCurrent = await realpath(current);
        return tail.length > 0 ? join(realCurrent, ...tail) : realCurrent;
      } catch (err) {
        if (err?.code === "ELOOP") {
          throw createError("OUTSIDE_WORKTREE", `Symbolic link loop detected: ${initialPath}`, err);
        }
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") {
          throw err;
        }
      }

      try {
        const lst = await lstat(current);
        if (lst.isSymbolicLink()) {
          const [realParent, linkTarget] = await Promise.all([
            realpath(dirname(current)),
            readlink(current)
          ]);
          const resolvedLink = resolve(realParent, linkTarget);
          candidate = tail.length > 0 ? join(resolvedLink, ...tail) : resolvedLink;
          hops += 1;
          restarted = true;
          break;
        }
      } catch (lstatErr) {
        if (lstatErr?.code === "ELOOP") {
          throw createError("OUTSIDE_WORKTREE", `Symbolic link loop detected: ${initialPath}`, lstatErr);
        }
        if (lstatErr?.code !== "ENOENT" && lstatErr?.code !== "ENOTDIR") {
          throw lstatErr;
        }
      }

      const parent = dirname(current);
      if (parent === current) {
        return tail.length > 0 ? join(current, ...tail) : current;
      }
      tail.unshift(basename(current));
      current = parent;
    }

    if (!restarted) {
      return candidate;
    }
  }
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

export async function validateWritePath(outputPath, worktreeRoot) {
  if (typeof worktreeRoot !== "string" || worktreeRoot.trim().length === 0) {
    throw createError("INVALID_WORKTREE", "worktreeRoot must be a non-empty directory path");
  }

  let realWorktreeRoot;
  try {
    realWorktreeRoot = await realpath(resolve(worktreeRoot));
    const wtStat = await stat(realWorktreeRoot);
    if (!wtStat.isDirectory()) {
      throw createError("INVALID_WORKTREE", `worktreeRoot is not a directory: ${worktreeRoot}`);
    }
  } catch (err) {
    if (err?.code === "INVALID_WORKTREE") {
      throw err;
    }
    throw createError("INVALID_WORKTREE", `Invalid worktreeRoot: ${worktreeRoot}`, err);
  }

  if (typeof outputPath !== "string" || outputPath.trim().length === 0) {
    throw createError("OUTSIDE_WORKTREE", "outputPath must be a non-empty path inside worktreeRoot");
  }

  const requestedPath = resolve(worktreeRoot, outputPath);
  const resolvedOutputPath = await resolveTargetRealPath(requestedPath);

  if (!isInsideDirectory(realWorktreeRoot, resolvedOutputPath)) {
    throw createError(
      "OUTSIDE_WORKTREE",
      `Output path escapes worktreeRoot (${realWorktreeRoot}): ${outputPath}`
    );
  }

  if (
    isSensitivePath(outputPath) ||
    isSensitivePath(requestedPath) ||
    isSensitivePath(resolvedOutputPath)
  ) {
    throw createError("SENSITIVE_PATH", `Blocked writing to sensitive path: ${outputPath}`);
  }

  const relPosixPath = relative(realWorktreeRoot, resolvedOutputPath).split(sep).join("/");
  if (isProtectedWritePath(relPosixPath)) {
    throw createError(
      "PROTECTED_WRITE_PATH",
      `Blocked writing to protected path: ${outputPath}`
    );
  }

  return {
    realWorktreeRoot,
    resolvedOutputPath
  };
}
