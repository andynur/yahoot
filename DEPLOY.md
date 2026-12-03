# Deploy Yahoot

The Linux release contains one Rust executable and the committed React bundle.
The running service requires a writable SQLite directory and upload directory.

## Build

Run these commands from the repository root. Use the platform of the target
host. The examples use Linux amd64.

```sh
pnpm install --frozen-lockfile
pnpm build:web
pnpm check:web
docker build --platform linux/amd64 -t yahoot:release .
docker build --platform linux/amd64 --target binary \
  --output type=local,dest=target/yahoot-linux-amd64 .
```

The binary package contains `yahoot-server` and `web/`. The executable
requires Debian Bookworm glibc or a compatible Linux distribution. For the
staging unit and direct deployment steps, see [deploy/README.md](deploy/README.md).

## Configure the service

| Variable | Purpose |
| --- | --- |
| `JWT_SECRET` | Required. Use a unique secret and keep it when switching release binaries. |
| `DATABASE_PATH` | SQLite file. The image defaults to `/data/yahoot.db`. |
| `UPLOAD_DIR` | Uploaded images. The image defaults to `/app/apps/server/uploads`. |
| `WEB_DIST` | Compiled web bundle. The image defaults to `/app/web`. |
| `BIND_HOST` | Bind address. Use `127.0.0.1` behind a local reverse proxy. |
| `PORT` | HTTP and WebSocket port. `SERVER_PORT` is the fallback. Default 3020. |
| `WEB_ORIGIN` | Public origin for CORS. |
| `ALLOW_REGISTRATION` | Set to `0` to close sign-up. |
| `OPS_PASSWORD_HASH` | Optional Argon2 or bcrypt hash for operations login. |

The service applies embedded SQLite migrations on startup. Keep the database
and uploads on persistent volumes writable by the container's UID and GID
10001. Preserve their paths and permissions during a migration. Run one writer
per database.

```sh
docker run --rm -p 3050:3020 \
  -v yahoot-data:/data \
  -v yahoot-uploads:/app/apps/server/uploads \
  -e JWT_SECRET="$(openssl rand -hex 32)" yahoot:release
curl -fsS http://localhost:3050/api/health
```

See the [release procedure](docs/rust-migration/PRD.md#release-and-rollback)
before replacing an active deployment. Keep its previous release artifact and
matching backup for the rollback window.
