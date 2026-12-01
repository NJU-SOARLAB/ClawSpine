#!/usr/bin/env bash
# Preinstalled cluster Isaac + explicitly staged, versioned Arena/Lab source.
set -euo pipefail
: "${CLAWSPINE_ARENA_ROOT:?Set the verified Arena source overlay}"
task_python=${CLAWSPINE_ISAAC_PYTHON:-/opt/miniforge/envs/isaacray510/bin/python}
task_pythonpath="$CLAWSPINE_ARENA_ROOT"
for task_package in "$CLAWSPINE_ARENA_ROOT"/submodules/IsaacLab/source/isaaclab*; do
  if test -d "$task_package"; then task_pythonpath="$task_pythonpath:$task_package"; fi
done
if test -n "${CLAWSPINE_PYTHON_OVERLAY:-}"; then task_pythonpath="$CLAWSPINE_PYTHON_OVERLAY:$task_pythonpath"; fi
export PYTHONPATH="$task_pythonpath${PYTHONPATH:+:$PYTHONPATH}"
export ACCEPT_EULA=Y OMNI_KIT_ALLOW_ROOT=1
if test "${CLAWSPINE_DIAGNOSTIC_STACKS:-0}" = 1; then
  exec "$task_python" -c 'import faulthandler,os,runpy,sys; faulthandler.dump_traceback_later(90,repeat=True); script=sys.argv[1]; sys.argv=sys.argv[1:]; sys.path.insert(0,os.path.dirname(os.path.abspath(script))); runpy.run_path(script,run_name="__main__")' "$@"
fi
exec "$task_python" "$@"
