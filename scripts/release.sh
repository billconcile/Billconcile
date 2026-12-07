#!/usr/bin/env bash
# Release Billconcile to npm. By default it only checks: typecheck, tests, build, pack every package, install the packs
# in an empty folder and run the CLI from there. With --publish it then publishes, in dependency order.
#
#   scripts/release.sh             # check only (safe to run any time)
#   scripts/release.sh --publish   # check, then npm publish (needs `npm login` and the @billconcile org)
#
# Every package must carry the same version (packages/*/package.json and VERSION in packages/cli/src/io.ts).
set -euo pipefail
cd "$(dirname "$0")/.."
ORDER=(pricing-engine core recorder stripe metronome providers cli mcp)
PUBLISH=${1:-}

version=$(node -p "require('./packages/cli/package.json').version")
for p in "${ORDER[@]}"; do
  v=$(node -p "require('./packages/$p/package.json').version")
  [ "$v" = "$version" ] || { echo "✗ packages/$p is $v, the CLI is $version: give them one version"; exit 1; }
done
grep -q "VERSION = '$version'" packages/cli/src/io.ts || { echo "✗ packages/cli/src/io.ts VERSION is not $version"; exit 1; }
echo "Version $version"

npm run typecheck
npx vitest run
npm run build
for p in "${ORDER[@]}"; do cp LICENSE "packages/$p/LICENSE"; done
# The CLI's package page shows the repository's README: copied when packing (its prepack script), never committed.

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for p in "${ORDER[@]}"; do (cd "packages/$p" && npm pack --silent --pack-destination "$work" >/dev/null); done
mkdir "$work/fresh"
(
  cd "$work/fresh"
  npm init -y >/dev/null
  npm install --silent --no-audit --no-fund "$work"/*.tgz
  [ "$(npx billconcile --version)" = "$version" ] || { echo "✗ the installed CLI does not report $version"; exit 1; }
  cp -r "$OLDPWD/examples/revenue-assurance" ex
  cd ex
  set +e; npx billconcile assure --json > out.json; code=$?; set -e
  [ "$code" = 1 ] || { echo "✗ the example should exit 1 (it has planted faults), got $code"; exit 1; }
  node -e "const r=require('./out.json'); if (r.summary.discrepancies !== 4) { console.error(r.summary); process.exit(1) }"
  # The MCP server starts on the report and stops cleanly when its client goes away.
  node -e "
    const { spawn } = require('child_process');
    const p = spawn('npx', ['billconcile-mcp', '--report', 'out.json'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err += d; });
    setTimeout(() => p.stdin.end(), 3000);
    p.on('exit', () => { if (!err.includes('read-only')) { console.error('✗ billconcile-mcp did not start: ' + err); process.exit(1); } });
  "
)
echo "✓ The packed packages install in an empty folder and the CLI runs the example correctly."

if [ "$PUBLISH" != "--publish" ]; then
  echo "Checked only. To publish: scripts/release.sh --publish"
  exit 0
fi
# In the Release workflow npm authenticates by OIDC (trusted publishing), so there is no login to check.
[ -n "${GITHUB_ACTIONS:-}" ] || npm whoami >/dev/null || { echo "✗ not logged in: npm login"; exit 1; }
for p in "${ORDER[@]}"; do
  name=$(node -p "require('./packages/$p/package.json').name")
  if npm view "$name@$version" version >/dev/null 2>&1; then echo "· $name@$version is already published"; continue; fi
  (cd "packages/$p" && npm publish)
  echo "✓ published $name@$version"
done
echo "Done. Try it: npx billconcile@$version --version"
