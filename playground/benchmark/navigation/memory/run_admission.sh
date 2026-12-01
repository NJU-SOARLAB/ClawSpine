#!/bin/bash
set -euo pipefail
umask 077
# Invoked only as an md-ak shell task. Every mutable file is namespaced.
test ! -e "$OUTPUT_DIR"
mkdir -p "$OUTPUT_DIR"
export YOLO_CONFIG_DIR="$OUTPUT_DIR/ultralytics-config"
export PIP_CACHE_DIR="$OUTPUT_DIR/pip-cache"
export MPLCONFIGDIR="$OUTPUT_DIR/matplotlib"
export PYTHONDONTWRITEBYTECODE=1
unset DISPLAY
"$MEMORY_PYTHON" -m pip install --no-cache-dir --disable-pip-version-check --no-deps \
  --only-binary=:all: --target "$OUTPUT_DIR/deps" \
  ultralytics==8.4.54 opencv-python-headless==4.11.0.86 ultralytics-thop==2.0.18 \
  httpx==0.28.1 httpcore==1.0.9 h11==0.16.0 anyio==4.9.0 sniffio==1.3.1 \
  idna==3.10 certifi==2025.4.26 typing_extensions==4.13.2 \
  jsonschema==4.23.0 attrs==25.3.0 referencing==0.36.2 rpds-py==0.24.0 jsonschema-specifications==2025.4.1 \
  > "$OUTPUT_DIR/dependency-install.log" 2>&1
export PYTHONPATH="$OUTPUT_DIR/deps:$MEMORY_SOURCE/src/spatial_memory_evaluation"
# Observe installed identities without modifying Torch, CUDA or the simulator env.
"$MEMORY_PYTHON" -c 'import json,sys,torch,cv2,httpx,jsonschema,PIL; print(json.dumps({"python":sys.version,"torch":torch.__version__,"cuda":torch.version.cuda,"opencv":cv2.__version__}))' \
  > "$OUTPUT_DIR/runtime.json"
# Do not give the Habitat environment the other interpreter's dependency overlay.
env -u PYTHONPATH "$HABITAT_PYTHON" "$MEMORY_SOURCE/control/memory/capture_rgbd.py" \
  --output "$OUTPUT_DIR/rgbd" > "$OUTPUT_DIR/capture.log" 2>&1
result=0
for model in qwen3.8-flash deepseek-v4.1-flash; do
  set +e
  timeout --signal=TERM --kill-after=10s 270s "$MEMORY_PYTHON" \
    "$MEMORY_SOURCE/control/memory/admit_runtime.py" --model "$model" \
    --frames "$OUTPUT_DIR/rgbd/frames.json" --output "$OUTPUT_DIR/$model" \
    > "$OUTPUT_DIR/$model.log" 2>&1
  model_result=$?
  set -e
  if test "$model_result" -ne 0; then result=1; fi
done
exit "$result"
