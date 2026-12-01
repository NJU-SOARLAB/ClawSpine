#!/usr/bin/env bash
set -euo pipefail
# A caller may invoke this script through `bash -x`; tracing must be disabled
# before the delegate reads any credential.
{ set +x; } 2>/dev/null

# Operator-attended launch of the complete stack: Isaac Sim, the out-of-process
# actuator watchdog, DeepSeek Harness and the DSH Web UI.
#
# This launcher issues NO robot command. It brings every process up, prints the
# Web URL, and holds the session open until the operator presses Enter. Every
# motion the robot makes originates from the operator in the Web UI, so `--goal`
# and friends are rejected rather than quietly forwarded.

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
playground_dir="$(cd "$repo_dir/playground" && pwd 2>/dev/null || true)"
ai_launcher="$repo_dir/scripts/launch_dsh_isaac_ai.sh"

controller="cmd_vel"
shadow=false
free_gpu=true
dry_run=false
min_free_gpu_mib="${CLAWSPINE_STACK_MIN_FREE_GPU_MIB:-16384}"
sonic_deploy_dir="${CLAWSPINE_SONIC_DEPLOY_DIR:-$HOME/develop/GR00T-WholeBodyControl/gear_sonic_deploy}"
declare -a forwarded=()

# Read the route, model id and credential env name from the canary module rather
# than restating them: a preflight that can disagree with the authoritative
# canary is worse than no preflight.
resolve_model_route() {
  # The module path travels in the environment, never as argv[1]: the canary's
  # self-execution guard compares argv[1] to its own URL, so passing the path
  # positionally would run the live CLI canary instead of just reading its
  # constants.
  CLAWSPINE_CANARY_MODULE="$repo_dir/scripts/ai/qwen_openai_canary.mjs" \
  node --input-type=module -e '
    const module = await import(process.env.CLAWSPINE_CANARY_MODULE);
    for (const name of ["DASHSCOPE_QWEN_ENDPOINT", "DASHSCOPE_QWEN_MODEL", "QWEN_TOKEN_PLAN_KEY_ENV"]) {
      if (typeof module[name] !== "string" || module[name] === "") throw new Error(`missing export ${name}`);
      process.stdout.write(`${module[name]}\n`);
    }
  ' 2>/dev/null
}
if ! mapfile -t model_route < <(resolve_model_route) || ((${#model_route[@]} != 3)); then
  printf 'clawspine stack: cannot read the model route from scripts/ai/qwen_openai_canary.mjs\n' >&2
  exit 69
fi
model_endpoint="${model_route[0]}"
model_id="${model_route[1]}"
key_env="${model_route[2]}"

usage() {
  cat <<'EOF'
Usage: scripts/run_stack.sh [options]

Brings the whole ClawSpine stack up for hands-on operation and holds it there.
No robot command is issued by this script; you drive the robot from the Web UI.

  Isaac Sim (physics + G1)  ->  ROS 2 sensors  ->  ClawSpine platform plugin
  DSH Web UI  ->  Agent  ->  Safety gate  ->  arbitration  ->  watchdog  ->  Isaac

Options:
  --controller cmd_vel|sonic  Low-level controller (default cmd_vel).
                              `sonic` additionally requires a built NVIDIA GEAR
                              SONIC deployment; the preflight says what is missing.
  --shadow                    Read-only session: no watchdog actuator authority.
                              Commands are admitted, gated and logged but the
                              robot does not move.
  --headless                  Do not open the local Isaac window.
  --env NAME|PATH             Isaac scene (office, simple_room, or a .usd path).
  --port PORT                 DSH Web port; 0 requests an ephemeral port.
  --no-browser                Do not open the DSH URL automatically.
  --keep-gpu                  Do not unload resident Ollama models first.
  --min-free-gpu MIB          Required free VRAM before starting (default 16384).
  --sonic-deploy-dir PATH     SONIC deployment checkout.
  --state-dir PATH            Persistent DSH sessions + Mission Store directory.
  --dry-run                   Print the plan and every gate; start nothing.
  -h, --help                  Show this help.

Any other option is forwarded unchanged to scripts/launch_dsh_isaac_ai.sh.

Credential policy:
  Export QWEN_TOKEN_PLAN_CN_API_KEY, or run from a TTY and type it at the hidden
  prompt. It is never accepted as a command-line argument.

To stop: press Enter in this terminal. Cleanup stops DSH first, proves the
actuator publisher count returns to zero, then stops Isaac and the watchdog.
EOF
}

log() { printf 'clawspine stack: %s\n' "$*" >&2; }
fail() {
  printf 'clawspine stack: %s\n' "$1" >&2
  exit "${2:-1}"
}
# A gate that must stop a real launch but only reports during --dry-run, so the
# plan can name everything that is missing in one pass instead of one per run.
gate() {
  local code="$1" message="$2"
  if [[ "$dry_run" == true ]]; then
    log "WOULD FAIL: $message"
    return 1
  fi
  fail "$message" "$code"
}
require_value() {
  local option="$1" value="${2:-}"
  [[ -n "$value" && "$value" != --* ]] || fail "$option requires a value" 64
}

while (($# > 0)); do
  case "$1" in
    --controller)
      require_value "$1" "${2:-}"
      controller="$2"
      shift 2
      ;;
    --shadow) shadow=true; shift ;;
    --keep-gpu) free_gpu=false; shift ;;
    --min-free-gpu)
      require_value "$1" "${2:-}"
      min_free_gpu_mib="$2"
      shift 2
      ;;
    --sonic-deploy-dir)
      require_value "$1" "${2:-}"
      sonic_deploy_dir="$2"
      shift 2
      ;;
    --dry-run) dry_run=true; shift ;;
    -h|--help) usage; exit 0 ;;
    # This launcher exists so the operator is the only source of motion.
    --goal|--goal-x|--goal-y|--goal-turn)
      fail "$1 is not available here: run_stack.sh never issues a robot command; drive the robot from the Web UI (use scripts/validate_dsh_isaac_navigation.sh for the scripted acceptance run)" 64
      ;;
    --api-key|--api-key=*|--key|--key=*|--token|--token=*|--credential|--credential=*)
      fail "credentials are never accepted on the command line" 64
      ;;
    --enable-actuation)
      fail "actuator authority is on by default here; use --shadow to run read-only" 64
      ;;
    # pnpm forwards its conventional delimiter to lifecycle scripts.
    --) shift ;;
    *)
      forwarded+=("$1")
      case "$1" in
        --env|--log-dir|--ros-domain-id|--port|--legged-lab-dir|--checkpoint|\
        --conda-env|--display|--isaac-timeout|--dsh-timeout|--validation-timeout|\
        --state-dir|--robot-model-assets)
          require_value "$1" "${2:-}"
          forwarded+=("$2")
          shift 2
          ;;
        *) shift ;;
      esac
      ;;
  esac
