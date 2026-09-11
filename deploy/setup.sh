#!/usr/bin/env bash
# First-time provisioning for a fresh Ubuntu 24.04 VPS. Run once, as root.
#
#   ssh ubuntu@your-vps 'sudo DOMAIN=quiz.example.com bash -s' < deploy/setup.sh
#
# DOMAIN is required — Caddy uses it for automatic HTTPS, and the app uses it as
# WEB_ORIGIN. No DNS of your own? sslip.io resolves any IP without registration:
# <your-ip-with-dashes>.sslip.io resolves to that IP, and Let's Encrypt issues
# a real certificate for it.
#
# Several names may be given, space or comma separated:
#
#   DOMAIN="quiz.school.sch.id 1-2-3-4.sslip.io"
#
# Caddy then serves and certificates all of them, and the FIRST is the canonical
# one written to WEB_ORIGIN. That is what makes a domain move safe: serve the old
# and new name together until DNS has propagated, then re-run with only the new
# one. Dropping the old name before its DNS has caught up would take the site
# down for anyone still being sent to it.
#
# Idempotent: safe to re-run. It never overwrites an existing JWT_SECRET.
set -euo pipefail

REPO="${REPO:-https://github.com/andynur/yahoot.git}"
DOMAIN="${DOMAIN:?set DOMAIN=your.domain (or <ip-with-dashes>.sslip.io)}"
APP_USER=yahoot
APP_DIR=/srv/yahoot

# Caddy wants a comma-separated site address; WEB_ORIGIN wants exactly one name.
DOMAIN_LIST=$(echo "$DOMAIN" | tr ',' ' ' | xargs)
CADDY_SITE=$(echo "$DOMAIN_LIST" | tr ' ' ',' | sed 's/,/, /g')
PRIMARY_DOMAIN=${DOMAIN_LIST%% *}

echo "==> provisioning $CADDY_SITE from $REPO"
echo "    canonical origin: https://$PRIMARY_DOMAIN"

# --- base packages -------------------------------------------------------
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl unzip sqlite3 ca-certificates

# --- app user (owns the app; CI ssh's in as this user to deploy) ----------
id "$APP_USER" &>/dev/null || useradd --system --create-home --shell /bin/bash "$APP_USER"

# The only root powers it gets: restarting its own service + reloading Caddy.
cat >/etc/sudoers.d/yahoot <<EOF
$APP_USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart yahoot, /usr/bin/systemctl reload caddy
EOF
chmod 440 /etc/sudoers.d/yahoot

# --- Bun, system-wide ----------------------------------------------------
# Deliberately /usr/local, not ~/.bun: the systemd unit runs with
# ProtectHome=true, so a binary under /home would be invisible to the service.
if [ ! -x /usr/local/bin/bun ]; then
	curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash
fi
/usr/local/bin/bun --version

# --- clone / update the repo ---------------------------------------------
if [ ! -d "$APP_DIR/.git" ]; then
	git clone --depth 50 "$REPO" "$APP_DIR"
fi
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
git config --system --add safe.directory "$APP_DIR"

install -d -o "$APP_USER" -g "$APP_USER" "$APP_DIR/data" "$APP_DIR/apps/server/uploads" "$APP_DIR/backups"

# --- .env — generate once, then only ever refresh WEB_ORIGIN -------------
if [ ! -f "$APP_DIR/.env" ]; then
	cat >"$APP_DIR/.env" <<EOF
NODE_ENV=production
SERVER_PORT=3020
BIND_HOST=127.0.0.1
DATABASE_PATH=$APP_DIR/data/yahoot.db
JWT_SECRET=$(openssl rand -hex 32)
WEB_ORIGIN=https://$PRIMARY_DOMAIN
EOF
	echo ">> generated $APP_DIR/.env with a fresh JWT_SECRET"
else
	# Rotating the secret would log every teacher out; only the origin follows DOMAIN.
	sed -i "s#^WEB_ORIGIN=.*#WEB_ORIGIN=https://$PRIMARY_DOMAIN#" "$APP_DIR/.env"
	grep -q '^BIND_HOST=' "$APP_DIR/.env" || echo 'BIND_HOST=127.0.0.1' >>"$APP_DIR/.env"
	echo ">> kept existing JWT_SECRET, updated WEB_ORIGIN"
fi
chown "$APP_USER:$APP_USER" "$APP_DIR/.env"
chmod 600 "$APP_DIR/.env"

# --- dependencies + schema ----------------------------------------------
su -s /bin/bash "$APP_USER" -c "cd $APP_DIR && /usr/local/bin/bun install --frozen-lockfile --production"
su -s /bin/bash "$APP_USER" -c "cd $APP_DIR && set -a && . $APP_DIR/.env && set +a && /usr/local/bin/bun run db:migrate"

