#!/usr/bin/env sh
# One command to ship a change.
#
#   ./scripts/release.sh "feat: add podium confetti"
#
# The repo deploys the *committed* web bundle (apps/web/dist), so the one thing
# a deploy can get wrong is shipping a stale UI. This script rebuilds it, proves
# it is fresh, runs the checks, then commits and pushes. Run the production
# deploy workflow separately after approval.
set -e

cd "$(CDPATH= cd "$(dirname "$0")/.." && pwd)"

msg="${1:-"release: $(date '+%Y-%m-%d %H:%M')"}"

echo "→ build web bundle"
pnpm build:web

echo "→ check bundle is not stale"
pnpm check:web

echo "→ typecheck"
pnpm typecheck

echo "→ tests"
pnpm test

if git diff --quiet && git diff --cached --quiet; then
  echo "✓ working tree clean — nothing to push"
  exit 0
fi

git add -A
git commit -m "$msg"
git push

echo "✓ pushed to $(git rev-parse --abbrev-ref HEAD) — Easypanel will redeploy"
