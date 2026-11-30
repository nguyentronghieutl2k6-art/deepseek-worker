import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { resolveGitCommonDir } from "./board.js";
import { compressLogStream } from "./log-compress.js";
import { buildRepoMap } from "./repo-map.js";
import {
  MAX_INPUT_BYTES,
  MAX_RAW_LOG_BYTES,
  isSensitivePath,
  validateReadPaths,
  validateWritePath
} from "./sandbox.js";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-flash";
const DEFAULT_PRO_MODEL = "deepseek-v4-pro";
const DEFAULT_MAX_SUMMARY_LINES = 30;
const DEFAULT_QA_AUDIT_MAX_LINES = 80;
const MAX_SUMMARY_LINES_CEILING = 150;
const DEFAULT_TIMEOUT_MS = 120_000;
const COMPRESSED_BUDGET_BYTES = 1_600_000;

const VALID_TIERS = new Set(["fast", "deep"]);

export const PRESET_PROMPTS = {
  general: (maxLines) =>
    `You are a concise technical analyst. Analyze the provided files and answer the question accurately in at most ${maxLines} lines. Cite concrete file names and line details when relevant.`,
  qa_audit: (maxLines) =>
    `You are a senior security and QA auditor. Audit the provided files against this checklist: SQL injection (SQLi), command injection, path traversal, race conditions, unhandled errors, and resource leaks. Report concrete findings in a markdown table with columns \`file:line | severity | issue\` in at most ${maxLines} lines.`,
  log_root_cause: (maxLines) =>
    `You are a production incident root-cause analyst. Analyze the provided logs (where \`[×N]\` denotes deduplicated repeated lines), pinpoint the root cause, failure timeline, and actionable fix in at most ${maxLines} lines. Cite concrete file names, timestamps, and error lines.`
};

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

export function resolveModelAndThinking({
  tier,
  thinking,
  preset,
  env = process.env
} = {}) {
  if (tier !== undefined && tier !== null) {
    if (typeof tier !== "string" || !VALID_TIERS.has(tier)) {
      throw createError(
        "INVALID_TIER",
        `Invalid tier "${String(tier)}". Expected "fast" or "deep".`
      );
    }
  }

  const effectiveTier =
    tier === "fast" || tier === "deep"
      ? tier
      : preset === "qa_audit"
        ? "deep"
        : "fast";

  const effectiveModel =
    effectiveTier === "deep"
      ? typeof env?.DEEPSEEK_PRO_MODEL === "string" && env.DEEPSEEK_PRO_MODEL.trim().length > 0
        ? env.DEEPSEEK_PRO_MODEL.trim()
        : DEFAULT_PRO_MODEL
      : typeof env?.DEEPSEEK_MODEL === "string" && env.DEEPSEEK_MODEL.trim().length > 0
        ? env.DEEPSEEK_MODEL.trim()
        : DEFAULT_MODEL;

  const effectiveThinking =
    typeof thinking === "boolean" ? thinking : effectiveTier === "deep";

  return {
    model: effectiveModel,
    thinking: effectiveThinking,
    tier: effectiveTier
  };
}

export async function callDeepSeek({
  messages,
  model,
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

  const resolvedModel =
    typeof model === "string" && model.trim().length > 0
      ? model.trim()
      : typeof env?.DEEPSEEK_MODEL === "string" && env.DEEPSEEK_MODEL.trim().length > 0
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
        model: resolvedModel,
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
    model: typeof data?.model === "string" && data.model.length > 0 ? data.model : resolvedModel,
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

function measureMessagesBytes(messages) {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg?.content === "string") {
      total += Buffer.byteLength(msg.content, "utf8");
    }
  }
  return total;
}

function resolveMaxSummaryLines(maxLines, fallback = DEFAULT_MAX_SUMMARY_LINES) {
  if (typeof maxLines !== "number" || !Number.isFinite(maxLines) || maxLines <= 0) {
    return fallback;
  }
  return Math.min(Math.max(1, Math.floor(maxLines)), MAX_SUMMARY_LINES_CEILING);
}

