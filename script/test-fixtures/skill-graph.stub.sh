#!/usr/bin/env bash
# A stand-in for the skill-graph CLI, used by the overlay step's tests.
#
# SG_FAKE_STATUS   the status line to report for SG_FAKE_RUNTIME
# SG_FAKE_RUNTIME  the runtime that is opted in; every other runtime
#                  reports itself as disabled
# SG_FAKE_LOG      where an "enable" call is recorded
# SG_FAKE_FAIL     when set, the enable call fails
set -euo pipefail

if [ "${1:-}" = "adapter" ] && [ "${2:-}" = "status" ]; then
  if [ "${3:-}" = "${SG_FAKE_RUNTIME:-}" ]; then
    printf '%s\n' "${SG_FAKE_STATUS:-}"
  else
    printf '%s\n' "${3:-} (--user): disabled — 0 entries in /x/settings.json"
  fi
  exit 0
fi

if [ "${1:-}" = "adapter" ] && [ "${2:-}" = "enable" ]; then
  printf 'enable %s via %s\n' "${3:-}" "$0" >> "${SG_FAKE_LOG:-/dev/null}"
  if [ -n "${SG_FAKE_FAIL:-}" ]; then
    echo "adapter enable failed" >&2
    exit 1
  fi
  exit 0
fi

exit 0
