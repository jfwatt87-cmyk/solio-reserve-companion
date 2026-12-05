#!/usr/bin/env bash
# Publishes whatever is in the working copy (any branch, committed or not) to the test address
# https://solio-app.mettux.com. Not a release: the live app is untouched (DEPLOY.md).
set -euo pipefail
cd "$(dirname "$0")/../.."

npm run test:roads
npm run test:nav
npm run test:checklist
python3 tools/birds/verify_media.py  # every bird has a photo; calls are whole and credited
npm run build

# Keep the test copy out of search engines, and never let a phone hold on to an old shell.
printf '/*\n  X-Robots-Tag: noindex, nofollow\n\n/sw.js\n  Cache-Control: no-cache\n\n/version.json\n  Cache-Control: no-store\n' > dist/_headers

# CLOUDFLARE_API_TOKEN may belong to another account; always unset it (DEPLOY.md rule 2).
env -u CLOUDFLARE_API_TOKEN npx --yes wrangler@4.151.1 deploy --config tools/preview/wrangler.jsonc

want=$(sed -n 's/.*"sha":"\([^"]*\)".*/\1/p' dist/version.json)
for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
  # a new address may not resolve for the first minute: a failed curl is a retry, not a stop
  live=$(curl -s --max-time 10 "https://solio-app.mettux.com/version.json" | sed -n 's/.*"sha":"\([^"]*\)".*/\1/p' || true)
  [ -n "$want" ] && [ "$live" = "$want" ] && { echo "preview: VERIFIED, serving $live"; exit 0; }
  sleep 10
done
echo "preview: NOT verified: live reports '$live', expected '$want'" >&2
exit 1
