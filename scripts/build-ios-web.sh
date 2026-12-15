#!/bin/bash
# Build the iOS editor canvas into mobile/ios/ColaMDReader/EditorWeb/.
#
#   scripts/build-ios-web.sh               type-check src/ios, build, write manifest.json
#   scripts/build-ios-web.sh --if-missing  skip only when scripts/verify-ios-web.sh
#                                          accepts the existing EditorWeb (manifest,
#                                          source hash and file hashes all current);
#                                          anything missing, stale or damaged rebuilds
#
# Output: EditorWeb/index.html (default entry, no network images),
#         EditorWeb/index-remote.html (same page, https images admitted by its CSP;
#         loaded only after the user allows remote images for a document),
#         EditorWeb/assets/*, EditorWeb/manifest.json (scripts/ios-web-manifest.mjs:
#         input SHA-256 over the sources, plus every output file and its hash).
# Xcode never runs this: it only verifies and copies (see mobile/ios/README.md).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/mobile/ios/ColaMDReader/EditorWeb"
MANIFEST_TOOL="$ROOT/scripts/ios-web-manifest.mjs"
VERIFY_TOOL="$ROOT/scripts/verify-ios-web.sh"

# Xcode and launchd start without the user's shell PATH.
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  for candidate in "$HOME"/.nvm/versions/node/*/bin; do
    [[ -x "$candidate/node" ]] && export PATH="$candidate:$PATH"
  done
fi

if [[ "${1:-}" == "--if-missing" ]]; then
  if [[ -f "$VERIFY_TOOL" ]] && /bin/bash "$VERIFY_TOOL" "$ROOT"; then
    echo "EditorWeb is current: $OUT"
    exit 0
  fi
  echo "EditorWeb missing or stale: rebuilding"
fi

command -v node >/dev/null 2>&1 || { echo "error: node not found; run 'npm ci' then 'npm run build:ios' in $ROOT" >&2; exit 1; }

cd "$ROOT"
[[ -d node_modules ]] || { echo "error: node_modules missing; run 'npm ci' first" >&2; exit 1; }

# Hash the inputs before building: the manifest step compares it with a hash taken
# after the build, so a source edited mid-build can never ship under the old hash.
SOURCE_SHA256=""
if [[ -f "$MANIFEST_TOOL" ]]; then
  SOURCE_SHA256="$(node "$MANIFEST_TOOL" --inputs)"
fi

npx tsc -p src/ios/tsconfig.json --noEmit
# Hidden source maps: the manifest step reads them to list the bundled packages and
# their licences, then deletes every .map before hashing. None reach the app.
npx vite build --config vite.ios.config.ts --logLevel warn --sourcemap hidden

INDEX="$OUT/index.html"

# The bundle must load from colamd-app:// with relative paths only.
if grep -q 'src="/' "$INDEX" || grep -q 'href="/' "$INDEX"; then
  echo "error: absolute asset path in $INDEX" >&2
  exit 1
fi

# Every inline <script> must be admitted by hash in the page's CSP, exactly as built.
node - "$INDEX" <<'NODE'
const fs = require('node:fs')
const crypto = require('node:crypto')
const file = process.argv[2]
const html = fs.readFileSync(file, 'utf8')
const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)
if (!csp) { console.error(`error: no CSP meta in ${file}`); process.exit(1) }
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1])
if (scripts.length === 0) { console.error('error: inline first-frame scripts missing'); process.exit(1) }
for (const body of scripts) {
  const hash = `'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`
  if (!csp[1].includes(hash)) { console.error(`error: CSP lacks ${hash} for an inline script in ${file}`); process.exit(1) }
}
if (/img-src[^;]*https:/.test(csp[1])) { console.error('error: default entry must not admit https images'); process.exit(1) }
NODE

# The remote-image entry: the same page, with https admitted for images only.
sed -E "s#(img-src [^;\"]*)#\\1 https:#" "$INDEX" > "$OUT/index-remote.html"
grep -q "img-src 'self' colamd-app: colamd-file: data: blob: https:" "$OUT/index-remote.html" || {
  echo "error: could not derive index-remote.html CSP" >&2; exit 1;
}

if [[ -f "$MANIFEST_TOOL" ]]; then
  node "$MANIFEST_TOOL" "$SOURCE_SHA256"
else
  # Without the generator the bundle cannot be verified by Xcode: say so loudly and
  # never leave source maps behind.
  find "$OUT" -name '*.map' -delete
  echo "warning: $MANIFEST_TOOL missing; EditorWeb/manifest.json not written (Xcode verification will fail)" >&2
fi

echo "EditorWeb built: $OUT ($(find "$OUT" -type f | wc -l | tr -d ' ') files, $(du -sh "$OUT" | cut -f1))"
