import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type Db, type Logger, noopLogger, VERSION } from "@crowhr/core";
import { decodeSecretKey } from "../config.ts";
import { type AdvisoryLock, databaseHasData, type LockRelease } from "../migrate/runner.ts";
import { keyMatchesDatabase } from "../secrets/key.ts";
import { ArchiveError, extractArchive, readKeyFromStaging, verifyChecksums } from "./archive.ts";
import {
  clearMaintenance,
  type MaintenanceInfo,
  phaseIndex,
  phaseLabel,
  RESUME_COMMAND,
  type RestorePhase,
  type RestoreSummary,
  readMaintenanceMarker,
  readMarkerText,
  setMaintenance,
  syncDirectory,
  unreadableMarkerInfo,
  writeFileAtomic,
  writeMaintenance,
} from "./maintenance.ts";
import { RESTORE_LOCK, SERVING_LOCK } from "./maintenance-agent.ts";
import { DatabaseUnchangedError, type DbDumper } from "./pg-tools.ts";

export class RestoreError extends Error {
  override name = "RestoreError";
}

/** How long a restore waits for the running app to release the serving lock. */
const DEFAULT_SERVING_TIMEOUT_MS = 120_000;
/** How long it waits for another restore, or the app's start-up check, to let go of the restore lock. */
const RESTORE_LOCK_WAIT_MS = 15_000;
/** Written into the staged files directory, so the live directory can be recognised as the restored one. */
const RESTORE_ID_FILE = ".crowhr-restore-id";

interface RestoreEnvironment {
  db: Db;
  dumper: DbDumper;
  /** Where restore staging goes (the backups volume). */
  backupDir: string;
  dataDir: string;
  filesDir: string;
  keyFile: string;
  /** CROWHR_SECRET_KEY from the environment, which overrides any key file. */
  envKey: Uint8Array | null;
  /** Runs pending migrations after the database is restored. */
  migrate: () => Promise<unknown>;
  /**
   * PostgreSQL advisory locks: `crowhr:restore` (one restore at a time) and `crowhr:serving` (taken
   * exclusively, so no app is serving while the database is replaced). Omit it only where no other
   * process can exist (tests).
   */
  lock?: AdvisoryLock;
  /** How long to wait for the running app to release `crowhr:serving`. */
  servingTimeoutMs?: number;
  /** How long to wait for another restore, or the app's start-up check, to let go of `crowhr:restore`. */
  restoreLockTimeoutMs?: number;
  /** How often to look at a lock that is taken (default 1000; tests make it short). */
  lockPollMs?: number;
  /** Called after each phase has been recorded. Tests use it to capture the on-disk state of a crash. */
  onCheckpoint?: (phase: RestorePhase) => void | Promise<void>;
  /** Progress lines for the operator (the CLI prints them). */
  progress?: (message: string) => void;
  logger?: Logger;
  now?: () => Date;
  newId?: () => string;
}

export interface RestoreOptions extends RestoreEnvironment {
  archive: string;
  passphrase: string | null;
  /** Migration tags this image knows, oldest first. */
  bundledTags: readonly string[];
  /** Overwrite a database that already has an organisation (and supersede an unfinished restore). */
  force: boolean;
  /** Restore only secrets/crowhr.key (the "wiped app volume" recovery). */
  secretsOnly: boolean;
  appVersion?: string;
}

export type ResumeOptions = RestoreEnvironment;

export interface RestoreResult {
  /** What the backup was (from its manifest, kept in the journal). */
  backup: RestoreSummary;
  restored: { database: boolean; files: number; key: boolean };
  warnings: string[];
  /** True when this call finished a restore an earlier run had started. */
  resumed: boolean;
}

/** Where one restore keeps its staged material; all of it is derived from the restore id. */
export interface RestoreLocations {
  /** db.dump and secrets/ extracted from the archive (on the backups volume). */
  stagingDir: string;
  /** The restored files directory, next to the live one so installing it is one atomic rename. */
  filesStaging: string;
  /** The live files directory, moved aside until the whole restore has completed. */
  previousFiles: string;
}

