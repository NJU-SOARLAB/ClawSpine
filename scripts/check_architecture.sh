#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

failures=0

reject_imports() {
  local scope="$1"
  local pattern="$2"
  local label="$3"
  local matches
  matches="$(rg -n --glob '*.ts' --glob '*.tsx' "$pattern" "$scope" || true)"
  if [[ -n "$matches" ]]; then
    echo "Architecture boundary violated: $label" >&2
    echo "$matches" >&2
    failures=$((failures + 1))
  fi
}

reject_imports packages/core \
  "from [\"'](?:@deepseek-ai/|@clawspine/(?:hr-|dsh-|adapter-openclaw)|openclaw)" \
  '@clawspine/core must remain Harness-, HR-, and OpenClaw-neutral'

package_abi_leaks="$({
  rg -n --glob '*.ts' --glob '*.tsx' '@deepseek-ai/' packages/*/src || true
} | rg -v '^packages/dsh-runtime/src/compat/' || true)"
if [[ -n "$package_abi_leaks" ]]; then
  echo "Architecture boundary violated: packages must use dsh-runtime compatibility facades for Harness ABI" >&2
  echo "$package_abi_leaks" >&2
  failures=$((failures + 1))
fi

if ((failures > 0)); then
  exit 1
fi

echo "Architecture dependency boundaries are clean."
