#!/usr/bin/env bash
set -euo pipefail
# A caller may invoke this script through `bash -x`; tracing must be disabled
# before any credential is read, copied, or exported.
{ set +x; } 2>/dev/null

launcher_qwen_key="${QWEN_TOKEN_PLAN_CN_API_KEY:-}"
launcher_deepseek_key="${DEEPSEEK_API_KEY:-}"
unset QWEN_TOKEN_PLAN_CN_API_KEY DEEPSEEK_API_KEY

# Opt-in real-model launcher. The deterministic acceptance launcher remains
# provider-free; this wrapper activates an explicitly selected model profile.

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
orchestrator="$repo_dir/scripts/validate_dsh_isaac_navigation.sh"
enable_actuation=false
state_dir="${CLAWSPINE_AI_STATE_DIR:-$HOME/.local/state/clawspine/g1-ai}"
dry_run=false
provider=qwen
declare -a forwarded=()

usage() {
  cat <<'EOF'
Usage: scripts/launch_dsh_isaac_ai.sh [options]

Starts Isaac/LeggedLab and DeepSeek Harness with an opt-in real-model profile.
Every semantic model role -- reasoning (Mission Agent/Operator), fast-safety
(Safeguard), maintenance and vision -- binds to the selected provider/model.
The default is DashScope qwen3.6-27b; --provider deepseek selects the official
deepseek-flash (DeepSeek V4.1 Flash) native text+image route with thinking off.

AI options:
  --provider qwen|deepseek  Model deployment (default: qwen).
  --enable-actuation        Enable the unique watchdog authority. Without this
                            flag the launcher is strictly shadow/read-only.
  --state-dir PATH          Persistent DSH sessions and Mission Store directory
                            (default: ~/.local/state/clawspine/g1-ai).
  -h, --help                Show this help.

Common Isaac/DSH options passed through unchanged:
  --headless                Do not show a local Isaac window.
  --env office|simple_room|clear_room|/absolute/scene.usd
  --display DISPLAY         Local GUI display (default: current DISPLAY or :1).
  --port PORT               DSH Web port; 0 chooses an ephemeral port.
  --log-dir PATH            New/empty per-run log directory.
  --ros-domain-id ID        Isolated ROS domain.
  --checkpoint PATH         Explicit G1 model checkpoint.
  --conda-env NAME          Isaac environment (default: claw).
  --legged-lab-dir PATH     Explicit LeggedLab checkout.
  --no-browser              Do not open the DSH URL automatically.
  --ci                      Headless readiness/cleanup smoke; do not wait.
  --preflight-only          Run host and live provider canaries, then exit.
  --dry-run                 Print the plan without requiring a credential.

Credential policy:
  Export QWEN_TOKEN_PLAN_CN_API_KEY (qwen) or DEEPSEEK_API_KEY (deepseek), or
  use ~/.config/clawspine/deepseek.env (owner-only; DeepSeek fallback), or
  run from a TTY and enter it at the hidden prompt. CLAWSPINE_DEEPSEEK_ENV_FILE
  overrides that private environment path. The credential is never
  accepted as a CLI argument and is
  never written to YAML, the persistent state directory, or logs.

Safety:
  --enable-actuation is rejected unless the selected model's live tool
  safety_verdict canary completes within the 10000ms startup canary budget.
  That one-time cloud round trip is not the ongoing liveness path: the
  asynchronous Safety HR heartbeat keeps its own ~100ms/1000ms budget at run
  time. The LLM is not synchronously invoked for each actuator command.
EOF
}

require_value() {
  local option="$1"
  local value="${2:-}"
  if [[ -z "$value" || "$value" == --* ]]; then
    echo "clawspine AI launcher: $option requires a value" >&2
    exit 64
  fi
}

