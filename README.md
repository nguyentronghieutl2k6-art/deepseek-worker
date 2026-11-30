# deepseek-worker (v2.3)

[![CI](https://github.com/nguyentronghieutl2k6-art/deepseek-worker/actions/workflows/ci.yml/badge.svg)](https://github.com/nguyentronghieutl2k6-art/deepseek-worker/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

🌐 **English** | [Tiếng Việt](./README.vi.md)

A `stdio`-based MCP Server for safely coordinating **Claude Code**, **Google Antigravity**, and the **DeepSeek API** (`deepseek-flash` fast tier & `deepseek-v4-pro` deep reasoning tier) across multiple **Git Worktrees** — preserving personal plan context/quota, streaming-compressing logs up to 50 MB, generating zero-cost local repository maps, syncing cross-branch handoffs without conflicts, and strictly respecting Terms of Service (ToS).

## Why `deepseek-worker`?

When combining multiple AI coding agents on the same repository, three problems routinely show up:
1. **Stale handoffs across Git Worktrees:** A branch-tracked `HANDOFF.md` goes out of date as soon as two agents commit on separate branches in parallel.
2. **Reverse quota drain on personal plans:** If an MCP tool dumps hundreds of lines of raw code or logs back into chat, the primary agent still has to ingest all of it into its context window.
3. **Pro account ban risk:** Wrapping personal-plan CLIs in automated loops (`agy -p`, `claude -p`) or sharing OAuth tokens violates ToS.

`deepseek-worker` solves all three via **Path-based I/O + Streaming Log Compression + \$0 Local Repo Map + Shared Board in `.git/multi-agent/` + Human-in-the-loop**.

## Architecture

```mermaid
flowchart TD
    User["Human (Task dispatch, shift handoff & merge approval)"]

    subgraph Worktrees["Isolated Git Worktrees"]
        Main["main (Stable contracts & releases)"]
        Arch["Claude Code Worktree (Architecture & Backend)"]
        UI["Antigravity Worktree (UI & Browser Use)"]
    end

    subgraph SharedGit["Shared Git Common Dir (.git/multi-agent/)"]
        Board["board.json + HANDOFF.live.md (board.lock + rev)"]
    end

    subgraph MCP["MCP Server: deepseek-worker v2.3.0"]
        Analyze["deepseek_analyze_files (preset + tier + 50MB log compression)"]
        Generate["deepseek_generate_to_file (tier + include_repo_map)"]
        RepoMap["repo_map (Local $0 tree + symbol scanner)"]
        Sync["read_board / post_handoff"]
    end

    DS["DeepSeek API (deepseek-flash / deepseek-v4-pro)"]

    User --> Arch
    User --> UI
    Arch --> Main
    Main --> UI
    Arch --> MCP
    UI --> MCP
    Sync <--> Board
    RepoMap --> Worktrees
    Analyze --> DS
    Generate --> DS
    Generate --> Worktrees
```

## 5 MCP Tools

| Tool | Purpose | Safety & Optimization |
| :--- | :--- | :--- |
| `deepseek_analyze_files` | Reads files/logs directly from disk and sends them to DeepSeek; supports `preset` (`general` / `qa_audit` / `log_root_cause`), `tier` (`fast` -> `deepseek-flash`, `deep` -> `deepseek-v4-pro` with `thinking` enabled by default), `compress_logs`, `max_lines` (default 30, 80 for `qa_audit`, max 150), `worktree_root`, and `redact_secrets` (default `true`) | Confines reads to the same Git repo (or `worktree_root` / `DEEPSEEK_ALLOWED_READ_ROOTS`), auto-redacts inline secrets, stream-compresses repetitive logs up to **50 MB** (`≤ 2 MB` outbound payload), wraps file data in `<untrusted_file_content>`, and renders `[usage: ... \| source=untrusted_file_data]` on its own line without breaking Markdown tables. |
| `deepseek_generate_to_file` | Reads reference files, calls DeepSeek (`tier: "fast" \| "deep"`) to generate unit tests / mock data / boilerplate, with optional `include_repo_map: true` and `redact_secrets` (default `true`) | Writes atomically inside `worktree_root` (blocking `..`, escaping/same-worktree symlinks, and protected RCE targets like `package.json`, `.husky/**`, `.github/workflows/**`), redacts inline secrets from inputs/repo map, strips Markdown code fences, and **never dumps raw generated code back into the primary context**. |
| `repo_map` | Locally scans directory structure and key function/class/export signatures (`repo_path`, `max_depth`, `max_files`, `include_symbols`) | Runs locally via `git ls-files` (or directory walk skipping build/dependency folders), enforces `DEEPSEEK_ALLOWED_READ_ROOTS` when set, filters every path through `isSensitivePath`, **costs \$0 API and requires no `DEEPSEEK_API_KEY`**. |
| `read_board` | Reads the latest handoff board from `<git-common-dir>/multi-agent/board.json` including pinned `decisions` and `worktreeStatus.behindMain` | Instantly shared across every Git Worktree of the same repository at \$0 API cost. |
| `post_handoff` | Writes handoff state (`changed_files`, `contracts_changed`, `next_tasks`, `blockers`, `decisions`) | Uses exclusive `board.lock` + optimistic `rev` concurrency check (`REV_CONFLICT`), and automatically renders `HANDOFF.live.md`. |

## Quick Start (3 Steps)

Requirements: **Node.js >= 22**, **Git**, and an API key from [DeepSeek Platform](https://platform.deepseek.com).

### Step 1: Clone & install dependencies

```bash
git clone https://github.com/nguyentronghieutl2k6-art/deepseek-worker.git
cd deepseek-worker
npm install
npm test
```

### Step 2: Run the non-destructive installer

Preview changes first (defaults to `--dry-run`, does not touch disk):

```bash
node scripts/install-customizations.js --dry-run
```

Apply installation (copies `/handoff` skill/command for Antigravity & Claude Code and merges `deepseek-worker` into `~/.gemini/config/mcp_config.json` without clobbering existing MCP servers or keys):

```bash
node scripts/install-customizations.js --apply
```

Next:
1. Open `~/.gemini/config/mcp_config.json`, replace `YOUR_DEEPSEEK_API_KEY` with your real DeepSeek key (`chmod 600 ~/.gemini/config/mcp_config.json`). You can also optionally set `DEEPSEEK_PRO_MODEL` (defaults to `deepseek-v4-pro`) alongside `DEEPSEEK_MODEL` (defaults to `deepseek-flash`).
2. Register for Claude Code using the command printed by the installer (replace the path and key with yours):
   ```bash
   claude mcp add-json --scope user deepseek-worker '{"command":"node","args":["/path/to/deepseek-worker/src/index.js"],"env":{"DEEPSEEK_API_KEY":"YOUR_DEEPSEEK_API_KEY","DEEPSEEK_MODEL":"deepseek-flash","DEEPSEEK_PRO_MODEL":"deepseek-v4-pro"}}'
   ```

### Step 3: Enable globally across all projects (no per-repo setup)

- **Fastest way (configure once, use everywhere):** Append the snippet from [templates/global-rules.md](./templates/global-rules.md) to `~/.gemini/GEMINI.md` (Antigravity) and `~/.claude/CLAUDE.md` (Claude Code). Every new session will automatically delegate to all 5 `deepseek-worker` tools when thresholds are met.
- **Optional per-project setup:** Copy [templates/skills/multi-agent-setup/SKILL.md](./templates/skills/multi-agent-setup/SKILL.md) into your global skills directory (or copy `templates/AGENTS.multi-agent.md` → `AGENTS.md` and `templates/CLAUDE.multi-agent.md` → `CLAUDE.md`).

## Daily Workflow

- Open your repository in **Worktree** mode on **Claude Desktop (Code tab — Local)** and **Antigravity**.
- To orient quickly in a large codebase → call `repo_map` (\$0 API).
- After finishing a milestone in Claude → run `/handoff` (runs verification → commits on branch → posts to shared board).
- Switch to Antigravity → ask *"Read the board and continue"* → finish with *"handoff"*.
- For large logs (up to 50 MB), deep security/QA reviews (`qa_audit`), or bulk test generation → ask *"Have DeepSeek analyze this log"*, *"Run a DeepSeek qa_audit on this file"*, or *"Have DeepSeek generate unit tests for this file"*.

## Security & Safety Principles

See [SECURITY.md](./SECURITY.md) for the full threat model (application vs. OS/kernel boundaries), 3 deployment modes (Default, Linux `bubblewrap`, Strict Mode), cloud API handling, and vulnerability reporting.

- **No personal-plan CLI wrapping:** Never automates or wraps `agy -p` or `claude -p`.
- **Defense-in-depth sandbox (v2.3):** Confines reads to a single Git repository (or `worktree_root` / `DEEPSEEK_ALLOWED_READ_ROOTS`), blocks sensitive credentials/system paths (`.env`, `.credentials.json`, `oauth_creds.json`, `.ssh`, `.aws`, `.gemini/config`, `.claude`, `/etc`, etc.), blocks writes to protected RCE paths (`package.json`, `.husky/**`, `.github/workflows/**`) and symlinks, redacts inline secrets before API calls (`redact_secrets: true`), enforces HTTPS-only `DEEPSEEK_BASE_URL` (with loopback exception), wraps untrusted file contents against prompt injection, and supports optional Linux `bubblewrap` Whitelist `$HOME` isolation via `scripts/run-bwrap.sh` plus fail-closed `DEEPSEEK_REQUIRE_OS_SANDBOX=1` Strict Mode.
- **Automated test suite:** `npm test` (76 tests covering real Git Worktrees, symlinks, sandbox boundaries, inline secret redaction, end-to-end security attack chains, streaming log deduplication, `repo_map`, model/preset routing, MCP protocol over `InMemoryTransport` + `StdioClientTransport`, and the installer).

## License

[MIT](./LICENSE)
