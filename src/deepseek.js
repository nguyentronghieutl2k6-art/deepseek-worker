import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isSensitivePath, validateReadPaths, validateWritePath } from "./sandbox.js";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-flash";
const DEFAULT_MAX_SUMMARY_LINES = 30;
const DEFAULT_TIMEOUT_MS = 120_000;

const PLACEHOLDER_KEY_PATTERNS = [
  /^your[_-]/i,
  /^<.*>$/,
  /placeholder/i,
  /replace[_-]?me/i,
  /change[_-]?me/i,
  /^deepseek_api_key$/i,
  /^sk-x+$/i
];

let tmpSeq = 0;

function createError(code, message, cause) {
  const err = cause ? new Error(message, { cause }) : new Error(message);
  err.code = code;
  return err;
}

function resolveApiKey(env = process.env) {
  const raw = env?.DEEPSEEK_API_KEY;
  if (typeof raw !== "string") {
    throw createError("MISSING_API_KEY", "DEEPSEEK_API_KEY is missing");
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    PLACEHOLDER_KEY_PATTERNS.some((pattern) => pattern.test(trimmed))
  ) {
    throw createError(
      "MISSING_API_KEY",
      "DEEPSEEK_API_KEY is missing or set to a placeholder value"
    );
  }
  return trimmed;
}

export function stripCodeFences(text) {
  if (typeof text !== "string") {
    return "";
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return text;
  }

  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 2) {
    return text;
  }

  const openMatch = lines[0].match(/^(`{3,}|~{3,})(.*)$/);
  if (!openMatch) {
    return text;
  }

  const fenceChar = openMatch[1][0];
  const fenceLen = openMatch[1].length;
  if (fenceChar === "`" && openMatch[2].includes("`")) {
    return text;
  }

  const closeRegex = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
  const nestedOpenRegex = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\S+`);

  if (!closeRegex.test(lines[lines.length - 1])) {
    return text;
  }

  let depth = 1;
  for (let i = 1; i < lines.length - 1; i += 1) {
    const line = lines[i];
    if (closeRegex.test(line)) {
      depth -= 1;
      if (depth === 0) {
        return text;
      }
    } else if (nestedOpenRegex.test(line)) {
      depth += 1;
    }
  }

  return lines.slice(1, -1).join("\n");
}

export function capLines(text, maxLines = DEFAULT_MAX_SUMMARY_LINES) {
  if (typeof text !== "string" || text.length === 0) {
    return "";
  }
  if (!Number.isFinite(maxLines) || maxLines <= 0) {
    return "";
  }
  const limit = Math.floor(maxLines);
  const lines = text.split(/\r?\n/);
  if (lines.length <= limit) {
    return lines.join("\n");
  }
  if (limit === 1) {
    return `... [truncated to ${limit} lines]`;
  }
  const kept = lines.slice(0, limit - 1);
  kept.push(`... [truncated to ${limit} lines]`);
  return kept.join("\n");
}

export async function callDeepSeek({
  messages,
  thinking = false,
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const apiKey = resolveApiKey(env);

  if (typeof fetchImpl !== "function") {
    throw createError("DEEPSEEK_HTTP_ERROR", "No fetch implementation available");
  }

  const rawBaseUrl =
    typeof env?.DEEPSEEK_BASE_URL === "string" && env.DEEPSEEK_BASE_URL.trim().length > 0
      ? env.DEEPSEEK_BASE_URL.trim()
      : DEFAULT_BASE_URL;
  const endpoint = `${rawBaseUrl.replace(/\/+$/, "")}/chat/completions`;

  const model =
    typeof env?.DEEPSEEK_MODEL === "string" && env.DEEPSEEK_MODEL.trim().length > 0
      ? env.DEEPSEEK_MODEL.trim()
      : DEFAULT_MODEL;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        messages,
        thinking: thinking ? { type: "enabled" } : { type: "disabled" }
      }),
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(timer);
    throw createError(
      "DEEPSEEK_HTTP_ERROR",
      `DeepSeek request failed: ${err?.message || String(err)}`,
      err
    );
  }

  let rawText;
  try {
    rawText = await response.text();
  } catch (err) {
    throw createError(
      "DEEPSEEK_HTTP_ERROR",
      `Failed reading DeepSeek response body: ${err?.message || String(err)}`,
      err
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const snippet = rawText.slice(0, 300);
    const httpErr = createError(
      "DEEPSEEK_HTTP_ERROR",
      `DeepSeek HTTP ${response.status}: ${snippet}`
    );
    httpErr.status = response.status;
    throw httpErr;
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    throw createError("DEEPSEEK_HTTP_ERROR", "DeepSeek returned invalid JSON", err);
  }

  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim().length === 0) {
    throw createError("DEEPSEEK_EMPTY_RESPONSE", "DeepSeek returned an empty response");
  }

  return {
    content,
    model: typeof data?.model === "string" && data.model.length > 0 ? data.model : model,
    usage: data?.usage && typeof data.usage === "object" ? data.usage : {}
  };
}

