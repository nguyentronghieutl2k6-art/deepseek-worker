const REDACTED_PLACEHOLDER = "[REDACTED_SECRET]";

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

// Contextual patterns run after multiline PEM blocks and before standalone token
// patterns so overlapping secrets (e.g. `Authorization: Bearer sk-...` or
// `DEEPSEEK_API_KEY=sk-...`) are redacted once without double-counting.
const AUTH_HEADER_RE =
  /(\bAuthorization["']?[ \t]*:[ \t]*["']?(?:Bearer|Basic)[ \t]+)([^\s"'`<>]{8,})/gi;

const ENV_ASSIGNMENT_RE =
  /(\b(?:AWS_SECRET_ACCESS_KEY|DEEPSEEK_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|PRIVATE_KEY|DB_PASSWORD|DATABASE_PASSWORD)["']?[ \t]*[:=][ \t]*["']?)([^\s"'`,;]{8,})(["']?)/gi;

const URI_PASSWORD_RE =
  /(\b[a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/[^:\s/@"'`<>]*:)([^@\s/?#"'`<>]+)(@)/g;

const STANDALONE_SECRET_PATTERNS = [
  // OpenAI / DeepSeek / Anthropic API keys
  /\bsk-(?:proj-|ant-[a-z0-9]+-)?[A-Za-z0-9_-]{20,}\b/g,
  // GitHub classic & fine-grained PAT tokens
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // AWS Access Key ID
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // Google API Key
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  // Slack tokens
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
];

function redactPemPrivateKeys(text) {
  if (!text.includes("-----BEGIN ") || !text.includes("-----END ")) {
    return { text, count: 0 };
  }

  // Bound the scan window to the last matching PEM END marker so any trailing
  // unmatched BEGIN markers cannot trigger quadratic backtracking.
  PEM_END_RE.lastIndex = 0;
  let lastEndIndex = -1;
  let endMatch;
  while ((endMatch = PEM_END_RE.exec(text)) !== null) {
    lastEndIndex = endMatch.index + endMatch[0].length;
  }
  if (lastEndIndex === -1) {
    return { text, count: 0 };
  }

  let count = 0;
  const head = text.slice(0, lastEndIndex).replace(PEM_PRIVATE_KEY_RE, () => {
    count += 1;
    return REDACTED_PLACEHOLDER;
  });

  return { text: head + text.slice(lastEndIndex), count };
}

/**
 * Redacts high-confidence inline secrets (private keys, API keys, auth headers,
 * URI credentials, and explicit secret assignments) before sending text to an
 * external API.
 *
 * @param {string} text
 * @returns {{ text: string, redactedCount: number }}
 */
export function redactInlineSecrets(text) {
  if (typeof text !== "string" || text.length === 0) {
    return { text: "", redactedCount: 0 };
  }

  let redactedCount = 0;

  // 1. Multiline PEM private key blocks first so `PRIVATE_KEY="-----BEGIN..."`
  // is replaced as a single block rather than truncated at the first space.
  const pemResult = redactPemPrivateKeys(text);
  let out = pemResult.text;
  redactedCount += pemResult.count;

  // 2. HTTP Authorization Bearer / Basic header
  out = out.replace(AUTH_HEADER_RE, (match, prefix, token) => {
    if (token === REDACTED_PLACEHOLDER) return match;
    redactedCount += 1;
    return `${prefix}${REDACTED_PLACEHOLDER}`;
  });

  // 3. Explicit env/config secret assignments on the same line
  out = out.replace(ENV_ASSIGNMENT_RE, (match, prefix, value, suffix) => {
    if (value === REDACTED_PLACEHOLDER) return match;
    redactedCount += 1;
    return `${prefix}${REDACTED_PLACEHOLDER}${suffix}`;
  });

  // 4. Credentials embedded in URIs (postgres://, mysql://, mongodb+srv://, etc.)
  out = out.replace(URI_PASSWORD_RE, (match, prefix, password, suffix) => {
    if (password === REDACTED_PLACEHOLDER) return match;
    redactedCount += 1;
    return `${prefix}${REDACTED_PLACEHOLDER}${suffix}`;
  });

  // 5. Standalone token patterns
  for (const pattern of STANDALONE_SECRET_PATTERNS) {
    out = out.replace(pattern, () => {
      redactedCount += 1;
      return REDACTED_PLACEHOLDER;
    });
  }

  return { text: out, redactedCount };
}
