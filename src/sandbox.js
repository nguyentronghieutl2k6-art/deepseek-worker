import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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
  "oauth_creds.json",
  ".npmrc",
  ".netrc",
  "id_rsa",
  "id_ed25519"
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

export function isSensitivePath(filePath, { allowMultiAgentBoard = false } = {}) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    return false;
  }

  const segments = normalizePathSegments(filePath);
  if (segments.length === 0) {
    return false;
  }

  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i].toLowerCase() === ".git") {
      const isAllowedBoardFile =
        allowMultiAgentBoard &&
        segments.length === i + 3 &&
        segments[i + 1].toLowerCase() === "multi-agent" &&
        ALLOWED_MULTI_AGENT_FILES.has(segments[i + 2].toLowerCase());
      if (!isAllowedBoardFile) {
        return true;
      }
    }
  }

  const lowerBase = segments[segments.length - 1].toLowerCase();
  if (EXACT_SENSITIVE_NAMES.has(lowerBase)) {
    return true;
  }
  if (lowerBase.startsWith(".env.")) {
    return !ALLOWED_ENV_TEMPLATES.has(lowerBase);
  }
  if (lowerBase.endsWith(".pem") || lowerBase.endsWith(".key")) {
    return true;
  }

  return false;
}

export async function validateReadPaths(
  filePaths,
  maxBytes = MAX_INPUT_BYTES,
  options = {}
) {
  const { perFileMaxBytes } = options || {};
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw createError("EMPTY_PATHS", "At least one file path is required");
  }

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

  return {
    realWorktreeRoot,
    resolvedOutputPath
  };
}
