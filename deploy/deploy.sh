#!/usr/bin/env bash
# Pull the latest commit and restart. Runs ON the VPS, as the yahoot user —
# invoked by the GitHub Action (see .github/workflows/deploy.yml) or by hand:
#
#   ssh yahoot@your-vps /srv/yahoot/deploy/deploy.sh
#
# The web bundle (apps/web/dist) is committed, so there is no frontend build
# step here — a plain `git pull` brings the new UI with it.
set -euo pipefail

cd /srv/yahoot
export PATH="/usr/local/bin:$PATH"

echo "→ fetching"
git fetch --quiet origin
BEFORE=$(git rev-parse HEAD)
git reset --hard --quiet origin/main
AFTER=$(git rev-parse HEAD)

if [ "$BEFORE" = "$AFTER" ]; then
	echo "✓ already at $AFTER — nothing to do"
	exit 0
fi

echo "→ installing deps (skips if lockfile unchanged)"
bun install --frozen-lockfile --production

echo "→ migrating database"
# env.ts throws on a missing JWT_SECRET, so the migration needs the same
# environment the service runs with.
set -a && . /srv/yahoot/.env && set +a
bun run db:migrate

echo "→ restarting service"
sudo systemctl restart yahoot

sleep 2
if curl -fsS localhost:3020/api/health >/dev/null; then
	echo "✓ deployed $AFTER — health OK"
else
	echo "✗ health check failed after restart — check: journalctl -u yahoot -n 50"
	exit 1
fi
