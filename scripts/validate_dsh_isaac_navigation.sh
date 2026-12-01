#!/usr/bin/env bash
set -euo pipefail
# Never allow an inherited `bash -x` to expose the model credential while this
# script snapshots or re-exports it for the two explicitly authorized children.
{ set +x; } 2>/dev/null

# One-shot, simulation-only acceptance orchestration for the final TypeScript
# authority path:
#
#   Isaac/LeggedLab -> G1 ROS topics -> out-of-process watchdog -> DSH + G1
#   validation overlay -> structured navigation result -> zero + stand cleanup
#
# This script composes the current TypeScript platform directly. It does not
# start a second Agent host, Python Agent core, or path planner.

launch_kind="${CLAWSPINE_LAUNCH_KIND:-validation}"
if [[ "$launch_kind" != validation && "$launch_kind" != ai ]]; then
  echo "clawspine validation: unsupported internal launch kind '$launch_kind'" >&2
  exit 64
fi
ai_enable_actuation="${CLAWSPINE_AI_ENABLE_ACTUATION:-false}"
if [[ "$ai_enable_actuation" != true && "$ai_enable_actuation" != false ]]; then
  echo "clawspine validation: CLAWSPINE_AI_ENABLE_ACTUATION must be true or false" >&2
  exit 64
fi
ai_api_key=""
ai_provider="${CLAWSPINE_AI_PROVIDER:-qwen}"
case "$ai_provider" in
  qwen)
    ai_key_env=QWEN_TOKEN_PLAN_CN_API_KEY
    ai_route=dashscope-qwen
    ai_model=qwen3.6-27b
    ai_endpoint=https://dashscope.aliyuncs.com/compatible-mode/v1
    ;;
  deepseek)
    ai_key_env=DEEPSEEK_API_KEY
    ai_route=deepseek-official
    ai_model=deepseek-flash
    ai_endpoint=https://api.deepseek.com
    ;;
  *) echo "clawspine validation: unsupported AI provider" >&2; exit 64 ;;
esac
if [[ "$launch_kind" == ai ]]; then
  ai_api_key="${!ai_key_env:-}"
  # Do not let Isaac, the watchdog, build tools, or profile installers inherit
  # the model credential. It is re-exported only for the canary and DSH child.
fi
# Neither model credential belongs in a validation, build, Isaac, or watchdog
# process. Only the selected one is restored for the canary and DSH child.
unset QWEN_TOKEN_PLAN_CN_API_KEY DEEPSEEK_API_KEY
# Resolve paths only after stripping credentials: even a short-lived dirname
# process must not inherit a model key before the explicitly scoped children.
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dev_dir="$(dirname "$repo_dir")"
playground_dir="${CLAWSPINE_PLAYGROUND_DIR:-$repo_dir/playground}"
ros_probe="$repo_dir/scripts/validation/ros_probe.py"
result_state="$repo_dir/scripts/validation/result_state.mjs"
authority_cleanup_guard="$repo_dir/scripts/validation/authority_cleanup_guard.sh"
[[ -r "$authority_cleanup_guard" ]] || {
  echo "clawspine validation: missing authority cleanup guard helper" >&2
  exit 69
}
# shellcheck source=scripts/validation/authority_cleanup_guard.sh
source "$authority_cleanup_guard"
pinned_tool_bin="$repo_dir/scripts/dsh-bin"
# Root workspace lifecycle scripts invoke `pnpm` by name. Keep those nested
# calls on the exact repository-pinned Corepack version even on hosts that do
# not install a global pnpm shim.
export PATH="$pinned_tool_bin:${PATH:-/usr/bin:/bin}"
# Keep Harness and its native persistence helpers on Node's physical module
# graph. Only rclnodejs needs a profile-local lookup anchor, supplied below.
runtime_node_options="${NODE_OPTIONS:-}"
runtime_node_options="${runtime_node_options//--preserve-symlinks-main/}"
runtime_node_options="${runtime_node_options//--preserve-symlinks/}"
export NODE_OPTIONS="$runtime_node_options"

dry_run=false
ci_mode=false
preflight_only=false
no_browser=false
skip_gpu_check=false
headless=false
environment="office"
log_dir=""
goal_x="0.5"
goal_y="0"
goal_turn="30"
ros_domain_id=""
port="0"
conda_env="claw"
legged_lab_dir="${LEGGED_LAB_DIR:-}"
checkpoint_path="${CLAWSPINE_G1_CHECKPOINT:-}"
golden_checkpoint_relative="logs/g1_flat/2026-02-28_04-28-44/model_3100.pt"
golden_checkpoint_sha256="30e9e8621adca56c902d3c44f1e94cc6c678cf3ed215e86f2f929a8af19177bc"
checkpoint_run=""
checkpoint_file=""
checkpoint_iteration=""
checkpoint_sha256=""
checkpoint_bytes=""
checkpoint_is_golden=false
display_value="${DISPLAY:-:1}"
# Robot View 3D link geometry. The default is this repository's G1 description
# and meshes; the route serves it read-only over loopback.
robot_model_root="${CLAWSPINE_G1_MODEL_ASSETS:-$repo_dir/dashboard/assets}"
point_cloud="${CLAWSPINE_G1_POINT_CLOUD:-true}"
# Low-level controller for this run. `cmd_vel` is the LeggedLab velocity policy
# acceptance path; `sonic` puts NVIDIA GEAR SONIC in the loop behind the Unitree
# DDS contract. Exactly one owns the actuator surface.
controller="${CLAWSPINE_G1_CONTROLLER:-cmd_vel}"
sonic_deploy_dir="${CLAWSPINE_SONIC_DEPLOY_DIR:-$HOME/develop/GR00T-WholeBodyControl/gear_sonic_deploy}"
sonic_runner_ready_file=""
isaac_timeout="300"
validation_timeout="240"
dsh_timeout="120"
watchdog_timeout_ms="1000"

usage() {
  cat <<'EOF'
Usage: scripts/validate_dsh_isaac_navigation.sh [options]

Runs the isolated Isaac -> ROS 2 -> G1 watchdog -> DeepSeek Harness navigation
acceptance path. DeepSeek Harness is only the provider-neutral Agent framework;
the validation overlay does not enable a DeepSeek model route.

Options:
  --dry-run                 Print the validated execution plan; start nothing.
  --ci                      Headless, non-interactive mode (implies --no-browser).
  --preflight-only          Check host prerequisites, then stop before build/start.
  --no-browser              Do not open the DSH Web URL.
  --skip-gpu-check          Skip nvidia-smi and Torch CUDA checks.
  --headless                Pass --headless to Isaac/LeggedLab.
  --goal X,Y,TURN_DEG       Body-relative navigation goal (default 0.5,0,30).
  --goal-x METERS           Body-relative forward component.
  --goal-y METERS           Body-relative lateral component.
  --goal-turn DEGREES       Relative turn after walking.
  --env NAME_OR_USD         office, simple_room, clear_room, or an absolute USD path.
  --log-dir PATH            New/empty run directory for logs and JSON results.
  --ros-domain-id ID        Isolated ROS domain (default: PID-derived 80..180).
  --port PORT               DSH Web port; 0 requests an ephemeral port (default).
  --legged-lab-dir PATH     LeggedLab checkout containing play_ros.py.
  --controller KIND         Low-level controller: cmd_vel (default, LeggedLab
                            velocity policy) or sonic (NVIDIA GEAR SONIC).
  --sonic-deploy-dir DIR    gear_sonic_deploy checkout used by --controller sonic.
  --robot-model-assets DIR  Robot View 3D model root (URDF + meshes).
                            Default: <repo>/dashboard/assets
  --no-robot-model          Run without 3D link geometry in the Robot View.
  --no-point-cloud          Do not project or publish the depth point cloud.
  --checkpoint PATH         Explicit G1 model checkpoint. Defaults to the
                            model_3100.pt artifact used by the golden GPU run.
  --conda-env NAME          Isaac conda environment (default: claw).
  --display DISPLAY         DISPLAY for non-headless Isaac (default: $DISPLAY or :1).
  --isaac-timeout SEC       Seven-topic readiness timeout (default: 300).
  --dsh-timeout SEC         DSH Web readiness timeout (default: 120).
  --validation-timeout SEC  Structured terminal-result timeout (default: 240).
  -h, --help                Show this help.

Artifacts:
  run.json                  Immutable run inputs and current orchestration state.
  validation-result.json    Structured result emitted by the validation plugin.
  result.json               Final normalized acceptance result.
  *.log                     One log per managed process plus orchestrator.log.
EOF
}

require_value() {
  local option="$1"
  local value="${2:-}"
  if [[ -z "$value" || "$value" == --* ]]; then
    echo "clawspine validation: $option requires a value" >&2
    exit 64
  fi
}

while (($# > 0)); do
  case "$1" in
    # pnpm 11 forwards the conventional argument delimiter to shell scripts.
    # Accept it so both `pnpm run validate:isaac --dry-run` and
    # `pnpm run validate:isaac -- --dry-run` behave identically.
    --) shift ;;
    --dry-run) dry_run=true; shift ;;
    --ci) ci_mode=true; shift ;;
    --preflight-only) preflight_only=true; shift ;;
    --no-browser) no_browser=true; shift ;;
    --skip-gpu-check) skip_gpu_check=true; shift ;;
    --headless) headless=true; shift ;;
    --goal)
      require_value "$1" "${2:-}"
      IFS=',' read -r goal_x goal_y goal_turn extra <<<"$2"
      if [[ -n "${extra:-}" || -z "$goal_x" || -z "$goal_y" || -z "$goal_turn" ]]; then
        echo "clawspine validation: --goal must be X,Y,TURN_DEG" >&2
        exit 64
      fi
      shift 2
      ;;
    --goal-x) require_value "$1" "${2:-}"; goal_x="$2"; shift 2 ;;
    --goal-y) require_value "$1" "${2:-}"; goal_y="$2"; shift 2 ;;
    --goal-turn) require_value "$1" "${2:-}"; goal_turn="$2"; shift 2 ;;
    --env) require_value "$1" "${2:-}"; environment="$2"; shift 2 ;;
    --log-dir) require_value "$1" "${2:-}"; log_dir="$2"; shift 2 ;;
    --ros-domain-id) require_value "$1" "${2:-}"; ros_domain_id="$2"; shift 2 ;;
    --port) require_value "$1" "${2:-}"; port="$2"; shift 2 ;;
    --legged-lab-dir) require_value "$1" "${2:-}"; legged_lab_dir="$2"; shift 2 ;;
    --checkpoint) require_value "$1" "${2:-}"; checkpoint_path="$2"; shift 2 ;;
    --conda-env) require_value "$1" "${2:-}"; conda_env="$2"; shift 2 ;;
    --robot-model-assets) require_value "$1" "${2:-}"; robot_model_root="$2"; shift 2 ;;
    --no-robot-model) robot_model_root=""; shift ;;
    --no-point-cloud) point_cloud=false; shift ;;
    --controller)
      require_value "$1" "${2:-}"
      case "$2" in
        cmd_vel|sonic) controller="$2" ;;
        *) echo "clawspine validation: --controller must be cmd_vel or sonic" >&2; exit 64 ;;
      esac
      shift 2
      ;;
    --sonic-deploy-dir) require_value "$1" "${2:-}"; sonic_deploy_dir="$2"; shift 2 ;;
    --display) require_value "$1" "${2:-}"; display_value="$2"; shift 2 ;;
    --isaac-timeout) require_value "$1" "${2:-}"; isaac_timeout="$2"; shift 2 ;;
    --dsh-timeout) require_value "$1" "${2:-}"; dsh_timeout="$2"; shift 2 ;;
    --validation-timeout) require_value "$1" "${2:-}"; validation_timeout="$2"; shift 2 ;;
    --api-key|--api-key=*|--key|--key=*|--token|--token=*|--credential|--credential=*)
      echo "clawspine validation: credentials are never accepted on the command line" >&2
      exit 64
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "clawspine validation: unknown option '$1'" >&2; usage >&2; exit 64 ;;
  esac
