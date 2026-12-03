# MIG-11 cutover and rollback rehearsal

## Local staging result

The rehearsal passed on 3 December 2026. Both images ran on Linux arm64
under OrbStack. The Bun image used Bun 1.4.5. The Rust image used the release
binary from `Dockerfile.rust`. All services used disposable bind mounts
and loopback ports. The rehearsal used a shared non-root UID and GID for
the local mounts.

The following commands were run from the MIG-11 workspace before the legacy runtime was removed. The current repository uses `Dockerfile` for the Rust image.

```sh
docker build --platform linux/arm64 -t yahoot-bun:mig11-local .
docker build --platform linux/arm64 -f Dockerfile.rust -t yahoot-rust:mig11-local .
bun --no-env-file scripts/rust-rollback-rehearsal.ts
```

The script uses the legacy fixture with two teachers, one completed game,
a public link, and an uploaded GIF. It removes its containers and
temporary fixtures at the end.

| Stage | Result |
| --- | --- |
| Bun before cutover | Health and teacher login passed. The legacy report, public link, and GIF were available. |
| Backup and restore | After Bun stopped, SQLite `.backup` and an upload copy created the pre-cutover backup. Rust started on a separate restore. The restored database matched the backup checksum. |
| Rust cutover | Rust accepted the Bun-issued JWT and the legacy login. The legacy report, public link, and GIF matched the Bun responses. Rust saved a new quiz, uploaded a GIF, finished a three-player game, and published the result. |
| Rust restart | Both Rust processes exited with code 0. A new Rust process on the same restore returned the quiz, report, link, and uploaded GIF. The Rust game saved three results with a top score of 999. |
| Bun rollback | Bun started on a separate restore of the post-Rust backup. Teacher login passed. The legacy and Rust reports, public links, and GIF bytes matched. Bun hosted the Rust-created quiz and saved three more results with a top score of 998. |
| Final integrity | SQLite reported three ended sessions and eight result rows. `integrity_check` returned `ok`. `foreign_key_check` found no violations. The migration ledger and both backup checksums stayed the same. |

The first Bun container ran Bun as PID 1. It exited with code 137 after
Docker reached the stop timeout. The passing rehearsal used `docker run --init`
to forward the stop signal. Bun exited with code 143 after the script
confirmed there were no active games.

## Target staging and release decision

The target rehearsal passed on Ubuntu 24.04.4 amd64 on 3 December 2026.
The isolated source checkout used `rust-migration` at `9f6732d` with the
current workspace changes applied on top. The rollback used Bun 1.4.2
and a separate archive of production commit `b06b3cb`.
The Rust package came from the locked `Dockerfile.rust` binary target for
`linux/amd64`. The installed executable matched the build checksum.

The same host ran the Rust staging systemd unit on `127.0.0.1:3021`.
The unit passed `systemd-analyze verify`. Its dynamic user opened the
restored database and wrote uploads in its own state directory. A
temporary loopback Caddy proxy with a trusted test certificate verified
HTTPS health, static delivery, and the signed Secure operations cookie.
Game play used the staging loopback service.

Rust started on the backup of the legacy fixture and retained its
report, published link, GIF, and Bun-issued JWT. A Rust restart retained
the new quiz, report, public link, and uploaded GIF. Bun then opened a
separate restore of the post-Rust backup. It read the old and new data
and completed a new game with the Rust-created quiz. Both new games
saved 997 points. The rollback copy held three ended sessions and four
results. The integrity checks, migration ledger, and backup checksums
passed. Rust staging was restarted after the rollback test.

The production Bun and Caddy process IDs, start timestamps, and Bun
checkout state matched their preflight values. Production health passed.
The rehearsal used only synthetic data. The temporary proxy was stopped
after the HTTPS check. No public staging hostname was configured.

**Hold production cutover until release approval.** The target staging
rehearsal passed. The dependency advisory and bundle reproducibility gap
remain historical observations. The subsequent switch to pnpm removed the
flagged Zod version from the current lockfile. Keep the pre-cutover release
artifact available for rollback.

1. Use the [Rust staging setup](../../../deploy/README.md#rust-staging) with
   disposable copies of the database and uploads.
2. Confirm that active games have ended. Stop the Bun writer.
3. Create a SQLite backup and copy the uploads. Restore both to new paths.
4. Start Rust. Check health, login, the old report, the public link, and media.
5. Write a quiz and upload in Rust. Complete a game and publish its result.
6. Restart Rust. Verify the new report, public link, and upload again.
7. Stop Rust. Take a second backup and start Bun on a restore of that backup.
8. Verify the old and new data. Complete a new game in Bun and check SQLite.
9. If Bun cannot open the latest data, preserve the database and uploads.
   Reconcile the Rust writes before restoring the pre-cutover backup.

`bun run audit` still reports the high-severity Zod 4.5.1 advisory
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).
The Bun rollback path retains this release concern. The
[MIG-10 evidence](MIG-10.md) records the bundle reproducibility gap.