done

[[ "$controller" == cmd_vel || "$controller" == sonic ]] \
  || fail "--controller must be cmd_vel or sonic" 64
[[ "$min_free_gpu_mib" =~ ^[0-9]+$ ]] || fail "--min-free-gpu must be an integer" 64
[[ -x "$ai_launcher" ]] || fail "missing executable launcher: $ai_launcher" 69
[[ -n "$playground_dir" ]] || fail "Playground sources not found under $repo_dir/playground" 69

# ── GPU ─────────────────────────────────────────────────────────────────────
# Isaac needs the memory an idle-but-resident LLM is holding. Unload models
# rather than stopping the daemon: Ollama reloads on its next request.
release_ollama() {
  command -v ollama >/dev/null 2>&1 || return 0
  local resident
  resident="$(ollama ps 2>/dev/null | awk 'NR>1 && NF {print $1}')" || return 0
  [[ -n "$resident" ]] || return 0
  local model
  while IFS= read -r model; do
    [[ -n "$model" ]] || continue
    log "unloading resident Ollama model from VRAM: $model"
    ollama stop "$model" >/dev/null 2>&1 || log "could not unload $model; continuing"
  done <<<"$resident"
  sleep 2
}

gpu_free_mib() {
  command -v nvidia-smi >/dev/null 2>&1 || { echo ""; return 0; }
  nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits 2>/dev/null \
    | awk 'NR==1 {print $1}'
}

