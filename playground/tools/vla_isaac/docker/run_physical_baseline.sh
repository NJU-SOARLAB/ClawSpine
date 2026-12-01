#!/usr/bin/env bash
# Standalone Isaac/GR00T physical evidence, NOT DSH/Mission/HR admission.
set -Eeuo pipefail

recipe_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
package_dir=$(cd -- "$recipe_dir/../vla_isaac" && pwd)
default_arena_image=clawspine/arena-vla-runtime:isaac5.1-aad4f25-rsl3.1.2
default_policy_image=clawspine/arena-groot:isaac5.1-aad4f25-gn16-e29d8fc
arena_image=${CLAWSPINE_ARENA_RUNTIME_IMAGE:-$default_arena_image}
policy_image=${CLAWSPINE_GROOT_IMAGE:-$default_policy_image}
arena_image_id= policy_image_id=
model_dir=${CLAWSPINE_GROOT_MODEL_DIR:-${XDG_CACHE_HOME:-${HOME}/.cache}/clawspine/vla/models/groot-n1.6-g1-loco}
output_parent=${CLAWSPINE_VLA_OUTPUT_PARENT:-/tmp}
policy_port=${CLAWSPINE_VLA_POLICY_PORT:-28557}
minimum_free_mib=${CLAWSPINE_VLA_MIN_FREE_MIB:-24000}
seed=${CLAWSPINE_VLA_SEED:-42}
output_dir= run_id= policy_name= stage=preflight succeeded=0 cleanup_ok=1 disable_support_sleep=0
owned_names=()
docker_cli=(docker)
if [[ "${CLAWSPINE_DOCKER_SUDO:-0}" == 1 ]]; then docker_cli=(sudo -n docker); fi

docker_bounded() {
  local maximum=$1; shift
  timeout --kill-after=5 "$maximum" "${docker_cli[@]}" "$@"
}
docker_call() {
  local maximum=30
  case "${1:-}" in
    info|image|inspect) maximum=15 ;;
    run|stop) maximum=45 ;;
  esac
  docker_bounded "$maximum" "$@"
}

log() { printf '[ClawSpine VLA] %s\n' "$*"; }
fail() { printf '[ClawSpine VLA] ERROR %s\n' "$*" >&2; exit 1; }
usage() {
  printf '%s\n' 'Standalone single-episode GR00T/Isaac physical baseline (not DSH).' \
    'Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 bash run_physical_baseline.sh [--disable-support-sleep]' \
    '--disable-support-sleep explicitly disables sleeping only for brown_box and blue_sorting_bin;' \
    'default remains the upstream sleep configuration. This opt-in is recorded in artifacts.' \
    'Overrides: CLAWSPINE_ARENA_RUNTIME_IMAGE, CLAWSPINE_GROOT_IMAGE,' \
    'CLAWSPINE_GROOT_MODEL_DIR, CLAWSPINE_VLA_OUTPUT_PARENT, CLAWSPINE_VLA_POLICY_PORT,' \
    'CLAWSPINE_VLA_SEED, CLAWSPINE_VLA_MIN_FREE_MIB (>=24000).' \
    'No image build/pull, driver changes, credential reads, or external-model cleanup.'
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help) usage; exit 0 ;;
    --disable-support-sleep) disable_support_sleep=1; shift ;;
    *) usage >&2; exit 2 ;;
  esac
done

owned_policy_listener_code='
# OWNED_LOOPBACK_LISTENER: prove this PID namespace owns the IPv4 listener.
import os,sys
def require_owned_listener(port):
 target="0100007F:%04X"%port
 with open("/proc/net/tcp") as stream:
  inodes={parts[9] for line in stream if len(parts:=line.split())>9 and parts[1]==target and parts[3]=="0A"}
 for pid in os.listdir("/proc"):
  if not pid.isdigit(): continue
  try:
   for fd in os.listdir("/proc/"+pid+"/fd"):
    try:
     link=os.readlink("/proc/"+pid+"/fd/"+fd)
     if link.startswith("socket:[") and link[8:-1] in inodes: return
    except OSError: pass
  except OSError: pass
 raise SystemExit(3)
