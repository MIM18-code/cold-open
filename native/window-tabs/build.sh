#!/bin/sh
# Builds window_tabs.node. It uses only Node-API, which is ABI-stable, so Node's headers serve for Electron too.
set -eu
cd "$(dirname "$0")"
include="$(node -p "require('path').resolve(process.execPath, '../../include/node')")"
[ -f "$include/node_api.h" ] || { echo "node_api.h not found in $include" >&2; exit 1; }
mkdir -p build
clang++ -std=c++17 -fobjc-arc -O2 -arch arm64 -mmacosx-version-min=12.0 -bundle -undefined dynamic_lookup \
  -DNODE_GYP_MODULE_NAME=window_tabs -I"$include" -framework AppKit window_tabs.mm -o build/window_tabs.node