check_gpu() {
  local free
  free="$(gpu_free_mib)"
  if [[ -z "$free" ]]; then
    log "WARNING: nvidia-smi unavailable; skipping the VRAM headroom gate"
    return 0
  fi
  log "free VRAM: ${free} MiB (required ${min_free_gpu_mib} MiB)"
  ((free >= min_free_gpu_mib)) || fail \
    "only ${free} MiB VRAM free; Isaac needs about ${min_free_gpu_mib} MiB. Free it (nvidia-smi shows the holders) or lower --min-free-gpu." 75
}

# ── preflight ───────────────────────────────────────────────────────────────
check_model_assets() {
  local root="$repo_dir/dashboard/assets"
  if [[ -f "$root/g1.urdf" && -d "$root/meshes" ]]; then
    log "Robot View 3D model assets: $root"
  else
    log "WARNING: no URDF at $root/g1.urdf; the 3D Robot View will render pose, point cloud and semantics without link geometry"
  fi
}

check_safeguard_endpoint() {
  # The real-AI launcher aborts if the model canary cannot run, and it does that
  # *after* the credential prompt. Probe first so the operator is not asked to
  # type a key into a launch that cannot succeed. This gate applies in --shadow
  # too: the canary runs before the authority decision, not after it.
  [[ -n "${QWEN_TOKEN_PLAN_CN_API_KEY:-}" ]] || {
    log "model route check deferred: no $key_env in the environment, so the delegate's hidden prompt owns it"
    return 0
  }
  command -v curl >/dev/null 2>&1 || return 0
  local response status http catalog
  # The assignment has to be the `if` condition: a bare assignment whose command
  # substitution fails trips `set -e` and would exit before this gate could say
  # anything at all.
  if response="$(curl -sS -m 10 -H "Authorization: Bearer $QWEN_TOKEN_PLAN_CN_API_KEY" \
    -w $'\n%{http_code}' "$model_endpoint/models" 2>/dev/null)"; then
    status=0
  else
    status=$?
  fi
  http="${response##*$'\n'}"
  catalog="${response%$'\n'*}"

  # A rejected credential is by far the most common failure and it is a wholly
  # different remedy from an unreachable endpoint, so do not blur them together.
  case "$http" in
    401|403)
      gate 69 "$model_endpoint rejected the credential in $key_env (HTTP $http). DashScope answered, so this is the key itself, not the network — check that the key belongs to this Model Studio endpoint and is not expired, then retry."
      return 1
      ;;
    2*) ;;
    *)
      gate 69 "$model_endpoint did not answer its model catalog within 10s (curl exit $status, HTTP ${http:-none}). The real-AI launch runs a live forced-tool $model_id canary there and fails closed without it — in --shadow as well. Restore that route, then retry."
      return 1
      ;;
  esac

  # The canary aborts on a missing model id; catching it here costs one request
  # instead of a credential prompt plus an Isaac boot.
  if [[ "$catalog" != *"\"$model_id\""* ]]; then
    gate 69 "$model_endpoint answered (HTTP $http) but its catalog does not list $model_id, which every semantic model role is bound to. Bind the roles to a model this key can reach (see packages/platform-g1-dsh-ai-bundle/cordis.patch.yml in the Playground), then retry."
    return 1
  fi
  log "model route ready: $model_endpoint lists $model_id (HTTP $http)"
}

