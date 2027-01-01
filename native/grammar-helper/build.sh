#!/bin/sh
# Builds grammar-helper. -file-prefix-map keeps this checkout's path out of the binary.
set -eu
cd "$(dirname "$0")"
mkdir -p build
swiftc -O -target arm64-apple-macos14.0 -file-prefix-map "$PWD=." grammar-helper.swift -o build/grammar-helper