async function buildFilesContext(validatedEntries) {
  const sections = [];
  for (const entry of validatedEntries) {
    const body = await readFile(entry.realPath, "utf8");
    sections.push(`--- FILE: ${entry.requestedPath} ---\n${body}`);
  }
  return sections.join("\n\n");
}

function countLines(text) {
  if (text.length === 0) {
    return 0;
  }
  const withoutTrailingNewline = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  return withoutTrailingNewline.split(/\r?\n/).length;
}

export async function analyzeFiles({
  filePaths,
  question,
  thinking = false,
  env = process.env,
  fetchImpl = globalThis.fetch
} = {}) {
  const validated = await validateReadPaths(filePaths);
  const filesContext = await buildFilesContext(validated);

  const messages = [
    {
      role: "system",
      content:
        "You are a concise technical analyst. Analyze the provided files and answer the question accurately in at most 30 lines. Cite concrete file names and line details when relevant."
    },
    {
      role: "user",
      content: `Question:\n${question ?? ""}\n\nFiles:\n${filesContext}`
    }
  ];

  const res = await callDeepSeek({ messages, thinking, env, fetchImpl });

  return {
    summary: capLines(res.content, DEFAULT_MAX_SUMMARY_LINES),
    model: res.model,
    filesRead: validated.map((item) => item.realPath),
    usage: res.usage
  };
}

export async function generateToFile({
  inputPaths = [],
  outputPath,
  instruction,
  worktreeRoot,
  thinking = false,
  env = process.env,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!Array.isArray(inputPaths)) {
    throw createError("EMPTY_PATHS", "inputPaths must be an array");
  }

  const { realWorktreeRoot } = await validateWritePath(outputPath, worktreeRoot);

  let filesContext = "";
  if (inputPaths.length > 0) {
    const resolvedInputs = inputPaths.map((p) => {
      if (typeof p === "string" && p.trim().length > 0 && !isAbsolute(p) && !isSensitivePath(p)) {
        return resolve(realWorktreeRoot, p);
      }
      return p;
    });
    const validatedInputs = await validateReadPaths(resolvedInputs);
    filesContext = await buildFilesContext(validatedInputs);
  }

  const userParts = [
    `Target output file: ${outputPath}`,
    `Instruction:\n${instruction ?? ""}`
  ];
  if (filesContext.length > 0) {
    userParts.push(`Reference files:\n${filesContext}`);
  }

  const messages = [
    {
      role: "system",
      content:
        "You are a code and file generation worker. Output ONLY the exact raw contents to be written to the target file. Do NOT wrap output in markdown code fences and do NOT include explanations before or after the file content."
    },
    {
      role: "user",
      content: userParts.join("\n\n")
    }
  ];

  const res = await callDeepSeek({ messages, thinking, env, fetchImpl });
  const cleaned = stripCodeFences(res.content);

  const { resolvedOutputPath } = await validateWritePath(outputPath, worktreeRoot);
  const parentDir = dirname(resolvedOutputPath);
  await mkdir(parentDir, { recursive: true });

  const seq = ++tmpSeq;
  const tmpPath = join(
    parentDir,
    `.tmp-${process.pid}-${Date.now()}-${seq}-${basename(resolvedOutputPath)}`
  );
  try {
    await writeFile(tmpPath, cleaned, "utf8");
    await rename(tmpPath, resolvedOutputPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }

  return {
    outputPath: resolvedOutputPath,
    lineCount: countLines(cleaned),
    byteCount: Buffer.byteLength(cleaned, "utf8"),
    model: res.model,
    usage: res.usage
  };
}