# --- Caddy (automatic HTTPS) --------------------------------------------
if ! command -v caddy &>/dev/null; then
	apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https
	curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' |
		gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
	curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
		>/etc/apt/sources.list.d/caddy-stable.list
	apt-get update -qq && apt-get install -y -qq caddy
fi

# Keep the credentials out of the repository. The hash is safe to give the
# application; the one-time plaintext can be recovered over SSH only.
if [ ! -f /etc/caddy/yahoot-ops.env ]; then
	OPS_PASSWORD=$(openssl rand -base64 24 | tr -d '\n')
	OPS_PASSWORD_HASH=$(caddy hash-password --plaintext "$OPS_PASSWORD")
	install -m 600 /dev/null /etc/caddy/yahoot-ops.env
	{
		echo "YAHOOT_OPS_PASSWORD_HASH='$OPS_PASSWORD_HASH'"
		echo "# Retrieve the initial password securely: sudo cat /etc/caddy/yahoot-ops-password"
	} >/etc/caddy/yahoot-ops.env
	printf '%s\n' "$OPS_PASSWORD" >/etc/caddy/yahoot-ops-password
	chmod 600 /etc/caddy/yahoot-ops-password
	echo ">> generated private /ops credentials; retrieve with sudo cat /etc/caddy/yahoot-ops-password"
fi

# The app verifies the same bcrypt hash and then issues its own signed,
# HttpOnly session cookie. This avoids browser Basic Auth dialogs while keeping
# the plaintext outside both the repository and the application environment.
if ! grep -q '^OPS_PASSWORD_HASH=' "$APP_DIR/.env"; then
	OPS_PASSWORD_HASH=$(sed -n "s/^YAHOOT_OPS_PASSWORD_HASH='\\(.*\\)'$/\\1/p" /etc/caddy/yahoot-ops.env)
	[ -n "$OPS_PASSWORD_HASH" ]
	printf "OPS_PASSWORD_HASH='%s'\\n" "$OPS_PASSWORD_HASH" >>"$APP_DIR/.env"
	chown "$APP_USER:$APP_USER" "$APP_DIR/.env"
	chmod 600 "$APP_DIR/.env"
fi

install -d -m 755 /etc/systemd/system/caddy.service.d
cat >/etc/systemd/system/caddy.service.d/yahoot-ops.conf <<EOF
[Service]
EnvironmentFile=/etc/caddy/yahoot-ops.env
EOF
systemctl daemon-reload

# Written here rather than copied, so the domain is baked in with no hand-editing.
cat >/etc/caddy/Caddyfile <<EOF
# Managed by deploy/setup.sh — re-run it to change the domain.
$CADDY_SITE {
	handle /api/realtime {
		reverse_proxy 127.0.0.1:8090 {
			transport http {
				read_timeout 360s
			}
		}
	}
	handle_path /beszel* {
		request_body {
			max_size 10MB
		}
		reverse_proxy 127.0.0.1:8090 {
			transport http {
				read_timeout 360s
			}
		}
	}
	handle {
		reverse_proxy 127.0.0.1:3020
	}
	encode zstd gzip
}
EOF
set -a && . /etc/caddy/yahoot-ops.env && set +a
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl enable caddy
systemctl restart caddy

# --- systemd service ----------------------------------------------------
cp "$APP_DIR/deploy/yahoot.service" /etc/systemd/system/yahoot.service
systemctl daemon-reload
systemctl enable yahoot
systemctl restart yahoot

# --- 2 GB swap (cheap insurance on a 2 GB box during install) -----------
if [ ! -f /swapfile ]; then
	fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
	echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi

# --- nightly SQLite backup, 14 days retained ----------------------------
cat >/etc/cron.d/yahoot-backup <<EOF
# .backup is consistent even while a game is running.
0 2 * * * $APP_USER sqlite3 $APP_DIR/data/yahoot.db ".backup '$APP_DIR/backups/yahoot-\$(date +\\%F).db'" && find $APP_DIR/backups -name 'yahoot-*.db' -mtime +14 -delete
EOF
chmod 644 /etc/cron.d/yahoot-backup

# --- firewall -----------------------------------------------------------
if command -v ufw &>/dev/null; then
	ufw allow OpenSSH >/dev/null
	ufw allow 80/tcp >/dev/null
	ufw allow 443/tcp >/dev/null
	ufw --force enable >/dev/null
fi

# --- verify -------------------------------------------------------------
sleep 3
echo
if curl -fsS "http://127.0.0.1:3020/api/health" >/dev/null; then
	echo "✓ yahoot is up on :3020 — https://$PRIMARY_DOMAIN"
	for d in $DOMAIN_LIST; do
		[ "$d" = "$PRIMARY_DOMAIN" ] || echo "  also served: https://$d"
	done
else
	echo "✗ health check failed. Logs: journalctl -u yahoot -n 50 --no-pager"
	exit 1
fi
