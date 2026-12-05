#!/usr/bin/env bash
# Proof of concept, this computer only: the local server plus the dev pages.
#   npm run poc                 then open http://localhost:5300/poc.html
#   POC_SPEED=60 npm run poc    escalation timers run 60x faster (1 minute = 1 second)
# Test staff PINs are written to tools/poc/data/accounts.local.txt on first run (not in git).
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p node_modules/.cache/poc
npx esbuild tools/poc/server.ts --bundle --platform=node --format=esm --log-level=warning --outfile=node_modules/.cache/poc/server.mjs
node --disable-warning=ExperimentalWarning node_modules/.cache/poc/server.mjs &
trap 'kill $! 2>/dev/null || true' EXIT
# POC_PORT and POC_WEB move the server and the pages, so a second copy can run beside the first (the tests do)
npx vite --port "${POC_WEB:-5300}" --strictPort "$@"