check_sonic() {
  [[ "$controller" == sonic ]] || return 0
  local deploy binary=""
  deploy="$(realpath -e -- "$sonic_deploy_dir" 2>/dev/null || true)"
  [[ -n "$deploy" ]] \
    || { gate 69 "SONIC deployment checkout not found at $sonic_deploy_dir. Point --sonic-deploy-dir (or CLAWSPINE_SONIC_DEPLOY_DIR) at the gear_sonic_deploy checkout, then retry."; return 1; }
  for artifact in policy/release/model_encoder.onnx policy/release/model_decoder.onnx \
    policy/release/observation_config.yaml planner/target_vel; do
    [[ -e "$deploy/$artifact" ]] \
      || { gate 69 "SONIC artifact is missing: $deploy/$artifact. Download the nvidia/GEAR-SONIC release policy and planner data into that checkout (an LFS pointer counts as missing), then retry."; return 1; }
  done
  if [[ -d "$deploy/build" ]]; then
    binary="$(find "$deploy/build" -type f -name 'g1_deploy_onnx_ref' -perm -u+x -print -quit 2>/dev/null || true)"
  fi
  if [[ -z "$binary" ]]; then
    gate 69 "SONIC controller binary is not built: no executable g1_deploy_onnx_ref under $deploy/build. Build it there first (it needs TensorRT, the onnxruntime C++ SDK, msgpack and a ROS 2-enabled configuration), then start it in its own terminal with --input-type ros2. See ClawSpinePlayground/tools/sonic_isaac/README.md."
    return 1
  fi
  log "SONIC controller binary: $binary"
  log "start SONIC in its own terminal before commanding: cd $deploy && bash deploy.sh sim --input-type ros2"
}

check_isaac_env() {
  local conda_sh=""
  for candidate in "$HOME/miniforge3/etc/profile.d/conda.sh" \
    "$HOME/miniconda3/etc/profile.d/conda.sh" \
    "$HOME/anaconda3/etc/profile.d/conda.sh" \
    "$HOME/mambaforge/etc/profile.d/conda.sh" \
    /opt/conda/etc/profile.d/conda.sh; do
    [[ -r "$candidate" ]] && conda_sh="$candidate" && break
  done
  [[ -n "$conda_sh" ]] || { log "WARNING: no conda profile found; the delegate re-checks this"; return 0; }
  local modules="torch legged_lab isaaclab"
  [[ "$controller" == sonic ]] && modules="$modules unitree_sdk2py"
  # shellcheck disable=SC1090
  if bash -c '
    set -euo pipefail
    . "$1"
    conda activate "${CLAWSPINE_STACK_CONDA_ENV:-claw}"
    python - "$2" <<"PY"
import importlib, sys
missing = [name for name in sys.argv[1].split() if not importlib.util.find_spec(name)]
if missing:
    sys.stderr.write("missing: " + " ".join(missing) + "\n")
    raise SystemExit(1)
PY
  ' _ "$conda_sh" "$modules" 2>/dev/null; then
    log "Isaac environment provides: $modules"
  else
    fail "the Isaac conda environment is missing one of: $modules (needed for --controller $controller)" 69
  fi
}

# ── plan ────────────────────────────────────────────────────────────────────
authority=$([[ "$shadow" == true ]] && echo "shadow (read-only)" || echo "watchdog actuator authority")
cat >&2 <<EOF

ClawSpine full-stack operator launch
  controller:     $controller
  authority:      $authority
  Isaac window:   $(printf '%s' "${forwarded[*]}" | grep -q -- '--headless' && echo "headless" || echo "visible")
  commands:       none injected — you issue every command from the Web UI
  stop:           press Enter in this terminal

EOF

declare -a delegate=(--controller "$controller")
[[ "$shadow" == true ]] || delegate+=(--enable-actuation)

if [[ "$dry_run" == true ]]; then
  check_model_assets
  check_sonic || true
  log "dry run: no GPU is freed, no preflight network call is made, nothing starts"
  exec "$ai_launcher" --dry-run "${delegate[@]}" "${forwarded[@]+"${forwarded[@]}"}"
fi

[[ "$free_gpu" == true ]] && release_ollama
check_gpu
check_model_assets
check_isaac_env
check_sonic
check_safeguard_endpoint

log "delegating to launch_dsh_isaac_ai.sh ${delegate[*]}"
exec "$ai_launcher" "${delegate[@]}" "${forwarded[@]+"${forwarded[@]}"}"
