import { createReadStream } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import readline from "node:readline";
import { isSensitivePath } from "./sandbox.js";

const BINARY_PROBE_BYTES = 4096;
const DEFAULT_MAX_OUTPUT_BYTES = 1_500_000;
const DEFAULT_CONTEXT_LINES = 3;
const TRUNCATED_NOTICE = "... [log output truncated at maxOutputBytes]";

const ISO_TS_RE =
  /\b\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const EPOCH_TS_RE = /\b[12]\d{9}(?:\d{3}|\d{6}|\d{9})?(?:\.\d+)?\b/g;
const TIME_ONLY_TS_RE = /\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g;
const UUID_RE =
  /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const HEX_RE = /\b(?:0x[0-9a-fA-F]+|[0-9a-fA-F]{8,})\b/g;
const NUM_RE = /\b\d+(?=(?:ms|us|ns|s|kb|mb|gb|%)\b|\b)/gi;

const ERROR_LINE_RE = /\b(error|fatal|exception|traceback|panic|fail(?:ed|ure)?)\b/i;

function createError(code, message, cause) {
  const err = cause ? new Error(message, { cause }) : new Error(message);
  err.code = code;
  return err;
}

export function normalizeLogSignature(line) {
  if (typeof line !== "string" || line.length === 0) {
    return "";
  }
  return line
    .replace(ISO_TS_RE, "<TS>")
    .replace(EPOCH_TS_RE, "<TS>")
    .replace(UUID_RE, "<UUID>")
    .replace(TIME_ONLY_TS_RE, "<TS>")
    .replace(HEX_RE, "<HEX>")
    .replace(NUM_RE, "<NUM>");
}

function entryByteLength(entry) {
  if (entry.type === "verbatim" || entry.count === 1) {
    return entry.lineBytes;
  }
  // `[×${count}] ` in UTF-8: '[' (1) + '×' (2) + digits + '] ' (2) = 5 + digits
  return entry.lineBytes + 5 + String(entry.count).length;
}

function renderEntry(entry) {
  if (entry.type === "verbatim" || entry.count === 1) {
    return entry.line;
  }
  return `[×${entry.count}] ${entry.line}`;
}

async function assertTextLogFile(rawPath) {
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

  const st = await stat(realPath);
  if (!st.isFile()) {
    throw createError("NOT_A_FILE", `Path is not a regular file: ${rawPath}`);
  }

  const fh = await open(realPath, "r");
  try {
    const probe = Buffer.allocUnsafe(BINARY_PROBE_BYTES);
    const { bytesRead } = await fh.read(probe, 0, BINARY_PROBE_BYTES, 0);
    if (probe.subarray(0, bytesRead).includes(0x00)) {
      throw createError(
        "BINARY_FILE_NOT_SUPPORTED",
        `Binary file is not supported for log compression: ${rawPath}`
      );
    }
  } finally {
    await fh.close();
  }

  return { realPath, rawBytes: st.size };
}

export async function compressLogStream(filePath, opts = {}) {
  const {
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    contextLines = DEFAULT_CONTEXT_LINES
  } = opts || {};

  const { realPath, rawBytes } = await assertTextLogFile(filePath);
  const safeMaxBytes =
    Number.isFinite(maxOutputBytes) && maxOutputBytes >= 0
      ? Math.trunc(maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES;
  const maxContext =
    Number.isFinite(contextLines) && contextLines >= 0
      ? Math.trunc(contextLines)
      : DEFAULT_CONTEXT_LINES;

  let totalLines = 0;
  let remainingContext = 0;
  let currentBytes = 0;
  let capped = false;
  const entries = [];
  const groupBySig = new Map();

  const stream = createReadStream(realPath, { encoding: "utf8" });
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity
  });

  try {
    for await (const line of rl) {
      totalLines += 1;
      if (capped) {
        continue;
      }

      const isErrorLine = ERROR_LINE_RE.test(line);
      const isVerbatim = isErrorLine || remainingContext > 0;
      if (isErrorLine) {
        remainingContext = maxContext;
      } else if (remainingContext > 0) {
        remainingContext -= 1;
      }

      if (isVerbatim) {
        const lineBytes = Buffer.byteLength(line, "utf8");
        const sepBytes = entries.length > 0 ? 1 : 0;
        if (currentBytes + sepBytes + lineBytes > safeMaxBytes) {
          capped = true;
          continue;
        }
        entries.push({ type: "verbatim", line, lineBytes, count: 1 });
        currentBytes += sepBytes + lineBytes;
        continue;
      }

      const sig = normalizeLogSignature(line);
      const existing = groupBySig.get(sig);
      if (existing) {
        const beforeBytes = entryByteLength(existing);
        existing.count += 1;
        const afterBytes = entryByteLength(existing);
        const delta = afterBytes - beforeBytes;
        if (currentBytes + delta > safeMaxBytes) {
          existing.count -= 1;
          capped = true;
        } else {
          currentBytes += delta;
        }
        continue;
      }

      const lineBytes = Buffer.byteLength(line, "utf8");
      const sepBytes = entries.length > 0 ? 1 : 0;
      if (currentBytes + sepBytes + lineBytes > safeMaxBytes) {
        capped = true;
        continue;
      }

      const groupEntry = { type: "group", sig, line, lineBytes, count: 1 };
      entries.push(groupEntry);
      groupBySig.set(sig, groupEntry);
      currentBytes += sepBytes + lineBytes;
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const renderedLines = entries.map(renderEntry);
  if (capped) {
    const noticeBytes = Buffer.byteLength(TRUNCATED_NOTICE, "utf8");
    while (renderedLines.length > 0) {
      if (currentBytes + 1 + noticeBytes <= safeMaxBytes) {
        break;
      }
      const removed = entries.pop();
      renderedLines.pop();
      currentBytes -= entryByteLength(removed) + (entries.length > 0 ? 1 : 0);
    }

    if ((entries.length > 0 ? currentBytes + 1 : 0) + noticeBytes <= safeMaxBytes) {
      renderedLines.push(TRUNCATED_NOTICE);
    } else if (safeMaxBytes > 0) {
      renderedLines.push(TRUNCATED_NOTICE.slice(0, safeMaxBytes));
    }
  }

  const compressedText = renderedLines.join("\n");
  const compressedBytes = Buffer.byteLength(compressedText, "utf8");
  const keptLines = entries.length;
  let dedupedGroups = 0;
  for (const entry of entries) {
    if (entry.type === "group" && entry.count > 1) {
      dedupedGroups += 1;
    }
  }

  return {
    compressedText,
    rawBytes,
    compressedBytes,
    totalLines,
    keptLines,
    dedupedGroups
  };
}
