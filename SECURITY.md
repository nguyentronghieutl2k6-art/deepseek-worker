# Security Policy & Threat Model (`deepseek-worker` v2.3)

## Supported Versions

| Version | Supported | Notes |
| :--- | :--- | :--- |
| `2.3.x` | Yes | Active security-hardened release (read boundaries, protected write paths, inline redaction, strict OS sandbox mode) |
| `< 2.3` | No | Upgrade to `2.3.0` or later |

---

## Threat Model: Application-Layer vs. OS/Kernel-Layer Isolation

`deepseek-worker` is a local `stdio` MCP server that reads files from disk, sends bounded payloads to the DeepSeek API, and writes generated files into an explicit Git worktree. Understanding what the **application layer** can and cannot enforce is essential:

### What the Application Layer Enforces (Default in `v2.3.0`)
1. **Read-Scope Confining (`OUTSIDE_ALLOWED_ROOT`):**
   - `deepseek_analyze_files` enforces read boundaries before opening any file:
     - If `DEEPSEEK_ALLOWED_READ_ROOTS` is set, every resolved path (`realpath`) must stay inside one of those directories (and `worktree_root`, if supplied, must also stay inside them).
     - If `worktree_root` is passed, every file must resolve inside `worktree_root`.
     - By default (when neither is set), all files in a call must reside inside the **same Git repository worktree**; non-Git paths, mixed repositories, and symlinks escaping the repository are rejected with `OUTSIDE_ALLOWED_ROOT` before any API call is made.
   - `repo_map` enforces `DEEPSEEK_ALLOWED_READ_ROOTS` when configured, rejecting outside paths and escaping symlinks with `OUTSIDE_ALLOWED_ROOT`.