export function restoreLocations(env: { backupDir: string; filesDir: string }, restoreId: string): RestoreLocations {
  const parent = dirname(env.filesDir);
  const name = basename(env.filesDir);
  return {
    stagingDir: join(env.backupDir, `.restore-${restoreId}`),
    filesStaging: join(parent, `.${name}.restore-${restoreId}`),
    previousFiles: join(parent, `.${name}.before-restore-${restoreId}`),
  };
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function removeArtifacts(loc: RestoreLocations, logger: Logger, includePrevious: boolean) {
  const targets = [loc.stagingDir, loc.filesStaging, ...(includePrevious ? [loc.previousFiles] : [])];
  for (const path of targets) {
    await rm(path, { recursive: true, force: true }).catch((err) =>
      logger.warn("Could not remove restore leftovers; delete them by hand", { path, error: (err as Error).message }),
    );
  }
}

/** The id of the restore that installed `filesDir`, if it carries one. */
async function installedRestoreId(filesDir: string): Promise<string | null> {
  try {
    return (await readFile(join(filesDir, RESTORE_ID_FILE), "utf8")).trim();
  } catch {
    return null;
  }
}

/** Flushes every file under `root` (and the directories) to disk: the journal must never run ahead of the data. */
async function syncTree(root: string): Promise<void> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      await syncTree(full);
    } else if (entry.isFile()) {
      const handle = await open(full, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
  }
  await syncDirectory(root);
}

interface Run {
  env: RestoreEnvironment;
  logger: Logger;
  id: string;
  loc: RestoreLocations;
  summary: RestoreSummary;
  archive: string | undefined;
  since: string;
  key: Uint8Array | null;
  /** The last phase recorded. */
  phase: RestorePhase;
  warnings: string[];
  /** A restore that has not touched anything yet may abort cleanly. */
  fresh: boolean;
  /** The unfinished restore this one was started over; it is the marker again if this one aborts. */
  supersedes: MaintenanceInfo | undefined;
  /** What this restore must still hold, and which marker it expects, before it may change the marker. */
  guard: MarkerAuthority;
}

/**
 * The right to change the maintenance marker. A process that lost a lock, or finds a marker it did not
 * write, must leave the marker alone: another restore may own it by now, and overwriting its journal
 * can send the app back into service with a half-restored system.
 */
interface MarkerAuthority {
  /** A lock connection died (reported by the lock). */
  lost: boolean;
  /** Proofs that each lock this process took is still held. */
  alive: Array<() => Promise<boolean>>;
  /** The marker as this process last read or wrote it (null: no marker). */
  snapshot: string | null;
}

/** The restore no longer owns the marker. Never written over; the message says what to do. */
class LostAuthorityError extends RestoreError {}

const LOST_LOCK_MESSAGE =
  "The database connection that guarded this restore was lost, so it stopped without touching the restore marker or any saved copy. If another restore is running, wait for it; otherwise check `docker compose logs app`, then run `crowhr restore --resume` or restore the backup again.";
const CHANGED_MARKER_MESSAGE =
  "The restore marker was changed by another process, so this restore stopped without touching it or any saved copy. Wait for the other restore to finish, then check `docker compose logs app`.";

function newAuthority(dataDir: string, release?: LockRelease | null): MarkerAuthority {
  return { lost: false, alive: release?.alive ? [release.alive] : [], snapshot: readMarkerText(dataDir) };
}

/** Throws unless every lock is still held and the marker is the one this process last saw. */
async function assertOwnsMarker(auth: MarkerAuthority, dataDir: string): Promise<void> {
  if (!auth.lost) {
    for (const alive of auth.alive) {
      if (!(await alive().catch(() => false))) auth.lost = true;
    }
  }
  if (auth.lost) throw new LostAuthorityError(LOST_LOCK_MESSAGE);
  if (readMarkerText(dataDir) !== auth.snapshot) throw new LostAuthorityError(CHANGED_MARKER_MESSAGE);
}

/** The only way to change the marker: proves ownership first, then writes, then remembers what it wrote. */
async function changeMarker(auth: MarkerAuthority, dataDir: string, change: () => Promise<void>): Promise<void> {
  await assertOwnsMarker(auth, dataDir);
  await change();
  auth.snapshot = readMarkerText(dataDir);
}

async function journal(run: Run, phase: RestorePhase): Promise<void> {
  await changeMarker(run.guard, run.env.dataDir, async () => {
    run.phase = phase;
    await writeMaintenance(run.env.dataDir, {
      state: "restoring",
      since: run.since,
      restoreId: run.id,
      phase,
      summary: run.summary,
      ...(run.archive ? { archive: run.archive } : {}),
      ...(run.supersedes ? { supersedes: run.supersedes } : {}),
    });
  });
  await run.env.onCheckpoint?.(phase);
}

/** The marker goes back to the unfinished restore this one was started over, or disappears. */
async function revertMarker(dataDir: string, supersedes: MaintenanceInfo | undefined): Promise<void> {
  if (supersedes) await writeMaintenance(dataDir, { ...supersedes, state: "interrupted" });
  else await clearMaintenance(dataDir);
}

