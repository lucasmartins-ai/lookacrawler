#!/usr/bin/env bash
# Try a compiled binary away from the repository: `scripts/smoke-binary.sh <binary>`.
# Fails when a command fails or when the embedded Rust extractor does not load.
set -euo pipefail

binary="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
work="$(mktemp -d)"
trap 'rm -r "$work"' EXIT
cd "$work"
export HOME="$work"

"$binary" --version
"$binary" init --dry-run
"$binary" extract https://example.com --no-cache > page.md 2> errors.log || { cat errors.log >&2; exit 1; }
grep -q "documentation examples" page.md
if grep "Rust extractor" errors.log >&2; then exit 1; fi
echo "smoke test passed: $(basename "$binary")"