done

if [[ "$ci_mode" == true ]]; then
  headless=true
  no_browser=true
fi

is_number() {
  [[ "$1" =~ ^[-+]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][-+]?[0-9]+)?$ ]]
}

is_positive_number() {
  is_number "$1" && awk -v value="$1" 'BEGIN { exit !(value > 0) }'
}

for value_name in goal_x goal_y goal_turn; do
  if ! is_number "${!value_name}"; then
    echo "clawspine validation: $value_name must be a finite number" >&2
    exit 64
  fi
done
for timeout_name in isaac_timeout dsh_timeout validation_timeout; do
  if ! is_positive_number "${!timeout_name}"; then
    echo "clawspine validation: $timeout_name must be positive" >&2
    exit 64
  fi
done
if [[ ! "$port" =~ ^[0-9]+$ ]] || ((port < 0 || port > 65535)); then
  echo "clawspine validation: --port must be an integer from 0 to 65535" >&2
  exit 64
fi
if [[ -z "$ros_domain_id" ]]; then
  ros_domain_id=$((80 + ($$ % 101)))
fi
if [[ ! "$ros_domain_id" =~ ^[0-9]+$ ]] || ((ros_domain_id < 0 || ros_domain_id > 232)); then
  echo "clawspine validation: --ros-domain-id must be an integer from 0 to 232" >&2
  exit 64
fi

# This validator is intentionally bounded even though the lower-level G1 tools
# expose wider platform limits. The acceptance goal is not an operator escape
# hatch for an unbounded physical command.
if ! awk -v x="$goal_x" -v y="$goal_y" -v turn="$goal_turn" 'BEGIN {
  distance = sqrt(x*x + y*y)
  translationIsMeasurable = distance == 0 || distance >= 0.10
  exit !(translationIsMeasurable && distance <= 0.75 && turn >= -45 && turn <= 45)
}'; then
  echo "clawspine validation: goal exceeds acceptance bounds (distance 0 or 0.10..0.75m, |turn| <= 45deg)" >&2
  exit 64
fi

