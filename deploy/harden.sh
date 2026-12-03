#!/usr/bin/env bash
# Hardening + tuning for the VPS running Yahoot. Run once, as root, after
# setup.sh:
#
#   ssh ubuntu@your-vps 'sudo bash -s' < deploy/harden.sh
#
# Idempotent. Everything here is deliberately small: this box runs one Rust
# process for a classroom, so the goal is to close the obvious doors and raise
# the limits that a hundred simultaneous WebSockets actually hit — not to
# install an agent that costs more RAM than the app.
#
# ⚠️ It disables SSH password authentication. Make sure a key works FIRST; the
# script refuses to proceed if the invoking user has no authorized_keys.
set -euo pipefail

APP_USER=yahoot
export DEBIAN_FRONTEND=noninteractive

echo "==> hardening $(hostname)"

# --- refuse to lock anyone out -------------------------------------------
# ${SUDO_USER} is the human who ran this; if they have no key installed,
# turning off passwords would strand them at the next login.
ADMIN="${SUDO_USER:-root}"
ADMIN_HOME=$(getent passwd "$ADMIN" | cut -d: -f6)
if [ ! -s "$ADMIN_HOME/.ssh/authorized_keys" ]; then
	echo "✗ $ADMIN has no ~/.ssh/authorized_keys."
	echo "  Run 'ssh-copy-id $ADMIN@<host>' first — otherwise this locks you out."
	exit 1
fi
echo "✓ $ADMIN has $(wc -l <"$ADMIN_HOME/.ssh/authorized_keys") authorized key(s)"

# --- fail2ban: ban the SSH password sprayers ------------------------------
# The single most useful daemon on a box with a public SSH port. ~15 MB.
apt-get update -qq
apt-get install -y -qq fail2ban

cat >/etc/fail2ban/jail.local <<'EOF'
# Managed by deploy/harden.sh
[DEFAULT]
bantime  = 1h
findtime = 10m
maxretry = 5
# Ubuntu 24.04 has no /var/log/auth.log by default — sshd logs to the journal.
backend  = systemd
# ufw is the firewall, so bans must be inserted there, not into raw iptables.
banaction = ufw

[sshd]
enabled = true
maxretry = 4

# Repeat offenders across every jail get a long ban.
[recidive]
enabled  = true
bantime  = 1w
findtime = 1d
maxretry = 3
EOF

systemctl enable fail2ban >/dev/null
systemctl restart fail2ban

# --- sshd: keys only, no root ---------------------------------------------
# The filename has to sort FIRST, not last. OpenSSH keeps the first value it
# sees for a keyword, and Ubuntu's cloud-init ships 50-cloud-init.conf with
# "PasswordAuthentication yes" — a 99- drop-in is read after it and loses,
# silently. Verified: with 99-, `sshd -T` still reported passwords enabled.
rm -f /etc/ssh/sshd_config.d/99-hardening.conf
cat >/etc/ssh/sshd_config.d/00-hardening.conf <<'EOF'
# Managed by deploy/harden.sh — must sort before 50-cloud-init.conf.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
MaxAuthTries 3
X11Forwarding no
AllowAgentForwarding no
ClientAliveInterval 300
ClientAliveCountMax 2
EOF

# A syntax error here would leave the box unreachable after the restart.
sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd

# Assert the setting actually took, rather than trusting the file was written.
if [ "$(sshd -T | awk '/^passwordauthentication/{print $2}')" != "no" ]; then
	echo "✗ password authentication is still enabled — check for a drop-in in"
	echo "  /etc/ssh/sshd_config.d/ that sorts before 00-hardening.conf"
	exit 1
fi

# --- unattended security upgrades ----------------------------------------
apt-get install -y -qq unattended-upgrades
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF

# --- kernel: network hygiene + room for a class of WebSockets ------------
cat >/etc/sysctl.d/99-yahoot.conf <<'EOF'
# Managed by deploy/harden.sh

# A whole class connects in the same few seconds. The default accept queue is
# 4096 on modern kernels but somaxconn caps what the listener may ask for.
net.core.somaxconn = 1024
net.ipv4.tcp_max_syn_backlog = 2048

# SYN flood protection: cookies let the listener survive a full backlog.
net.ipv4.tcp_syncookies = 1

# Reclaim closed sockets sooner — 100 phones leaving a game at once.
net.ipv4.tcp_fin_timeout = 30
net.ipv4.tcp_slow_start_after_idle = 0

# Do not participate in smurf amplification, do not accept routing games.
net.ipv4.icmp_echo_ignore_broadcasts = 1
net.ipv4.icmp_ignore_bogus_error_responses = 1
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv6.conf.all.accept_redirects = 0

# Log packets with impossible source addresses.
net.ipv4.conf.all.log_martians = 1
EOF
sysctl -q --system

# --- the service: enough file descriptors for the room -------------------
# One WebSocket is one descriptor; the default 1024 soft limit is uncomfortably
# close to a large class plus the HTTP requests they make on the way in.
install -d /etc/systemd/system/yahoot.service.d
cat >/etc/systemd/system/yahoot.service.d/limits.conf <<'EOF'
# Managed by deploy/harden.sh
[Service]
LimitNOFILE=65535
EOF
systemctl daemon-reload
systemctl restart yahoot

# --- journald: do not let logs eat a 50 GB disk --------------------------
install -d /etc/systemd/journald.conf.d
cat >/etc/systemd/journald.conf.d/99-cap.conf <<'EOF'
# Managed by deploy/harden.sh
[Journal]
SystemMaxUse=200M
MaxRetentionSec=1month
EOF
systemctl restart systemd-journald

# --- verify ---------------------------------------------------------------
sleep 3
echo
echo "── results ──────────────────────────────────────────"
printf "%-22s %s\n" "sshd password auth:" "$(sshd -T | awk '/^passwordauthentication/{print $2}')"
printf "%-22s %s\n" "sshd root login:" "$(sshd -T | awk '/^permitrootlogin/{print $2}')"
printf "%-22s %s\n" "fail2ban:" "$(systemctl is-active fail2ban) ($(fail2ban-client status 2>/dev/null | awk -F: '/Jail list/{print $2}' | xargs))"
printf "%-22s %s\n" "ufw:" "$(ufw status | head -1 | awk '{print $2}')"
printf "%-22s %s\n" "yahoot NOFILE:" "$(systemctl show yahoot -p LimitNOFILE --value)"
printf "%-22s %s\n" "yahoot service:" "$(systemctl is-active yahoot)"
if curl -fsS http://127.0.0.1:3020/api/health >/dev/null; then
	echo "✓ app healthy after hardening"
else
	echo "✗ app health check FAILED — journalctl -u yahoot -n 50"
	exit 1
fi
