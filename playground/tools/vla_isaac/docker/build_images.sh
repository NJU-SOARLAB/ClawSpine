#!/usr/bin/env bash
set -euo pipefail

recipe_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
vla_cache=${CLAWSPINE_VLA_CACHE:-${XDG_CACHE_HOME:-${HOME}/.cache}/clawspine/vla}
arena_source=${CLAWSPINE_ARENA_SOURCE:-${vla_cache}/sources/isaaclab-arena}
gr00t_source=${CLAWSPINE_GROOT_SOURCE:-${vla_cache}/sources/isaac-gr00t}
isaaclab_source=${CLAWSPINE_ISAACLAB_SOURCE:-${vla_cache}/sources/isaaclab}
build_target=${1:-gr00t}

if [[ "$build_target" != arena && "$build_target" != gr00t && "$build_target" != arena-runtime ]]; then
  printf 'Usage: bash %s [arena|gr00t|arena-runtime]\n' "$0" >&2
  exit 2
fi
if [[ "$build_target" == arena ]]; then
  default_image=clawspine/arena-vla:isaac5.1-aad4f25
elif [[ "$build_target" == arena-runtime ]]; then
  default_image=clawspine/arena-vla-runtime:isaac5.1-aad4f25-rsl3.1.2
else
  default_image=clawspine/arena-groot:isaac5.1-aad4f25-gn16-e29d8fc
fi
image_tag=${CLAWSPINE_VLA_IMAGE:-$default_image}
docker_cli=(docker)
if [[ "${CLAWSPINE_DOCKER_SUDO:-0}" == 1 ]]; then
  docker_cli=(sudo -n docker)
fi
if [[ "$build_target" == arena-runtime ]]; then
  runtime_base=${CLAWSPINE_ARENA_RUNTIME_BASE:-clawspine/arena-vla:isaac5.1-aad4f25}
  expected_base=${CLAWSPINE_ARENA_RUNTIME_BASE_ID:-sha256:a44993605b9b94021c2fcc1a474ee47d07eae530cf52153610b6264d546e0b6f}
  actual_base=$("${docker_cli[@]}" image inspect "$runtime_base" --format '{{.Id}}')
  [[ "$actual_base" == "$expected_base" ]] || {
    printf 'Refusing runtime overlay: parent ID differs from the verified base.\nExpected: %s\nActual: %s\n' "$expected_base" "$actual_base" >&2
    exit 1
  }
  "${docker_cli[@]}" buildx build --load --progress=plain --network=host --target arena_runtime \
    --build-arg "ARENA_RUNTIME_BASE=$runtime_base" \
    --build-arg "ARENA_RUNTIME_BASE_ID=$actual_base" \
    --tag "$image_tag" --file "$recipe_dir/Dockerfile" "$recipe_dir"
  [[ "$("${docker_cli[@]}" image inspect "$runtime_base" --format '{{.Id}}')" == "$actual_base" ]] || {
    printf 'Runtime parent tag changed during build; refusing acceptance.\n' >&2
    exit 1
  }
  runtime_id=$("${docker_cli[@]}" image inspect "$image_tag" --format '{{.Id}}')
  "${docker_cli[@]}" image inspect "$actual_base" "$runtime_id" --format '{{json .RootFS.Layers}}' \
    | node -e 'let input="";process.stdin.on("data",part=>input+=part);process.stdin.on("end",()=>{const [base,runtime]=input.trim().split("\n").map(JSON.parse);if(runtime.length<=base.length||!base.every((value,index)=>runtime[index]===value))throw new Error("Runtime does not inherit the exact verified parent layers");console.log("Verified runtime parent layers: "+base.length);});'
  "${docker_cli[@]}" image inspect "$runtime_id" --format 'Built runtime image: {{.Id}}; bytes: {{.Size}}'
  exit 0
fi
verify_source() {
  local source_dir=$1 expected=$2
  [[ -d "$source_dir" ]] || { printf 'Missing source: %s\n' "$source_dir" >&2; exit 1; }
  [[ "$(git -C "$source_dir" rev-parse HEAD)" == "$expected" ]] || {
    printf 'Wrong pinned revision: %s\n' "$source_dir" >&2; exit 1;
  }
  git -C "$source_dir" diff --quiet --ignore-submodules=all HEAD || {
    printf 'Tracked source edits found: %s (refusing an unrecorded build)\n' "$source_dir" >&2; exit 1;
  }
}
verify_source "$arena_source" aad4f25f44cc439c363c2b60f1fd170dfd10d2a5
verify_source "$gr00t_source" e29d8fc50b0e4745120ae3fb72447986fe638aa6
verify_source "$isaaclab_source" 5528d986d8909825a29f3c97656108abf054a261
"${docker_cli[@]}" info --format 'Docker root: {{.DockerRootDir}}; driver: {{.Driver}}'
# Export committed source only. Named contexts therefore cannot accidentally
# send untracked credentials, local patches, .git history or models to Docker.
# Keep this fresh task-owned context as an auditable build artifact.
build_context=$(mktemp -d "${vla_cache}/build-context.XXXXXXXX")
mkdir "$build_context/arena" "$build_context/gr00t" "$build_context/isaaclab"
git -C "$arena_source" archive HEAD | tar -xf - -C "$build_context/arena"
# GR00T inference imports only this package and its bundled Eagle resources;
# demo datasets and marketing GIFs are intentionally outside the build context.
git -C "$gr00t_source" archive HEAD gr00t pyproject.toml LICENSE README.md | tar -xf - -C "$build_context/gr00t"
git -C "$isaaclab_source" archive HEAD | tar -xf - -C "$build_context/isaaclab"
node "$recipe_dir/materialize_lfs.mjs" "$arena_source" "$build_context/arena" > "$build_context/arena-lfs.json"
node "$recipe_dir/materialize_lfs.mjs" "$gr00t_source" "$build_context/gr00t" > "$build_context/gr00t-lfs.json"
node "$recipe_dir/materialize_lfs.mjs" "$isaaclab_source" "$build_context/isaaclab" > "$build_context/isaaclab-lfs.json"
printf 'Building %s target=%s; weights are NOT included in build contexts.\n' "$image_tag" "$build_target"
printf 'Committed build contexts: %s\n' "$build_context"
"${docker_cli[@]}" buildx build --load --progress=plain --network=host --target "$build_target" \
  --build-context "arena_source=$build_context/arena" \
  --build-context "gr00t_source=$build_context/gr00t" \
  --build-context "isaaclab_source=$build_context/isaaclab" \
  --build-arg "ISAAC_SIM_IMAGE=${CLAWSPINE_ISAAC_SIM_IMAGE:-nvcr.io/nvidia/isaac-sim:5.1.0}" \
  --build-arg "MAX_JOBS=${CLAWSPINE_VLA_BUILD_JOBS:-4}" \
  --tag "$image_tag" --file "$recipe_dir/Dockerfile" "$recipe_dir"
"${docker_cli[@]}" image inspect "$image_tag" --format 'Built image: {{.Id}}; bytes: {{.Size}}'
