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

if ! systemctl show yahoot --property=ExecStart --value | grep -Fq '/srv/yahoot/bin/yahoot-server'; then
	echo "Install the Rust systemd unit during the approved cutover before using automatic deploys."
	exit 1
fi

echo "→ fetching"
BEFORE=$(git rev-parse HEAD)
git pull --quiet --ff-only origin main
AFTER=$(git rev-parse HEAD)

echo "→ compiling release"
"$HOME/.cargo/bin/cargo" build --locked --release
install -m 0755 target/release/yahoot-server bin/yahoot-server.new
mv -f bin/yahoot-server.new bin/yahoot-server
echo "→ updating $BEFORE to $AFTER"
echo "→ restarting service"
sudo systemctl restart yahoot

sleep 2
if curl -fsS localhost:3020/api/health >/dev/null; then
	echo "✓ deployed $AFTER — health OK"
else
	echo "✗ health check failed after restart — check: journalctl -u yahoot -n 50"
	exit 1
fi
