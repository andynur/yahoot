# Deploying without Docker

The whole app is one Bun process reading one SQLite file. It does not need a
container, an orchestrator, or a panel. This directory runs it directly under
systemd, with Caddy in front for HTTPS.

```
Caddy (:443, auto-TLS)  ──►  bun apps/server/index.ts (:3020)  ──►  data/yahoot.db
        systemd keeps the Bun process alive; journald keeps the logs
```

## Why this over Docker / Easypanel

| | Docker + Easypanel | This |
|---|---|---|
| Idle RAM overhead | ~500–800 MB (dockerd + Traefik + panel) | ~5 MB (Caddy) |
| Deploy | build image on the box, swap container | `git pull` + restart (~3 s) |
| Fits the Rp 60k VPS | tight | comfortably, with room to spare |
| Web dashboard | yes | add Beszel if you want one (below) |

Both honour the same non-negotiables: **single process** (Bun's WS pub/sub is
per-process), state in one SQLite file on disk, migrations on boot.

## What it runs on

A 2 vCPU / 2 GB / 50 GB VPS is comfortable. Measured on one over TLS at **250
concurrent players**: answer round-trip p95 **18 ms**, fan-out 26 ms, **zero**
dropped messages, peak **67 MB** RSS and **1.6 %** CPU. A 100-student class does
not come close to loading that box, so the small tier is not a compromise.

The app lives in `/srv/yahoot` — database at `data/yahoot.db`, nightly copies in
`backups/`.

No domain yet? sslip.io resolves an IP-derived hostname without registration
(`<your-ip-with-dashes>.sslip.io`), and Let's Encrypt issues a real certificate
for it. Swap in a school domain later by pointing an A record at the box and
re-running `setup.sh` with the new `DOMAIN`.

> This file is public. Keep the deployment's address, usernames and any
> credential out of it — the operational details belong in your own notes, not
> in the repo.

## First time

On a fresh Ubuntu 24.04 box:

```bash
ssh ubuntu@YOUR_VPS 'sudo DOMAIN=your.domain bash -s' < deploy/setup.sh
```

It creates the `yahoot` user, installs Bun + Caddy, clones the repo, generates
`/srv/yahoot/.env` with a fresh `JWT_SECRET`, adds a 2 GB swapfile and a
firewall, and starts the service. Then:

1. `ssh root@YOUR_VPS` and edit `/srv/yahoot/.env` → set `WEB_ORIGIN=https://your-domain`
2. edit `/etc/caddy/Caddyfile` → your domain (point its DNS A record at the VPS first)
3. `systemctl reload caddy && systemctl restart yahoot`

Open `https://your-domain` — Caddy fetches a cert on the first request.

## Then harden it

```bash
ssh ubuntu@YOUR_VPS 'sudo bash -s' < deploy/harden.sh
```

Installs fail2ban (sshd + recidive jails), turns off SSH passwords and root
login, enables unattended security upgrades, applies network sysctls, raises the
service's file-descriptor limit to 65535 for a room full of WebSockets, and caps
the journal at 200 MB.

**It disables password logins**, so it refuses to run unless the invoking user
already has an `authorized_keys` entry. Run `ssh-copy-id` first, and keep your
provider's web console handy as a way back in.

One thing it has to get right: the drop-in is named `00-hardening.conf`, not
`99-`. OpenSSH keeps the *first* value it reads for a keyword, and Ubuntu's
cloud-init ships `50-cloud-init.conf` with `PasswordAuthentication yes` — a
`99-` file is read after it and loses silently. The script asserts `sshd -T`
afterwards rather than trusting the write.

### Closing sign-up

Once the staff accounts exist, set `ALLOW_REGISTRATION=0` in `/srv/yahoot/.env`
and restart. `/api/auth/register` then answers 403 however it is called, and the
app stops showing students the teacher entrance. Existing teachers still sign in.

Login itself is throttled in-process — 10 failed attempts per address per 15
minutes, then 429. fail2ban watches the journal, not this server's 401s, so
without it `/api/auth/login` would take unlimited guesses over HTTPS.

## GitHub auto-deploy

1. Make an SSH key for CI: `ssh-keygen -t ed25519 -f ci_key -N ""`
2. Add the **public** half to the box:
   `ssh-copy-id -i ci_key.pub yahoot@YOUR_VPS` (or paste into `~yahoot/.ssh/authorized_keys`)
3. In the GitHub repo → Settings → Secrets → Actions, add:
   `SSH_HOST`, `SSH_USER=yahoot`, `SSH_KEY` (the **private** `ci_key`)
4. Push to `main`. [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml)
   SSHes in and runs [`deploy.sh`](deploy.sh).

No build in CI — the frontend bundle is committed, so `git pull` carries it.
Still run `./scripts/release.sh` locally when the **UI** changed, so the fresh
`apps/web/dist` is in the commit.

## Monitoring

- **Logs**: `journalctl -u yahoot -f` (add `-u caddy` for the proxy)
- **Resources**: `systemctl status yahoot`, or `btop`
- **Uptime alert (free, external)**: point [healthchecks.io](https://healthchecks.io)
  or UptimeRobot at `https://your-domain/api/health` — it returns `503` if SQLite
  is unreadable, not just when the process is down.
- **Web dashboard (optional, ~30 MB)**: [Beszel](https://beszel.dev) — one agent
  binary, CPU/RAM/disk/network history and alerts in a small UI. Lighter than
  Netdata, far lighter than the Easypanel stack.
- The server already logs a line on OS memory pressure (see `index.ts`).

## Backups

One file. A daily cron on the VPS:

```cron
0 2 * * *  sqlite3 /srv/yahoot/data/yahoot.db ".backup '/srv/yahoot/backups/yahoot-$(date +\%F).db'" && find /srv/yahoot/backups -mtime +14 -delete
```

`.backup` is consistent even while the game is running. Copy the images dir
(`apps/server/uploads`) too if quizzes use uploaded pictures.

## Rollback

```bash
ssh yahoot@YOUR_VPS
cd /srv/yahoot && git reset --hard <good-sha> && bun install --frozen-lockfile --production && sudo systemctl restart yahoot
```

Migrations are forward-only — a rollback that crosses a schema change needs the
matching DB backup restored alongside.