async function takeRestoreLock(env: RestoreEnvironment, guard: MarkerAuthority): Promise<LockRelease> {
  if (!env.lock) {
    guard.snapshot = readMarkerText(env.dataDir);
    return async () => undefined;
  }
  const release = await env.lock.acquire(RESTORE_LOCK, {
    timeoutMs: env.restoreLockTimeoutMs ?? RESTORE_LOCK_WAIT_MS,
    onLost: () => {
      guard.lost = true;
    },
    ...(env.lockPollMs ? { pollMs: env.lockPollMs } : {}),
  });
  if (!release) {
    throw new RestoreError(
      "Another restore is running (or the app is checking for an unfinished one). Wait for it to finish, then try again.",
    );
  }
  if (release.alive) guard.alive.push(release.alive);
  try {
    guard.snapshot = readMarkerText(env.dataDir); // nobody else may change it while this process holds the lock
  } catch (err) {
    // The caller never gets `release` back, so let go here: a held lock would keep the CLI from exiting
    // and block every later restore and app start.
    await release();
    throw err;
  }
  return release;
}

/**
 * Waits until every app process has released the shared `crowhr:serving` lock, then holds it
 * exclusively: from here no app serves a request or runs a job until this restore lets go.
 */
async function takeServingLock(run: Run): Promise<LockRelease> {
  const { env } = run;
  if (!env.lock) return async () => undefined;
  const timeoutMs = env.servingTimeoutMs ?? DEFAULT_SERVING_TIMEOUT_MS;
  run.logger.info("Waiting for the running app to stop taking requests", { restoreId: run.id });
  const release = await env.lock.acquire(SERVING_LOCK, {
    timeoutMs,
    onLost: () => {
      run.guard.lost = true;
    },
    onWait: () =>
      env.progress?.("Waiting for the running app to finish the work it has in progress before the restore starts …"),
    ...(env.lockPollMs ? { pollMs: env.lockPollMs } : {}),
  });
  if (!release) {
    throw new RestoreError(
      `The running app did not stop within ${Math.round(timeoutMs / 1000)} s (it is busy, or it uses a different data volume and cannot see the restore). Nothing was changed. Try again in a few minutes, or stop the app first (docker compose stop app) and run the restore with: docker compose run --rm app crowhr restore <file>.`,
    );
  }
  if (release.alive) run.guard.alive.push(release.alive);
  return release;
}

/** Refuses to start over an unfinished restore, unless `--force`; returns the journal that --force supersedes. */
function unfinishedRestore(options: RestoreOptions, logger: Logger): MaintenanceInfo | undefined {
  const read = readMaintenanceMarker(options.dataDir);
  if (read.kind === "absent") return undefined;
  if (read.kind === "unreadable") {
    throw new RestoreError(
      `The restore marker in the data volume cannot be read (${read.reason}). If no restore is running, delete maintenance.json from the data volume, then try again.`,
    );
  }
  if (read.info.state === "restored") return undefined;
  if (!options.force) throw new RestoreError(unfinishedRestoreMessage(read.info));
  logger.warn("Starting a new restore over an unfinished one; the earlier one's saved copies are kept", {
    previous: read.info.restoreId,
  });
  return read.info;
}

const HAS_DATA_MESSAGE =
  "This database already has data. Restoring replaces ALL of it (people, payroll, files) with the backup. To confirm, run the same command with --force.";

/**
 * `crowhr restore <file>` (spec "Backup and restore"):
 * verify checksums → refuse newer schemas → take the restore lock → publish the maintenance
 * marker → wait until no app is serving (exclusive `crowhr:serving` lock) → refuse a non-empty
 * database without --force → database (one transaction) → files (atomic rename) → key → migrations.
 *
 * Nothing is changed until the archive has been fully extracted and verified. From the moment
 * the database is replaced, nothing is deleted until every step has finished: the staged files,
 * the previous files directory and a journal in the maintenance marker stay in place, so a
 * failure or a crash at any point leaves a state `resumeRestore` (`crowhr restore --resume`)
 * can finish, and the app stays offline until then.
 */