resolve_environment() {
  local assets_dir="${ISAAC_ASSETS_DIR:-$HOME/isaacsim_assets/Assets}"
  case "$environment" in
    clear_room)
      printf '%s\n' "$playground_dir/test/fixtures/clear-navigation-room.usda"
      ;;
    office)
      printf '%s\n' "$assets_dir/Isaac/5.1/Isaac/Environments/Office/office.usd"
      ;;
    simple_room)
      # Isaac Sim 5.1 includes both the version and Isaac path components.
      printf '%s\n' "$assets_dir/Isaac/5.1/Isaac/Environments/Simple_Room/simple_room.usd"
      ;;
    *.usd|*.usda)
      if [[ "$environment" = /* ]]; then
        printf '%s\n' "$environment"
      else
        realpath -m -- "$environment"
      fi
      ;;
    *)
      echo "clawspine validation: unknown environment '$environment'" >&2
      exit 64
      ;;
  esac
}

environment_usd="$(resolve_environment)"
if [[ -z "$log_dir" ]]; then
  run_stamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
  if [[ "$launch_kind" == ai ]]; then
    log_dir="${TMPDIR:-/tmp}/clawspine-g1-ai/$run_stamp"
  else
    log_dir="${TMPDIR:-/tmp}/clawspine-validation/$run_stamp"
  fi
else
  log_dir="$(realpath -m -- "$log_dir")"
fi
run_id="isaac-g1-$(date -u +%Y%m%dT%H%M%SZ)-$$"
if [[ "$launch_kind" == ai ]]; then
  ai_state_dir="$(realpath -m -- "${CLAWSPINE_AI_STATE_DIR:-$HOME/.local/state/clawspine/g1-ai}")"
  if [[ "$dry_run" != true ]]; then
    ai_lock_path="$(realpath -m -- "${CLAWSPINE_AI_LOCK_PATH:-/missing}")"
    ai_lock_holder_pid="${CLAWSPINE_AI_LOCK_HOLDER_PID:-}"
    [[ "$ai_lock_path" == "$ai_state_dir/.clawspine-ai-launch.lock" \
      && "$ai_lock_holder_pid" =~ ^[0-9]+$ \
      && "$PPID" == "$ai_lock_holder_pid" ]] \
      || { echo "clawspine validation: real-AI launch requires the wrapper-owned state lock" >&2; exit 75; }
    ai_lock_held=false
    for ai_lock_holder_fd in "/proc/$ai_lock_holder_pid/fd/"*; do
      [[ "$(readlink -f -- "$ai_lock_holder_fd" 2>/dev/null || true)" == "$ai_lock_path" ]] \
        && ai_lock_held=true
    done
    [[ "$ai_lock_held" == true ]] \
      || { echo "clawspine validation: wrapper lock holder does not own the canonical state lock" >&2; exit 75; }
    for inherited_fd in "/proc/$$/fd/"*; do
      [[ "$(readlink -f -- "$inherited_fd" 2>/dev/null || true)" != "$ai_lock_path" ]] \
        || { echo "clawspine validation: state lock descriptor leaked into orchestrator" >&2; exit 75; }
    done
    # The verified holder remains our parent for the session. Do not propagate
    # lock metadata to any managed or unmanaged child.
    unset CLAWSPINE_AI_LOCK_PATH CLAWSPINE_AI_LOCK_HOLDER_PID
  fi
  dsh_home="$ai_state_dir/dsh-home"
  profile="clawspine-g1-ai"
else
  dsh_home="$log_dir/dsh-home"
  profile="clawspine-validation"
fi
profile_dir="$dsh_home/profiles/$profile"
run_file="$log_dir/run.json"
validation_result_file="$log_dir/validation-result.json"
final_result_file="$log_dir/result.json"
topics_file="$log_dir/ros-topics.json"
publishers_before_file="$log_dir/publishers-before.json"
publishers_watchdog_file="$log_dir/publishers-watchdog.json"
publishers_dsh_file="$log_dir/publishers-dsh.json"
odom_end_file="$log_dir/odom-end.json"
safe_stop_file="$log_dir/safe-stop.json"
safe_stop_ready_file="$log_dir/safe-stop-ready.json"
authority_guard_file="$log_dir/authority-guard.json"
authority_guard_ready_file="$log_dir/authority-guard-ready.json"
publishers_cleanup_file="$log_dir/publishers-cleanup.json"
watchdog_socket="/tmp/clawspine-g1-$([[ "$launch_kind" == ai ]] && printf ai || printf validation)-$$.sock"

print_plan() {
  if [[ "$launch_kind" == ai ]]; then
    cat <<EOF
ClawSpine real-AI DSH + Isaac launch plan
  authority mode:   $([[ "$ai_enable_actuation" == true ]] && echo watchdog || echo shadow)
  repository:       $repo_dir
  playground:       $playground_dir
  persistent state: $ai_state_dir
  DSH_HOME:         $dsh_home
  profile:          $profile
  ROS_DOMAIN_ID:    $ros_domain_id
  environment:      $environment_usd
  controller:       $controller
  low-level policy: $([[ "$controller" == sonic ]] && printf '%s/policy/release' "$sonic_deploy_dir" || printf '%s' "${checkpoint_path:-$golden_checkpoint_relative (relative to LeggedLab)}")
  logs:             $log_dir
  credential:       $ai_key_env (environment/hidden prompt only)

Model mapping (one selected OpenAI-compatible route, one model):
  provider  $ai_route  $ai_endpoint
  model     $ai_model     declared text+image
  roles     reasoning (Mission Agent/Operator), fast-safety (Safeguard),
            maintenance, vision -- all bound to that one model

Ordered gates (no processes are started in --dry-run):
  1. host/GPU/ROS/checkpoint preflight
  2. selected-provider exact-model and tool canaries (DeepSeek also image+tool)
  3. build workspaces and compose a launcher-owned persistent DSH profile
  4. start Isaac and receive all seven G1 sensor topics
  5. prove zero actuator publishers before DSH
EOF
    if [[ "$ai_enable_actuation" == true ]]; then
      cat <<'EOF'
  6. require Safe-model HR liveness canary <= 10000ms, then start the unique watchdog
  7. start DSH; continuously require the watchdog publisher GIDs to remain unchanged
  8. on exit: observe zero Twist + exact 29-joint stand, then stop Isaac/watchdog
EOF
    else
      cat <<'EOF'
  6. start DSH in shadow mode; continuously require zero actuator publishers
  7. on exit: stop DSH and Isaac, then prove actuator publisher count is zero
EOF
    fi
    cat <<'EOF'

Explicit exclusions: deterministic validation provider, Python bridge,
legacy Agent core, iPlanner, OpenClaw. No credential is written to YAML/logs.
EOF
    return 0
  fi
  cat <<EOF
ClawSpine DSH + Isaac navigation validation plan
  mode:             $([[ "$ci_mode" == true ]] && echo ci || echo interactive)
  repository:       $repo_dir
  playground:       $playground_dir
  isolated DSH_HOME:$dsh_home
  profile:          $profile
  ROS_DOMAIN_ID:    $ros_domain_id
  environment:      $environment_usd
  goal:             walk{x=$goal_x,y=$goal_y}, turn{angle=$goal_turn deg}
  controller:       $controller$([[ "$controller" == sonic ]] && printf ' (NVIDIA GEAR SONIC whole-body controller)')
  actuator surface: $([[ "$controller" == sonic ]] && printf 'ControlPolicy/upper_body_pose' || printf '/g1/cmd_vel and /g1/joint_cmd')
  low-level policy: $([[ "$controller" == sonic ]] && printf '%s/policy/release' "$sonic_deploy_dir" || printf '%s' "${checkpoint_path:-$golden_checkpoint_relative (relative to LeggedLab)}")
  logs:             $log_dir

Ordered gates (no processes are started in --dry-run):
  1. preflight Node 24, pnpm 11.7, ROS Humble, conda/$conda_env,
     LeggedLab, GPU, rclnodejs 2.1.1$([[ "$controller" == sonic ]] && printf ',\n     and the SONIC policy/planner artifacts')
  2. build both workspaces; bootstrap isolated main DSH bundle
  3. install G1 and validation bundles into the isolated profile
  4. $([[ "$controller" == sonic ]] && printf 'start Isaac behind the Unitree DDS contract (sonic_isaac runner);
     the SONIC deployment binary is started separately and owns the policy' || printf 'start Isaac/LeggedLab in its own process group (--camera --real-time)')
  5. receive all seven G1 sensor topics
  6. require zero publishers on $([[ "$controller" == sonic ]] && printf 'ControlPolicy/upper_body_pose' || printf '/g1/cmd_vel and /g1/joint_cmd')
  7. start the out-of-process G1 watchdog (--controller $controller) and require one unique publisher
  8. start DSH Web + G1 validation overlay; publisher GIDs must remain unchanged
  9. poll structured validation-result.json; verify terminal, odom, RGB/depth
 10. establish exact cleanup-probe DDS/GID match, stop DSH,
     observe $([[ "$controller" == sonic ]] && printf 'a zero navigate_cmd goal inside the WALK height band' || printf 'zero Twist + stand'), stop Isaac, watchdog last

Explicit exclusions: Python bridge, legacy Agent core, iPlanner, OpenClaw.
EOF
}

if [[ "$dry_run" == true ]]; then
  print_plan
  exit 0
fi

umask 077
if [[ -e "$log_dir" ]] && [[ -n "$(find "$log_dir" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]]; then
  echo "clawspine validation: --log-dir must be new or empty: $log_dir" >&2
  exit 73
fi
mkdir -p "$log_dir"
orchestrator_log="$log_dir/orchestrator.log"
: >"$orchestrator_log"

log() {
  local level="$1"
  shift
  printf '[%s] %-5s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$level" "$*" \
    | tee -a "$orchestrator_log"
}

fail() {
  failure_message="$*"
  log ERROR "$failure_message"
  exit 1
}

ensure_command() {
  command -v "$1" >/dev/null 2>&1 || fail "required command not found: $1"
}

detect_conda_init() {
  local candidate
  if command -v conda >/dev/null 2>&1; then
    candidate="$(conda info --base 2>/dev/null || true)/etc/profile.d/conda.sh"
    [[ -f "$candidate" ]] && { printf '%s\n' "$candidate"; return 0; }
  fi
  for candidate in \
    "$HOME/miniforge3/etc/profile.d/conda.sh" \
    "$HOME/miniconda3/etc/profile.d/conda.sh" \
    "$HOME/anaconda3/etc/profile.d/conda.sh" \
    "$HOME/mambaforge/etc/profile.d/conda.sh" \
    /opt/conda/etc/profile.d/conda.sh; do
    [[ -f "$candidate" ]] && { printf '%s\n' "$candidate"; return 0; }
  done
  return 1
}

detect_legged_lab() {
  local candidate
  if [[ -n "$legged_lab_dir" ]]; then
    [[ -d "$legged_lab_dir" ]] || return 1
    realpath -- "$legged_lab_dir"
    return 0
  fi
  for candidate in \
    "$dev_dir/LeggedLab" \
    "$HOME/LeggedLab" \
    "$HOME/develop/LeggedLab" \
    "$playground_dir/third_party/LeggedLab"; do
    [[ -d "$candidate" ]] && { realpath -- "$candidate"; return 0; }
  done
  return 1
}

# Everything --controller sonic needs before any process starts. SONIC's policy,
# planner and ROS 2 input handler all live in NVIDIA's deployment checkout, so a
# missing artifact must stop the run rather than silently fall back to cmd_vel.
sonic_preflight() {
  local deploy policy planner
  deploy="$(realpath -e -- "$sonic_deploy_dir" 2>/dev/null || true)"
  [[ -n "$deploy" && -d "$deploy" ]] \
    || fail "SONIC deployment checkout is missing: ${sonic_deploy_dir:-unset}"
  sonic_deploy_dir="$deploy"
  policy="$deploy/policy/release"
  for artifact in model_encoder.onnx model_decoder.onnx observation_config.yaml; do
    [[ -s "$policy/$artifact" ]] || fail "SONIC policy artifact is missing: $policy/$artifact"
  done
  for artifact in model_encoder.onnx model_decoder.onnx; do
    local bytes
    bytes="$(stat -c '%s' -- "$policy/$artifact")"
    ((bytes > 1048576)) || fail "SONIC $artifact is too small or an LFS pointer ($bytes bytes)"
  done
  planner="$deploy/planner/target_vel"
  [[ -d "$planner" ]] \
    || fail "SONIC kinematic planner data is missing: $planner (ROS 2 input always drives the planner)"
  local runner="$playground_dir/tools/sonic_isaac/sonic_isaac/isaac_runner.py"
  [[ -f "$runner" ]] || fail "SONIC Isaac runner is missing: $runner"

  # The runner speaks Unitree DDS from inside the Isaac interpreter, so the SDK
  # must exist in that environment and not merely on the system Python.
  bash -c '
    set -euo pipefail
    source "$1"
    conda activate "$2"
    python -c "import unitree_sdk2py"
  ' _ "$conda_init" "$conda_env" \
    || fail "conda env '$conda_env' cannot import unitree_sdk2py; the SONIC Isaac runner needs it for rt/lowcmd and rt/lowstate"

  # A deploy checkout built without ROS 2 has no ControlPolicy/upper_body_pose
  # handler, so ClawSpine would publish goals nothing consumes. The topic
  # literal is only linked in when ros2_input_handler.cpp compiles, which makes
  # the built binary the honest gate rather than the presence of a source file.
  local binary="$deploy/target/release/g1_deploy_onnx_ref"
  [[ -x "$binary" ]] \
    || fail "SONIC deployment binary is not built: $binary (source /opt/ros/humble/setup.bash, then run 'just build' in $deploy)"
  grep -qa "ControlPolicy/upper_body_pose" "$binary" \
    || fail "SONIC binary $binary was built without ROS 2 input support; re-run 'just build' with ROS 2 sourced so rclcpp and std_msgs are found"

  log INFO "SONIC preflight passed (policy $policy, planner $planner, binary $binary)"
}

gpu_preflight() {
  [[ "$skip_gpu_check" == true ]] && { log WARN "GPU check skipped by request"; return 0; }
  ensure_command nvidia-smi
  local output kernel_version libraries library_version packages
  if ! output="$(nvidia-smi 2>&1)"; then
    log ERROR "nvidia-smi failed: ${output//$'\n'/; }"
    kernel_version="$(awk 'NR == 1 { for (i = 1; i <= NF; i++) if ($i ~ /^[0-9]+[.][0-9]+([.][0-9]+)?$/) { print $i; exit } }' \
      /proc/driver/nvidia/version 2>/dev/null || true)"
    libraries="$(ldconfig -p 2>/dev/null | awk '/libnvidia-ml[.]so[.]1 / {print $NF; exit}' || true)"
    library_version="$(readlink -f "$libraries" 2>/dev/null \
      | sed -n 's/.*libnvidia-ml[.]so[.]\([0-9][0-9.]*\)$/\1/p' || true)"
    packages="$(dpkg-query -W -f='${Package}=${Version}\n' 'libnvidia-compute-*' 2>/dev/null | paste -sd, - || true)"
    [[ -n "$kernel_version" ]] && log ERROR "loaded NVIDIA kernel module: $kernel_version"
    [[ -n "$libraries" ]] \
      && log ERROR "userspace libnvidia-ml: ${library_version:-unknown} ($libraries)"
    [[ -n "$packages" ]] && log ERROR "installed NVIDIA userspace packages: $packages"
    if [[ "$output" == *"Driver/library version mismatch"* ]]; then
      fail "NVIDIA kernel/userspace driver mismatch; reboot after upgrade or install matching driver components"
    fi
    fail "GPU preflight failed"
  fi
  log INFO "GPU available: $(sed -n '2p' <<<"$output" | xargs)"
}

preflight() {
  log INFO "preflight: host and source prerequisites"
  ensure_command bash
  ensure_command node
  ensure_command corepack
  ensure_command sha256sum
  ensure_command stat
  ensure_command awk
  ensure_command curl
  ensure_command setsid
  ensure_command pgrep
  ensure_command /usr/bin/python3
  ensure_command realpath

  local node_version pnpm_version
  node_version="$(node -p 'process.versions.node')"
  [[ "${node_version%%.*}" == 24 ]] || fail "Node 24 is required; found $node_version"
  [[ -x "$pinned_tool_bin/pnpm" ]] || fail "pinned pnpm wrapper is missing or not executable: $pinned_tool_bin/pnpm"
  [[ "$(command -v pnpm)" == "$pinned_tool_bin/pnpm" ]] \
    || fail "validation must resolve pnpm through the repository wrapper: $pinned_tool_bin/pnpm"
  pnpm_version="$(pnpm --version)"
  [[ "$pnpm_version" == "11.7.0" ]] || fail "pnpm 11.7.0 is required; found $pnpm_version"

  [[ -d "$playground_dir" ]] || fail "ClawSpinePlayground not found: $playground_dir"
  if [[ "$launch_kind" == ai ]] \
    && pgrep -f '[l]egged_lab/scripts/play_ros[.]py' >/dev/null 2>&1; then
    fail "another LeggedLab play_ros process is already running; stop it through its owning launcher first"
  fi
  local -a required_helpers=(
    "$ros_probe"
    "$result_state"
    "$repo_dir/scripts/validation/prepare_native_profile.mjs"
  )
  if [[ "$launch_kind" == ai ]]; then
    required_helpers+=(
      "$repo_dir/scripts/ai/${ai_provider}_openai_canary.mjs"
      "$repo_dir/scripts/ai/write_profile_patch.mjs"
      "$repo_dir/scripts/ai/verify_profile.mjs"
    )
  else
    required_helpers+=(
      "$repo_dir/scripts/validation/write_profile_patch.mjs"
      "$repo_dir/scripts/validation/verify_profile.mjs"
      "$repo_dir/scripts/validation/verify_navigation_result.mjs"
    )
  fi
  for helper in "${required_helpers[@]}"; do
    [[ -f "$helper" ]] || fail "validation helper is missing: $helper"
  done
  [[ -f /opt/ros/humble/setup.bash ]] || fail "ROS 2 Humble setup not found: /opt/ros/humble/setup.bash"
  # The ROS setup file is a bash script; this launcher itself is bash and never
  # asks zsh to source it.
  # shellcheck disable=SC1091
  set +u
  # Humble's generated setup reads optional trace variables without defaults,
  # so nounset is disabled only for the source operation and restored at once.
  source /opt/ros/humble/setup.bash || {
    set -u
    fail "failed to source ROS 2 Humble setup with bash"
  }
  set -u
  command -v ros2 >/dev/null 2>&1 || fail "ros2 is unavailable after sourcing Humble"
  /usr/bin/python3 -c 'import rclpy, sensor_msgs, nav_msgs, geometry_msgs' \
    || fail "system Python cannot import ROS 2 probe dependencies"

  if ! conda_init="$(detect_conda_init)"; then
    fail "Conda initialization script not found"
  fi
  if ! legged_lab_dir="$(detect_legged_lab)"; then
    fail "LeggedLab checkout not found; pass --legged-lab-dir"
  fi
  play_ros="$legged_lab_dir/legged_lab/scripts/play_ros.py"
  [[ -f "$play_ros" ]] || fail "LeggedLab play_ros.py not found: $play_ros"
  for required_flag in --camera --no-scene --env-usd --real-time; do
    grep -q -- "$required_flag" "$play_ros" \
      || fail "LeggedLab play_ros.py does not support required flag $required_flag"
  done
  [[ -f "$environment_usd" ]] || fail "Isaac environment USD not found: $environment_usd"

  bash -c '
    set -euo pipefail
    source "$1"
    conda activate "$2"
    cd "$3"
    python - <<"PY"
import importlib
for name in ("torch", "legged_lab", "isaaclab"):
    importlib.import_module(name)
PY
  ' _ "$conda_init" "$conda_env" "$legged_lab_dir" \
    || fail "conda env '$conda_env' cannot import Torch, LeggedLab, and IsaacLab"

  sim_conda_prefix="$(bash -c '
    set -euo pipefail
    source "$1"
    conda activate "$2"
    printf "%s" "$CONDA_PREFIX"
  ' _ "$conda_init" "$conda_env")" \
    || fail "cannot resolve conda prefix for '$conda_env'"
  sim_python_tag="$(bash -c '
    set -euo pipefail
    source "$1"
    conda activate "$2"
    python -c "import sys; print(f\"{sys.version_info.major}.{sys.version_info.minor}\")"
  ' _ "$conda_init" "$conda_env")" \
    || fail "cannot resolve Python version for '$conda_env'"
  isaac_bridge_dir="$sim_conda_prefix/lib/python$sim_python_tag/site-packages/isaacsim/exts/isaacsim.ros2.bridge"
  [[ -d "$isaac_bridge_dir/humble/lib" && -d "$isaac_bridge_dir/humble/rclpy" ]] \
    || fail "Isaac ROS 2 Humble bridge is incomplete: $isaac_bridge_dir/humble"

  if [[ "$controller" == sonic ]]; then
    sonic_preflight
  fi

  local checkpoint_root checkpoint_relative
  checkpoint_root="$(realpath -e -- "$legged_lab_dir/logs/g1_flat" 2>/dev/null || true)"
  [[ -n "$checkpoint_root" ]] || fail "G1 checkpoint root is missing: $legged_lab_dir/logs/g1_flat"
  if [[ -z "$checkpoint_path" ]]; then
    checkpoint_path="$legged_lab_dir/$golden_checkpoint_relative"
  fi
  checkpoint_path="$(realpath -e -- "$checkpoint_path" 2>/dev/null || true)"
  [[ -f "$checkpoint_path" ]] || fail "G1 checkpoint is missing: ${checkpoint_path:-unknown}"
  case "$checkpoint_path" in
    "$checkpoint_root"/*) ;;
    *) fail "G1 checkpoint must be inside $checkpoint_root: $checkpoint_path" ;;
  esac
  checkpoint_relative="${checkpoint_path#"$checkpoint_root"/}"
  checkpoint_run="${checkpoint_relative%%/*}"
  checkpoint_file="${checkpoint_relative#*/}"
  [[ "$checkpoint_relative" == */* && "$checkpoint_file" != */* ]] \
    || fail "G1 checkpoint must be directly inside one run directory: $checkpoint_path"
  [[ "$checkpoint_run" =~ ^[A-Za-z0-9_-]+$ ]] \
    || fail "G1 checkpoint run directory has unsupported characters: $checkpoint_run"
  [[ "$checkpoint_file" =~ ^model_([0-9]+)[.]pt$ ]] \
    || fail "G1 checkpoint filename must be model_<iteration>.pt: $checkpoint_file"
  checkpoint_iteration="${BASH_REMATCH[1]}"
  checkpoint_bytes="$(stat -c '%s' -- "$checkpoint_path")"
  ((checkpoint_bytes > 1048576)) \
    || fail "G1 checkpoint is too small or an LFS pointer: $checkpoint_path ($checkpoint_bytes bytes)"
  checkpoint_sha256="$(sha256sum -- "$checkpoint_path" | awk '{print $1}')"
  if [[ "$checkpoint_relative" == "${golden_checkpoint_relative#logs/g1_flat/}" ]]; then
    checkpoint_is_golden=true
    [[ "$checkpoint_sha256" == "$golden_checkpoint_sha256" ]] \
      || fail "golden G1 checkpoint hash mismatch: $checkpoint_path"
  else
    log WARN "using non-golden checkpoint override; this run will validate exact SHA-256 $checkpoint_sha256"
  fi
  bash -c '
    set -euo pipefail
    source "$1"
    conda activate "$2"
    python - "$3" "$4" <<"PY"
import sys
import torch

path, expected_iteration = sys.argv[1], int(sys.argv[2])
checkpoint = torch.load(path, map_location="cpu", weights_only=False)
if not isinstance(checkpoint, dict):
    raise SystemExit("checkpoint root must be a mapping")
for key in ("model_state_dict", "iter"):
    if key not in checkpoint:
        raise SystemExit(f"checkpoint is missing {key}")
if int(checkpoint["iter"]) != expected_iteration:
    raise SystemExit(
        f"checkpoint iter={checkpoint['"'"'iter'"'"']} does not match filename iteration={expected_iteration}"
    )
PY
  ' _ "$conda_init" "$conda_env" "$checkpoint_path" "$checkpoint_iteration" \
    || fail "G1 checkpoint failed Torch structure/iteration validation: $checkpoint_path"
  log INFO "LeggedLab checkpoint: $checkpoint_path (iter=$checkpoint_iteration, sha256=$checkpoint_sha256)"

  gpu_preflight
  if [[ "$skip_gpu_check" != true ]]; then
    bash -c '
      set -euo pipefail
      source "$1"
      conda activate "$2"
      python - <<PY
import torch
assert torch.cuda.is_available(), "Torch CUDA unavailable"
PY
    ' _ "$conda_init" "$conda_env" \
      || fail "Torch CUDA is unavailable in conda env '$conda_env'"
  fi

  # A clean checkout has no node_modules cache. Verify the pinned source
  # contract here; installation, generated ROS messages, native ABI, and a
  # live Node are exercised later inside the isolated profile.
  node -e '
    const manifest = require(process.argv[1]);
    if (manifest.peerDependencies?.rclnodejs !== "2.1.1") {
      throw new Error("@clawspine/platform-g1 must pin the exact rclnodejs 2.1.1 peer");
    }
  ' "$playground_dir/packages/platform-g1/package.json" \
    || fail "G1 package does not declare the exact rclnodejs 2.1.1 runtime contract"

  if [[ "$launch_kind" == ai ]]; then
    ai_bundle_dir="$playground_dir/packages/platform-g1-dsh-ai-bundle"
    node -e '
      const bundle = require(process.argv[1]);
      if (bundle.name !== "@clawspine/platform-g1-dsh-ai-bundle"
        || bundle.dsh?.bundle?.patch !== "./cordis.patch.yml") {
        throw new Error("unexpected real-AI bundle identity");
      }
    ' "$ai_bundle_dir/package.json" \
      || fail "the exact G1 DSH real-AI bundle is missing"
  else
    validation_runtime_dir="$playground_dir/packages/platform-g1-dsh-validation"
    validation_bundle_dir="$playground_dir/packages/platform-g1-dsh-validation-bundle"
    node -e '
      const runtime = require(process.argv[1]);
      const bundle = require(process.argv[2]);
      if (runtime.name !== "@clawspine/platform-g1-dsh-validation") {
        throw new Error("unexpected validation runtime identity");
      }
      if (bundle.name !== "@clawspine/platform-g1-dsh-validation-bundle"
        || bundle.dsh?.bundle?.patch !== "./cordis.patch.yml") {
        throw new Error("unexpected validation bundle identity");
      }
    ' "$validation_runtime_dir/package.json" "$validation_bundle_dir/package.json" \
      || fail "the exact G1 DSH validation runtime/bundle is missing"
  fi

  log INFO "preflight passed (Node $node_version, pnpm $pnpm_version, ROS domain $ros_domain_id)"
}

