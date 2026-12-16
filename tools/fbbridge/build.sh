#!/bin/sh
# Build fbbridge from source into tools/fbbridge/bin/fbbridge (never committed).
# Needs Go (brew install go) and a C compiler for the SQLite driver (Xcode
# command line tools on macOS).
set -eu
cd "$(dirname "$0")"
if ! command -v go >/dev/null 2>&1; then
  echo "fbbridge: Go is not installed. Run: brew install go" >&2
  exit 1
fi
mkdir -p bin
CGO_ENABLED=1 go build -trimpath -o bin/fbbridge .
echo "Built $(pwd)/bin/fbbridge"
