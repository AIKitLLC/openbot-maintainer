#!/usr/bin/env bash
# Builds and binds arcade-agent/openbot (OPENBOT_FORK_DIR) into openbot-maintainer
# with gen N -> gen N+1 drift detection, self-check, and fail-closed rollback.
# Upstream openbot-hub/openbot is strictly read-only and never modified.
#
# Usage:
#   scripts/link-fork-openbot.sh --mode <selfcheck|rebuild-and-rerun|codegraph-improve> \
#     [--fork-dir <dir>] [--manifest <path>] [--receipt-out <path>] [--force-rebuild]
#
# Copyright 2026 AI Kit LLC. Licensed under the Apache License, Version 2.0.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="selfcheck"
FORK_DIR="${OPENBOT_FORK_DIR:-}"
MANIFEST_PATH="${OPENBOT_MANIFEST_PATH:-${TMPDIR:-/tmp}/openbot-maintainer/runtime-manifest.json}"
RECEIPT_OUT="${OPENBOT_RECEIPT_OUT:-${TMPDIR:-/tmp}/openbot-maintainer/codegraph-receipt.json}"
FORCE_REBUILD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --fork-dir)
      FORK_DIR="${2:-}"
      shift 2
      ;;
    --manifest)
      MANIFEST_PATH="${2:-}"
      shift 2
      ;;
    --receipt-out)
      RECEIPT_OUT="${2:-}"
      shift 2
      ;;
    --force-rebuild)
      FORCE_REBUILD=1
      shift
      ;;
    -h|--help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

case "${MODE}" in
  selfcheck|rebuild-and-rerun|codegraph-improve) ;;
  *)
    echo "ERROR: --mode must be selfcheck, rebuild-and-rerun, or codegraph-improve (got '${MODE}')" >&2
    exit 2
    ;;
esac

mkdir -p "$(dirname "${MANIFEST_PATH}")" "$(dirname "${RECEIPT_OUT}")"

if [[ -n "${FORK_DIR}" ]]; then
  if [[ ! -d "${FORK_DIR}" ]]; then
    echo "ERROR: OPENBOT_FORK_DIR '${FORK_DIR}' does not exist" >&2
    exit 1
  fi
  export OPENBOT_FORK_DIR="$(cd "${FORK_DIR}" && pwd)"
fi

if [[ "${MODE}" == "rebuild-and-rerun" ]]; then
  if [[ -z "${OPENBOT_FORK_DIR:-}" ]]; then
    echo "ERROR: --fork-dir or OPENBOT_FORK_DIR is required for rebuild-and-rerun mode" >&2
    exit 2
  fi
  EXTRA=(--mode rebuild-and-rerun --fork-dir "${OPENBOT_FORK_DIR}" --manifest "${MANIFEST_PATH}" --receipt-out "${RECEIPT_OUT}")
  if [[ "${FORCE_REBUILD}" == "1" ]]; then
    EXTRA+=(--force-rebuild)
  fi
  node --experimental-strip-types "${ROOT_DIR}/src/openbot-maintainer.ts" "${EXTRA[@]}"
else
  EXTRA=(--mode "${MODE}" --receipt-out "${RECEIPT_OUT}")
  if [[ -n "${OPENBOT_FORK_DIR:-}" ]]; then
    EXTRA+=(--fork-dir "${OPENBOT_FORK_DIR}")
  fi
  node --experimental-strip-types "${ROOT_DIR}/src/openbot-maintainer.ts" "${EXTRA[@]}"
fi
