import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, truncateSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_RAW_LOG_BYTES } from "../src/sandbox.js";
import { normalizeLogSignature, compressLogStream } from "../src/log-compress.js";

test("normalizeLogSignature replaces ISO/epoch timestamps, UUIDs, long hex, and standalone numbers", () => {
  const line1 =
    "2026-11-30T08:00:01Z [pid=1024] INFO 10.0.1.12 req=550e8400-e29b-41d4-a716-446655440000 sha=a1b2c3d4e5f60718 epoch=1764489601 OK 15ms";
  const line2 =
    "2026-11-30T09:12:44.912Z [pid=9981] INFO 192.168.9.250 req=f47ac10b-58cc-4372-a567-0e02b2c3d479 sha=deadbeef00112233 epoch=1764493964912 OK 240ms";

  const sig1 = normalizeLogSignature(line1);
  const sig2 = normalizeLogSignature(line2);
  assert.equal(sig1, sig2);
  assert.match(sig1, /<TS>/);
  assert.match(sig1, /<UUID>/);
  assert.match(sig1, /<HEX>/);
  assert.match(sig1, /<NUM>/);
});

test("compressLogStream deduplicates 10000 repeated lines into [×10000] and preserves ERROR + stack trace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-log-"));
  try {
    const lines = [];
    for (let i = 0; i < 5000; i += 1) {
      const sec = String(i % 60).padStart(2, "0");
      const min = String(Math.floor(i / 60) % 60).padStart(2, "0");
      const uuidTail = String(i).padStart(12, "0");
      lines.push(
        `2026-11-30T08:${min}:${sec}Z [pid=${1000 + i}] INFO 10.0.${i % 255}.${(i * 7) % 255} req=550e8400-e29b-41d4-a716-${uuidTail} GET /api/v1/health 200`
      );
    }
    lines.push("2026-11-30T08:59:59Z [pid=4242] ERROR Unhandled database connection failure");
    lines.push("    at Pool.connect (/app/src/db.js:42:11)");
    lines.push("    at async UserRepo.findById (/app/src/repo.js:19:5)");
    lines.push("    at async handleRequest (/app/src/server.js:88:3)");
    for (let i = 5000; i < 10000; i += 1) {
      const sec = String(i % 60).padStart(2, "0");
      const min = String(Math.floor(i / 60) % 60).padStart(2, "0");
      const uuidTail = String(i).padStart(12, "0");
      lines.push(
        `2026-11-30T09:${min}:${sec}Z [pid=${1000 + i}] INFO 10.1.${i % 255}.${(i * 3) % 255} req=6ba7b810-9dad-11d1-80b4-${uuidTail} GET /api/v1/health 200`
      );
    }

    const logFile = join(dir, "app.log");
    writeFileSync(logFile, `${lines.join("\n")}\n`, "utf8");

    const res = await compressLogStream(logFile);
    assert.equal(res.totalLines, 10004);
    assert.equal(res.keptLines, 5);
    assert.equal(res.dedupedGroups, 1);
    assert.ok(res.rawBytes > 1_000_000);
    assert.equal(res.compressedBytes, Buffer.byteLength(res.compressedText, "utf8"));
    assert.ok(res.compressedBytes < 1000);
    assert.match(res.compressedText, /^\[×10000\] 2026-11-30T08:00:00Z /m);
    assert.match(
      res.compressedText,
      /ERROR Unhandled database connection failure\n    at Pool\.connect \(\/app\/src\/db\.js:42:11\)\n    at async UserRepo\.findById \(\/app\/src\/repo\.js:19:5\)\n    at async handleRequest \(\/app\/src\/server\.js:88:3\)/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compressLogStream rejects binary files with BINARY_FILE_NOT_SUPPORTED, caps at maxOutputBytes, and blocks sensitive paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-log-edge-"));
  try {
    const binFile = join(dir, "app.bin.log");
    writeFileSync(binFile, Buffer.from([0x32, 0x30, 0x32, 0x36, 0x00, 0x49, 0x4e, 0x46, 0x4f]));
    await assert.rejects(
      () => compressLogStream(binFile),
      (err) => err.code === "BINARY_FILE_NOT_SUPPORTED"
    );

    const envFile = join(dir, ".env");
    writeFileSync(envFile, "SECRET=123\n");
    await assert.rejects(
      () => compressLogStream(envFile),
      (err) => err.code === "SENSITIVE_PATH"
    );

    const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"];
    const uniqueLines = Array.from(
      { length: 200 },
      (_, idx) => `ERROR Unique failure mode ${words[idx % words.length]}-${String.fromCharCode(65 + (idx % 26))}-${String.fromCharCode(97 + Math.floor(idx / 26))}`
    );
    const loudFile = join(dir, "loud.log");
    writeFileSync(loudFile, `${uniqueLines.join("\n")}\n`, "utf8");

    const capped = await compressLogStream(loudFile, { maxOutputBytes: 450 });
    assert.equal(capped.totalLines, 200);
    assert.ok(capped.compressedBytes <= 450);
    assert.match(capped.compressedText, /truncated/i);

    await assert.rejects(
      () => compressLogStream(loudFile, { maxRawBytes: 100 }),
      (err) => err.code === "INPUT_TOO_LARGE"
    );

    const oversizedFile = join(dir, "oversized.log");
    writeFileSync(oversizedFile, "2026-11-30T08:00:00Z INFO valid log header line\n".repeat(120), "utf8");
    truncateSync(oversizedFile, MAX_RAW_LOG_BYTES + 1);
    await assert.rejects(
      () => compressLogStream(oversizedFile),
      (err) => err.code === "INPUT_TOO_LARGE"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
