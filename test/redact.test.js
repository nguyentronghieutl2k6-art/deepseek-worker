import test from "node:test";
import assert from "node:assert/strict";
import { redactInlineSecrets } from "../src/redact.js";

test("redactInlineSecrets redacts multiline PEM private keys", () => {
  const rsaKey = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEAfakeBase64LineOne1234567890",
    "fakeBase64LineTwoABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const ecKey = [
    "-----BEGIN EC PRIVATE KEY-----",
    "MHcCAQEEIfakeEcBodyLine0123456789",
    "-----END EC PRIVATE KEY-----",
  ].join("\n");

  const input = `prefix\n${rsaKey}\nmiddle\n${ecKey}\nsuffix`;
  const res = redactInlineSecrets(input);

  assert.equal(res.redactedCount, 2);
  assert.equal(res.text, "prefix\n[REDACTED_SECRET]\nmiddle\n[REDACTED_SECRET]\nsuffix");
  assert.doesNotMatch(res.text, /fakeBase64LineOne|fakeEcBodyLine/);
});

test("redactInlineSecrets redacts OpenAI, DeepSeek, and Anthropic sk- API keys", () => {
  const dsKey = "sk-" + "a1B2c3D4e5F6g7H8i9J0k1L2";
  const projKey = "sk-proj-" + "AbCdEfGhIjKlMnOpQrStUvWx01";
  const antKey = "sk-ant-api03-" + "ZzYyXxWwVvUuTtSsRrQqPpOo99";

  const input = `keys: ${dsKey}, ${projKey}, and ${antKey}.`;
  const res = redactInlineSecrets(input);

  assert.equal(res.redactedCount, 3);
  assert.equal(res.text, "keys: [REDACTED_SECRET], [REDACTED_SECRET], and [REDACTED_SECRET].");
});

test("redactInlineSecrets redacts GitHub classic and fine-grained PAT tokens", () => {
  const ghp = "ghp_" + "1234567890abcdefghij1234567890";
  const gho = "gho_" + "ABCDEFGHIJ0123456789abcdefghij";
  const ghu = "ghu_" + "aabbccddeeff001122334455667788";
  const ghs = "ghs_" + "99887766554433221100aabbccddee";
  const ghr = "ghr_" + "00112233445566778899ffeeddccbb";
  const pat = "github_pat_" + "11ABCDEFG_0123456789abcdefXYZ";

  const input = [ghp, gho, ghu, ghs, ghr, pat].join(" ");
  const res = redactInlineSecrets(input);

  assert.equal(res.redactedCount, 6);
  assert.equal(res.text, Array(6).fill("[REDACTED_SECRET]").join(" "));
});

test("redactInlineSecrets redacts AWS access key IDs, Google API keys, and Slack tokens", () => {
  const awsAkia = "AKIA" + "0123456789ABCDEF";
  const awsAsia = "ASIA" + "FEDCBA9876543210";
  const googleKey = "AIza" + "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q";
  const slackBot = "xoxb-" + "1111111111-2222222222-fakeTokenVal";
  const slackUser = "xoxp-" + "3333333333-4444444444-fakeUserVal";

  const input = `aws=${awsAkia} temp=${awsAsia} gcp=${googleKey} slack=${slackBot} ${slackUser}`;
  const res = redactInlineSecrets(input);

  assert.equal(res.redactedCount, 5);
  assert.equal(
    res.text,
    "aws=[REDACTED_SECRET] temp=[REDACTED_SECRET] gcp=[REDACTED_SECRET] slack=[REDACTED_SECRET] [REDACTED_SECRET]"
  );
});

