#!/usr/bin/env bash
# Linux bubblewrap (bwrap) wrapper for deepseek-worker using a Whitelist $HOME model.
# Host $HOME is replaced by an empty tmpfs so ~/.ssh, ~/.aws, ~/.gnupg, ~/.gemini/config,
# and ~/.claude are never visible inside the MCP server mount namespace.
set -euo pipefail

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
if [[ -d "$HOME" ]]; then
  REAL_HOME="$(cd -- "$HOME" && pwd -P)"
else
  REAL_HOME="${HOME%/}"
  REAL_HOME="${REAL_HOME:-/}"
fi

if [[ "${WORKSPACE_DIR}" == "/" || "${WORKSPACE_DIR}" == "${REAL_HOME}" || "${REAL_HOME}/" == "${WORKSPACE_DIR}/"* ]]; then
  echo "[deepseek-worker] Error: refusing to mount root, HOME, or an ancestor of HOME as workspace: ${WORKSPACE_DIR}" >&2
  exit 2
fi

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

if [[ "${REAL_HOME}" != "${HOME}" ]]; then
  BWRAP_ARGS+=(--tmpfs "${REAL_HOME}")
fi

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

# If Node.js is installed outside /usr and /bin, mount only its version prefix read-only when safe;
# otherwise fall back to mounting just the node binary itself so ~/.local or $HOME is never exposed.
case "${NODE_REAL}" in
  "/usr/"*|"/bin/"*)
    ;;
  *)
    case "${NODE_PREFIX_DIR}" in
      ""|"/"|"${HOME}"|"${REAL_HOME}"|"${HOME}/.local"|"${REAL_HOME}/.local"|"/usr"|"/usr/"*|"/bin"|"/bin/"*)
        BWRAP_ARGS+=(--ro-bind "${NODE_REAL}" "${NODE_REAL}")
        ;;
      *)
        if [[ -d "${NODE_PREFIX_DIR}" ]]; then
          BWRAP_ARGS+=(--ro-bind "${NODE_PREFIX_DIR}" "${NODE_PREFIX_DIR}")
        else
          BWRAP_ARGS+=(--ro-bind "${NODE_REAL}" "${NODE_REAL}")
        fi
        ;;
    esac
    ;;
esac

# Mount the explicitly selected workspace read-write first, then mount deepseek-worker read-only
# so a nested worker directory remains read-only (unless the workspace is deepseek-worker itself).
BWRAP_ARGS+=(--bind "${WORKSPACE_DIR}" "${WORKSPACE_DIR}")
if [[ "${WORKSPACE_DIR}" != "${WORKER_DIR}" ]]; then
  BWRAP_ARGS+=(--ro-bind "${WORKER_DIR}" "${WORKER_DIR}")
fi

BWRAP_ARGS+=(
  --chdir "${WORKSPACE_DIR}"
  --setenv HOME "$HOME"
  --setenv DEEPSEEK_OS_SANDBOX bwrap
  --setenv DEEPSEEK_ALLOWED_READ_ROOTS "${WORKSPACE_DIR}"
)

exec bwrap "${BWRAP_ARGS[@]}" -- "${NODE_REAL}" "${WORKER_DIR}/src/index.js"
