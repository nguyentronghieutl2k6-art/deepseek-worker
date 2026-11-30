#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./server.js";

const ALLOWED_OS_SANDBOXES = new Set([
  "bwrap",
  "container",
  "docker",
  "sandbox-exec"
]);

export function assertStrictSandbox(env = process.env) {
  const rawRequire =
    typeof env?.DEEPSEEK_REQUIRE_OS_SANDBOX === "string"
      ? env.DEEPSEEK_REQUIRE_OS_SANDBOX.trim().toLowerCase()
      : "";
  if (rawRequire !== "1" && rawRequire !== "true") {
    return { required: false, sandbox: null };
  }

  const rawSandbox =
    typeof env?.DEEPSEEK_OS_SANDBOX === "string"
      ? env.DEEPSEEK_OS_SANDBOX.trim().toLowerCase()
      : "";
  if (!ALLOWED_OS_SANDBOXES.has(rawSandbox)) {
    const err = new Error(
      `OS_SANDBOX_REQUIRED: DEEPSEEK_REQUIRE_OS_SANDBOX is enabled, but DEEPSEEK_OS_SANDBOX must be one of: ${Array.from(ALLOWED_OS_SANDBOXES).join(", ")}`
    );
    err.code = "OS_SANDBOX_REQUIRED";
    throw err;
  }

  return { required: true, sandbox: rawSandbox };
}

function isCliEntrypoint() {
  if (!process.argv[1]) {
    return false;
  }
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(selfPath);
  } catch {
    return resolve(process.argv[1]) === selfPath;
  }
}

export async function main() {
  assertStrictSandbox(process.env);
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (isCliEntrypoint()) {
  main().catch((err) => {
    const code = err?.code ? `[${err.code}] ` : "";
    console.error(
      `[deepseek-worker] Fatal startup error: ${code}${err?.stack || err?.message || String(err)}`
    );
    process.exit(1);
  });
}
