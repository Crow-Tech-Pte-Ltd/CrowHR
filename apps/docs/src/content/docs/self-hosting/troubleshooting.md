---
title: Troubleshooting the server
description: Fixes for Crow HR startup errors, lost setup codes, locked-out owners, proxy problems, backups and disk space.
---

For problems inside the app (sign-in, SSO, payroll), see [troubleshooting](/docs/help/troubleshooting/). For the server, start with:

```sh
docker compose ps                      # is everything up and healthy?
docker compose logs --tail=100 app     # the app says what is wrong and what to run
docker compose exec app crowhr doctor  # configuration, database, key, disk, clock, proxy headers
```

## The app exits right after starting

| Log says | Fix |
| --- | --- |
| `Crow HR cannot start: 1 setting needs fixing. - PUBLIC_URL …` | Edit `.env` as the message says (every message names the variable and gives an example), then `docker compose up -d`. Exit code 78. |
| `PUBLIC_URL is not set` | `cp .env.example .env` and set `PUBLIC_URL`. |
| `Cannot reach the database after 60 s` | `docker compose ps` and `docker compose logs db`. With an external database, check `DATABASE_URL`. |
| `DATABASE_PASSWORD_FILE points to … cannot be read` | The `init` service did not run: use `docker compose up -d` (all services), not `docker compose up app`. |
| `CROWHR_SECRET_KEY does not match this database` | The data volume (key file) was lost or `CROWHR_SECRET_KEY` changed. Put the original value back, or `docker compose run --rm app crowhr restore --secrets-only /backups/<file>`. Never delete the database to "fix" this. |
| `This database was upgraded by Crow HR X. Run X or newer` | You started an older image. Set the newer tag again in `docker-compose.yml`. |
| `Database migration 0042_… failed` | Your data is intact. Go back to the previous image tag; a pre-migration backup path is in the message. Report the error. |
| `Could not take the backup that runs before database migrations` | Usually disk space (`docker compose exec app df -h /backups`). Free space, or set `BACKUP_BEFORE_MIGRATE=false` once. |
| `Another Crow HR instance has held the migration lock` | Two app containers on one database. `docker compose down`, then `docker compose up -d`. |
| `Port 8080 is already in use` | Change `HTTP_PORT` in `.env` (the host side). |

## I lost the setup code

`docker compose logs app | grep -A3 'SETUP CODE'`, or print a new one: `docker compose exec app crowhr setup-code`. The code changes on every restart. After five wrong codes your address is blocked for 15 minutes.

## The owner is locked out

Break-glass, from the server (audited as a CLI action):

```sh
docker compose exec app crowhr create-reset-link --email owner@example.sg      # one-time password reset link, 60 minutes
docker compose exec app crowhr reset-owner-mfa --email owner@example.sg        # also clears two-step verification
```

Add `--org <slug>` when the install has several organisations.

## Behind a proxy, everyone has the same IP / sign-in limits hit the whole office

The app does not trust your proxy. Logs show `Ignoring X-Forwarded-* headers from <ip>`. Set `TRUSTED_PROXIES=<ip>` (or `private`) in `.env`, `docker compose up -d`, and check Settings → System → This request. See [reverse proxy](/docs/self-hosting/reverse-proxy/).

## Signed out immediately / cookies not kept

`PUBLIC_URL` must match the address in the browser exactly (scheme, host, port). An `https` `PUBLIC_URL` sets `Secure` cookies, which browsers drop over plain `http`.

## "Restoring backup", "A backup was restored" or "A backup restore stopped" does not go away

- **"A backup was restored … restarting"**: the restore finished. `docker compose restart app` clears it.
- **"Restoring backup" for more than a few minutes, or "A backup restore stopped while …"**: the restore did not finish. The app stays offline on purpose, because the database may already hold the backup while the files or key are not installed yet, and a plain restart does not clear this. Nothing was deleted. Read the error the restore printed (or `docker compose logs app`), fix the cause, then run `docker compose exec app crowhr restore --resume`. It is safe to run again. See [interrupted restores](/docs/self-hosting/backups/#if-a-restore-is-interrupted).
- **"The restore marker … cannot be read"**: `maintenance.json` in the data volume is damaged. If no restore was running, delete it (`docker compose exec app rm /data/maintenance.json`) and restart; otherwise restore again from your backup.
- **`crowhr restore` says the app did not stop within two minutes**: the app is busy (a long backup or email batch), stuck, or uses a different data volume and cannot see the restore. Nothing was changed. Try again, or stop the app and restore with `docker compose run --rm app crowhr restore <file>`.
- **The app container does not come back after a restore**: the running process exits on purpose once the restore is over, so a restart policy must start it. The shipped compose file has `restart: unless-stopped`; otherwise run `docker compose up -d`.
- **"A backup restore stopped" with a marker from an older version**: the marker does not say how far that restore got, so the database may be half restored. Restore your backup again with `--force`.

## Backups fail

Settings → System shows the last error. Common causes: disk full (`docker compose exec app df -h /backups`), an external PostgreSQL newer than 17 (the bundled `pg_dump` is 17), or a wrong `BACKUP_PASSPHRASE` length (at least 12 characters).

## Disk is filling up

Container logs are capped at 3 × 10 MB per container. Backups are capped by `BACKUP_KEEP`. Old images: `docker image prune`.
