---
title: Backups and restore
description: What a Crow HR backup contains, how scheduled and manual backups work, how to copy them off the server and how to restore.
---

The self-hosting smoke test runs on `main` and on pull requests that affect self-hosting. It creates an encrypted backup, removes the disposable installation, restores the archive into a fresh install and checks that the organisation, uploaded files, encryption key and owner sign-in are back.

## What a backup contains

One file in the `backups` volume, `crowhr-backup-<UTC time>[-scheduled|-pre-migrate].tar.gz` (`.tar.gz.age` when encrypted):

- `manifest.json`: app version, database schema version, time, SHA-256 of every part;
- `db.dump`: `pg_dump --format=custom` of the whole database;
- `files/…`: every uploaded file;
- `secrets/crowhr.key`: the encryption key.

**The key is included by default**, because a backup without it cannot restore NRIC, bank or SSO data, and losing the key is far more common than losing a backup to theft. That means an unencrypted backup file is as sensitive as the live system. Set `BACKUP_PASSPHRASE` in `.env` (at least 12 characters, kept outside the server). Then every archive is encrypted with [age](https://age-encryption.org); you can also decrypt it with the standard tool: `age -d backup.tar.gz.age > backup.tar.gz`. Scheduled backups refuse to run until a passphrase is set. A manual backup without a passphrase still works, with a warning.

## Automatic backups

**Scheduled backups need `BACKUP_PASSPHRASE`.** Set it in `.env` (at least 12 characters), keep a copy outside this server and run `docker compose up -d`. Without it, each scheduled backup is recorded as failed and nothing is written.

Daily at `BACKUP_TIME` (default 02:00 Singapore time), keeping the newest `BACKUP_KEEP` (default 14). A backup is also taken before any database upgrade (`BACKUP_BEFORE_MIGRATE`). Results, sizes and failures appear in Settings → System; owners see a warning on Home when the last successful backup is more than 48 hours old, and when scheduled backups are disabled because `BACKUP_PASSPHRASE` is not set (both, if both apply).

## Manual backup

```sh
docker compose exec app crowhr backup
docker compose exec app crowhr backup --passphrase-file /run/secrets/pp   # or --passphrase '…' (visible in `ps`)
docker compose exec app crowhr backup --without-key                       # key not included: keep it separately!
```

## Copy backups off the machine

The backups volume sits on the same disk as the data. Copy archives elsewhere regularly:

```sh
docker compose cp app:/backups/crowhr-backup-20261031T020000Z-scheduled.tar.gz.age ./
```

### Send encrypted backups to S3-compatible storage

On a Linux host with systemd and rootful Docker, the optional upload timer copies completed, encrypted archives from your existing Compose backup volume to a private bucket. It runs hourly, so it can pick up scheduled backups even if the app missed its usual backup time. The app continues to make and rotate its local backups as before.

1. Create a private bucket and dedicate a bucket or prefix to each installation. In the bucket, configure expiry to match your off-host retention needs. Crow HR's local `BACKUP_KEEP` applies only to the local volume. The uploader copies missing files without overwriting existing backups or deleting remote objects.
2. Install [rclone](https://rclone.org/install/) on the Docker host. In `rclone config`, choose **Amazon S3 Compliant Storage Providers**, then AWS or your provider. For R2, use the Cloudflare provider and the account's HTTPS S3 API endpoint. See [AWS-compatible rclone settings](https://rclone.org/s3/) and [Cloudflare R2 configuration](https://developers.cloudflare.com/r2/examples/rclone/). Use a credential scoped to this bucket or prefix. The upload job needs to list the prefix, read object metadata and upload objects. For multipart uploads, permit aborting its own incomplete uploads. Keep the credentials and archive passphrase in your operations vault. Configure the uploader with a root-readable rclone config supplied through the service's credential file.
3. From a Crow HR checkout on the Docker host, install the optional files and prepare the job's configuration. Use your installation's Compose project name throughout. The standard volume name is `<compose project>_backups`. Verify it on the host with `docker volume ls`.

   ```sh
   sudo install -d -m 0700 /etc/crowhr/backups
   sudo install -m 0755 deploy/hosted/backup/crowhr-backup-upload /usr/local/bin/
   sudo install -m 0644 deploy/hosted/backup/crowhr-backup-upload@.service /etc/systemd/system/
   sudo install -m 0644 deploy/hosted/backup/crowhr-backup-upload@.timer /etc/systemd/system/
   ```

   Put the rclone config at `/etc/crowhr/backups/client-a.rclone.conf`, owned by root with mode `0600`. Put these settings in `/etc/crowhr/backups/client-a.env`, substituting the actual volume, rclone remote and destination.

   ```ini
   BACKUP_VOLUME=crowhr-client-a_backups
   BACKUP_DESTINATION=r2:private-hr-backups/client-a
   ```

4. Create an encrypted archive with `docker compose exec app crowhr backup` from the installation directory. Then run the upload once and check the object in storage before enabling the timer.

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl start crowhr-backup-upload@client-a.service
   sudo journalctl -u crowhr-backup-upload@client-a.service -n 30
   sudo rclone --config /etc/crowhr/backups/client-a.rclone.conf lsf r2:private-hr-backups/client-a
   sudo systemctl enable --now crowhr-backup-upload@client-a.timer
   ```

   Use the same Compose arguments as the installation for every Crow HR command. **Settings → System** reports local backup creation. Monitor the upload service for failures and alert if the bucket's latest scheduled archive is past your recovery target. A local backup job can succeed while its off-host copy is delayed.

### Rehearse a restore from the bucket

Use a fresh isolated Compose project on a separate machine or network, with the version recorded when you took the backup and the matching passphrase from your vault. Keep external email, SSO and integrations isolated during the rehearsal. Download a specific encrypted object with a separate read credential, then follow the restore steps below with that file.

```sh
umask 077
rclone copyto r2:private-hr-backups/client-a/crowhr-backup-20261031T020000Z-scheduled.tar.gz.age ./restore.tar.gz.age
```

Check that the restored owner can sign in, read a known uploaded file and retrieve the expected payroll data. Record the timestamp of the recovered backup and how long recovery took. Repeat the rehearsal after changing the bucket, credentials or restore procedure.

## Restore

Restore replaces the database, uploaded files and key with the backup. It first extracts and verifies every checksum, and refuses archives made by a newer Crow HR, before changing anything. It then takes the site offline and waits until every running app process has stopped taking requests and finished the work it had in progress (a running email batch or backup, for example; up to two minutes). Only then does it touch the database. If the app does not stop in time, nothing has changed and the restore says so. The database is restored in a single transaction: if it fails, nothing changed. During the restore the site answers "Restoring backup" (503) and background jobs pause.

The app process that was running during a restore never serves again: once the restore is over it exits, and the container's restart policy (`restart: unless-stopped` in the shipped `docker-compose.yml`) starts a fresh one that reads the restored key and data. If you run Crow HR without a restart policy, start the app again yourself.

From the moment the database is replaced, the restore deletes nothing until every step has finished. The restored files, a copy of the database and key from the backup, and your previous uploaded files stay in hidden folders (`/backups/.restore-…`, `/data/.files.restore-…` and `/data/.files.before-restore-…` in the container) until the files, key and database upgrade have all been installed. Only then are they removed.

Onto a new machine (or after `docker compose down -v`):

```sh
cp .env.example .env            # set PUBLIC_URL (and BACKUP_PASSPHRASE if the backup is encrypted)
docker compose up -d
docker compose exec -T app sh -c 'umask 077; cat > /backups/restore.tar.gz.age' < ./restore.tar.gz.age
docker compose exec app crowhr restore /backups/restore.tar.gz.age
docker compose ps               # app restarts and becomes healthy
```

The commands show an encrypted archive. For a plain archive, use `.tar.gz` in both commands. Using `exec … cat` gives the app's user ownership of the imported file so the restore process can read it.

Over an install that already has data, add `--force`; without it the restore stops and explains. Encrypted archives need `BACKUP_PASSPHRASE` in `.env` or `--passphrase-file <file>`.

`docker compose run --rm app crowhr restore /backups/<file>` (a separate container) works too: it cannot restart the app container that is already running, but the running app steps aside by itself during the restore and restarts through its restart policy when the restore is over. If the app is stuck and never stops, or uses a different data volume and so cannot see the restore, the restore gives up after two minutes and changes nothing. Stop the app first (`docker compose stop app`), restore, then `docker compose up -d`.

### If a restore is interrupted

The restore process can stop part-way: the container is killed, the disk fills, a file cannot be moved, or the database upgrade after the restore fails. The restore records how far it got, and **the app stays offline** instead of serving a half-restored system. It answers "A backup restore stopped while …" (503) and logs the same. Restarting the app does not clear this.

Nothing is deleted. Fix the cause (the restore printed it, and `docker compose logs app` shows it), then finish the restore from the copies it kept:

```sh
docker compose exec app crowhr restore --resume
```

`--resume` carries on from the recorded step and is safe to run again if it fails again. A restore that stopped while it was still waiting for the app had changed nothing, so there is nothing to resume: `--resume` discards it, and you run the restore again (the checks for existing data and `--force` then apply again). If the swap of the files folder was cut in half, it finishes the swap. Once it succeeds, the app starts serving the restored data (within a few seconds).

To start over instead, run the original restore again with `--force`. The earlier attempt stays recorded until the new one has replaced the database: if the new one stops while it is still waiting for the app, or the database refuses it, the app stays offline and `--resume` still finishes the earlier restore. The earlier attempt's hidden folders are never deleted for you; delete them yourself once you have checked the result.

A restore that loses its database connection while it runs (a database restart, a network failure) stops without touching the restore marker or any saved copy, because another restore may already own them. Check `docker compose logs app`; if the app stays offline, `crowhr restore --resume` or a new restore with `--force` takes it from there.

## Lost the data volume (key gone, database intact)

The app refuses to start rather than generate a new key over existing encrypted data:

```
CROWHR_SECRET_KEY does not match this database. Restore the key from your backup (crowhr restore --secrets-only <file>)
```

Recover just the key from any backup of this install:

```sh
docker compose run --rm app crowhr restore --secrets-only /backups/<file>
docker compose up -d
```

Uploaded files that were only in the lost volume come back with a full restore of the latest backup.