require_owned_listener(int(sys.argv[1]))
'
owned_policy_shutdown_code="$owned_policy_listener_code"$'\n''
# OWNED_LOOPBACK_SHUTDOWN: ownership was proved before issuing native kill.
port=int(sys.argv[1])
import zmq
from isaaclab_arena.remote_policy.message_serializer import MessageSerializer
ctx=zmq.Context(); sock=ctx.socket(zmq.REQ)
sock.setsockopt(zmq.LINGER,0); sock.setsockopt(zmq.RCVTIMEO,1000); sock.setsockopt(zmq.SNDTIMEO,1000)
try:
 sock.connect("tcp://127.0.0.1:"+str(port))
 sock.send(MessageSerializer.to_bytes({"endpoint":"kill"})); sock.recv()
finally:
 sock.close(); ctx.term()
'

cleanup() {
  local exit_status=$? name owner running
  trap - EXIT INT TERM HUP
  set +e
  # Reverse creation order: simulator first, its private policy server next.
  for ((index=${#owned_names[@]}-1; index>=0; index--)); do
    name=${owned_names[index]}
    if ! owner=$(docker_call inspect --format '{{index .Config.Labels "org.clawspine.vla-baseline.run"}}' "$name" 2>/dev/null); then
      log "Cannot verify cleanup ownership of $name; cleanup is unconfirmed"
      cleanup_ok=0
      continue
    fi
    if [[ "$owner" != "$run_id" ]]; then
      log "Refusing cleanup of $name: ownership label differs"
      cleanup_ok=0
      continue
    fi
    docker_call logs "$name" > "$output_dir/$name.log" 2>&1
    running=false
    if [[ "$name" == "$policy_name" ]]; then
      if ! running=$(docker_call inspect --format '{{.State.Running}}' "$name" 2>/dev/null); then
        cleanup_ok=0
        log "Cannot inspect policy liveness during cleanup; cleanup is unconfirmed"
      fi
    fi
    if [[ "$name" == "$policy_name" && "$running" == true ]]; then
      # Simulator was handled first. Native kill is attempted only after both
      # Docker label/name and this container's own listener FD are verified.
      docker_bounded 8 exec "$name" /isaac-sim/python.sh -c "$owned_policy_shutdown_code" "$policy_port" \
        >> "$output_dir/cleanup.log" 2>&1
      for shutdown_wait in 1 2 3 4 5; do
        if ! running=$(docker_call inspect --format '{{.State.Running}}' "$name" 2>/dev/null); then
          cleanup_ok=0
          break
        fi
        [[ "$running" == true ]] || break
        sleep 1
      done
    fi
    docker_call stop --timeout 30 "$name" >> "$output_dir/cleanup.log" 2>&1 || cleanup_ok=0
    docker_call rm "$name" >> "$output_dir/cleanup.log" 2>&1 || cleanup_ok=0
  done
  if [[ -n "$output_dir" ]]; then
    if [[ "$succeeded" != 1 || "$cleanup_ok" != 1 || "$exit_status" != 0 ]]; then exit_status=1; fi
    if ! node -e '
const fs=require("node:fs"), path=require("node:path");
const [out,status,stage,clean,run,arena,policy,sleepDisabled,arenaId,policyId]=process.argv.slice(1);
fs.writeFileSync(path.join(out,"result.json"),JSON.stringify({
schema:"clawspine.standalone-vla-baseline-launch.v1",status:status==="0"?"passed":"failed",
physicalDemoAccepted:status==="0",harnessAccepted:false,scope:"standalone-physical-baseline-not-DSH",
stage,ownedContainersCleaned:clean==="1",runId:run,arenaImage:arena,policyImage:policy,
arenaImageId:arenaId,policyImageId:policyId,
supportSleepDisabled:sleepDisabled==="1",
sceneReadiness:"scene/arena-scene-readiness.json",physicalEvidence:"physical/physical-contacts.json"
},null,2)+"\n");' "$output_dir" "$exit_status" "$stage" "$cleanup_ok" "$run_id" "$arena_image" "$policy_image" "$disable_support_sleep" "$arena_image_id" "$policy_image_id"; then
      exit_status=1
      printf '[ClawSpine VLA] ERROR cannot write final result.json; acceptance failed\n' >&2
    fi
    log "$( [[ "$exit_status" == 0 ]] && printf PASS || printf FAIL ) result=$output_dir/result.json"
  fi
  exit "$exit_status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

[[ "${ACCEPT_EULA:-}" == Y ]] || fail 'Explicit ACCEPT_EULA=Y is required; no license choice is inferred.'
for required in node nvidia-smi ss realpath mktemp timeout; do
  command -v "$required" >/dev/null || fail "Missing prerequisite: $required"
done
[[ "$policy_port" =~ ^[0-9]+$ && "$policy_port" -ge 1024 && "$policy_port" -le 65535 ]] || fail 'Invalid policy port'
[[ "$minimum_free_mib" =~ ^[0-9]+$ && "$minimum_free_mib" -ge 24000 ]] || fail 'Require at least 24000 MiB initial free VRAM'
[[ "$seed" =~ ^[0-9]+$ && "$seed" -le 2147483647 ]] || fail 'Invalid nonnegative seed'
[[ -d "$output_parent" ]] || fail 'Output parent must already exist'
model_dir=$(realpath -- "$model_dir")
output_parent=$(realpath -- "$output_parent")
for mount_source in "$model_dir" "$recipe_dir" "$package_dir" "$output_parent"; do
  [[ "$mount_source" != *','* && "$mount_source" != *$'\n'* ]] || fail 'Mount paths cannot contain commas/newlines'
done
for helper in probe_arena_scene.py probe_vla_contacts.py run_recorded_baseline.py; do
  [[ -f "$recipe_dir/$helper" ]] || fail "Missing checked-in helper $helper"
done
docker_call info >/dev/null 2>&1 || fail 'Docker unavailable (use CLAWSPINE_DOCKER_SUDO=1 if appropriate)'
for selected_image in "$arena_image" "$policy_image"; do
  revision=$(docker_call image inspect --format '{{index .Config.Labels "org.clawspine.arena.revision"}}' "$selected_image") || fail "Image missing: $selected_image"
  [[ "$revision" == aad4f25f44cc439c363c2b60f1fd170dfd10d2a5 ]] || fail "Image has wrong Arena pin: $selected_image"
  revision=$(docker_call image inspect --format '{{index .Config.Labels "org.clawspine.gr00t.revision"}}' "$selected_image") || fail "Cannot inspect GR00T pin: $selected_image"
  [[ "$revision" == e29d8fc50b0e4745120ae3fb72447986fe638aa6 ]] || fail "Image has wrong GR00T pin: $selected_image"
done
arena_image_id=$(docker_call image inspect --format '{{.Id}}' "$arena_image") || fail 'Cannot resolve Arena image ID'
policy_image_id=$(docker_call image inspect --format '{{.Id}}' "$policy_image") || fail 'Cannot resolve policy image ID'
if [[ "$arena_image" == "$default_arena_image" ]]; then
  [[ "$arena_image_id" == sha256:60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33 ]] || fail 'Default Arena runtime tag no longer identifies the accepted image'
fi
if [[ "$policy_image" == "$default_policy_image" ]]; then
  [[ "$policy_image_id" == sha256:37b7717f756a2f0a19be45a55da5f13fea6585e334ec4d56d57b0b58b8bfe523 ]] || fail 'Default GR00T tag no longer identifies the accepted image'
fi
[[ -z "$(ss -H -ltn "sport = :$policy_port")" ]] || fail "Loopback policy port $policy_port is already occupied; existing service left untouched"
check_vram() {
  local required=$1 available
  available=$(nvidia-smi -i 0 --query-gpu=memory.free --format=csv,noheader,nounits)
  available=${available//[[:space:]]/}
  [[ "$available" =~ ^[0-9]+$ ]] || fail 'Cannot read GPU 0 free VRAM'
  [[ "$available" -ge "$required" ]] || fail "GPU 0 has ${available} MiB free, needs ${required} MiB; no external model will be unloaded"
  log "GPU 0 free VRAM: ${available} MiB (required ${required} MiB)"
}
check_vram "$minimum_free_mib"
# Native dependencies are imported only in containers. Host Node verifies files.
node -e '
const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto");
const root=process.argv[1], manifest=JSON.parse(fs.readFileSync(path.join(root,"download-manifest.json")));
if(manifest.status!=="verified"||manifest.revision!=="dfe74af855007f26093f362cd2d7a2f404b64b93")throw Error("Wrong model manifest");
const digests={"model-00001-of-00002.safetensors":"29d7dc38f4fada7e8c1265f6ac7a938a30209d8d3271b8760e973ec506bb2ef7","model-00002-of-00002.safetensors":"be6a1dc023b99a4e9b0562dbf1660a216298815177151ca42c8a18c75876fe63"};
(async()=>{for(const[name,expected]of Object.entries(digests)){const hash=crypto.createHash("sha256");for await(const chunk of fs.createReadStream(path.join(root,name)))hash.update(chunk);if(hash.digest("hex")!==expected)throw Error("Pinned weight mismatch: "+name);}})().catch(e=>{console.error(e.message);process.exitCode=1;});
' "$model_dir" || fail 'Pinned model verification failed'
output_dir=$(mktemp -d "$output_parent/clawspine-vla-physical.XXXXXXXX")
run_id="$(basename "$output_dir" | tr '[:upper:]' '[:lower:]')-$$"
mkdir "$output_dir/scene" "$output_dir/physical"
log "Artifacts: $output_dir"
docker_call image inspect "$arena_image_id" "$policy_image_id" --format '{{.Id}} {{json .RepoTags}}' > "$output_dir/images.txt"

common_options=(--pull never --network host --device nvidia.com/gpu=0 --shm-size 8g
  --label "org.clawspine.vla-baseline.run=$run_id" --label 'org.clawspine.vla-baseline.scope=standalone'
  --env "ACCEPT_EULA=$ACCEPT_EULA" --env PRIVACY_CONSENT=N --env OMNI_KIT_ALLOW_ROOT=1
  --env PYTHONUNBUFFERED=1 --env WANDB_MODE=disabled)
sim_options=(--mount "type=bind,src=$recipe_dir,dst=/probe,readonly"
  --mount "type=bind,src=$package_dir,dst=/checks-vla/vla_isaac,readonly"
  --env PYTHONPATH=/checks-vla:/workspace)

start_container() {
  local name=$1; shift
  owned_names+=("$name")
  docker_call run --detach --name "$name" "${common_options[@]}" "$@" > "$output_dir/$name.id"
}
wait_container() {
  local name=$1 maximum=$2 started=$SECONDS running code
  while true; do
    running=$(docker_call inspect --format '{{.State.Running}}' "$name") || fail "Lost owned container $name"
    [[ "$running" == true ]] || break
    (( SECONDS - started < maximum )) || fail "Timed out waiting for $name"
    sleep 2
  done
  docker_call logs "$name" > "$output_dir/$name.log" 2>&1
  code=$(docker_call inspect --format '{{.State.ExitCode}}' "$name")
  [[ "$code" == 0 ]] || fail "$name exited $code (see its log)"
}
check_artifact() {
  node -e '
const fs=require("node:fs");const [file,kind]=process.argv.slice(1);const r=JSON.parse(fs.readFileSync(file));
if(kind==="scene"){
if(r.schema!=="clawspine.arena-scene-readiness.v1"||r.status!=="passed"||r.environment!=="galileo_g1_locomanip_pick_and_place"||r.physicalDemoAccepted!==false||r.vlaPolicyCalled!==false)throw Error("Scene readiness did not pass");
}else{
if(r.schema!=="clawspine.arena-native-vla-physical-contacts.v1"||r.status!=="physical-witness-passed"||r.physicalDemoAccepted!==true||r.harnessAccepted!==false||r.initialResetOnly!==true||r.witness?.ok!==true||!(r.modelRpc?.completed>0)||r.cleanup?.remoteClientClosed!==true||r.cleanup?.environmentClosed!==true)throw Error("Strict standalone physical witness or cleanup did not pass; Kit exit 0 is not acceptance");
}' "$1" "$2" || fail "$2 JSON acceptance failed; inspect $1"
}

stage=scene-readiness
scene_name="$run_id-scene"
start_container "$scene_name" "${sim_options[@]}" --mount "type=bind,src=$output_dir/scene,dst=/output" \
  "$arena_image_id" /probe/probe_arena_scene.py --output-dir /output --steps 25 --seed "$seed"
log 'Running actual Galileo/G1 scene readiness and standing probe'
wait_container "$scene_name" 900
check_artifact "$output_dir/scene/arena-scene-readiness.json" scene

stage=policy-readiness
policy_name="$run_id-policy"
start_container "$policy_name" --mount "type=bind,src=$model_dir,dst=/models/isaaclab_arena/locomanipulation_tutorial/checkpoint-20000,readonly" \
  --env HF_HUB_OFFLINE=1 --env TRANSFORMERS_OFFLINE=1 "$policy_image_id" \
  -m isaaclab_arena.remote_policy.remote_policy_server_runner --host 127.0.0.1 --port "$policy_port" \
  --policy_type isaaclab_arena_gr00t.policy.gr00t_remote_policy.Gr00tRemoteServerSidePolicy \
  --policy_config_yaml_path isaaclab_arena_gr00t/policy/config/g1_locomanip_gr00t_closedloop_config.yaml --policy_device cuda
log "Loading private GR00T policy on host loopback:$policy_port"
readiness_code="$owned_policy_listener_code"$'\n''
# OWNED_LOOPBACK_READINESS: do not accept another host-network policy service.
import json,sys,zmq
from isaaclab_arena.remote_policy.message_serializer import MessageSerializer
ctx=zmq.Context(); sock=ctx.socket(zmq.REQ)
sock.setsockopt(zmq.LINGER,0); sock.setsockopt(zmq.RCVTIMEO,1000); sock.setsockopt(zmq.SNDTIMEO,1000)
try:
 sock.connect("tcp://127.0.0.1:"+sys.argv[1])
 sock.send(MessageSerializer.to_bytes({"endpoint":"ping"})); ping=MessageSerializer.from_bytes(sock.recv())
 if isinstance(ping,dict) and "error" in ping: raise RuntimeError("Native ping failed")
 sock.send(MessageSerializer.to_bytes({"endpoint":"get_init_info","data":{"requested_action_mode":"chunk"}}))
 r=MessageSerializer.from_bytes(sock.recv()); c=r.get("config",{})
 assert r.get("status")=="success" and c.get("action_dim")==50 and c.get("action_chunk_length")==50 and c.get("action_horizon")==50
 assert set(c.get("observation_keys",[]))=={"camera_obs.robot_head_cam_rgb","policy.robot_joint_pos"}
 require_owned_listener(int(sys.argv[1]))
 print(json.dumps({"status":"ready","nativeProtocol":c,"modelInferenceRequested":False}))
finally:
 sock.close(); ctx.term()
'
readiness_started=$SECONDS
while true; do
  [[ "$(docker_call inspect --format '{{.State.Running}}' "$policy_name")" == true ]] || fail 'Owned policy container exited during loading'
  if docker_bounded 15 exec "$policy_name" /isaac-sim/python.sh -c "$readiness_code" "$policy_port" \
      > "$output_dir/policy-readiness.json" 2> "$output_dir/policy-readiness.log"; then break; fi
  (( SECONDS - readiness_started < 300 )) || fail 'Native policy readiness timed out'
  sleep 2
done
check_vram 12000

stage=physical-episode
physical_name="$run_id-physical"
physical_options=()
if [[ "$disable_support_sleep" == 1 ]]; then
  physical_options+=(--disable-support-sleep)
  log 'Explicit opt-in: disable sleep only for brown_box and blue_sorting_bin; recorded in physical evidence'
fi
[[ "$(docker_call inspect --format '{{.State.Running}}' "$policy_name")" == true ]] || fail 'Owned policy exited before physical admission'
docker_bounded 15 exec "$policy_name" /isaac-sim/python.sh -c "$owned_policy_listener_code" "$policy_port" \
  > "$output_dir/physical-policy-ownership.log" 2>&1 || fail 'Owned policy listener unavailable before physical admission'
start_container "$physical_name" "${sim_options[@]}" --mount "type=bind,src=$output_dir/physical,dst=/output" \
  --mount "type=bind,src=$output_dir/scene,dst=/scene-readiness,readonly" \
  "$arena_image_id" /probe/probe_vla_contacts.py --output-dir /output --device cpu --seed "$seed" \
  --remote-host 127.0.0.1 --remote-port "$policy_port" \
  --scene-readiness /scene-readiness/arena-scene-readiness.json --max-steps 2000 --settle-steps 100 \
  --max-wall-seconds 1200 --capture-frame-stride 10 --capture-max-frames 200 --capture-video "${physical_options[@]}"
log 'Running one bounded native VLA episode with measured physical contacts; DSH is not started'
wait_container "$physical_name" 1500
check_artifact "$output_dir/physical/physical-contacts.json" physical
succeeded=1
stage=physical-witness-passed
# EXIT trap closes/removes only this run's containers, then writes final result.