while (($# > 0)); do
  case "$1" in
    --provider)
      require_value "$1" "${2:-}"
      case "$2" in
        qwen|deepseek) provider="$2" ;;
        *) echo "clawspine AI launcher: --provider must be qwen or deepseek" >&2; exit 64 ;;
      esac
      shift 2
      ;;
    --enable-actuation)
      enable_actuation=true
      shift
      ;;
    --state-dir)
      require_value "$1" "${2:-}"
      state_dir="$2"
      shift 2
      ;;
    --api-key|--api-key=*|--key|--key=*|--token|--token=*|--credential|--credential=*)
      echo "clawspine AI launcher: credentials are never accepted on the command line" >&2
      exit 64
      ;;
    --dry-run)
      dry_run=true
      forwarded+=("$1")
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    # pnpm forwards its conventional delimiter to lifecycle scripts. Consume
    # it and continue through this same parser so wrapper-owned options retain
    # identical semantics on either side of `--`.
    --)
      shift
      ;;
    *)
      forwarded+=("$1")
      if [[ "$1" == --goal || "$1" == --goal-x || "$1" == --goal-y \
        || "$1" == --goal-turn || "$1" == --env || "$1" == --log-dir \
        || "$1" == --ros-domain-id || "$1" == --port \
        || "$1" == --legged-lab-dir || "$1" == --checkpoint \
        || "$1" == --conda-env || "$1" == --display \
        || "$1" == --isaac-timeout || "$1" == --dsh-timeout \
        || "$1" == --validation-timeout ]]; then
        require_value "$1" "${2:-}"
        forwarded+=("$2")
        shift 2
      else
        shift
      fi
      ;;
  esac
done

if [[ "$provider" == deepseek ]]; then
  launcher_key_env=DEEPSEEK_API_KEY
  launcher_api_key="$launcher_deepseek_key"
else
  launcher_key_env=QWEN_TOKEN_PLAN_CN_API_KEY
  launcher_api_key="$launcher_qwen_key"
fi
launcher_qwen_key=""
launcher_deepseek_key=""

[[ -x "$orchestrator" ]] || {
  echo "clawspine AI launcher: missing executable orchestrator: $orchestrator" >&2
  exit 69
}

state_dir="$(realpath -m -- "$state_dir")"
if [[ "$dry_run" != true && "$provider" == deepseek && -z "$launcher_api_key" ]]; then
  launcher_credential_file="${CLAWSPINE_DEEPSEEK_ENV_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/clawspine/deepseek.env}"
  if [[ -e "$launcher_credential_file" || -L "$launcher_credential_file" ]]; then
    launcher_api_key="$(CLAWSPINE_DEEPSEEK_ENV_FILE="$launcher_credential_file" node "$repo_dir/scripts/ai/credentials.mjs" read)" || exit 73
  fi
fi
if [[ "$dry_run" != true && -z "$launcher_api_key" ]]; then
  if [[ -t 0 ]]; then
    IFS= read -r -s -p "$launcher_key_env: " launcher_api_key
    printf '\n' >&2
  else
    echo "clawspine AI launcher: $launcher_key_env is required (or use a TTY hidden prompt)" >&2
    exit 64
  fi
fi
if [[ "$dry_run" != true && -z "$launcher_api_key" ]]; then
  echo "clawspine AI launcher: $launcher_key_env must not be empty" >&2
  exit 64
fi
if [[ "$dry_run" != true ]] \
  && command -v pgrep >/dev/null 2>&1 \
  && pgrep -f '[l]egged_lab/scripts/play_ros[.]py' >/dev/null 2>&1; then
  echo "clawspine AI launcher: another LeggedLab play_ros process is running; stop it through its owning launcher first" >&2
  exit 75
fi

if [[ "$dry_run" != true ]]; then
  command -v flock >/dev/null 2>&1 || {
    echo "clawspine AI launcher: required command not found: flock" >&2
    exit 69
  }
  command -v setsid >/dev/null 2>&1 || {
    echo "clawspine AI launcher: required command not found: setsid" >&2
    exit 69
  }
  umask 077
  mkdir -p -- "$state_dir"
  [[ ! -L "$state_dir" && "$(stat -c '%u' "$state_dir")" == "$EUID" ]] || {
    echo "clawspine AI launcher: state directory has unsafe ownership: $state_dir" >&2
    exit 73
  }
  [[ -z "$(find "$state_dir" -maxdepth 0 -perm /022 -print -quit)" ]] || {
    echo "clawspine AI launcher: state directory must not be group/world writable: $state_dir" >&2
    exit 73
  }
  ai_state_lock="$state_dir/.clawspine-ai-launch.lock"
  if [[ -e "$ai_state_lock" || -L "$ai_state_lock" ]]; then
    [[ -f "$ai_state_lock" && ! -L "$ai_state_lock" \
      && "$(stat -c '%u' "$ai_state_lock")" == "$EUID" ]] || {
      echo "clawspine AI launcher: state lock has unsafe type or ownership: $ai_state_lock" >&2
      exit 73
    }
  else
    : >"$ai_state_lock"
  fi
  chmod 600 "$ai_state_lock"
fi