export async function restoreBackup(options: RestoreOptions): Promise<RestoreResult> {
  const logger = options.logger ?? noopLogger;
  const appVersion = options.appVersion ?? VERSION;
  const stamp = (options.now?.() ?? new Date()).toISOString().replace(/[-:.]/g, "");
  const id = options.newId?.() ?? `${stamp}-${randomBytes(3).toString("hex")}`;
  const loc = restoreLocations(options, id);
  let keepStaging = false;
  let run: Run | null = null;
  let supersedes: MaintenanceInfo | undefined;
  let markerPublished = false;
  const guard: MarkerAuthority = { lost: false, alive: [], snapshot: null };
  let releaseRestore: (() => Promise<void>) | null = null;
  let releaseServing: (() => Promise<void>) | null = null;

  try {
    await stat(options.archive).catch(() => {
      throw new RestoreError(
        `Cannot find ${options.archive}. Backups live in the backups volume (/backups in the container). List them with: docker compose exec app ls /backups`,
      );
    });
    const extracted = await extractArchive(options.archive, {
      passphrase: options.passphrase,
      stagingDir: loc.stagingDir,
      filesStagingDir: loc.filesStaging,
    });
    verifyChecksums(extracted);
    const { manifest } = extracted;

    if (manifest.schema.tag && !options.bundledTags.includes(manifest.schema.tag)) {
      throw new RestoreError(
        `This backup was made by Crow HR ${manifest.appVersion}, whose database schema (${manifest.schema.tag}) is newer than this image (${appVersion}). Upgrade to ${manifest.appVersion} or newer, then restore.`,
      );
    }

    const keyText = await readKeyFromStaging(loc.stagingDir);
    const key = keyText ? decodeSecretKey(keyText) : null;
    if (keyText && !key) throw new RestoreError("The key inside the backup is damaged. Nothing was changed.");
    const summary: RestoreSummary = {
      createdAt: manifest.createdAt,
      appVersion: manifest.appVersion,
      schemaTag: manifest.schema.tag,
      files: manifest.files.length,
      includesKey: Boolean(key),
    };

    releaseRestore = await takeRestoreLock(options, guard);

    if (options.secretsOnly) {
      if (!key)
        throw new RestoreError(
          "This backup was made without the encryption key, so --secrets-only has nothing to restore.",
        );
      if ((await keyMatchesDatabase(options.db, key).catch(() => null)) === false) {
        throw new RestoreError(
          "The key in this backup does not match this database either. Use a backup from this install, or restore the whole backup (without --secrets-only).",
        );
      }
      await writeKey(options.keyFile, key);
      const warnings = options.envKey ? [envKeyWarning()] : [];
      return { backup: summary, restored: { database: false, files: 0, key: true }, warnings, resumed: false };
    }

    supersedes = unfinishedRestore(options, logger);
    // A first, cheap look so the common mistake is reported before anything is staged or stopped.
    if (!options.force && (await databaseHasData(options.db))) throw new RestoreError(HAS_DATA_MESSAGE);

    // The journal must never run ahead of the data it points at.
    await syncTree(loc.stagingDir);
    await syncTree(loc.filesStaging);
    await syncDirectory(dirname(loc.stagingDir)); // the staging directories are new entries in these
    await syncDirectory(dirname(loc.filesStaging));

    run = {
      env: options,
      logger,
      id,
      loc,
      summary,
      archive: options.archive,
      since: (options.now?.() ?? new Date()).toISOString(),
      key,
      phase: "draining",
      warnings: [],
      fresh: true,
      supersedes,
      guard,
    };
    markerPublished = true;
    await journal(run, "draining");
    releaseServing = await takeServingLock(run);
    // Nothing can serve now, so this is the check that counts: a setup that finished while we waited
    // would otherwise be overwritten without --force.
    if (!options.force && (await databaseHasData(options.db))) throw new RestoreError(HAS_DATA_MESSAGE);

    keepStaging = true; // from here a failure leaves the material for `--resume`
    try {
      await applyRestore(run, "draining");
    } catch (err) {
      if (err instanceof CleanAbort) {
        keepStaging = false;
        throw err.restoreError;
      }
      throw err;
    }
    return {
      backup: summary,
      restored: { database: true, files: summary.files, key: summary.includesKey },
      warnings: run.warnings,
      resumed: false,
    };
  } catch (err) {
    if (err instanceof ArchiveError) throw new RestoreError(err.message);
    throw err;
  } finally {
    if (!keepStaging) {
      // Stopped before any data changed: put the marker back to what it was and drop the staging.
      // A restore that no longer owns the marker leaves everything alone (nothing refers to its staging).
      let ownsMarker = true;
      if (markerPublished) {
        await changeMarker(guard, options.dataDir, () => revertMarker(options.dataDir, supersedes)).catch((err) => {
          if (err instanceof LostAuthorityError) ownsMarker = false;
        });
      }
      if (ownsMarker) await removeArtifacts(loc, logger, false);
      else logger.warn("This restore lost its lock; its unused staging was left in place", { path: loc.stagingDir });
    }
    await releaseServing?.().catch(() => undefined);
    await releaseRestore?.().catch(() => undefined);
  }
}