declare -A process_pid=()
declare -A process_pgid=()
declare -A process_active=()
cleanup_started=false
cleanup_complete=false
run_state_initialized=false
normal_success=false
if [[ "$launch_kind" == ai ]]; then
  failure_message="real-AI DSH/Isaac launch did not reach an inspectable state"
else
  failure_message="validation did not complete"
fi
cleanup_dsh_stopped=true
cleanup_safe_stop_observed=$([[ "$launch_kind" == ai && "$ai_enable_actuation" == false ]] && echo true || echo false)
cleanup_isaac_stopped=true
cleanup_watchdog_stopped=true
cleanup_authority_guard_stopped=true
cleanup_publishers_status=1
authority_guard_started=false
authority_guard_failed=false
watchdog_socket_owned=false
cleanup_json='{"attempted":false,"dshStopped":false,"safeStopObserved":false,"isaacStopped":false,"watchdogStopped":false,"authorityGuardStopped":false,"actuatorPublishersRemoved":false}'

start_process() {
  local name="$1"
  local logfile="$2"
  shift 2
  if [[ "${process_active[$name]:-false}" == true ]]; then
    log ERROR "process '$name' already started"
    return 1
  fi
  setsid "$@" >"$logfile" 2>&1 &
  local pid=$!
  local pgid=""
  for _ in {1..20}; do
    pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ' || true)"
    [[ -n "$pgid" ]] && break
    sleep 0.05
  done
  if [[ -z "$pgid" || "$pgid" != "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    log ERROR "could not establish a private process group for '$name' (pid=$pid pgid=${pgid:-unknown})"
    return 1
  fi
  process_pid[$name]="$pid"
  process_pgid[$name]="$pgid"
  process_active[$name]=true
  log INFO "started $name pid=$pid pgid=$pgid log=$logfile"
}

process_is_alive() {
  local name="$1"
  [[ "${process_active[$name]:-false}" == true ]] \
    && kill -0 "${process_pid[$name]}" 2>/dev/null
}

stop_process() {
  local name="$1"
  local grace_seconds="$2"
  [[ "${process_active[$name]:-false}" == true ]] || return 0
  local pid="${process_pid[$name]}"
  local pgid="${process_pgid[$name]}"
  local forced=false
  if kill -0 "$pid" 2>/dev/null; then
    log INFO "stopping $name with SIGTERM (pgid=$pgid)"
    kill -TERM -- "-$pgid" 2>/dev/null || true
    local deadline=$((SECONDS + grace_seconds))
    while kill -0 "$pid" 2>/dev/null && ((SECONDS < deadline)); do sleep 0.1; done
    if kill -0 "$pid" 2>/dev/null; then
      forced=true
      log WARN "$name exceeded ${grace_seconds}s shutdown grace; sending SIGKILL to owned pgid=$pgid"
      kill -KILL -- "-$pgid" 2>/dev/null || true
    fi
  fi
  wait "$pid" 2>/dev/null || true
  process_active[$name]=false
  [[ "$forced" == false ]]
}

wait_for_log() {
  local name="$1"
  local pattern="$2"
  local logfile="$3"
  local timeout_seconds="$4"
  local deadline=$((SECONDS + ${timeout_seconds%.*}))
  while ((SECONDS <= deadline)); do
    grep -qE "$pattern" "$logfile" 2>/dev/null && return 0
    if ! process_is_alive "$name"; then
      log ERROR "$name exited before readiness; tail follows"
      tail -80 "$logfile" 2>/dev/null | tee -a "$orchestrator_log" || true
      return 1
    fi
    sleep 0.25
  done
  return 1
}

# Wait for a named process to publish an atomic readiness file, failing fast if
# that process dies first.
wait_for_file() {
  local path="$1"
  local timeout_seconds="$2"
  local name="${3:-isaac}"
  local deadline=$((SECONDS + ${timeout_seconds%.*}))
  while ((SECONDS <= deadline)); do
    [[ -s "$path" ]] && return 0
    if ! process_is_alive "$name"; then
      log ERROR "$name exited before writing $path; tail follows"
      tail -80 "$log_dir/$name.log" 2>/dev/null | tee -a "$orchestrator_log" || true
      return 1
    fi
    sleep 0.25
  done
  return 1
}

wait_for_probe_ready() {
  local name="$1"
  local ready_file="$2"
  local timeout_seconds="$3"
  local deadline=$((SECONDS + ${timeout_seconds%.*}))
  while ((SECONDS <= deadline)); do
    if [[ -f "$ready_file" ]]; then
      if node -e '
        const fs = require("node:fs");
        const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.exit(value.status === "ready" ? 0 : 1);
      ' "$ready_file"; then
        return 0
      fi
      log ERROR "$name reported a failed readiness handshake: $ready_file"
      return 1
    fi
    if ! process_is_alive "$name"; then
      log ERROR "$name exited before its readiness handshake"
      return 1
    fi
    sleep 0.1
  done
  log ERROR "$name did not complete its readiness handshake within ${timeout_seconds}s"
  return 1
}

require_authority_guard_alive() {
  [[ "$authority_guard_started" == true ]] || return 0
  clawspine_process_is_running "${process_pid[authority-guard]}" && return 0

  record_authority_guard_failure "actuator publisher authority drift detected"
  signal_authority_drift_emergency
  fail "$failure_message"
}

record_authority_guard_failure() {
  local reason="$1"
  [[ "$authority_guard_failed" == false ]] || return 0
  local guard_status=0
  if wait "${process_pid[authority-guard]}" 2>/dev/null; then
    guard_status=0
  else
    guard_status=$?
  fi
  process_active[authority-guard]=false
  authority_guard_failed=true
  cleanup_authority_guard_stopped=false
  normal_success=false
  failure_message="$reason (guard status=$guard_status)"
  attach_observation authorityGuard "$authority_guard_file"
}

signal_authority_drift_emergency() {
  local -a targets=()
  local target_name
  # Signal all affected groups before waiting for any one of them. The watchdog
  # is intentionally excluded so its disconnect-triggered zero+stand remains
  # the final authority action.
  for target_name in safe-stop dsh isaac; do
    if [[ "${process_active[$target_name]:-false}" == true ]]; then
      targets+=("${process_pid[$target_name]}" "${process_pgid[$target_name]}")
    fi
  done
  log ERROR "authority drift emergency cleanup: aborting safe-stop and terminating DSH/Isaac concurrently"
  clawspine_signal_managed_groups "${targets[@]}"
}

monitor_cleanup_authority_guard() {
  [[ "$authority_guard_started" == true ]] || return 0
  [[ "$authority_guard_failed" == false ]] || return 125
  local -a emergency_targets=()
  local emergency_name
  for emergency_name in safe-stop dsh isaac; do
    if [[ "${process_active[$emergency_name]:-false}" == true ]]; then
      emergency_targets+=(
        "${process_pid[$emergency_name]}"
        "${process_pgid[$emergency_name]}"
      )
    fi
  done
  if clawspine_abort_groups_if_guard_exited \
    "${process_pid[authority-guard]}" "${emergency_targets[@]}"; then
    return 0
  fi
  record_authority_guard_failure \
    "actuator publisher authority drift detected during guarded cleanup"
  log ERROR "authority drift emergency cleanup: safe-stop aborted; DSH/Isaac were terminated concurrently"
  return 125
}

wait_for_probe_ready_guarded() {
  local name="$1"
  local ready_file="$2"
  local timeout_seconds="$3"
  local deadline=$((SECONDS + ${timeout_seconds%.*}))
  while ((SECONDS <= deadline)); do
    monitor_cleanup_authority_guard || return 125
    if [[ -f "$ready_file" ]]; then
      if node -e '
        const fs = require("node:fs");
        const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.exit(value.status === "ready" ? 0 : 1);
      ' "$ready_file"; then
        monitor_cleanup_authority_guard || return 125
        return 0
      fi
      log ERROR "$name reported a failed readiness handshake: $ready_file"
      return 1
    fi
    if ! process_is_alive "$name"; then
      log ERROR "$name exited before its readiness handshake"
      return 1
    fi
    sleep 0.05
  done
  log ERROR "$name did not complete its readiness handshake within ${timeout_seconds}s"
  return 1
}

stop_process_guarded() {
  local name="$1"
  local grace_seconds="$2"
  [[ "${process_active[$name]:-false}" == true ]] || return 0
  local pid="${process_pid[$name]}"
  local pgid="${process_pgid[$name]}"
  local forced=false
  monitor_cleanup_authority_guard || return 125
  if kill -0 "$pid" 2>/dev/null; then
    log INFO "stopping $name with SIGTERM (pgid=$pgid) under authority guard"
    kill -TERM -- "-$pgid" 2>/dev/null || true
    local deadline=$((SECONDS + grace_seconds))
    while kill -0 "$pid" 2>/dev/null && ((SECONDS < deadline)); do
      monitor_cleanup_authority_guard || return 125
      sleep 0.05
    done
    monitor_cleanup_authority_guard || return 125
    if kill -0 "$pid" 2>/dev/null; then
      forced=true
      log WARN "$name exceeded ${grace_seconds}s shutdown grace; sending SIGKILL to owned pgid=$pgid"
      kill -KILL -- "-$pgid" 2>/dev/null || true
    fi
  fi
  wait "$pid" 2>/dev/null || true
  process_active[$name]=false
  monitor_cleanup_authority_guard || return 125
  [[ "$forced" == false ]]
}

wait_for_process_guarded() {
  local name="$1"
  local timeout_seconds="$2"
  [[ "${process_active[$name]:-false}" == true ]] || return 1
  local pid="${process_pid[$name]}"
  local deadline=$((SECONDS + ${timeout_seconds%.*}))
  while kill -0 "$pid" 2>/dev/null && ((SECONDS <= deadline)); do
    monitor_cleanup_authority_guard || return 125
    sleep 0.05
  done
  monitor_cleanup_authority_guard || return 125
  if kill -0 "$pid" 2>/dev/null; then
    log ERROR "$name did not exit within ${timeout_seconds}s"
    return 1
  fi
  local process_status=0
  if wait "$pid" 2>/dev/null; then
    process_status=0
  else
    process_status=$?
  fi
  process_active[$name]=false
  monitor_cleanup_authority_guard || return 125
  return "$process_status"
}

wait_for_operator_stop() {
  local prompt="$1"
  if [[ ! -t 0 ]]; then
    log WARN "stdin is not interactive; automatic cleanup follows"
    return 0
  fi
  printf '%s' "$prompt" >&2
  while true; do
    require_authority_guard_alive
    if ! process_is_alive dsh; then
      normal_success=false
      fail "DSH exited during the interactive session"
    fi
    if IFS= read -r -t 0.1 _; then
      return 0
    else
      local read_status=$?
      if ((read_status <= 128)); then
        # A timeout is >128; EOF or a disconnected PTY is a stop request, not
        # a reason to spin forever with live detached actuator processes.
        log WARN "operator input closed; safe cleanup follows"
        return 0
      fi
    fi
  done
}

attach_observation() {
  local name="$1"
  local file="$2"
  [[ "$run_state_initialized" == true && -f "$file" ]] || return 0
  node "$result_state" "$run_file" attach --name "$name" --file "$file" || true
}

cleanup_all() {
  [[ "$cleanup_started" == false ]] || return 0
  cleanup_started=true
  set +e
  cleanup_dsh_stopped=true
  cleanup_safe_stop_observed=$([[ "$launch_kind" == ai && "$ai_enable_actuation" == false ]] && echo true || echo false)
  cleanup_isaac_stopped=true
  cleanup_watchdog_stopped=true
  cleanup_authority_guard_stopped=$([[ "$authority_guard_failed" == true ]] && echo false || echo true)

  if [[ "$authority_guard_started" == true && "$authority_guard_failed" == false ]]; then
    monitor_cleanup_authority_guard || true
  fi

  if process_is_alive dsh; then
    if [[ "$authority_guard_failed" == true ]]; then
      stop_process safe-stop 1 || true
      stop_process dsh 2 || cleanup_dsh_stopped=false
    elif [[ "$launch_kind" != ai || "$ai_enable_actuation" == true ]]; then
      safe_probe_started=false
      safe_probe_ready=false
      if start_process safe-stop "$log_dir/safe-stop-probe.log" \
        /usr/bin/python3 "$ros_probe" wait-safe-stop --controller "$controller" \
        --ready-timeout 12 --ready-stable-seconds 2 \
        --match-file "$publishers_dsh_file" \
        --ready-output "$safe_stop_ready_file" \
        --timeout 12 --output "$safe_stop_file"; then
        safe_probe_started=true
        if wait_for_probe_ready_guarded safe-stop "$safe_stop_ready_file" 15; then
          safe_probe_ready=true
        fi
        attach_observation safeStopProbeReady "$safe_stop_ready_file"
      fi

      if [[ "$authority_guard_failed" == false ]]; then
        if stop_process_guarded dsh 10; then
          :
        else
          guarded_dsh_status=$?
          if [[ $guarded_dsh_status -ne 125 ]]; then
            cleanup_dsh_stopped=false
          fi
        fi
      fi
      if [[ "$authority_guard_failed" == false \
        && "$safe_probe_started" == true \
        && "${process_active[safe-stop]:-false}" == true ]]; then
        if wait_for_process_guarded safe-stop 15; then
          safe_probe_status=0
        else
          safe_probe_status=$?
        fi
        [[ "$safe_probe_ready" == true && $safe_probe_status -eq 0 ]] \
          && cleanup_safe_stop_observed=true
      fi
      if [[ "$authority_guard_failed" == true ]]; then
        # The emergency helper has already signalled all three groups. Reap the
        # observer and DSH with short bounds; never enter either 12-second path.
        stop_process safe-stop 1 || true
        stop_process dsh 2 || cleanup_dsh_stopped=false
      fi
      attach_observation safeStop "$safe_stop_file"
    else
      # Shadow mode has no actuator publisher and therefore no command stream
      # from which a zero/stand sample could be observed.
      if stop_process_guarded dsh 10; then
        cleanup_safe_stop_observed=true
      else
        guarded_dsh_status=$?
        if [[ $guarded_dsh_status -eq 125 ]]; then
          stop_process dsh 2 || cleanup_dsh_stopped=false
        else
          cleanup_dsh_stopped=false
        fi
      fi
    fi
  else
    cleanup_dsh_stopped=true
  fi

  # Keep the watchdog alive while the simulation is stopped. It remains the
  # only authority and can still issue its lease-expiry stop if DSH was killed.
  # Isaac Sim 5.1 can spend well over 20 seconds draining RTX/Replicator and
  # extension teardown after its ROS writers have detached.  Keep this a
  # bounded, natural-exit gate: a SIGKILL after 60 seconds still fails cleanup.
  if [[ "$authority_guard_started" == true && "$authority_guard_failed" == false ]]; then
    if stop_process_guarded isaac 60; then
      :
    else
      guarded_isaac_status=$?
      if [[ $guarded_isaac_status -eq 125 ]]; then
        stop_process isaac 60 || cleanup_isaac_stopped=false
      else
        cleanup_isaac_stopped=false
      fi
    fi
  else
    stop_process isaac 60 || cleanup_isaac_stopped=false
  fi
  if [[ "$authority_guard_started" == true && "$authority_guard_failed" == false ]]; then
    if monitor_cleanup_authority_guard; then
      stop_process authority-guard 3 || cleanup_authority_guard_stopped=false
    fi
  fi
  stop_process watchdog 8 || cleanup_watchdog_stopped=false

  if [[ -f /opt/ros/humble/setup.bash ]]; then
    /usr/bin/python3 "$ros_probe" publishers --controller "$controller" --expect-count 0 \
      --stable-seconds 1 --timeout 8 --output "$publishers_cleanup_file" \
      >>"$log_dir/publishers-cleanup.log" 2>&1
    cleanup_publishers_status=$?
    attach_observation publishersAfterCleanup "$publishers_cleanup_file"
  else
    cleanup_publishers_status=0
  fi
  if [[ "$watchdog_socket_owned" == true && -e "$watchdog_socket" ]]; then
    rm -f -- "$watchdog_socket"
  fi
  cleanup_complete=true
  cleanup_json="$(node -e '
    const [dsh, safe, isaac, watchdog, authorityGuard, publishers] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      attempted: true,
      dshStopped: dsh === "true",
      safeStopObserved: safe === "true",
      isaacStopped: isaac === "true",
      watchdogStopped: watchdog === "true",
      authorityGuardStopped: authorityGuard === "true",
      actuatorPublishersRemoved: publishers === "0",
    }));
  ' "$cleanup_dsh_stopped" "$cleanup_safe_stop_observed" "$cleanup_isaac_stopped" "$cleanup_watchdog_stopped" "$cleanup_authority_guard_stopped" "$cleanup_publishers_status")"
  set +e
}

