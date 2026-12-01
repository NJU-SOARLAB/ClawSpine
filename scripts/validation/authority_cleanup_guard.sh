#!/usr/bin/env bash

# Shared, dependency-free process primitives for the fail-closed cleanup path.
# This file is sourced by the launcher and exercised directly by deterministic
# tests; it intentionally does not change the caller's shell options.

clawspine_process_is_running() {
  local pid="${1:-}"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1

  # kill -0 also succeeds for an unreaped zombie. Treat a zombie guard as an
  # exited guard so cleanup never waits for a timeout after authority drift.
  if [[ -r "/proc/$pid/stat" ]]; then
    local process_state
    process_state="$(awk '{ print $3 }' "/proc/$pid/stat" 2>/dev/null || true)"
    [[ "$process_state" != Z ]] || return 1
  fi
}

clawspine_signal_managed_groups() {
  local pid pgid
  while (($# >= 2)); do
    pid="$1"
    pgid="$2"
    shift 2
    [[ "$pid" =~ ^[0-9]+$ && "$pgid" =~ ^[0-9]+$ ]] || continue
    if clawspine_process_is_running "$pid"; then
      kill -TERM -- "-$pgid" 2>/dev/null || true
    fi
  done
}

# Return 0 while the authority guard is live. Once it exits, send SIGTERM to
# every supplied PID/PGID pair without waiting between targets, then return 125.
# The caller records the failure and performs bounded reaping; the watchdog is
# deliberately never supplied and therefore remains the last authority down.
clawspine_abort_groups_if_guard_exited() {
  local guard_pid="${1:-}"
  shift || true
  clawspine_process_is_running "$guard_pid" && return 0
  clawspine_signal_managed_groups "$@"
  return 125
}