/**
 * `crowhr restore --resume`: finishes a restore that stopped part-way, from the journal in the
 * maintenance marker and the staged material kept beside it. Every step checks what is already
 * on disk, so running it again after another failure is safe.
 */
export async function resumeRestore(options: ResumeOptions): Promise<RestoreResult> {
  const logger = options.logger ?? noopLogger;
  const guard: MarkerAuthority = { lost: false, alive: [], snapshot: null };
  const releaseRestore = await takeRestoreLock(options, guard);
  let releaseServing: (() => Promise<void>) | null = null;
  try {
    const read = readMaintenanceMarker(options.dataDir);
    if (read.kind === "unreadable") {
      throw new RestoreError(
        `The restore marker in the data volume cannot be read (${read.reason}). If no restore is running, delete maintenance.json from the data volume, then restore again from your backup.`,
      );
    }
    if (read.kind === "absent" || read.info.state === "restored") {
      throw new RestoreError("There is no unfinished restore to resume. To restore a backup: crowhr restore <file>.");
    }
    const info = read.info;
    if (!info.restoreId || !info.phase || !info.summary) {
      throw new RestoreError(
        "The unfinished restore was started by an older Crow HR and cannot be resumed. Restore the backup again: crowhr restore <file> --force.",
      );
    }
    if (info.phase === "draining") {
      // It only waited for the app to stop, so nothing was changed. Resuming it would replace the
      // database without the checks (data present, --force) that the original command made, so it is
      // discarded instead; the operator runs the restore again, and so decides again.
      const earlier = await discardUnchanged(options, guard, info, logger);
      throw new RestoreError(
        `The unfinished restore (${info.restoreId}) had not changed anything yet, so there is nothing to resume; it was discarded. Run the restore again: crowhr restore <file>.${earlier ? ` An earlier restore (${earlier.restoreId ?? "unknown"}) that did not finish is pending again; finish it with: ${RESUME_COMMAND}` : ""}`,
      );
    }
    const loc = restoreLocations(options, info.restoreId);
    const phase = info.phase;
    const keyText = await readKeyFromStaging(loc.stagingDir);
    const key = keyText ? decodeSecretKey(keyText) : null;
    const need = (what: string, path: string, present: boolean) => {
      if (!present) {
        throw new RestoreError(
          `Cannot resume: ${what} (${path}) is missing. Restore the backup again from its archive: crowhr restore <file> --force.`,
        );
      }
    };
    if (phaseIndex(phase) < phaseIndex("database-restored")) {
      need("the saved database copy", join(loc.stagingDir, "db.dump"), await exists(join(loc.stagingDir, "db.dump")));
    }
    if (phaseIndex(phase) < phaseIndex("key-installed") && info.summary.includesKey) {
      need("the saved encryption key", join(loc.stagingDir, "secrets", "crowhr.key"), key !== null);
    }
    const run: Run = {
      env: options,
      logger,
      id: info.restoreId,
      loc,
      summary: info.summary,
      archive: info.archive,
      since: info.since || new Date().toISOString(),
      key,
      phase,
      warnings: [],
      fresh: false,
      supersedes: info.supersedes,
      guard,
    };
    // Back to "restoring": the app (which is offline) must not start serving while we work.
    await journal(run, phase);
    try {
      releaseServing = await takeServingLock(run);
    } catch (err) {
      // Still unfinished, exactly as before.
      await changeMarker(guard, options.dataDir, () => writeMaintenance(options.dataDir, info)).catch(() => undefined);
      throw err;
    }
    await applyRestore(run, phase);
    return {
      backup: info.summary,
      restored: { database: true, files: info.summary.files, key: info.summary.includesKey },
      warnings: run.warnings,
      resumed: true,
    };
  } finally {
    await releaseServing?.().catch(() => undefined);
    await releaseRestore().catch(() => undefined);
  }
}

/** The database step of a fresh restore failed with a known rollback: nothing changed, so it can simply stop. */
class CleanAbort extends Error {
  readonly restoreError: RestoreError;
  constructor(restoreError: RestoreError) {
    super(restoreError.message);
    this.restoreError = restoreError;
  }
}

