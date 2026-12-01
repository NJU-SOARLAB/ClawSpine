#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
profile="${CLAWSPINE_DSH_PROFILE:-clawspine}"

cd "$repo_dir"

export PATH="$repo_dir/scripts/dsh-bin:${PATH:-/usr/bin:/bin}"

# Profiles install workspace packages through local links, so an existing dist
# file is not evidence that it matches the current source or its dependencies.
# Always run the incremental workspace build before handing control to DSH.
# Harness, esbuild and native persistence helpers require pnpm's physical
# dependency graph. ROS uses its own explicit profile-local module anchor.
build_node_options="${NODE_OPTIONS:-}"
build_node_options="${build_node_options//--preserve-symlinks-main/}"
build_node_options="${build_node_options//--preserve-symlinks/}"
echo "clawspine: building local DSH plugin artifacts" >&2
NODE_OPTIONS="$build_node_options" corepack pnpm@11.7.0 build >&2
export NODE_OPTIONS="$build_node_options"

CLAWSPINE_DSH_PROFILE="$profile" "$repo_dir/scripts/bootstrap_dsh_profile.sh" >&2

exec corepack pnpm@11.7.0 exec dsh --profile "$profile" "$@"
