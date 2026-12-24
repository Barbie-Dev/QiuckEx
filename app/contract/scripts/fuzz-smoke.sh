#!/usr/bin/env bash
# Bounded fuzz smoke runner for QuickEx contract fuzz targets.
#
# Runs each stateful cargo-fuzz target for a deterministic seed/iteration
# budget and fails on any panic or invariant breach (INV-01, INV-03, INV-04,
# INV-10). Intended for nightly/manual CI runs.
#
# Usage:
#   ./scripts/fuzz-smoke.sh [seconds-per-target]
#
# Environment overrides:
#   FUZZ_SECONDS   seconds to run each target (default: 60)
#   FUZZ_SEED      deterministic RNG seed passed to libFuzzer (default: 0x710)
#   FUZZ_TARGETS   space-separated list of targets (default: all)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONTRACT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
FUZZ_DIR="${CONTRACT_DIR}/fuzz"

FUZZ_SECONDS="${1:-${FUZZ_SECONDS:-60}}"
FUZZ_SEED="${FUZZ_SEED:-0x710}"
DEFAULT_TARGETS="fuzz_escrow_create fuzz_escrow_lifecycle fuzz_fee_router fuzz_governance_state"
FUZZ_TARGETS="${FUZZ_TARGETS:-${DEFAULT_TARGETS}}"

if ! command -v cargo >/dev/null 2>&1; then
  echo "error: cargo not found in PATH" >&2
  exit 1
fi

if ! cargo fuzz --help >/dev/null 2>&1; then
  echo "error: cargo-fuzz is not installed (run: cargo install cargo-fuzz)" >&2
  exit 1
fi

if [ ! -d "${FUZZ_DIR}" ]; then
  echo "error: fuzz directory not found at ${FUZZ_DIR}" >&2
  exit 1
fi

cd "${FUZZ_DIR}"

# Reproducibly generate corpus regression seeds if none are checked in.
CORPUS_ROOT="${FUZZ_DIR}/corpus"
mkdir -p "${CORPUS_ROOT}"

status=0
for target in ${FUZZ_TARGETS}; do
  if [ ! -f "${FUZZ_DIR}/fuzz_targets/${target}.rs" ]; then
    echo "skip: target ${target} not found" >&2
    continue
  fi

  corpus_dir="${CORPUS_ROOT}/${target}"
  mkdir -p "${corpus_dir}"

  # Seed the corpus deterministically so runs are reproducible in CI.
  if [ -z "$(ls -A "${corpus_dir}" 2>/dev/null)" ]; then
    printf '\x00' > "${corpus_dir}/seed_zero"
    printf '\xff\xff\xff\xff\xff\xff\xff\xff' > "${corpus_dir}/seed_max"
  fi

  echo "==> fuzzing ${target} for ${FUZZ_SECONDS}s (seed=${FUZZ_SEED})"
  if ! cargo fuzz run "${target}" "${corpus_dir}" -- \
      -max_total_time="${FUZZ_SECONDS}" \
      -seed="${FUZZ_SEED}" \
      -rss_limit_mb=2048 \
      -print_final_stats=1; then
    echo "FAIL: ${target} panicked or breached an invariant" >&2
    status=1
  fi
done

if [ "${status}" -ne 0 ]; then
  echo "fuzz smoke failed" >&2
  exit "${status}"
fi

echo "fuzz smoke passed for: ${FUZZ_TARGETS}"