on_exit() {
  local status=$?
  trap - EXIT
  # Cleanup is the authority owner's critical section. A second Ctrl-C,
  # termination request, or PTY hangup must not kill it halfway through.
  trap '' INT TERM HUP PIPE
  set +e
  cleanup_all
  if [[ "$run_state_initialized" == true ]]; then
    if [[ "$normal_success" == true && "$cleanup_safe_stop_observed" == true \
      && "$cleanup_dsh_stopped" == true && "$cleanup_isaac_stopped" == true \
      && "$cleanup_watchdog_stopped" == true \
      && "$cleanup_authority_guard_stopped" == true \
      && "$cleanup_publishers_status" == 0 ]]; then
      if [[ "$launch_kind" == ai ]]; then
        completion_message="real-AI DSH/Isaac session and fail-safe cleanup passed"
      else
        completion_message="navigation and fail-safe cleanup passed"
      fi
      node "$result_state" "$run_file" finish --status passed --stage complete \
        --message "$completion_message" --cleanup-json "$cleanup_json" || true
      cp "$run_file" "$final_result_file"
      status=0
    else
      [[ $status -ne 0 ]] || status=1
      node "$result_state" "$run_file" finish --status failed --stage cleanup \
        --message "$failure_message" --cleanup-json "$cleanup_json" || true
      cp "$run_file" "$final_result_file"
    fi
  fi
  if [[ $status -eq 0 ]]; then
    if [[ -f "$final_result_file" ]]; then
      log INFO "PASS result=$final_result_file logs=$log_dir"
    else
      log INFO "PASS logs=$log_dir"
    fi
  else
    if [[ -f "$final_result_file" ]]; then
      log ERROR "FAIL result=$final_result_file logs=$log_dir"
    else
      log ERROR "FAIL before result initialization; logs=$log_dir"
    fi
  fi
  exit "$status"
}