2. **Sensitive File & Directory Denylist (`SENSITIVE_PATH`):**
   - Blocks reading or writing sensitive credentials and system directories after normalizing dot-segments and resolving symlinks: `.env` and `.env.*` (allowing templates `.env.example`, `.env.sample`, `.env.template`), `.credentials.json`, `credentials.json`, `oauth_creds.json`, `.npmrc`, `.netrc`, `.pypirc`, `.pgpass`, `.my.cnf`, `id_rsa`, `id_ed25519`, `client_secret*.json`, `service-account*.json`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.kdbx`, `*.keystore`, `*.jks`, `.git/*` (with an explicit read-only carve-out for `.git/multi-agent/{board.json,HANDOFF.live.md,usage.jsonl}`), `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.password-store`, `.claude`, `.gemini/config`, `.gemini/antigravity/brain`, `.config/{gcloud,gh,op}`, and OS system prefixes (`/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `C:\Windows`).
   - Legitimate project files (such as `config.json`, `tsconfig.json`, or `*.sql`) and Antigravity project workspaces (`~/.gemini/antigravity/scratch/`, `~/.gemini/antigravity/worktrees/`) are **not** blindly blocked; they are protected by read-scope boundaries and inline secret redaction.
3. **Intra-Worktree Write Protection (`PROTECTED_WRITE_PATH` & `OUTSIDE_WORKTREE`):**
   - `deepseek_generate_to_file` requires an explicit `worktree_root`, rejects escaping `..` paths and symlinks (including dangling symlinks and same-worktree symlink overwrites), re-validates the path immediately before atomic temp-file write + rename (TOCTOU mitigation), and blocks writing to supply-chain/RCE targets (`package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Makefile`, `Dockerfile`, `.gitattributes`, `.gitconfig`, `.husky/**`, `.github/workflows/**`).
4. **Outbound Inline Secret Redaction (`redact_secrets`, default `true`):**
   - Scans outbound file contents, compressed logs, and attached `repo_map` text before sending to the DeepSeek API and replaces detected secrets (PEM private keys, `sk-*` API keys, GitHub PATs, AWS `AKIA`/`ASIA` keys, Google/Slack tokens, HTTP `Bearer`/`Basic` auth values, and passwords in connection URIs) with `[REDACTED_SECRET]`.
5. **Indirect Prompt Injection Defense:**
   - Wraps file contents in `<untrusted_file_content>...</untrusted_file_content>` (escaping any embedded breakout tags), instructs the model to treat file contents strictly as passive data, and appends a taint label (`source=untrusted_file_data`, plus `redacted=<N>` when secrets were redacted) on the MCP output footer line.
6. **Transport & Local File Permissions:**
   - Rejects non-HTTPS `DEEPSEEK_BASE_URL` endpoints (`INSECURE_BASE_URL`), with an explicit exception for loopback `http://` (`localhost`, `127.0.0.1`, `::1`) for local testing.
   - Uses `0700` directory and `0600` file permissions on POSIX for `.git/multi-agent/` state, `usage.jsonl`, and atomic temporary files.

### What Requires OS/Kernel-Layer Isolation
Application-layer checks defend against prompt-injected or misconfigured tool calls, **not** against a compromised Node.js runtime, malicious npm dependency, or local OS user with shell access. If you need kernel-enforced filesystem and PID isolation, run `deepseek-worker` inside Linux `bubblewrap` (`scripts/run-bwrap.sh`) or an OCI container and enable Strict Mode.

---

## 3 Deployment Modes

### Mode 1: Default (Application Sandbox — Linux, macOS, Windows)
Runs directly via `node /path/to/deepseek-worker/src/index.js`. All application-layer protections above are active automatically with zero extra dependencies. For tighter scoping, set `DEEPSEEK_ALLOWED_READ_ROOTS` to a colon-separated (POSIX) or semicolon-separated (Windows) list of project directories.

### Mode 2: Linux `bubblewrap` (`scripts/run-bwrap.sh` — Recommended on Linux)
Wraps `deepseek-worker` in a Linux mount and PID namespace using a **Whitelist `$HOME`** strategy:
- Replaces host `$HOME` with an empty `--tmpfs "$HOME"` so host secrets (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.gemini/config`, `~/.claude`, etc.) do not exist inside the sandbox.
- Mounts only read-only POSIX runtime directories (`/usr`, `/bin`, `/sbin`, `/lib`, `/lib64` when present), DNS/TLS files (`/etc/resolv.conf`, `/etc/hosts`, `/etc/nsswitch.conf`, `/etc/ssl`, `/etc/ca-certificates`, `/etc/pki` when present), and the `deepseek-worker` directory itself.
- Mounts only the selected project workspace read-write (`--bind`), enables `--unshare-pid --unshare-ipc --die-with-parent --new-session`, sets `DEEPSEEK_OS_SANDBOX=bwrap`, and automatically pins `DEEPSEEK_ALLOWED_READ_ROOTS` to that workspace.

Example MCP configuration using `scripts/run-bwrap.sh`:

```json
{
  "command": "/path/to/deepseek-worker/scripts/run-bwrap.sh",
  "args": ["/path/to/your/project"],
  "env": {
    "DEEPSEEK_API_KEY": "YOUR_DEEPSEEK_API_KEY",
    "DEEPSEEK_REQUIRE_OS_SANDBOX": "1"
  }
}
```

### Mode 3: Strict Mode (`DEEPSEEK_REQUIRE_OS_SANDBOX=1` — Fail-Closed)
When `DEEPSEEK_REQUIRE_OS_SANDBOX` is set to `1` or `true`, `src/index.js` verifies before connecting the MCP transport that `DEEPSEEK_OS_SANDBOX` is one of `bwrap`, `container`, `docker`, or `sandbox-exec`. Otherwise it fails closed with `OS_SANDBOX_REQUIRED` and exits non-zero. Use this in hardened setups so a misconfigured client cannot silently launch the server without OS isolation.

---

## Cloud API Data Handling & `git diff` Review

- **Network boundaries:** `deepseek_analyze_files` and `deepseek_generate_to_file` send validated (and redacted by default) file contents—capped at `2,000,000` bytes (logs up to `50,000,000` bytes are stream-compressed locally first)—to the configured DeepSeek API endpoint (`https://api.deepseek.com` by default). `repo_map`, `read_board`, and `post_handoff` run 100% locally with zero network calls.
- **Redaction limits:** Inline secret redaction is regex-based defense-in-depth and cannot detect every proprietary or unstructured secret format. Do not pass files containing production secrets to cloud-backed tools.
- **Human review (`git diff`):** Always inspect generated files with `git status` and `git diff` before running tests, executing scripts, committing, or merging. Treat all AI-generated code and tool outputs labeled `source=untrusted_file_data` as untrusted until reviewed.
- **Credential storage & ToS compliance:** Store `DEEPSEEK_API_KEY` only in user-protected config files (`chmod 600`) or a secret manager—never in Git. `deepseek-worker` never wraps personal-plan CLIs (`agy -p`, `claude -p`) and never accesses OAuth token files (`.credentials.json`, `oauth_creds.json`).

---

## Reporting a Vulnerability

Please **do not** report security vulnerabilities in public GitHub issues.

1. Use **GitHub Security Advisories (Private Vulnerability Reporting)** on this repository to submit a confidential report.
2. Include:
   - Affected `deepseek-worker` version and OS/Node.js environment
   - Minimal reproduction steps or proof-of-concept tool invocation
   - Expected vs. actual behavior and estimated security impact
3. We aim to acknowledge reports promptly, validate the issue, and coordinate a fix and release notes before public disclosure.
