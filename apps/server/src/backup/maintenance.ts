import { type BigIntStats, readFileSync, statSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Maintenance marker shared by the CLI and the server through the data volume (the restore
 * runs as `docker compose exec app crowhr restore`, a separate process). While it exists the
 * server answers 503 and background jobs pause. A file, not a database row, because the
 * restore replaces the database itself.
 *
 * The marker is also the restore's journal: it records the restore id, the last phase reached
 * and a summary of the backup, so a crash at any point leaves an identifiable state that
 * `crowhr restore --resume` (or the next start of the server) can act on. Every change is
 * published through a temporary file and an atomic rename, so a reader never sees half of it.
 */
export type MaintenanceState = "restoring" | "restored" | "interrupted";

/**
 * Where a restore got to, in order. A phase is recorded before its step starts (`database`) or
 * after it completed (every other phase), so the recorded phase is never ahead of the disk.
 */
export const RESTORE_PHASES = [
  /** Marker published, waiting for running servers to stop. Nothing has been changed yet. */
  "draining",
  /** The database is being replaced. If the restore stops here its outcome is unknown. */
  "database",
  "database-restored",
  /** The old files directory was moved aside; the restored one is not installed yet. */
  "files-aside",
  "files-installed",
  "key-installed",
  "migrated",
] as const;
export type RestorePhase = (typeof RESTORE_PHASES)[number];

export function phaseIndex(phase: RestorePhase): number {
  return RESTORE_PHASES.indexOf(phase);
}

/** What the journal remembers about the backup being restored (the archive itself may be gone). */
export interface RestoreSummary {
  createdAt: string;
  appVersion: string;
  schemaTag: string | null;
  files: number;
  includesKey: boolean;
}

export interface MaintenanceInfo {
  state: MaintenanceState;
  since: string;
  /** Identifies one restore: names its staging directories and the servers' acknowledgements. */
  restoreId?: string;
  phase?: RestorePhase;
  summary?: RestoreSummary;
  /** The archive being restored, for the instructions shown to the operator. */
  archive?: string;
  /** Why the restore stopped (state "interrupted"). */
  error?: string;
  /**
   * The unfinished restore this one was started over (`--force`). It comes back as the marker if
   * this one stops before it changes anything, and its recovery copies are never touched.
   */
  supersedes?: MaintenanceInfo;
}

export type MarkerRead =
  | { kind: "absent" }
  | { kind: "present"; info: MaintenanceInfo }
  | { kind: "unreadable"; reason: string };

export function maintenanceFile(dataDir: string): string {
  return join(dataDir, "maintenance.json");
}

/**
 * Writes `data` to `path` so a concurrent reader (or a crash) sees the old file or the whole
 * new one: write a sibling temporary file, flush it to disk, then rename it over the target.
 */
export async function writeFileAtomic(
  path: string,
  data: string,
  { mode = 0o644, durable = true }: { mode?: number; durable?: boolean } = {},
): Promise<void> {
  const created = await mkdir(dirname(path), { recursive: true });
  // A directory this call made is a new entry in its parent; flush that too.
  if (durable && created) await syncDirectory(dirname(created));
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    const handle = await open(tmp, "w", mode);
    try {
      await handle.writeFile(data);
      if (durable) await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  if (durable) await syncDirectory(dirname(path));
}

/**
 * Errors that only mean "this filesystem cannot flush a directory": FUSE and some network mounts
 * answer EINVAL or ENOTSUP/EOPNOTSUPP to fsync on a directory, and Windows cannot open one at all.
 * Nothing can be done about those, so they are ignored. Every other error (EIO, ENOSPC, EACCES,
 * ENOENT ...) means the entry may not be durable, and is raised.
 */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

/** Makes renames, deletions and new entries in `dir` durable. */
export async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } catch (err) {
    if (!DIRECTORY_SYNC_UNSUPPORTED.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
  } finally {
    await handle.close();
  }
}

/** The marker file exactly as it is on disk (null when there is none): what a writer compares before it changes it. */
export function readMarkerText(dataDir: string): string | null {
  try {
    return readFileSync(maintenanceFile(dataDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Publishes the marker (atomically). `extra` carries the journal fields. */
export async function writeMaintenance(dataDir: string, info: MaintenanceInfo): Promise<void> {
  await writeFileAtomic(maintenanceFile(dataDir), JSON.stringify(info));
}

export async function setMaintenance(
  dataDir: string,
  state: MaintenanceState,
  now = new Date(),
  extra: Omit<MaintenanceInfo, "state" | "since"> = {},
): Promise<void> {
  await writeMaintenance(dataDir, { state, since: now.toISOString(), ...extra });
}

export async function clearMaintenance(dataDir: string): Promise<void> {
  await rm(maintenanceFile(dataDir), { force: true });
  await syncDirectory(dataDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err; // no data directory: nothing to flush
  });
}

const STATES: readonly string[] = ["restoring", "restored", "interrupted"];

function checkInfo(value: unknown): MaintenanceInfo | string {
  if (!value || typeof value !== "object") return "it is not an object";
  const v = value as Partial<MaintenanceInfo>;
  if (!STATES.includes(v.state as string)) return "it does not name a restore state";
  if (v.phase !== undefined && !(RESTORE_PHASES as readonly string[]).includes(v.phase)) {
    return `it names a restore phase this version does not know (${String(v.phase)})`;
  }
  let supersedes: MaintenanceInfo | undefined;
  if (v.supersedes !== undefined) {
    const inner = checkInfo(v.supersedes);
    if (typeof inner === "string") return inner;
    supersedes = inner;
  }
  return {
    ...v,
    state: v.state as MaintenanceState,
    since: String(v.since ?? ""),
    ...(supersedes ? { supersedes } : {}),
  };
}

function parseMarker(text: string): MarkerRead {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "unreadable", reason: "it is not valid JSON" };
  }
  const checked = checkInfo(value);
  return typeof checked === "string" ? { kind: "unreadable", reason: checked } : { kind: "present", info: checked };
}

/** Reads the marker. A file that exists but cannot be understood is reported, never ignored. */
export function readMaintenanceMarker(dataDir: string): MarkerRead {
  const file = maintenanceFile(dataDir);
  try {
    return parseMarker(readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", reason: (err as Error).message };
  }
}

/** The marker as the guard sees it: a damaged marker keeps the app offline (fail closed). */
export function unreadableMarkerInfo(dataDir: string, reason: string, now = new Date()): MaintenanceInfo {
  return {
    state: "interrupted",
    since: now.toISOString(),
    error: `The restore marker ${maintenanceFile(dataDir)} cannot be read (${reason}). If no restore was running, delete that file and restart the app; otherwise restore again from your backup.`,
  };
}

/**
 * Checks the marker on every call (one `stat`; the file is parsed again only when it changed),
 * so a marker published a moment ago is seen by the next request, not a second later.
 */
export function createMaintenanceProbe(dataDir: string) {
  const file = maintenanceFile(dataDir);
  let signature: string | null = null;
  let cached: MaintenanceInfo | null = null;
  return (): MaintenanceInfo | null => {
    let stats: BigIntStats | undefined;
    try {
      stats = statSync(file, { bigint: true, throwIfNoEntry: false });
    } catch (err) {
      return unreadableMarkerInfo(dataDir, (err as Error).message);
    }
    if (!stats) {
      signature = null;
      cached = null;
      return null;
    }
    const next = `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
    if (next === signature) return cached;
    const read = readMaintenanceMarker(dataDir);
    if (read.kind === "absent") {
      signature = null;
      cached = null;
      return null;
    }
    if (read.kind === "unreadable") {
      signature = null; // look again next time
      return unreadableMarkerInfo(dataDir, read.reason);
    }
    signature = next;
    cached = read.info;
    return cached;
  };
}

const PHASE_LABELS: Record<RestorePhase, string> = {
  draining: "waiting for the app to stop",
  database: "replacing the database",
  "database-restored": "moving the uploaded files",
  "files-aside": "installing the restored files",
  "files-installed": "installing the encryption key",
  "key-installed": "upgrading the database schema",
  migrated: "finishing up",
};

export function phaseLabel(phase: RestorePhase): string {
  return PHASE_LABELS[phase];
}

export const RESUME_COMMAND = "docker compose exec app crowhr restore --resume";

export function maintenanceMessage(info: MaintenanceInfo): string {
  if (info.state === "restoring") {
    return "Crow HR is restoring a backup. This usually takes a minute; reload the page shortly.";
  }
  if (info.state === "restored") {
    return "A backup was restored. The app is restarting; reload in a few seconds. If this stays, run: docker compose restart app";
  }
  if (!info.phase)
    return info.error ?? "A backup restore did not finish. Crow HR stays offline until it is sorted out.";
  return `A backup restore stopped while ${phaseLabel(info.phase)}. Crow HR stays offline so nobody works on a half-restored system. Nothing was deleted: the backup and your previous files are kept. The administrator finishes the restore with: ${RESUME_COMMAND}`;
}