/** Runs every step after `from`. Each step is safe to run again. */
async function applyRestore(run: Run, from: RestorePhase): Promise<void> {
  const { env, logger } = run;
  const todo = (phase: RestorePhase) => phaseIndex(from) < phaseIndex(phase);
  try {
    if (todo("database-restored")) {
      logger.info("Restoring database", { restoreId: run.id });
      await journal(run, "database");
      // The last look before the database goes: still the owner of every lock and of the marker?
      await assertOwnsMarker(run.guard, env.dataDir);
      try {
        await env.dumper.restore(join(run.loc.stagingDir, "db.dump"));
      } catch (err) {
        // Only a failure the dumper knows rolled back lets a fresh restore stop cleanly. Anything else
        // (a connection lost around COMMIT, say) may have committed: keep the journal and the copies.
        if (run.fresh && err instanceof DatabaseUnchangedError) {
          throw new CleanAbort(
            new RestoreError(`Restoring the database failed; it was left exactly as it was. ${err.message}`),
          );
        }
        throw err;
      }
      await journal(run, "database-restored");
    }

    if (todo("files-installed")) {
      await installFiles(run);
      await journal(run, "files-installed");
    }

    run.warnings.push(...keyWarnings(run));
    if (todo("key-installed")) {
      if (run.key) await writeKey(env.keyFile, run.key);
      await journal(run, "key-installed");
    }

    if (todo("migrated")) {
      await env.migrate();
      await journal(run, "migrated");
    }

    await finish(run);
  } catch (err) {
    if (err instanceof CleanAbort) throw err; // the caller puts the marker back and drops the staging
    throw await interrupted(run, err);
  }
}

/**
 * Swaps the files directory: live → moved aside, restored → live. The moved-aside copy is kept
 * until the whole restore has finished. Looks at what is on disk first, so it also finishes a
 * swap that a crash cut in half; the restored directory carries this restore's id, so a live
 * directory is only taken for "installed" when it really is the restored one.
 */
async function installFiles(run: Run): Promise<void> {
  const { filesDir } = run.env;
  const { filesStaging, previousFiles } = run.loc;
  const parent = dirname(filesDir);
  const [live, staged, aside] = await Promise.all([exists(filesDir), exists(filesStaging), exists(previousFiles)]);
  if (!staged) {
    if (live && (await installedRestoreId(filesDir)) === run.id) return; // installed; only the journal entry was missing
    throw new RestoreError(
      live
        ? `The restored files (${filesStaging}) are missing, and ${filesDir} is not the restored directory.${aside ? ` Your previous files are in ${previousFiles}.` : ""} Restore the backup again from its archive: crowhr restore <file> --force.`
        : `The restored files (${filesStaging}) are missing and there is no files directory (${filesDir}).${aside ? ` Your previous files are in ${previousFiles}: move that directory back to ${filesDir}.` : ""}`,
    );
  }
  if (live && aside) {
    throw new RestoreError(
      `Both ${filesDir} and ${previousFiles} exist. The first holds files nobody expected, the second your previous files. Rename or remove the one you do not need, then resume.`,
    );
  }
  await writeFileAtomic(join(filesStaging, RESTORE_ID_FILE), run.id);
  let movedAside = false;
  let installed = false;
  try {
    if (live) {
      await rename(filesDir, previousFiles);
      movedAside = true;
      await syncDirectory(parent);
    }
    await journal(run, "files-aside");
    await rename(filesStaging, filesDir);
    installed = true;
    await syncDirectory(parent);
  } catch (err) {
    // Never leave the app without the directory it reads: put the previous files back, keep the staged ones.
    if (movedAside && !installed) await rename(previousFiles, filesDir).catch(() => undefined);
    throw err;
  }
}

function keyWarnings(run: Run): string[] {
  const { env, summary, key } = run;
  if (!summary.includesKey) {
    return [
      "This backup does not include the encryption key. Encrypted fields (NRIC, bank, SSO secrets) only work if the current key is the one the backup was made with.",
    ];
  }
  if (env.envKey && key && Buffer.compare(Buffer.from(env.envKey), Buffer.from(key)) !== 0) return [envKeyWarning()];
  return [];
}

/** Everything succeeded: only now are the saved copies deleted. */
async function finish(run: Run): Promise<void> {
  // Still the owner? Check before the saved copies go, not after.
  await assertOwnsMarker(run.guard, run.env.dataDir);
  await rm(join(run.env.filesDir, RESTORE_ID_FILE), { force: true }).catch(() => undefined);
  await removeArtifacts(run.loc, run.logger, true);
  await changeMarker(run.guard, run.env.dataDir, () =>
    setMaintenance(run.env.dataDir, "restored", new Date(), {
      restoreId: run.id,
      phase: "migrated",
      summary: run.summary,
    }),
  );
}