trap on_exit EXIT
trap 'if [[ "$normal_success" == true ]]; then exit 0; else failure_message="interrupted by SIGINT"; exit 130; fi' INT
trap 'if [[ "$normal_success" == true ]]; then exit 0; else failure_message="interrupted by SIGTERM"; exit 143; fi' TERM
trap 'if [[ "$normal_success" == true ]]; then exit 0; else failure_message="interrupted by SIGHUP"; exit 129; fi' HUP

preflight

ai_canary_file="$log_dir/${ai_provider}-canary.json"
if [[ "$launch_kind" == ai ]]; then
  [[ -n "$ai_api_key" ]] \
    || fail "$ai_key_env is required for the real-AI launch"
  [[ ! "$ai_api_key" =~ [[:space:]] ]] \
    || fail "$ai_key_env contains unsupported whitespace"
  log INFO "probing $ai_route $ai_model catalog and tool calls"
  (
    export "$ai_key_env=$ai_api_key"
    node "$repo_dir/scripts/ai/${ai_provider}_openai_canary.mjs"
  ) >"$ai_canary_file" 2>"$log_dir/${ai_provider}-canary.log" \
    || fail "$ai_provider provider canary failed; see ${ai_provider}-canary.log"
  safety_canary_ms="$(node -e '
    const value = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const check = value.checks?.find(({ purpose }) => purpose === "fast-safety-tool");
    const [expectedModel, expectedEndpoint, provider] = process.argv.slice(2);
    if (value.ok !== true || !Number.isSafeInteger(check?.durationMs) || check.durationMs < 0
      || value.endpoint !== expectedEndpoint || JSON.stringify(value.models) !== JSON.stringify([expectedModel])) process.exit(1);
    if (provider === "deepseek" && (value.protocol !== "clawspine.deepseek-provider-canary.v1"
      || !["text-tool", "fast-safety-tool", "image-tool"].every((purpose) => value.checks.some((entry) =>
        entry.purpose === purpose && Number.isSafeInteger(entry.durationMs) && entry.durationMs >= 0)))) process.exit(1);
    process.stdout.write(String(check.durationMs));
  ' "$ai_canary_file" "$ai_model" "$ai_endpoint" "$ai_provider")" || fail "$ai_provider canary did not report valid selected-model evidence and fast-safety latency"
  if [[ "$ai_enable_actuation" == true && "$safety_canary_ms" -gt 10000 ]]; then
    fail "$ai_model Safety HR canary took ${safety_canary_ms}ms (>10000ms); refusing actuator authority"
  fi
  if [[ "$safety_canary_ms" -gt 10000 ]]; then
    log WARN "$ai_model safety canary took ${safety_canary_ms}ms; shadow mode continues without actuator authority"
  else
    log INFO "$ai_model safety canary completed in ${safety_canary_ms}ms"
  fi
fi

export ROS_DOMAIN_ID="$ros_domain_id"
export ROS_LOCALHOST_ONLY="${ROS_LOCALHOST_ONLY:-1}"
export RMW_IMPLEMENTATION="${RMW_IMPLEMENTATION:-rmw_fastrtps_cpp}"
export DSH_HOME="$dsh_home"
export CLAWSPINE_DSH_PROFILE="$profile"
export DSH_TELEMETRY_MODE=DISABLED
export DSH_PERMISSION_MODE=read-only

node "$result_state" "$run_file" init \
  --run-id "$run_id" \
  --goal-x "$goal_x" \
  --goal-y "$goal_y" \
  --goal-turn "$goal_turn" \
  --environment "$environment_usd" \
  --ros-domain-id "$ros_domain_id" \
  --dsh-home "$dsh_home" \
  --profile "$profile"
run_state_initialized=true
[[ "$launch_kind" == ai ]] && attach_observation "${ai_provider}Canary" "$ai_canary_file"

