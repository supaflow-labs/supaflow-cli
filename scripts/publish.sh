#!/usr/bin/env bash
set -euo pipefail

# Publish an already-reviewed version from protected main. Never commits or pushes main.
# Usage: ./scripts/publish.sh <exact-version>
VERSION="${1:-}"
if [[ $# != 1 || ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Usage: $0 <exact-version> (prepare the version through a PR first)" >&2
  exit 1
fi
cd "$(dirname "$0")/.."

verify_checkout() {
  [[ -z "$(git status --porcelain)" ]] || { echo 'Error: Working tree must be clean.' >&2; exit 1; }
  [[ "$(git branch --show-current)" == main ]] || { echo 'Error: Publish only from main.' >&2; exit 1; }
  local remote_main
  remote_main=$(git ls-remote --exit-code origin refs/heads/main)
  [[ "${remote_main%%[[:space:]]*}" == "$(git rev-parse HEAD)" ]] || { echo 'Error: HEAD must match remote main.' >&2; exit 1; }
}
verify_checkout
RELEASE_HEAD=$(git rev-parse HEAD)
node --input-type=module - "$VERSION" <<'NODE'
import fs from 'node:fs';
const expected = process.argv[2];
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
const source = fs.readFileSync('src/version.ts', 'utf8').match(/export const VERSION = '([^']+)';/)?.[1];
if (pkg.name !== '@getsupaflow/cli' || [pkg.version, lock.version, lock.packages?.['']?.version, source].some(v => v !== expected)) {
  console.error('Error: Package, lockfile and source versions must match the approved version. Prepare changes through a PR.');
  process.exit(1);
}
NODE

TAG="v$VERSION"
if git show-ref --verify --quiet "refs/tags/$TAG"; then
  echo 'Error: Local release tag exists; follow partial-release recovery.' >&2; exit 1
fi
remote_tag=$(git ls-remote origin "refs/tags/$TAG")
[[ -z "$remote_tag" ]] || { echo 'Error: Remote release tag exists.' >&2; exit 1; }
[[ "$(npm whoami)" == supa-flow ]] || { echo 'Error: Expected npm release identity supa-flow.' >&2; exit 1; }

# Only a confirmed E404 permits a new publication; authentication/network errors block it.
registry_result=$(mktemp)
trap 'rm -f "$registry_result"' EXIT
lookup_version() {
  npm view "@getsupaflow/cli@$VERSION" version --json --prefer-online >"$registry_result" 2>/dev/null
}
registry_matches() {
  node --input-type=module - "$registry_result" "$1" <<'NODE'
import fs from 'node:fs';
try {
  const result = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const expected = process.argv[3];
  if (expected === 'E404' ? result?.error?.code === 'E404' : result === expected) process.exit(0);
} catch {}
process.exit(1);
NODE
}
if lookup_version; then
  echo 'Error: Version already exists on npm; do not republish.' >&2; exit 1
elif ! registry_matches E404; then
  echo 'Error: Could not confirm version absence on npm. Resolve registry access before publishing.' >&2; exit 1
fi

npm run lint
npm test
npm pack --dry-run
verify_checkout
[[ "$(git rev-parse HEAD)" == "$RELEASE_HEAD" ]] || { echo 'Error: Release commit changed during checks.' >&2; exit 1; }

npm publish --access public
# Registry reads can lag an accepted upload. Only repeat the read.
retries=40
until lookup_version; do
  if ! registry_matches E404 || (( retries == 0 )); then
    echo "Error: npm accepted $VERSION but verification failed. Do not republish. Follow RELEASING.md to recover $TAG at $RELEASE_HEAD." >&2
    exit 1
  fi
  echo "Waiting for npm to list $VERSION. Checking again in 30 seconds ($retries retries left)." >&2
  sleep 30
  retries=$((retries - 1))
done
if ! registry_matches "$VERSION"; then
  echo "Error: Unexpected npm version after upload. Do not republish. Follow RELEASING.md to recover $TAG at $RELEASE_HEAD." >&2
  exit 1
fi
# Bind the tag to the checked commit even if another task moves the checkout.
git tag "$TAG" "$RELEASE_HEAD"
git push origin "refs/tags/$TAG:refs/tags/$TAG"
printf 'Published @getsupaflow/cli@%s from %s; main was not pushed.\n' "$VERSION" "$RELEASE_HEAD"