async function appendUsageLog(repoHintPath, record, env = process.env) {
  try {
    let usagePath = null;
    if (typeof env?.DEEPSEEK_USAGE_LOG === "string" && env.DEEPSEEK_USAGE_LOG.trim().length > 0) {
      usagePath = resolve(env.DEEPSEEK_USAGE_LOG.trim());
    } else if (repoHintPath) {
      const commonDir = resolveGitCommonDir(repoHintPath);
      usagePath = join(commonDir, "multi-agent", "usage.jsonl");
    }
    if (!usagePath) {
      return;
    }
    await mkdir(dirname(usagePath), { recursive: true });
    await appendFile(usagePath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Telemetry must never fail the primary tool call
  }
}

function buildUsageRecord({
  tool,
  model,
  tier,
  preset,
  thinking,
  compressed,
  durationMs,
  rawInputBytes,
  inputBytes,
  outputBytes,
  usage
}) {
  const promptTokens = typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : 0;
  const completionTokens = typeof usage?.completion_tokens === "number" ? usage.completion_tokens : 0;
  const cachedTokens =
    typeof usage?.prompt_cache_hit_tokens === "number"
      ? usage.prompt_cache_hit_tokens
      : typeof usage?.prompt_tokens_details?.cached_tokens === "number"
        ? usage.prompt_tokens_details.cached_tokens
        : 0;
  const totalTokens =
    typeof usage?.total_tokens === "number"
      ? usage.total_tokens
      : promptTokens + completionTokens;
  return {
    ts: new Date().toISOString(),
    tool,
    model,
    ...(typeof tier === "string" ? { tier } : {}),
    ...(typeof preset === "string" ? { preset } : {}),
    thinking: Boolean(thinking),
    ...(typeof compressed === "boolean" ? { compressed } : {}),
    durationMs,
    ...(typeof rawInputBytes === "number" ? { rawInputBytes } : {}),
    inputBytes,
    ...(typeof outputBytes === "number" ? { outputBytes } : {}),
    promptTokens,
    completionTokens,
    cachedTokens,
    totalTokens
  };
}

export async function analyzeFiles({
  filePaths,
  question,
  preset = "general",
  tier,
  thinking,
  compressLogs,
  maxLines,
  env = process.env,
  fetchImpl = globalThis.fetch
} = {}) {
  if (typeof preset !== "string" || !Object.hasOwn(PRESET_PROMPTS, preset)) {
    throw createError(
      "INVALID_PRESET",
      `Invalid preset "${String(preset)}". Expected "general", "qa_audit", or "log_root_cause".`
    );
  }

  const {
    model: targetModel,
    thinking: effectiveThinking,
    tier: effectiveTier
  } = resolveModelAndThinking({ tier, thinking, preset, env });

  const validated = await validateReadPaths(filePaths, MAX_RAW_LOG_BYTES, {
    perFileMaxBytes: MAX_RAW_LOG_BYTES
  });
  const rawInputBytes = validated.reduce((sum, item) => sum + item.size, 0);

  const defaultMaxLines =
    preset === "qa_audit" ? DEFAULT_QA_AUDIT_MAX_LINES : DEFAULT_MAX_SUMMARY_LINES;
  const effectiveMaxLines = resolveMaxSummaryLines(maxLines, defaultMaxLines);
  const systemPrompt = PRESET_PROMPTS[preset](effectiveMaxLines);
  const questionText = question ?? "";

  let shouldCompress =
    compressLogs === true ||
    (compressLogs !== false &&
      (preset === "log_root_cause" || rawInputBytes > MAX_INPUT_BYTES));

  let filesContext;
  let inputBytes;
  let messages;

  if (!shouldCompress) {
    if (rawInputBytes > MAX_INPUT_BYTES) {
      throw createError(
        "INPUT_TOO_LARGE",
        `Total input size (${rawInputBytes} bytes) exceeds limit (${MAX_INPUT_BYTES} bytes)`
      );
    }
    filesContext = await buildFilesContext(validated);
    messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: `Question:\n${questionText}\n\nFiles:\n${filesContext}` }
    ];
    const uncompressedPayloadBytes = measureMessagesBytes(messages);
    if (uncompressedPayloadBytes > MAX_INPUT_BYTES) {
      if (compressLogs === false) {
        throw createError(
          "INPUT_TOO_LARGE",
          `Total prompt payload (${uncompressedPayloadBytes} bytes) exceeds limit (${MAX_INPUT_BYTES} bytes)`
        );
      }
      shouldCompress = true;
    } else {
      inputBytes = rawInputBytes;
    }
  }

  if (shouldCompress) {
    const perFileMaxOutputBytes = Math.floor(COMPRESSED_BUDGET_BYTES / validated.length);
    const sections = [];
    let totalCompressedBytes = 0;
    for (const entry of validated) {
      const comp = await compressLogStream(entry.realPath, {
        maxOutputBytes: perFileMaxOutputBytes,
        maxRawBytes: MAX_RAW_LOG_BYTES
      });
      totalCompressedBytes += comp.compressedBytes;
      sections.push(
        `--- FILE: ${entry.requestedPath} (compressed ${comp.totalLines}->${comp.keptLines} lines) ---\n${comp.compressedText}`
      );
    }
    filesContext = sections.join("\n\n");
    messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: `Question:\n${questionText}\n\nFiles:\n${filesContext}` }
    ];
    const compressedPayloadBytes = measureMessagesBytes(messages);
    if (compressedPayloadBytes > MAX_INPUT_BYTES) {
      throw createError(
        "INPUT_TOO_LARGE",
        `Total prompt payload (${compressedPayloadBytes} bytes) exceeds limit (${MAX_INPUT_BYTES} bytes)`
      );
    }
    inputBytes = totalCompressedBytes;
  }

  const startedAt = Date.now();
  const res = await callDeepSeek({
    messages,
    model: targetModel,
    thinking: effectiveThinking,
    env,
    fetchImpl
  });
  const durationMs = Date.now() - startedAt;

  await appendUsageLog(
    dirname(validated[0].realPath),
    buildUsageRecord({
      tool: "deepseek_analyze_files",
      model: res.model,
      tier: effectiveTier,
      preset,
      thinking: effectiveThinking,
      compressed: shouldCompress,
      durationMs,
      rawInputBytes,
      inputBytes,
      usage: res.usage
    }),
    env
  );

  return {
    summary: capLines(res.content, effectiveMaxLines),
    maxLines: effectiveMaxLines,
    durationMs,
    model: res.model,
    tier: effectiveTier,
    preset,
    compressed: shouldCompress,
    rawInputBytes,
    inputBytes,
    filesRead: validated.map((item) => item.realPath),
    usage: res.usage
  };
}