checkpoint_receipt_file="$log_dir/checkpoint.json"
node -e '
  const fs = require("node:fs");
  const [output, path, run, file, iteration, bytes, sha256, golden] = process.argv.slice(1);
  const temporary = `${output}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({
    path,
    run,
    file,
    iteration: Number(iteration),
    bytes: Number(bytes),
    sha256,
    golden: golden === "true",
  }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, output);
' "$checkpoint_receipt_file" "$checkpoint_path" "$checkpoint_run" "$checkpoint_file" \
  "$checkpoint_iteration" "$checkpoint_bytes" "$checkpoint_sha256" "$checkpoint_is_golden"
attach_observation checkpoint "$checkpoint_receipt_file"

if [[ "$preflight_only" == true ]]; then
  cleanup_json='{"attempted":false,"dshStopped":true,"safeStopObserved":true,"isaacStopped":true,"watchdogStopped":true,"authorityGuardStopped":true,"actuatorPublishersRemoved":true}'
  node "$result_state" "$run_file" finish --status passed --stage preflight \
    --message "preflight passed; no processes started" --cleanup-json "$cleanup_json"
  cp "$run_file" "$final_result_file"
  run_state_initialized=false
  normal_success=true
  cleanup_started=true
  cleanup_complete=true
  log INFO "preflight-only PASS result=$final_result_file"
  exit 0
fi

node "$result_state" "$run_file" stage --name build --message "building pinned workspaces"
log INFO "installing and building main workspace with pnpm 11.7.0"
corepack pnpm@11.7.0 --dir "$repo_dir" install --frozen-lockfile \
  >"$log_dir/main-install.log" 2>&1 || fail "main workspace install failed"
corepack pnpm@11.7.0 --dir "$repo_dir" build \
  >"$log_dir/main-build.log" 2>&1 || fail "main workspace build failed"
log INFO "installing and building Playground workspace with pnpm 11.7.0"
corepack pnpm@11.7.0 --dir "$playground_dir" install --frozen-lockfile \
  >"$log_dir/playground-install.log" 2>&1 || fail "Playground workspace install failed"
corepack pnpm@11.7.0 --dir "$playground_dir" build \
  >"$log_dir/playground-build.log" 2>&1 || fail "Playground workspace build failed"

node "$result_state" "$run_file" stage --name profile --message "composing DSH profile"
if [[ "$launch_kind" == ai ]]; then
  log INFO "bootstrapping launcher-owned persistent DSH_HOME=$dsh_home"
else
  log INFO "bootstrapping isolated DSH_HOME=$dsh_home"
fi
mkdir -p "$profile_dir"
[[ ! -L "$profile_dir" ]] || fail "DSH profile directory must not be a symlink: $profile_dir"
if [[ "$launch_kind" == ai ]]; then
  profile_owner_marker="$profile_dir/.clawspine-g1-ai-owner"
  [[ "$(stat -c '%u' "$profile_dir")" == "$EUID" ]] \
    || fail "launcher-owned profile directory has a different owner: $profile_dir"
  [[ -z "$(find "$profile_dir" -maxdepth 0 -perm /022 -print -quit)" ]] \
    || fail "launcher-owned profile directory must not be group/world writable: $profile_dir"
  if [[ -e "$profile_owner_marker" ]]; then
    [[ -f "$profile_owner_marker" && ! -L "$profile_owner_marker" ]] \
      || fail "invalid launcher owner marker: $profile_owner_marker"
    [[ "$(stat -c '%u' "$profile_owner_marker")" == "$EUID" \
      && -z "$(find "$profile_owner_marker" -maxdepth 0 -perm /077 -print -quit)" ]] \
      || fail "launcher owner marker has unsafe ownership or permissions: $profile_owner_marker"
    [[ "$(cat "$profile_owner_marker")" == "clawspine-g1-ai-profile-v1" ]] \
      || fail "refusing non-ClawSpine AI profile at $profile_dir"
  else
    [[ -z "$(find "$profile_dir" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]] \
      || fail "refusing to claim non-empty unowned profile directory: $profile_dir"
    (set -o noclobber; printf 'clawspine-g1-ai-profile-v1\n' >"$profile_owner_marker") \
      || fail "could not create launcher owner marker: $profile_owner_marker"
    chmod 600 "$profile_owner_marker"
  fi
fi
native_profile_args=()
[[ "$launch_kind" == ai ]] && native_profile_args+=(--reuse-exact)
node "$repo_dir/scripts/validation/prepare_native_profile.mjs" \
  "${native_profile_args[@]}" "$profile_dir/pnpm-workspace.yaml"
if [[ "$launch_kind" == ai ]]; then
  platform_mode=$([[ "$ai_enable_actuation" == true ]] && echo watchdog || echo shadow)
  mkdir -p "$ai_state_dir/state"
  node "$repo_dir/scripts/ai/write_profile_patch.mjs" \
    --provider "$ai_provider" \
    --output "$profile_dir/cordis.patch.yml" \
    --mission-store "$ai_state_dir/state/missions.json" \
    --watchdog-socket "$watchdog_socket" \
    --mode "$platform_mode" \
    --point-cloud "$point_cloud" \
    --controller "$controller" \
    ${robot_model_root:+--model-asset-root "$robot_model_root"} \
    --owner-marker "$profile_owner_marker"
else
  validation_deadline_ms="$(awk -v seconds="$validation_timeout" \
    'BEGIN { value=int(seconds*1000); if (value > 120000) value=120000; if (value < 1000) value=1000; print value }')"
  node "$repo_dir/scripts/validation/write_profile_patch.mjs" \
    --output "$profile_dir/cordis.patch.yml" \
    --result-path "$validation_result_file" \
    --watchdog-socket "$watchdog_socket" \
    --goal-x "$goal_x" \
    --goal-y "$goal_y" \
    --goal-turn "$goal_turn" \
    --deadline-ms "$validation_deadline_ms" \
    --startup-timeout-ms 120000 \
    --point-cloud "$point_cloud" \
    --controller "$controller" \
    ${robot_model_root:+--model-asset-root "$robot_model_root"}
fi
CLAWSPINE_DSH_PROFILE="$profile" "$repo_dir/scripts/bootstrap_dsh_profile.sh" \
  >"$log_dir/dsh-bootstrap.log" 2>&1 || fail "main DSH bundle bootstrap failed"

g1_platform="$playground_dir/packages/platform-g1"
g1_runtime="$playground_dir/packages/platform-g1-dsh"
g1_bundle="$playground_dir/packages/platform-g1-dsh-bundle"
for package_dir in "$g1_platform" "$g1_runtime" "$g1_bundle"; do
  [[ -f "$package_dir/package.json" ]] || fail "required G1 package is missing: $package_dir"
done

log INFO "installing G1 runtime and bundle into DSH profile"
(
  cd "$repo_dir"
  corepack pnpm@11.7.0 exec dsh plugin --profile "$profile" add \
    "$g1_platform" "$g1_runtime"
  corepack pnpm@11.7.0 exec dsh plugin --profile "$profile" add "$g1_bundle"
) >"$log_dir/g1-profile-install.log" 2>&1 || fail "G1 DSH profile installation failed"

if [[ "$launch_kind" == ai ]]; then
  log INFO "installing opt-in real-AI model bundle: $ai_bundle_dir"
  (
    cd "$repo_dir"
    corepack pnpm@11.7.0 exec dsh plugin --profile "$profile" add "$ai_bundle_dir"
  ) >"$log_dir/ai-profile-install.log" 2>&1 \
    || fail "real-AI DSH profile installation failed"
else
  log INFO "validation package: @clawspine/platform-g1-dsh-validation ($validation_runtime_dir)"
  log INFO "validation package: @clawspine/platform-g1-dsh-validation-bundle ($validation_bundle_dir)"
  (
    cd "$repo_dir"
    corepack pnpm@11.7.0 exec dsh plugin --profile "$profile" add \
      "$validation_runtime_dir"
    corepack pnpm@11.7.0 exec dsh plugin --profile "$profile" add "$validation_bundle_dir"
  ) >"$log_dir/validation-profile-install.log" 2>&1 \
    || fail "validation DSH profile installation failed"
fi

log INFO "installing and building native rclnodejs 2.1.1 inside the isolated profile"
corepack pnpm@11.7.0 --dir "$profile_dir" add -w --save-exact rclnodejs@2.1.1 \
  >"$log_dir/rclnodejs-install.log" 2>&1 || fail "rclnodejs profile installation failed"
env npm_config_python=/usr/bin/python3 \
  corepack pnpm@11.7.0 --dir "$profile_dir" rebuild rclnodejs \
  >>"$log_dir/rclnodejs-install.log" 2>&1 \
  || fail "rclnodejs native rebuild failed; see rclnodejs-install.log"
export CLAWSPINE_RCLNODEJS_RESOLVE_FROM="$profile_dir/package.json"
node --input-type=module - \
  "$profile_dir/package.json" \
  "$profile_dir/node_modules/@clawspine/platform-g1/dist/rclnodejs-port.js" <<'NODE' \
  >"$log_dir/rclnodejs-probe.log" 2>&1 || fail "rclnodejs 2.1.1 API probe failed"
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [manifest, portEntry] = process.argv.slice(2);
const require = createRequire(manifest);
const packageManifest = require("rclnodejs/package.json");
if (packageManifest.version !== "2.1.1") throw new Error(`unexpected rclnodejs ${packageManifest.version}`);
// Match the production loader: resolve this optional peer from the declared
// profile anchor and import its physical entry, including non-hoisted peers.
const module = await import(pathToFileURL(realpathSync(require.resolve("rclnodejs"))).href);
const api = module.default ?? module;
for (const key of ["Node", "QoS", "init", "shutdown", "require"]) {
  if (api[key] === undefined) throw new Error(`rclnodejs API missing ${key}`);
}
for (const type of [
  "geometry_msgs/msg/Twist",
  "sensor_msgs/msg/Image",
  "nav_msgs/msg/Odometry",
]) {
  if (api.require(type) === undefined) throw new Error(`rclnodejs generated message missing ${type}`);
}
const { RclNodejsRosPort } = await import(pathToFileURL(portEntry).href);
const port = new RclNodejsRosPort({
  nodeName: `clawspine_validation_native_probe_${process.pid}`,
});
try {
  // Exercise the exact loader used by both the watchdog and the in-process
  // G1 platform. A direct package import alone misses pnpm-link/symlink bugs.
  await port.start();
} finally {
  await port.close();
}
NODE

# Dump the fully composed profile before ROS processes exist. The relevant
# verifier rejects duplicate platform authority and provider/profile drift.
corepack pnpm@11.7.0 --dir "$repo_dir" exec dsh --profile "$profile" --dump-config \
  >"$log_dir/dsh-config.yml" 2>"$log_dir/dsh-config.log" \
  || fail "composed DSH config dump failed"
if [[ "$launch_kind" == ai ]]; then
  node "$repo_dir/scripts/ai/verify_profile.mjs" \
    --provider "$ai_provider" \
    --config "$log_dir/dsh-config.yml" \
    --mission-store "$ai_state_dir/state/missions.json" \
    --watchdog-socket "$watchdog_socket" \
    --mode "$platform_mode" \
    --controller "$controller" \
    >"$log_dir/dsh-config-verification.json" \
    || fail "composed DSH profile violates the real-AI authority/model boundary"
else
  node "$repo_dir/scripts/validation/verify_profile.mjs" \
    --config "$log_dir/dsh-config.yml" \
    --result-path "$validation_result_file" \
    --watchdog-socket "$watchdog_socket" \
    --goal-x "$goal_x" \
    --goal-y "$goal_y" \
    --goal-turn "$goal_turn" \
    --controller "$controller" \
    >"$log_dir/dsh-config-verification.json" \
    || fail "composed DSH profile violates the validation authority/model boundary"
fi
attach_observation dshConfig "$log_dir/dsh-config-verification.json"

node "$result_state" "$run_file" stage --name isaac \
  --message "starting Isaac ($controller controller)"
if [[ "$controller" == sonic ]]; then
  # SONIC's own deployment binary is the controller; Isaac only runs physics
  # behind the Unitree DDS contract and publishes the same seven sensor topics.
  sonic_runner_ready_file="$log_dir/sonic-isaac-ready"
  start_process isaac "$log_dir/isaac.log" env \
    DISPLAY="$display_value" \
    PYTHONUNBUFFERED=1 \
    bash -c '
      set -euo pipefail
      source "$1"
      conda activate "$2"
      cd "$3"
      bridge_dir="$4"
      [[ -d "$bridge_dir/humble" ]] || {
        echo "Isaac ROS 2 Humble bridge not found: $bridge_dir/humble" >&2
        exit 69
      }
      export LD_LIBRARY_PATH="$bridge_dir/humble/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
      export PYTHONPATH="$3/tools/sonic_isaac:$5:$bridge_dir/humble/rclpy${PYTHONPATH:+:$PYTHONPATH}"
      shift 5
      exec python -u -m sonic_isaac.isaac_runner "$@"
    ' _ "$conda_init" "$conda_env" "$playground_dir" "$isaac_bridge_dir" "$legged_lab_dir" \
    --ready-file "$sonic_runner_ready_file" \
    $([[ "$headless" == true ]] && printf '%s' --headless)
  log INFO "waiting for the SONIC Isaac bridge to publish rt/lowstate"
  wait_for_file "$sonic_runner_ready_file" "$isaac_timeout" \
    || fail "SONIC Isaac bridge did not become ready"
else
isaac_args=(
  --task=g1_flat
  --num_envs=1
  --load_run "^${checkpoint_run}$"
  --checkpoint "^model_${checkpoint_iteration}[.]pt$"
  --camera
  --no-scene
  --real-time
  --env-usd "$environment_usd"
)
[[ "$headless" == true ]] && isaac_args+=(--headless)
start_process isaac "$log_dir/isaac.log" env \
  DISPLAY="$display_value" \
  PYTHONUNBUFFERED=1 \
  bash -c '
    set -euo pipefail
    source "$1"
    conda activate "$2"
    cd "$3"
    bridge_dir="$4"
    [[ -d "$bridge_dir/humble" ]] || {
      echo "Isaac ROS 2 Humble bridge not found: $bridge_dir/humble" >&2
      exit 69
    }
    export LD_LIBRARY_PATH="$bridge_dir/humble/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    export PYTHONPATH="$bridge_dir/humble/rclpy${PYTHONPATH:+:$PYTHONPATH}"
    shift 4
    exec python -u legged_lab/scripts/play_ros.py "$@"
  ' _ "$conda_init" "$conda_env" "$legged_lab_dir" "$isaac_bridge_dir" "${isaac_args[@]}"
fi

log INFO "waiting for all seven G1 sensor topics"
/usr/bin/python3 "$ros_probe" topics-ready --timeout "$isaac_timeout" --output "$topics_file" \
  >"$log_dir/topics-ready.log" 2>&1 || {
    tail -100 "$log_dir/isaac.log" | tee -a "$orchestrator_log" || true
    fail "Isaac did not publish all seven required sensor topics"
  }
attach_observation topicsReady "$topics_file"
if [[ "$controller" == cmd_vel ]]; then
  grep -Fq -- "[INFO] Loaded checkpoint: $checkpoint_path" "$log_dir/isaac.log" \
    || fail "Isaac loaded a checkpoint different from the preflight-pinned artifact"
fi

node "$result_state" "$run_file" stage --name authority-gate \
  --message "requiring zero actuator publishers before DSH authority selection"
/usr/bin/python3 "$ros_probe" publishers --controller "$controller" --expect-count 0 --stable-seconds 2 \
  --timeout 12 --output "$publishers_before_file" \
  >"$log_dir/publishers-before.log" 2>&1 \
  || fail "actuator publisher exists before watchdog; refusing to continue"
attach_observation publishersBeforeWatchdog "$publishers_before_file"

if [[ "$launch_kind" != ai || "$ai_enable_actuation" == true ]]; then
  [[ ! -e "$watchdog_socket" ]] || fail "watchdog socket already exists: $watchdog_socket"
  watchdog_socket_owned=true
  watchdog_entry="$profile_dir/node_modules/@clawspine/platform-g1/dist/watchdog-cli.js"
  [[ -f "$watchdog_entry" ]] || fail "installed G1 watchdog entrypoint is missing: $watchdog_entry"
  node "$result_state" "$run_file" stage --name watchdog --message "starting unique actuator authority"
  start_process watchdog "$log_dir/watchdog.log" env \
    CLAWSPINE_RCLNODEJS_RESOLVE_FROM="$profile_dir/package.json" \
    node "$watchdog_entry" \
    --socket "$watchdog_socket" \
    --node-name clawspine_g1_watchdog \
    --controller "$controller" \
    --timeout-ms "$watchdog_timeout_ms"
  wait_for_log watchdog "ClawSpine G1 watchdog listening on .*\(1000ms, controller $controller\)" \
    "$log_dir/watchdog.log" 30 || fail "G1 watchdog did not become ready"
  [[ -S "$watchdog_socket" ]] || fail "G1 watchdog socket is not a Unix socket"
  socket_mode="$(stat -c '%a' "$watchdog_socket")"
  [[ "$socket_mode" == 600 ]] || fail "G1 watchdog socket mode must be 600; found $socket_mode"

  /usr/bin/python3 "$ros_probe" publishers --controller "$controller" --expect-count 1 \
    --node-name clawspine_g1_watchdog --stable-seconds 2 --timeout 15 \
    --output "$publishers_watchdog_file" >"$log_dir/publishers-watchdog.log" 2>&1 \
    || fail "watchdog is not the unique actuator publisher"
  attach_observation publishersWithWatchdog "$publishers_watchdog_file"
fi

if [[ "$launch_kind" == ai ]]; then
  dsh_stage_message="starting DSH Web with real $ai_route $ai_model route"
else
  dsh_stage_message="starting DSH Web and validation overlay"
  export CLAWSPINE_VALIDATION_RUN_ID="$run_id"
  export CLAWSPINE_VALIDATION_RESULT_FILE="$validation_result_file"
  export CLAWSPINE_VALIDATION_GOAL_X="$goal_x"
  export CLAWSPINE_VALIDATION_GOAL_Y="$goal_y"
  export CLAWSPINE_VALIDATION_GOAL_TURN_DEGREES="$goal_turn"
fi
node "$result_state" "$run_file" stage --name dsh --message "$dsh_stage_message"
export CLAWSPINE_G1_WATCHDOG_SOCKET="$watchdog_socket"
if [[ "$launch_kind" == ai ]]; then
  export "$ai_key_env=$ai_api_key"
  start_process dsh "$log_dir/dsh.log" \
    corepack pnpm@11.7.0 --dir "$repo_dir" exec dsh --profile "$profile" --port "$port" --no-open
  unset QWEN_TOKEN_PLAN_CN_API_KEY DEEPSEEK_API_KEY
  ai_api_key=""
else
  start_process dsh "$log_dir/dsh.log" \
    "$repo_dir/scripts/launch_dsh.sh" --port "$port" --no-open
fi

web_deadline=$((SECONDS + ${dsh_timeout%.*}))
web_url=""
web_ready=false
while ((SECONDS <= web_deadline)); do
  if ! process_is_alive dsh; then
    tail -120 "$log_dir/dsh.log" | tee -a "$orchestrator_log" || true
    fail "DSH exited before Web readiness"
  fi
  if web_url="$(node "$repo_dir/scripts/dsh/web-auth.mjs" --check-log "$log_dir/dsh.log" 2>/dev/null)"; then
    web_ready=true
    break
  fi
  sleep 0.25
done
[[ "$web_ready" == true ]] || fail "DSH Web did not return a successful HTTP response within ${dsh_timeout}s"
if [[ "$launch_kind" == ai ]]; then
  node "$result_state" "$run_file" stage --name interactive --web-url "$web_url" \
    --message "real-AI Mission and HR sessions are ready"
else
  node "$result_state" "$run_file" stage --name validation --web-url "$web_url" \
    --message "waiting for structured navigation terminal"
fi
log INFO "DSH Web ready: $web_url"

if [[ "$launch_kind" == ai && "$ai_enable_actuation" == false ]]; then
  /usr/bin/python3 "$ros_probe" publishers --controller "$controller" --expect-count 0 \
    --stable-seconds 2 --timeout 12 \
    --output "$publishers_dsh_file" >"$log_dir/publishers-dsh.log" 2>&1 \
    || fail "shadow DSH startup created an actuator publisher"
else
  /usr/bin/python3 "$ros_probe" publishers --controller "$controller" --expect-count 1 \
    --node-name clawspine_g1_watchdog --match-file "$publishers_watchdog_file" \
    --stable-seconds 2 --timeout 12 \
    --output "$publishers_dsh_file" >"$log_dir/publishers-dsh.log" 2>&1 \
    || fail "DSH startup changed actuator publisher authority"
fi
attach_observation publishersWithDsh "$publishers_dsh_file"

# A one-shot graph snapshot is insufficient for an interactive control plane.
# Keep a read-only ROS graph guard alive for the entire session: shadow must
# remain at zero publishers, while watchdog mode must retain the exact GIDs
# observed before DSH was admitted.
authority_guard_args=(
  watch-publishers
  --controller "$controller"
  --ready-timeout 12
  --ready-stable-seconds 2
  --poll-seconds 0.05
  --ready-output "$authority_guard_ready_file"
  --output "$authority_guard_file"
)
if [[ "$launch_kind" == ai && "$ai_enable_actuation" == false ]]; then
  authority_guard_args+=(--expect-count 0)
else
  authority_guard_args+=(
    --expect-count 1
    --node-name clawspine_g1_watchdog
    --match-file "$publishers_dsh_file"
  )
fi
start_process authority-guard "$log_dir/authority-guard.log" \
  /usr/bin/python3 "$ros_probe" "${authority_guard_args[@]}"
authority_guard_started=true
wait_for_probe_ready authority-guard "$authority_guard_ready_file" 15 \
  || fail "continuous actuator publisher authority guard did not become ready"
attach_observation authorityGuardReady "$authority_guard_ready_file"

# Browser launch is an unmanaged convenience action. Admit it only after the
# continuous authority guard is stable; the outer flock holder uses --close,
# so neither xdg-open nor browser descendants can inherit the state lock.
if [[ "$no_browser" != true ]] && command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$web_url" >/dev/null 2>&1 || log WARN "could not open browser at $web_url"
fi

if [[ "$launch_kind" == ai ]]; then
  normal_success=true
  failure_message="real-AI session cleanup did not remove all owned authority"
  log INFO "real-AI DSH Web ready: $web_url"
  log INFO "All model roles use $ai_route $ai_model"
  if [[ "$ai_enable_actuation" == true ]]; then
    log WARN "watchdog authority is enabled; execution intents use cached asynchronous Safety HR evidence and the local Safety Intent Kernel placeholder"
  else
    log INFO "shadow mode: Agents can inspect and converse, but no actuator publisher exists"
  fi
  if [[ "$ci_mode" != true ]]; then
    if [[ -t 0 ]]; then
      wait_for_operator_stop "Press Enter (or Ctrl-C) to stop DSH/Isaac safely... "
    else
      log WARN "stdin is not interactive; automatic cleanup follows"
    fi
  fi
  exit 0
fi

# The validation plugin writes atomically and uses status=running until its
# correlated navigation_complete terminal is committed. Exact schema checks,
# media assertions, and odometry thresholds live in verify_navigation_result.mjs.
validation_deadline=$((SECONDS + ${validation_timeout%.*}))
while ((SECONDS <= validation_deadline)); do
  require_authority_guard_alive
  process_is_alive dsh || fail "DSH exited while navigation validation was running"
  if [[ -s "$validation_result_file" ]]; then
    terminal_status="$(node -e '
      try {
        const value = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
        if (value.protocol === "clawspine.navigation-validation.result.v1"
          && ["arrived", "blocked", "failed", "bootstrap-failed"].includes(value.status)) {
          process.stdout.write(`${value.ok === true ? "ok" : "not-ok"}:${value.status}`);
        }
      } catch {}
    ' "$validation_result_file")"
    [[ -n "$terminal_status" ]] && break
  fi
  sleep 0.1
done
[[ -s "$validation_result_file" ]] || fail "validation plugin did not emit a result within ${validation_timeout}s"
[[ "${terminal_status:-}" == "ok:arrived" ]] \
  || fail "validation plugin reported '${terminal_status:-invalid}'"

/usr/bin/python3 "$ros_probe" sample-odom --timeout 10 --output "$odom_end_file" \
  >"$log_dir/odom-end.log" 2>&1 || fail "could not capture final odometry"

node "$repo_dir/scripts/validation/verify_navigation_result.mjs" \
  --validation "$validation_result_file" \
  --topics "$topics_file" \
  --odom-end "$odom_end_file" \
  --goal-x "$goal_x" \
  --goal-y "$goal_y" \
  --goal-turn "$goal_turn" \
  --web-url "$web_url" \
  >"$log_dir/validation-verification.json" \
  || fail "structured navigation, odometry, or media verification failed"
attach_observation validationResult "$validation_result_file"
attach_observation navigationVerification "$log_dir/validation-verification.json"
attach_observation odometryEnd "$odom_end_file"

normal_success=true
failure_message="cleanup did not prove zero+stand and removal of actuator authority"
if [[ "$ci_mode" != true ]]; then
  operator_session_id="$(node -e '
    const value = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write(value.operator.sessionId);
  ' "$validation_result_file")"
  log INFO "navigation PASS; DSH Web and Isaac remain live for inspection: $web_url"
  log INFO "validation operator session: $operator_session_id"
  log INFO "copy into that persistent session: 导航验证 x=0.25 y=0 turn=15"
  if [[ -t 0 ]]; then
    wait_for_operator_stop "Press Enter (or Ctrl-C) to run zero+stand cleanup... "
  else
    log WARN "stdin is not interactive; use the Web URL above now (automatic cleanup follows)"
  fi
fi
exit 0