/**
 * A restore that stopped while waiting for the app changed nothing: its staging goes, and the marker
 * becomes the unfinished restore it was started over (returned), or disappears.
 */
async function discardUnchanged(
  where: { dataDir: string; backupDir: string; filesDir: string },
  auth: MarkerAuthority,
  info: MaintenanceInfo,
  logger: Logger,
): Promise<MaintenanceInfo | null> {
  const earlier: MaintenanceInfo | null = info.supersedes ? { ...info.supersedes, state: "interrupted" } : null;
  await changeMarker(auth, where.dataDir, () =>
    earlier ? writeMaintenance(where.dataDir, earlier) : clearMaintenance(where.dataDir),
  );
  if (info.restoreId) await removeArtifacts(restoreLocations(where, info.restoreId), logger, false);
  return earlier;
}

/** Records that the restore stopped, keeps everything, and says what to do. */
async function interrupted(run: Run, err: unknown): Promise<RestoreError> {
  // A restore that lost its lock or its marker writes nothing: the marker is somebody else's now.
  if (err instanceof LostAuthorityError) {
    run.logger.error("Restore stopped without the right to change its marker", {
      restoreId: run.id,
      error: err.message,
    });
    return err;
  }
  const reason = err instanceof Error ? err.message : String(err);
  run.logger.error("Restore stopped part-way; keeping the saved copies", {
    restoreId: run.id,
    phase: run.phase,
    error: reason,
  });
  const info: MaintenanceInfo = {
    state: "interrupted",
    since: run.since,
    restoreId: run.id,
    phase: run.phase,
    summary: run.summary,
    ...(run.archive ? { archive: run.archive } : {}),
    ...(run.supersedes ? { supersedes: run.supersedes } : {}),
    error: reason,
  };
  try {
    await changeMarker(run.guard, run.env.dataDir, () => writeMaintenance(run.env.dataDir, info));
  } catch (writeErr) {
    if (writeErr instanceof LostAuthorityError) return writeErr;
    run.logger.error("Could not record the interrupted restore", { error: (writeErr as Error).message });
  }
  return new RestoreError(await interruptedInstructions(run, reason));
}

async function interruptedInstructions(run: Run, reason: string): Promise<string> {
  const uncertain =
    run.phase === "database"
      ? " The database may or may not have been replaced; resuming replaces it again from the saved copy, which is safe."
      : "";
  const kept = [`the restored files and database copy in ${run.loc.stagingDir}`];
  if (await exists(run.loc.previousFiles)) kept.push(`your previous files in ${run.loc.previousFiles}`);
  return `The restore stopped while ${phaseLabel(run.phase)}: ${reason}\nCrow HR stays offline so nobody works on a half-restored system.${uncertain} Nothing was deleted; kept: ${kept.join(" and ")}.\nFix the cause, then finish the restore with: ${RESUME_COMMAND}`;
}

function unfinishedRestoreMessage(info: MaintenanceInfo) {
  return `An earlier restore (${info.restoreId ?? "unknown"}) did not finish${info.phase ? ` (it stopped while ${phaseLabel(info.phase)})` : ""}. Finish it with: ${RESUME_COMMAND}\nTo discard it and restore this backup instead, run the same command again with --force; the earlier restore's saved files stay on disk.`;
}

export type ServingCheck =
  | {
      action: "serve";
      /** Releases the shared serving lock this process now holds. */
      releaseServing: () => Promise<void>;
    }
  | { action: "blocked"; reason: "running" | "interrupted" | "unreadable"; info: MaintenanceInfo };

export interface ServingEntry {
  dataDir: string;
  backupDir: string;
  filesDir: string;
  lock?: AdvisoryLock;
  logger?: Logger;
  /** The serving lock's connection died: this process no longer holds it. */
  onServingLost?: () => void;
}

/**
 * The only way into serving (finding R1). Under the restore lock, so no restore is mid-flight and
 * none can start, it decides what a leftover maintenance marker means instead of deleting it, and
 * then takes the shared serving lock before the restore lock is let go:
 *
 * - none, or a completed restore (`restored`): serve; the completed restore's leftovers go.
 * - a restore process is alive (it holds the restore lock): stay offline and look again later.
 * - a restore that only waited to start (it never changed anything): put back the earlier unfinished
 *   restore it was started over, or discard it, then serve if nothing is left.
 * - a restore that stopped after it began replacing data, a marker from an older version, or one
 *   that cannot be read: stay offline and say how to finish or what to do.
 */