test("redactInlineSecrets redacts HTTP Authorization Bearer and Basic headers while preserving prefix", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.fakeSignature123";
  const basic = "dXNlcjpzdXBlcnNlY3JldA==";

  const input = [
    `Authorization: Bearer ${jwt}`,
    `authorization: Basic ${basic}`,
    `{"Authorization": "Bearer ${jwt}"}`,
  ].join("\n");

  const res = redactInlineSecrets(input);

  assert.equal(res.redactedCount, 3);
  assert.equal(
    res.text,
    [
      "Authorization: Bearer [REDACTED_SECRET]",
      "authorization: Basic [REDACTED_SECRET]",
      '{"Authorization": "Bearer [REDACTED_SECRET]"}',
    ].join("\n")
  );
  assert.deepEqual(JSON.parse(res.text.split("\n")[2]), {
    Authorization: "Bearer [REDACTED_SECRET]",
  });
});

test("redactInlineSecrets redacts passwords in connection URIs while preserving structure", () => {
  const input = [
    "postgres://admin:s3cr3t@db.local:5432/app",
    "mysql://root:myMysqlPass@127.0.0.1:3306/shop",
    "mongodb+srv://appuser:p4ssw0rd!@cluster0.example.net/prod?retryWrites=true",
    "redis://default:r3d1sPass@cache.internal:6379/0",
    "redis://:onlyPassSecret@cache.internal:6379/1",
    "amqp://guest:brokerPass@mq.local:5672/",
    "https://deploy:tok3nValue@git.example.com/org/repo.git",
  ].join("\n");

  const res = redactInlineSecrets(input);

  assert.equal(res.redactedCount, 7);
  assert.equal(
    res.text,
    [
      "postgres://admin:[REDACTED_SECRET]@db.local:5432/app",
      "mysql://root:[REDACTED_SECRET]@127.0.0.1:3306/shop",
      "mongodb+srv://appuser:[REDACTED_SECRET]@cluster0.example.net/prod?retryWrites=true",
      "redis://default:[REDACTED_SECRET]@cache.internal:6379/0",
      "redis://:[REDACTED_SECRET]@cache.internal:6379/1",
      "amqp://guest:[REDACTED_SECRET]@mq.local:5672/",
      "https://deploy:[REDACTED_SECRET]@git.example.com/org/repo.git",
    ].join("\n")
  );
});

test("redactInlineSecrets redacts explicit env/config secret assignments on the same line", () => {
  const input = [
    "DEEPSEEK_API_KEY=my-secret-value-123",
    'OPENAI_API_KEY="another-secret-value-456"',
    "ANTHROPIC_API_KEY: 'third-secret-value-789'",
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "DB_PASSWORD=super_secret_db_pass;",
    '{"DATABASE_PASSWORD": "json-db-secret-pass", "PRIVATE_KEY": "inline-private-secret"}',
  ].join("\n");

  const res = redactInlineSecrets(input);

  assert.equal(res.redactedCount, 7);
  assert.equal(
    res.text,
    [
      "DEEPSEEK_API_KEY=[REDACTED_SECRET]",
      'OPENAI_API_KEY="[REDACTED_SECRET]"',
      "ANTHROPIC_API_KEY: '[REDACTED_SECRET]'",
      "AWS_SECRET_ACCESS_KEY=[REDACTED_SECRET]",
      "DB_PASSWORD=[REDACTED_SECRET];",
      '{"DATABASE_PASSWORD": "[REDACTED_SECRET]", "PRIVATE_KEY": "[REDACTED_SECRET]"}',
    ].join("\n")
  );
  assert.deepEqual(JSON.parse(res.text.split("\n")[5]), {
    DATABASE_PASSWORD: "[REDACTED_SECRET]",
    PRIVATE_KEY: "[REDACTED_SECRET]",
  });
});

