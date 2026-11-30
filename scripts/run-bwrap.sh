#!/usr/bin/env bash
# Linux bubblewrap (bwrap) wrapper for deepseek-worker using a Whitelist $HOME model.
# Host $HOME is replaced by an empty tmpfs so ~/.ssh, ~/.aws, ~/.gnupg, ~/.gemini/config,
# and ~/.claude are never visible inside the MCP server mount namespace.
set -euo pipefail

if ! command -v bwrap >/dev/null 2>&1; then
  echo "[deepseek-worker] Error: bubblewrap (bwrap) is not installed or not in PATH." >&2
  echo "Install it via your Linux package manager (e.g. apt/pacman/dnf install bubblewrap)." >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "[deepseek-worker] Error: node is not installed or not in PATH." >&2
  exit 1
fi
NODE_REAL="$(readlink -f "${NODE_BIN}")"
NODE_PREFIX_DIR="$(dirname -- "$(dirname -- "${NODE_REAL}")")"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
WORKER_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd -P)"

WORKSPACE_ARG="${1:-${DEEPSEEK_WORKSPACE_DIR:-}}"
if [[ -z "${WORKSPACE_ARG}" ]]; then
  echo "Usage: $0 <workspace-dir>" >&2
  echo "   or: DEEPSEEK_WORKSPACE_DIR=/path/to/project $0" >&2
  exit 2
fi
if [[ ! -d "${WORKSPACE_ARG}" ]]; then
  echo "[deepseek-worker] Error: workspace directory does not exist: ${WORKSPACE_ARG}" >&2
  exit 2
fi
WORKSPACE_DIR="$(cd -- "${WORKSPACE_ARG}" && pwd -P)"

HOME="${HOME:-/tmp/deepseek-home}"

BWRAP_ARGS=(
  --unshare-pid
  --unshare-ipc
  --die-with-parent
  --new-session
  --proc /proc
  --dev /dev
  --tmpfs /tmp
  --tmpfs "$HOME"
  --ro-bind /usr /usr
)

# Mount essential POSIX runtime directories when present on the host distro
# (handles Arch Linux, Debian/Ubuntu, and Fedora/RHEL layouts cleanly).
for sys_dir in /bin /sbin /lib /lib64; do
  if [[ -d "${sys_dir}" ]]; then
    BWRAP_ARGS+=(--ro-bind "${sys_dir}" "${sys_dir}")
  fi
done

# Preserve DNS resolution and TLS CA bundles required for HTTPS calls to DeepSeek API.
for net_file in /etc/resolv.conf /etc/hosts /etc/nsswitch.conf; do
  if [[ -e "${net_file}" ]]; then
    BWRAP_ARGS+=(--ro-bind "${net_file}" "${net_file}")
  fi
done

for tls_dir in /etc/ssl /etc/ca-certificates /etc/pki; do
  if [[ -d "${tls_dir}" ]]; then
    BWRAP_ARGS+=(--ro-bind "${tls_dir}" "${tls_dir}")
  fi
done

# If Node.js is installed outside /usr (e.g. nvm, fnm, volta, /opt), mount only its version prefix read-only.
case "${NODE_PREFIX_DIR}" in
  ""|"/"|"${HOME}"|"/usr"|"/usr/"*)
    ;;
  *)
    if [[ -d "${NODE_PREFIX_DIR}" ]]; then
      BWRAP_ARGS+=(--ro-bind "${NODE_PREFIX_DIR}" "${NODE_PREFIX_DIR}")
    fi
    ;;
esac

# Mount deepseek-worker read-only and only the explicitly selected workspace read-write.
BWRAP_ARGS+=(
  --ro-bind "${WORKER_DIR}" "${WORKER_DIR}"
  --bind "${WORKSPACE_DIR}" "${WORKSPACE_DIR}"
  --chdir "${WORKSPACE_DIR}"
  --setenv HOME "$HOME"
  --setenv DEEPSEEK_OS_SANDBOX bwrap
  --setenv DEEPSEEK_ALLOWED_READ_ROOTS "${WORKSPACE_DIR}"
)

exec bwrap "${BWRAP_ARGS[@]}" -- "${NODE_REAL}" "${WORKER_DIR}/src/index.js"