export async function enterServing(options: ServingEntry): Promise<ServingCheck> {
  const logger = options.logger ?? noopLogger;
  const noop = async () => undefined;
  const releaseRestore: LockRelease | null = options.lock
    ? await options.lock.acquire(RESTORE_LOCK, { timeoutMs: 0 })
    : noop;
  const running = (): ServingCheck => {
    const read = readMaintenanceMarker(options.dataDir);
    const info: MaintenanceInfo =
      read.kind === "present" ? read.info : { state: "restoring", since: new Date().toISOString() };
    return { action: "blocked", reason: "running", info };
  };
  if (!releaseRestore) return running();
  try {
    const auth = newAuthority(options.dataDir, releaseRestore);
    const read = readMaintenanceMarker(options.dataDir);
    if (read.kind === "unreadable") {
      return {
        action: "blocked",
        reason: "unreadable",
        info: unreadableMarkerInfo(options.dataDir, read.reason),
      };
    }
    if (read.kind === "present") {
      const { info } = read;
      if (info.state === "restored") {
        if (info.restoreId) {
          const loc = restoreLocations(options, info.restoreId);
          if ((await installedRestoreId(options.filesDir)) === info.restoreId) {
            await rm(join(options.filesDir, RESTORE_ID_FILE), { force: true }).catch(() => undefined);
          }
          await removeArtifacts(loc, logger, true);
        }
        await changeMarker(auth, options.dataDir, () => clearMaintenance(options.dataDir));
        logger.info("A restore finished before this start; serving the restored data", { restoreId: info.restoreId });
      } else if (!info.restoreId || !info.phase) {
        // Written by another version: whether the database was replaced is unknown. Fail closed.
        return {
          action: "blocked",
          reason: "interrupted",
          info: {
            ...info,
            state: "interrupted",
            error: `The restore marker in the data volume (state "${info.state}") was written by a different Crow HR version and does not say how far the restore got, so the database may be half restored. If you know that no restore ran, delete maintenance.json from the data volume and restart; otherwise restore your backup again with: crowhr restore <file> --force.`,
          },
        };
      } else if (info.phase === "draining") {
        // It was only waiting for the app to stop: nothing was changed.
        const earlier = await discardUnchanged(options, auth, info, logger);
        if (earlier) {
          logger.error(
            "A restore started over an unfinished one stopped before it changed anything; the earlier one is back",
            { restoreId: earlier.restoreId },
          );
          return { action: "blocked", reason: "interrupted", info: earlier };
        }
        logger.warn("An earlier restore stopped before it changed anything; it was discarded", {
          restoreId: info.restoreId,
        });
      } else {
        const stopped: MaintenanceInfo =
          info.state === "interrupted"
            ? info
            : {
                ...info,
                state: "interrupted",
                error: `The restore process stopped (it was killed or crashed) while ${phaseLabel(info.phase)}.`,
              };
        if (stopped !== info)
          await changeMarker(auth, options.dataDir, () => writeMaintenance(options.dataDir, stopped));
        logger.error("A restore did not finish; the app stays offline until it is resumed", {
          restoreId: info.restoreId,
          phase: info.phase,
          resume: RESUME_COMMAND,
        });
        return { action: "blocked", reason: "interrupted", info: stopped };
      }
    }
    // No restore is running and none can start while we hold the restore lock. Become a server.
    const releaseServing = options.lock
      ? await options.lock.acquire(SERVING_LOCK, {
          timeoutMs: 0,
          shared: true,
          ...(options.onServingLost ? { onLost: options.onServingLost } : {}),
        })
      : noop;
    if (!releaseServing) return running();
    return { action: "serve", releaseServing };
  } catch (err) {
    // The restore lock's connection died under us: do nothing, look again shortly.
    if (err instanceof LostAuthorityError) return running();
    throw err;
  } finally {
    await releaseRestore().catch(() => undefined);
  }
}

/** True when no restore process is alive (nothing holds the restore lock). */
export async function restoreHasEnded(lock: AdvisoryLock | undefined): Promise<boolean> {
  if (!lock) return true;
  const release = await lock.acquire(RESTORE_LOCK, { timeoutMs: 0 });
  if (!release) return false;
  await release();
  return true;
}

async function writeKey(path: string, key: Uint8Array) {
  const created = await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (created) await syncDirectory(dirname(created)); // the new directory is an entry in its parent
  // A unique temporary file, flushed before the rename, and the directory flushed after it.
  await writeFileAtomic(path, `${Buffer.from(key).toString("base64")}\n`, { mode: 0o600 });
}

function envKeyWarning() {
  return "CROWHR_SECRET_KEY is set in .env and overrides the restored key file. Remove it from .env (the restored file in the data volume is then used), or set it to the key from this backup.";
}