export async function generateToFile({
  inputPaths = [],
  outputPath,
  instruction,
  worktreeRoot,
  tier,
  thinking,
  includeRepoMap = false,
  env = process.env,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!Array.isArray(inputPaths)) {
    throw createError("EMPTY_PATHS", "inputPaths must be an array");
  }

  const {
    model: targetModel,
    thinking: effectiveThinking,
    tier: effectiveTier
  } = resolveModelAndThinking({ tier, thinking, env });

  const { realWorktreeRoot } = await validateWritePath(outputPath, worktreeRoot);

  let filesContext = "";
  let inputBytes = 0;
  if (inputPaths.length > 0) {
    const resolvedInputs = inputPaths.map((p) => {
      if (
        typeof p === "string" &&
        p.trim().length > 0 &&
        !isAbsolute(p) &&
        !isSensitivePath(p, { allowMultiAgentBoard: true })
      ) {
        return resolve(realWorktreeRoot, p);
      }
      return p;
    });
    const validatedInputs = await validateReadPaths(resolvedInputs);
    inputBytes = validatedInputs.reduce((sum, item) => sum + item.size, 0);
    filesContext = await buildFilesContext(validatedInputs);
  }

  const userParts = [
    `Target output file: ${outputPath}`,
    `Instruction:\n${instruction ?? ""}`
  ];
  if (includeRepoMap === true) {
    const repoMap = await buildRepoMap({
      repoPath: realWorktreeRoot,
      includeSymbols: true
    });
    const mapBytes = Buffer.byteLength(repoMap.mapText, "utf8");
    if (inputBytes + mapBytes > MAX_INPUT_BYTES) {
      throw createError(
        "INPUT_TOO_LARGE",
        `Combined reference files and repository map (${inputBytes + mapBytes} bytes) exceed limit (${MAX_INPUT_BYTES} bytes)`
      );
    }
    inputBytes += mapBytes;
    userParts.push(`Repository map:\n${repoMap.mapText}`);
  }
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

  const payloadBytes = measureMessagesBytes(messages);
  if (payloadBytes > MAX_INPUT_BYTES) {
    throw createError(
      "INPUT_TOO_LARGE",
      `Total prompt payload (${payloadBytes} bytes) exceeds limit (${MAX_INPUT_BYTES} bytes)`
    );
  }

  const startedAt = Date.now();
  const res = await callDeepSeek({
    messages,
    model: targetModel,
    thinking: effectiveThinking,
    env,
    fetchImpl
  });
  const durationMs = Date.now() - startedAt;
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

  const byteCount = Buffer.byteLength(cleaned, "utf8");

  await appendUsageLog(
    realWorktreeRoot,
    buildUsageRecord({
      tool: "deepseek_generate_to_file",
      model: res.model,
      tier: effectiveTier,
      thinking: effectiveThinking,
      durationMs,
      inputBytes,
      outputBytes: byteCount,
      usage: res.usage
    }),
    env
  );

  return {
    outputPath: resolvedOutputPath,
    lineCount: countLines(cleaned),
    byteCount,
    durationMs,
    model: res.model,
    tier: effectiveTier,
    usage: res.usage
  };
}
