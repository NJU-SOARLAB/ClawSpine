#!/usr/bin/env bash
set -euo pipefail
umask 077
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$script_dir"

base="${PIPER_HOME:-$HOME/.local/share/clawspine/piper}"
py="${PIPER_PYTHON:-$base/venv/bin/python}"
config_file="${PIPER_CONFIG:-$base/hardware.json}"
exec 2> >(tee "$base/realsense-capture.log" >&2)

serial=$("$py" -c 'import json,sys;print(json.load(open(sys.argv[1]))["serial"])' "$config_file")
sdk_serial=$("$py" -c 'import json,sys;c=json.load(open(sys.argv[1]));print(c.get("sdkSerial",c["serial"]))' "$config_file")

build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT

os="$(uname -s)"
if [[ "$os" == "Darwin" ]]; then
  rs="$(brew --prefix librealsense)"
  /usr/bin/clang++ -std=c++17 -O2 realsense-stream.cpp -I"$rs/include" -L"$rs/lib" -lrealsense2 -o "$build/capture"
  # libusb on macOS requires USB capture privilege. Only the camera helper uses it.
  echo 'D435 RGB + Z16 (macOS). Authenticate here to open the camera USB interfaces. Stop with Ctrl-C.'
  /usr/bin/sudo -v
elif [[ "$os" == "Linux" ]]; then
  if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists realsense2; then
    # shellcheck disable=SC2046
    c++ -std=c++17 -O2 realsense-stream.cpp $(pkg-config --cflags --libs realsense2) -o "$build/capture"
  else
    c++ -std=c++17 -O2 realsense-stream.cpp -lrealsense2 -o "$build/capture"
  fi
  echo 'D435 RGB + Z16 (Linux). Running with udev permissions. Stop with Ctrl-C.'
else
  echo "Unsupported OS for RealSense capture: $os" >&2
  exit 1
fi

"$py" realsense-frames.py "$base/realsense/$serial" "$serial" "$build/capture" "$sdk_serial"