test("redactInlineSecrets handles overlapping patterns cleanly without double-counting and is idempotent", () => {
  const skKey = "sk-" + "1234567890abcdefghij1234";
  const ghp = "ghp_" + "1234567890abcdefghij1234567890";
  const pem = [
    "-----BEGIN PRIVATE KEY-----",
    "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwfakebody",
    "-----END PRIVATE KEY-----",
  ].join("\n");

  const input = [
    `Authorization: Bearer ${skKey}`,
    `DEEPSEEK_API_KEY=${skKey}`,
    `PRIVATE_KEY="${pem}"`,
    '{"PRIVATE_KEY": "-----BEGIN PRIVATE KEY-----\\nMIIEfakeEscapedBody\\n-----END PRIVATE KEY-----"}',
    `https://gituser:${ghp}@github.com/org/repo.git`,
  ].join("\n");

  const first = redactInlineSecrets(input);
  assert.equal(first.redactedCount, 5);
  assert.equal(
    first.text,
    [
      "Authorization: Bearer [REDACTED_SECRET]",
      "DEEPSEEK_API_KEY=[REDACTED_SECRET]",
      'PRIVATE_KEY="[REDACTED_SECRET]"',
      '{"PRIVATE_KEY": "[REDACTED_SECRET]"}',
      "https://gituser:[REDACTED_SECRET]@github.com/org/repo.git",
    ].join("\n")
  );
  assert.deepEqual(JSON.parse(first.text.split("\n")[3]), {
    PRIVATE_KEY: "[REDACTED_SECRET]",
  });

  // Idempotency: re-running redaction must not double-count [REDACTED_SECRET]
  const second = redactInlineSecrets(first.text);
  assert.equal(second.redactedCount, 0);
  assert.equal(second.text, first.text);
});

test("redactInlineSecrets leaves public URLs, valid JSON, commit hashes, and empty env lines untouched", () => {
  const input = [
    "const endpoint = 'https://api.deepseek.com/v1/chat/completions';",
    "const callback = 'https://example.com:8080/hooks?email=ops@example.com';",
    '{"name": "deepseek-worker", "version": "2.3.0", "commit": "a1b2c3d4", "ok": true}',
    "const shortPrefix = 'sk-short';",
    "DB_PASSWORD=",
    "APP_HOST=localhost",
    "Authorization: Bearer",
    "const nextLineVar = 'normalValue12345';",
  ].join("\n");

  const res = redactInlineSecrets(input);

  assert.equal(res.redactedCount, 0);
  assert.equal(res.text, input);
});

test("redactInlineSecrets safely handles empty string and non-string inputs", () => {
  assert.deepEqual(redactInlineSecrets(""), { text: "", redactedCount: 0 });
  assert.deepEqual(redactInlineSecrets(null), { text: "", redactedCount: 0 });
  assert.deepEqual(redactInlineSecrets(undefined), { text: "", redactedCount: 0 });
  assert.deepEqual(redactInlineSecrets(12345), { text: "", redactedCount: 0 });
  assert.deepEqual(redactInlineSecrets({}), { text: "", redactedCount: 0 });
});

test("redactInlineSecrets avoids catastrophic backtracking on adversarial inputs", () => {
  const adversarial = [
    "a".repeat(20_000),
    "a://b:".repeat(5_000),
    "-----BEGIN PRIVATE KEY-----\n".repeat(3_000),
  ].join("\n");

  const start = performance.now();
  const res = redactInlineSecrets(adversarial);
  const elapsedMs = performance.now() - start;

  assert.equal(res.redactedCount, 0);
  assert.equal(res.text, adversarial);
  assert.ok(elapsedMs < 500, `Expected linear-time completion (<500ms), got ${elapsedMs.toFixed(1)}ms`);

  const trailingUnmatchedPem =
    "-----BEGIN PRIVATE KEY-----\nbody\n-----END PRIVATE KEY-----\n" +
    "-----BEGIN PRIVATE KEY-----\n".repeat(3_000);
  const start2 = performance.now();
  const res2 = redactInlineSecrets(trailingUnmatchedPem);
  const elapsedMs2 = performance.now() - start2;

  assert.equal(res2.redactedCount, 1);
  assert.ok(res2.text.startsWith("[REDACTED_SECRET]\n-----BEGIN PRIVATE KEY-----"));
  assert.ok(elapsedMs2 < 500, `Expected linear-time completion (<500ms), got ${elapsedMs2.toFixed(1)}ms`);
});