export CLAWSPINE_LAUNCH_KIND=ai
export CLAWSPINE_AI_PROVIDER="$provider"
export CLAWSPINE_AI_ENABLE_ACTUATION="$enable_actuation"
export CLAWSPINE_AI_STATE_DIR="$state_dir"
if [[ "$dry_run" == true ]]; then
  launcher_api_key=""
  exec "$orchestrator" "${forwarded[@]}"
fi

# `flock` is the sole lock owner for the complete orchestrator lifetime. Its
# --close mode removes the lock descriptor from the command before exec, so
# DSH, Isaac, xdg-open, and any browser descendants cannot prolong the lock.
# The lock holder runs in its own session: a terminal interrupt must reach the
# orchestrator via the wrapper, not kill flock and release authority ownership
# while the orchestrator is still cleaning up its detached children.
launcher_signal_dir="$(mktemp -d "$state_dir/.clawspine-ai-signals.XXXXXXXX")"
launcher_orchestrator_record="$launcher_signal_dir/orchestrator.pid"
launcher_pending_signal=""
launcher_forward_signal() {
  [[ -n "$launcher_pending_signal" && -r "$launcher_orchestrator_record" ]] || return 0
  local target_pid target_parent target_started target_stat
  local -a target_fields=()
  read -r target_pid target_parent target_started <"$launcher_orchestrator_record" || return 0
  [[ "$target_pid" =~ ^[0-9]+$ && "$target_pid" -gt 1 \
    && "$target_parent" =~ ^[0-9]+$ && "$target_started" =~ ^[0-9]+$ ]] || return 0
  [[ -r "/proc/$target_pid/stat" ]] || return 0
  target_stat="$(<"/proc/$target_pid/stat")"
  read -r -a target_fields <<<"${target_stat##*) }"
  # Match both parent and start time, never signal a recycled PID from a stale
  # handshake. The private handshake directory belongs to this launch only.
  [[ "${target_fields[1]:-}" == "$target_parent" \
    && "${target_fields[19]:-}" == "$target_started" ]] || return 0
  kill -s "$launcher_pending_signal" "$target_pid" 2>/dev/null || true
  launcher_pending_signal=""
}
launcher_request_stop() {
  launcher_pending_signal="$1"
  launcher_forward_signal
}
trap 'launcher_request_stop INT' INT
trap 'launcher_request_stop TERM' TERM
trap 'launcher_request_stop HUP' HUP
set +e
# `export` is a shell builtin: the credential is never placed in a process's
# argument vector, and only the selected credential reaches the orchestrator.
export "$launcher_key_env=$launcher_api_key"
CLAWSPINE_AI_LOCK_PATH="$ai_state_lock" \
  setsid --wait env --default-signal=INT,TERM,HUP,QUIT \
  flock -n -E 75 --close "$ai_state_lock" \
  bash -c '
    export CLAWSPINE_AI_LOCK_HOLDER_PID="$PPID"
    record="$1"
    shift
    process_stat="$(</proc/$$/stat)"
    read -r -a process_fields <<<"${process_stat##*) }"
    printf "%s %s %s\n" "$$" "$PPID" "${process_fields[19]}" >"$record"
    exec "$@"
  ' clawspine-ai-locked "$launcher_orchestrator_record" "$orchestrator" "${forwarded[@]}" <&0 &
launcher_supervisor_pid=$!
unset QWEN_TOKEN_PLAN_CN_API_KEY DEEPSEEK_API_KEY
launcher_api_key=""
# A stop can arrive between spawn and the PID handshake. Do not enter an
# indefinite wait before delivering that pending signal.
while [[ ! -s "$launcher_orchestrator_record" ]] \
  && kill -0 "$launcher_supervisor_pid" 2>/dev/null; do
  sleep 0.02
done
launcher_forward_signal
while true; do
  wait "$launcher_supervisor_pid"
  launcher_status=$?
  # Bash wait returns early when a trapped signal arrives. Keep the wrapper
  # and its PTY alive until flock has actually reaped the cleanup owner.
  kill -0 "$launcher_supervisor_pid" 2>/dev/null || break
  launcher_forward_signal
done
trap '' INT TERM HUP
rm -f -- "$launcher_orchestrator_record"
rmdir -- "$launcher_signal_dir"
set -e
if [[ $launcher_status -eq 75 ]]; then
  echo "clawspine AI launcher: another launch owns the persistent state: $state_dir" >&2
fi
exit "$launcher_status"
