#!/usr/bin/env bash
# Install official OpenPI and cache its original pi05_base checkpoint. No training.
set -euo pipefail

skill_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cache_root="${CLAWSPINE_BASIC_SKILLS_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/clawspine/basic-skills}"
openpi_dir="$cache_root/openpi"
openpi_commit="215abfb217dbac7d5f1273282331b9b1866c0479"
uv_bin="${UV_BIN:-$(command -v uv || true)}"
if [[ -z "$uv_bin" && -x "$HOME/.local/bin/uv" ]]; then
  uv_bin="$HOME/.local/bin/uv"
fi
if [[ -z "$uv_bin" ]]; then
  echo 'uv is required. Install uv, or set UV_BIN to its executable.' >&2
  exit 1
fi
mkdir -p "$cache_root"
if [[ ! -d "$openpi_dir/.git" ]]; then
  git clone https://github.com/Physical-Intelligence/openpi.git "$openpi_dir"
  git -C "$openpi_dir" checkout --detach "$openpi_commit"
fi
if [[ "$(git -C "$openpi_dir" rev-parse HEAD)" != "$openpi_commit" ]]; then
  echo "Expected OpenPI commit $openpi_commit in $openpi_dir; preserve this checkout and choose a fresh cache root." >&2
  exit 1
fi
if [[ -n "$(git -C "$openpi_dir" status --porcelain --untracked-files=no)" ]]; then
  echo 'OpenPI tracked files were modified; choose a clean cache root.' >&2
  exit 1
fi
GIT_LFS_SKIP_SMUDGE=1 UV_LINK_MODE=copy "$uv_bin" sync --project "$openpi_dir" --frozen --no-dev
"$openpi_dir/.venv/bin/python" "$skill_dir/download_checkpoint.py" "$cache_root/checkpoints/pi05_base"
OPENPI_DATA_HOME="$cache_root/openpi-data" "$openpi_dir/.venv/bin/python" - <<'PY'
from openpi.shared.download import maybe_download
print(maybe_download("gs://big_vision/paligemma_tokenizer.model", gs={"token": "anon"}))
PY
"$openpi_dir/.venv/bin/python" "$skill_dir/serve.py" --cache-root "$cache_root" --validate-only
echo "Ready. Start: $openpi_dir/.venv/bin/python $skill_dir/serve.py --cache-root $cache_root"
