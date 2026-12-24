#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# One-command demo for sic-escrow-openai-agents.
#
#   ./scripts/run-demo.sh             dry-run (default, sends nothing)
#   ./scripts/run-demo.sh --execute   local Anvil + MockUSDC/SICEscrow deploy + two-agent lifecycle
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ -d "${HOME}/.foundry/bin" ]]; then
  export PATH="${HOME}/.foundry/bin:${PATH}"
fi

MODE="dry-run"
case "${1:-}" in
  ""|--dry-run) MODE="dry-run" ;;
  --execute) MODE="execute" ;;
  -h|--help)
    echo "Usage: ./scripts/run-demo.sh [--dry-run | --execute]"
    echo "Dry-run is the default and sends no transactions."
    exit 0
    ;;
  *)
    echo "Unknown argument: $1" >&2
    exit 1
    ;;
esac

if [[ ! -d node_modules ]]; then
  echo "Installing dependencies..."
  npm install --no-fund --no-audit
fi

if [[ "${MODE}" == "dry-run" ]]; then
  exec npx tsx scripts/demo.ts --dry-run
fi

# If already pointing at an existing deployment, run directly against it.
if [[ -n "${SIC_ESCROW_ADDRESS:-}" && -n "${SIC_USDC_ADDRESS:-}" ]]; then
  exec npx tsx scripts/demo.ts --execute
fi

for cmd in anvil forge cast; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing ${cmd}. Install Foundry: https://book.getfoundry.sh/getting-started/installation" >&2
    exit 1
  fi
done

# Locate or clone siccfo/sic-escrow for its official DeployLocal.s.sol script
SIC_REPO="${SIC_ESCROW_REPO:-${ROOT}/.sic-escrow-repo}"
if [[ ! -f "${SIC_REPO}/script/DeployLocal.s.sol" ]]; then
  echo "Cloning siccfo/sic-escrow into ${SIC_REPO} for DeployLocal.s.sol..."
  git clone --depth 1 https://github.com/siccfo/sic-escrow.git "${SIC_REPO}"
fi

if [[ ! -d "${SIC_REPO}/lib/forge-std" || ! -d "${SIC_REPO}/lib/openzeppelin-contracts" ]]; then
  echo "Installing pinned Foundry dependencies in ${SIC_REPO}..."
  (cd "${SIC_REPO}" && forge install --no-git foundry-rs/forge-std@v1.11.0 OpenZeppelin/openzeppelin-contracts@v5.3.0)
fi

PORT="${SIC_DEMO_PORT:-18545}"
RPC="http://127.0.0.1:${PORT}"
# Public Anvil account #0 key from the Foundry book (local Anvil only, zero real value).
ANVIL_DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"

ANVIL_PID=""
cleanup() {
  if [[ -n "${ANVIL_PID}" ]] && kill -0 "${ANVIL_PID}" 2>/dev/null; then
    kill "${ANVIL_PID}" 2>/dev/null || true
    wait "${ANVIL_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "Starting local Anvil on ${RPC}..."
anvil --host 127.0.0.1 --port "${PORT}" --chain-id 31337 --silent > /tmp/sic-openai-agents-anvil.log 2>&1 &
ANVIL_PID=$!

ready=0
for _ in $(seq 1 50); do
  if cast chain-id --rpc-url "${RPC}" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.1
done
if [[ "${ready}" -ne 1 ]]; then
  echo "Anvil failed to start. Log:" >&2
  cat /tmp/sic-openai-agents-anvil.log >&2 || true
  exit 1
fi

echo "Deploying MockUSDC and SICEscrow via script/DeployLocal.s.sol..."
DEPLOY_OUT="$(cd "${SIC_REPO}" && PRIVATE_KEY="${ANVIL_DEPLOYER_KEY}" forge script script/DeployLocal.s.sol:DeployLocal --rpc-url "${RPC}" --broadcast --non-interactive 2>&1)"
echo "${DEPLOY_OUT}" | grep -E "USDC|ESCROW|POSTER|FEE_RECIPIENT|ARBITER|MAX_" || true

USDC_ADDR="$(echo "${DEPLOY_OUT}" | awk '/  USDC 0x/{print $2; exit}')"
ESCROW_ADDR="$(echo "${DEPLOY_OUT}" | awk '/  ESCROW 0x/{print $2; exit}')"

if [[ -z "${USDC_ADDR}" || -z "${ESCROW_ADDR}" ]]; then
  echo "Failed to parse deployed USDC/ESCROW addresses from forge output:" >&2
  echo "${DEPLOY_OUT}" >&2
  exit 1
fi

SIC_RPC_URL="${RPC}" SIC_USDC_ADDRESS="${USDC_ADDR}" SIC_ESCROW_ADDRESS="${ESCROW_ADDR}" npx tsx scripts/demo.ts --execute
