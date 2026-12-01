#!/bin/zsh
# macOS Finder double-click wrapper; delegates to cross-platform start-realsense.sh.
exec /usr/bin/env bash "${0:A:h}/start-realsense.sh" "$@"
