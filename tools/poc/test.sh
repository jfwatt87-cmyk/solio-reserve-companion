#!/usr/bin/env bash
# Proves the rules the proof-of-concept server enforces (reports spec, section 9). exit 0 = all pass.
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p node_modules/.cache/poc
npx esbuild tools/poc/server.ts --bundle --platform=node --format=esm --log-level=warning --outfile=node_modules/.cache/poc/server.mjs
npx esbuild tools/poc/test_server.ts --bundle --platform=node --format=esm --log-level=warning --outfile=node_modules/.cache/poc/test_server.mjs
node --disable-warning=ExperimentalWarning node_modules/.cache/poc/test_server.mjs
