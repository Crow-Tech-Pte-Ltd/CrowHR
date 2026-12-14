import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createMemoryLogger,
  createSecretBox,
  createUuidV7Generator,
  type Db,
  SECRET_PURPOSES,
  schema,
  setSystemSetting,
  systemClock,
} from "@crowhr/core";
import { migrationsFolder } from "@crowhr/core/migrations-folder";
import { createTestDb, type TestDb } from "@crowhr/core/testing";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDiskFileStore } from "../disk-file-store.ts";
import { createMaintenanceGuard } from "../http.ts";
import { type AdvisoryLock, readBundledMigrations } from "../migrate/runner.ts";
import { keyMatchesDatabase, resolveSecretKey } from "../secrets/key.ts";
import { runBackup } from "./backup.ts";
import {
  createMaintenanceProbe,
  maintenanceFile,
  RESTORE_PHASES,
  RESUME_COMMAND,
  type RestorePhase,
  readMaintenanceMarker,
  writeMaintenance,
} from "./maintenance.ts";
import { createActivityTracker, createServingAgent, RESTORE_LOCK, SERVING_LOCK } from "./maintenance-agent.ts";
import {
  enterServing,
  RestoreError,
  type RestoreOptions,
  type ResumeOptions,
  restoreBackup,
  restoreHasEnded,
  restoreLocations,
  resumeRestore,
} from "./restore.ts";
import { createFakeLock, fakeDumper } from "./test-helpers.ts";

/** Lets a test make one rename or one directory flush fail, the way a full disk or a bad disk would. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((from: string, to: string) => void),
  sync: null as null | ((path: string) => void),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      faults.rename?.(String(from), String(to));
      return actual.rename(from, to);
    },
    open: (async (path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
      const handle = await (actual.open as (...args: unknown[]) => ReturnType<typeof actual.open>)(path, ...rest);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        faults.sync?.(String(path));
        return sync();
      };
      return handle;
    }) as typeof actual.open,
  };
});

const ids = createUuidV7Generator(systemClock);
const bundledTags = readBundledMigrations(migrationsFolder).map((m) => m.tag);
const latestTag = bundledTags.at(-1) ?? null;
const BACKUP_KEY = new Uint8Array(32).fill(7);
const OLD_KEY = new Uint8Array(32).fill(9);

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

describe("restore crash recovery", () => {
  let base: string;
  let source: TestDb;
  let target: TestDb;
  let recovery: TestDb;
  let archive: string;
  let initialDb: string;
  let installs = 0;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "crowhr-recovery-"));
    source = await createTestDb();
    target = await createTestDb();
    recovery = await createTestDb();
    // The backup comes from an install with its own key, one organisation and one uploaded receipt.
    const resolved = await resolveSecretKey({
      envKey: BACKUP_KEY,
      keyFile: join(base, "old", "secrets", "crowhr.key"),
      db: source.db,
      logger: createMemoryLogger(),
    });
    await source.db.insert(schema.organisations).values({ id: ids.newId(), name: "Backed up Co" });
    const nric = await createSecretBox(new Uint8Array(resolved.bytes)).encrypt(SECRET_PURPOSES.nric, "S1234567D");
    await setSystemSetting(source.db, "test.nric", { nric }, new Date());
    await createDiskFileStore(join(base, "old", "files")).put(
      "receipt.pdf",
      new TextEncoder().encode("%PDF restored"),
      {
        contentType: "application/pdf",
      },
    );
    const backup = await runBackup({
      db: source.db,
      dumper: fakeDumper(source.db),
      backupDir: join(base, "old-backups"),
      filesDir: join(base, "old", "files"),
      key: resolved.bytes,
      passphrase: null,
      trigger: "manual",
      schemaTag: latestTag,
      newId: () => ids.newId(),
    });
    archive = backup.path;
    // What every test starts the target database from: one organisation that is not in the backup.
    await target.db.insert(schema.organisations).values({ id: ids.newId(), name: "Existing Co" });
    initialDb = join(base, "initial-db.json");
    await fakeDumper(target.db).dump(initialDb);
  });
  afterAll(async () => {
    await source.close();
    await target.close();
    await recovery.close();
    await rm(base, { recursive: true, force: true });
  });
  afterEach(() => {
    faults.rename = null;
    faults.sync = null;
  });

  let root: string;
  beforeEach(async () => {
    root = await newInstall();
  });

  /** An install with data of its own that the restore will replace: a file, a key, an organisation. */
  async function newInstall(): Promise<string> {
    installs += 1;
    const dir = join(base, `install-${installs}`);
    await mkdir(join(dir, "app", "secrets"), { recursive: true });
    await createDiskFileStore(join(dir, "app", "files")).put("keep.txt", new TextEncoder().encode("old file"), {
      contentType: "text/plain",
    });
    await writeFile(join(dir, "app", "secrets", "crowhr.key"), `${Buffer.from(OLD_KEY).toString("base64")}\n`, {
      mode: 0o600,
    });
    await fakeDumper(target.db).restore(initialDb);
    return dir;
  }

  const layout = (dir: string) => ({
    backupDir: join(dir, "backups"),
    dataDir: join(dir, "app"),
    filesDir: join(dir, "app", "files"),
    keyFile: join(dir, "app", "secrets", "crowhr.key"),
  });

  const environment = (dir: string, db: Db, over: Partial<ResumeOptions> = {}): ResumeOptions => ({
    db,
    dumper: fakeDumper(db),
    ...layout(dir),
    envKey: null,
    migrate: async () => undefined,
    ...over,
  });

  const restore = (dir: string, over: Partial<RestoreOptions> = {}) =>
    restoreBackup({
      ...environment(dir, target.db),
      archive,
      passphrase: null,
      bundledTags,
      force: true,
      secretsOnly: false,
      ...over,
    });

  const orgNames = async (db: Db) => (await db.select().from(schema.organisations)).map((o) => o.name);
  const leftovers = async (dir: string) => {
    const l = layout(dir);
    const names = [
      ...(await readdir(join(dir, "app")).catch(() => [])).filter((n) => n.includes("restore-")),
      ...(await readdir(l.backupDir).catch(() => [])).filter((n) => n.startsWith(".restore-")),
    ];
    return names;
  };

  /** What the server does first on start; a server that is let in lets go again at once. */
  const entry = async (dir: string, lock?: AdvisoryLock) => {
    const l = layout(dir);
    const check = await enterServing({
      dataDir: l.dataDir,
      backupDir: l.backupDir,
      filesDir: l.filesDir,
      ...(lock ? { lock } : {}),
      logger: createMemoryLogger(),
    });
    if (check.action === "serve") await check.releaseServing();
    return check;
  };

  async function expectFullyRestored(dir: string, db: Db) {
    const l = layout(dir);
    expect(await orgNames(db)).toEqual(["Backed up Co"]);
    const store = createDiskFileStore(l.filesDir);
    expect(new TextDecoder().decode((await store.get("receipt.pdf"))?.data)).toBe("%PDF restored");
    expect(await store.get("keep.txt")).toBeNull();
    const key = Buffer.from((await readFile(l.keyFile, "utf8")).trim(), "base64");
    expect(key).toEqual(Buffer.from(BACKUP_KEY));
    expect(await keyMatchesDatabase(db, new Uint8Array(key))).toBe(true);
    expect(await leftovers(dir)).toEqual([]);
    expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ kind: "present", info: { state: "restored" } });
  }

  it("records each phase in order and keeps nothing behind once every step has finished", async () => {
    const seen: RestorePhase[] = [];
    const result = await restore(root, {
      onCheckpoint: (phase) => {
        seen.push(phase);
      },
    });
    expect(seen).toEqual([...RESTORE_PHASES]);
    expect(result).toMatchObject({ resumed: false, restored: { database: true, files: 2, key: true } });
    await expectFullyRestored(root, target.db);
  });

  describe("a crash right after each recorded phase", () => {
    it.each(RESTORE_PHASES)(
      "%s: restart stays unavailable or cancels cleanly, and resuming finishes the restore",
      async (crashAfter) => {
        // The disk and database exactly as a process kill at this point would leave them.
        const crashed = join(base, `crashed-${crashAfter}`);
        let migrations = 0;
        await restore(root, {
          migrate: async () => {
            migrations += 1;
          },
          onCheckpoint: async (phase) => {
            if (phase !== crashAfter) return;
            await cp(root, crashed, { recursive: true });
            await fakeDumper(target.db).dump(join(crashed, "db.json"));
          },
        });
        expect(migrations).toBe(1);
        const l = layout(crashed);
        await fakeDumper(recovery.db).restore(join(crashed, "db.json"));
        const lock = createFakeLock();
        const startup = () => entry(crashed, lock);

        // Whatever the phase, a request is never served while the marker says the restore is unfinished.
        expect(createMaintenanceProbe(l.dataDir)()).not.toBeNull();
        const check = await startup();

        if (crashAfter === "draining") {
          // Nothing had been changed: the leftover is discarded and the old install serves again.
          expect(check.action).toBe("serve");
          expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
          expect(await leftovers(crashed)).toEqual([]);
          expect(await orgNames(recovery.db)).toEqual(["Existing Co"]);
          expect(await createDiskFileStore(l.filesDir).get("keep.txt")).not.toBeNull();
          return;
        }

        expect(check).toMatchObject({
          action: "blocked",
          reason: "interrupted",
          info: { state: "interrupted", phase: crashAfter },
        });
        expect(createMaintenanceProbe(l.dataDir)()).toMatchObject({ state: "interrupted", phase: crashAfter });
        const loc = restoreLocations(l, (check as { info: { restoreId: string } }).info.restoreId);
        expect(await exists(loc.stagingDir)).toBe(true);
        // The previous files are kept, wherever they are, until the last step has finished.
        const movedAside = RESTORE_PHASES.indexOf(crashAfter) >= RESTORE_PHASES.indexOf("files-aside");
        expect(await exists(join(movedAside ? loc.previousFiles : l.filesDir, "blobs", "keep.txt"))).toBe(true);

        // Starting again must not clear the marker, however often the app is restarted.
        expect(await startup()).toMatchObject({ action: "blocked", reason: "interrupted" });

        let resumedMigrations = 0;
        const result = await resumeRestore(
          environment(crashed, recovery.db, {
            migrate: async () => {
              resumedMigrations += 1;
            },
          }),
        );
        expect(result).toMatchObject({ resumed: true, restored: { database: true, files: 2, key: true } });
        expect(resumedMigrations).toBe(crashAfter === "migrated" ? 0 : 1);
        await expectFullyRestored(crashed, recovery.db);
        expect((await startup()).action).toBe("serve");
        expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
      },
    );
  });

  it("does not resume a restore that stopped while waiting for the app: it changed nothing, so it is discarded", async () => {
    const crashed = join(base, "crashed-draining-resume");
    await restore(root, {
      onCheckpoint: async (phase) => {
        if (phase !== "draining") return;
        await cp(root, crashed, { recursive: true });
        await fakeDumper(target.db).dump(join(crashed, "db.json"));
      },
    });
    await fakeDumper(recovery.db).restore(join(crashed, "db.json"));
    const l = layout(crashed);
    const err = await resumeRestore(environment(crashed, recovery.db)).catch((e) => e);
    expect(err.message).toMatch(/had not changed anything yet/);
    expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
    expect(await leftovers(crashed)).toEqual([]);
    expect(await orgNames(recovery.db)).toEqual(["Existing Co"]);
  });

  it("resuming a checkpoint taken before the database was replaced does not skip the check for existing data", async () => {
    // The wizard finished while the restore waited for the app; the restore's process then died.
    const crashed = join(base, "crashed-draining-setup");
    await target.db.delete(schema.organisations);
    await restore(root, {
      force: false,
      onCheckpoint: async (phase) => {
        if (phase !== "draining") return;
        await cp(root, crashed, { recursive: true });
        await fakeDumper(target.db).dump(join(crashed, "db.json"));
      },
    });
    await fakeDumper(recovery.db).restore(join(crashed, "db.json"));
    await recovery.db.insert(schema.organisations).values({ id: ids.newId(), name: "Setup Co" });
    await resumeRestore(environment(crashed, recovery.db)).catch(() => undefined);
    expect(await orgNames(recovery.db)).toEqual(["Setup Co"]); // never replaced without --force
    expect(readMaintenanceMarker(layout(crashed).dataDir)).toEqual({ kind: "absent" });
  });

  it("discarding a checkpoint that waited for the app brings back the unfinished restore it was started over", async () => {
    const l = layout(root);
    await restore(root, { migrate: failMigration }).catch(() => undefined);
    const first = readMaintenanceMarker(l.dataDir) as { info: { restoreId: string } };
    const crashed = join(base, "crashed-draining-forced-resume");
    await restore(root, {
      force: true,
      onCheckpoint: async (phase) => {
        if (phase !== "draining") return;
        await cp(root, crashed, { recursive: true });
        await fakeDumper(target.db).dump(join(crashed, "db.json"));
      },
    });
    await fakeDumper(recovery.db).restore(join(crashed, "db.json"));
    const err = await resumeRestore(environment(crashed, recovery.db)).catch((e) => e);
    expect(err.message).toContain(RESUME_COMMAND);
    expect(readMaintenanceMarker(layout(crashed).dataDir)).toMatchObject({
      info: { state: "interrupted", restoreId: first.info.restoreId },
    });
  });

  it("a failed install of the restored files puts the old files back, keeps the staged ones and blocks the app", async () => {
    const l = layout(root);
    faults.rename = (from, to) => {
      if (to === l.filesDir && from.includes(".restore-")) throw new Error("EXDEV: cannot install the restored files");
    };
    const err = await restore(root).catch((e) => e);
    expect(err).toBeInstanceOf(RestoreError);
    expect(err.message).toContain("EXDEV: cannot install the restored files");
    expect(err.message).toContain(RESUME_COMMAND);

    // The database already holds the backup, so the app must stay offline ...
    expect(await orgNames(target.db)).toEqual(["Backed up Co"]);
    const marker = readMaintenanceMarker(l.dataDir);
    expect(marker).toMatchObject({ kind: "present", info: { state: "interrupted", phase: "files-aside" } });
    expect(createMaintenanceProbe(l.dataDir)()).not.toBeNull();
    // ... the directory it reads was never left missing ...
    expect(await createDiskFileStore(l.filesDir).get("keep.txt")).not.toBeNull();
    expect((await readdir(join(root, "app"))).filter((n) => n.includes("before-restore"))).toEqual([]);
    // ... and the staged replacement is still there to finish with.
    const id = (marker as { info: { restoreId: string } }).info.restoreId;
    const loc = restoreLocations(l, id);
    expect(await exists(join(loc.filesStaging, "blobs", "receipt.pdf"))).toBe(true);
    expect(await exists(join(loc.stagingDir, "db.dump"))).toBe(true);

    faults.rename = null;
    await resumeRestore(environment(root, target.db));
    await expectFullyRestored(root, target.db);
  });

  it("a failed key install keeps the saved key and previous files, and resuming installs it", async () => {
    const l = layout(root);
    faults.rename = (_from, to) => {
      if (to === l.keyFile) throw new Error("EROFS: read-only file system");
    };
    const err = await restore(root).catch((e) => e);
    expect(err.message).toMatch(/stopped while installing the encryption key: EROFS/);
    expect(readMaintenanceMarker(l.dataDir)).toMatchObject({
      info: { state: "interrupted", phase: "files-installed" },
    });
    // The old key is still the one on disk (the install is atomic), and the new one is saved.
    expect(Buffer.from((await readFile(l.keyFile, "utf8")).trim(), "base64")).toEqual(Buffer.from(OLD_KEY));
    faults.rename = null;
    await resumeRestore(environment(root, target.db));
    await expectFullyRestored(root, target.db);
  });

  it("a failed migration after the files and key were restored keeps the saved copies until it succeeds", async () => {
    const l = layout(root);
    const err = await restore(root, {
      migrate: async () => {
        throw new Error("Database migration 0042_x failed");
      },
    }).catch((e) => e);
    expect(err.message).toMatch(/stopped while upgrading the database schema: Database migration 0042_x failed/);
    const marker = readMaintenanceMarker(l.dataDir);
    expect(marker).toMatchObject({ info: { state: "interrupted", phase: "key-installed" } });
    const loc = restoreLocations(l, (marker as { info: { restoreId: string } }).info.restoreId);
    expect(await exists(join(loc.previousFiles, "blobs", "keep.txt"))).toBe(true);
    expect(await exists(loc.stagingDir)).toBe(true);
    // The key was already installed, so the restored database and key are compatible right now.
    expect(await keyMatchesDatabase(target.db, new Uint8Array(BACKUP_KEY))).toBe(true);

    let migrated = 0;
    await resumeRestore(
      environment(root, target.db, {
        migrate: async () => {
          migrated += 1;
        },
      }),
    );
    expect(migrated).toBe(1);
    await expectFullyRestored(root, target.db);
  });

  it("resuming after another failure is safe and leaves the same recoverable state", async () => {
    await restore(root, {
      migrate: async () => {
        throw new Error("first failure");
      },
    }).catch(() => undefined);
    const again = await resumeRestore(
      environment(root, target.db, {
        migrate: async () => {
          throw new Error("second failure");
        },
      }),
    ).catch((e) => e);
    expect(again.message).toMatch(/second failure/);
    expect(readMaintenanceMarker(layout(root).dataDir)).toMatchObject({
      info: { state: "interrupted", phase: "key-installed" },
    });
    await resumeRestore(environment(root, target.db));
    await expectFullyRestored(root, target.db);
  });

  it("a failed database restore changes nothing and leaves no staging behind", async () => {
    const l = layout(root);
    const err = await restore(root, { dumper: fakeDumper(target.db, { failRestore: true }) }).catch((e) => e);
    expect(err.message).toMatch(/^Restoring the database failed; it was left exactly as it was/);
    expect(await orgNames(target.db)).toEqual(["Existing Co"]);
    expect(await createDiskFileStore(l.filesDir).get("keep.txt")).not.toBeNull();
    expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
    expect(await leftovers(root)).toEqual([]);
  });

  /** Short waits so the lock tests run quickly. */
  const locked = (lock: AdvisoryLock, over: Partial<RestoreOptions> = {}): Partial<RestoreOptions> => ({
    lock,
    lockPollMs: 5,
    servingTimeoutMs: 20_000,
    restoreLockTimeoutMs: 100,
    ...over,
  });
  const failMigration = async () => {
    throw new Error("boom");
  };

  it("refuses to start another restore over an unfinished one unless --force, and keeps the earlier leftovers", async () => {
    const l = layout(root);
    await restore(root, { migrate: failMigration }).catch(() => undefined);
    const first = readMaintenanceMarker(l.dataDir) as { info: { restoreId: string } };
    const err = await restore(root, { force: false }).catch((e) => e);
    expect(err.message).toContain(RESUME_COMMAND);
    expect(err.message).toContain("--force");

    await restore(root, { force: true });
    expect(await orgNames(target.db)).toEqual(["Backed up Co"]);
    expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "restored" } });
    // The earlier restore's saved copies (and nothing of the newer one) are still on disk.
    const earlier = restoreLocations(l, first.info.restoreId);
    expect(await exists(earlier.stagingDir)).toBe(true);
    expect(await exists(join(earlier.previousFiles, "blobs", "keep.txt"))).toBe(true);
    expect(await leftovers(root)).toHaveLength(2);
  });

  describe("a forced restore over an unfinished one never loses the earlier journal", () => {
    async function interruptedFirst() {
      const l = layout(root);
      await restore(root, { migrate: failMigration }).catch(() => undefined);
      const marker = readMaintenanceMarker(l.dataDir) as { info: { restoreId: string; phase: string } };
      return { l, first: marker.info };
    }

    it("when it gives up waiting for the app", async () => {
      const { l, first } = await interruptedFirst();
      const lock = createFakeLock();
      await lock.acquire(SERVING_LOCK, { timeoutMs: 0, shared: true }); // an app that never lets go
      const err = await restore(root, locked(lock, { servingTimeoutMs: 80, force: true })).catch((e) => e);
      expect(err.message).toMatch(/did not stop within/);
      expect(readMaintenanceMarker(l.dataDir)).toMatchObject({
        kind: "present",
        info: { state: "interrupted", restoreId: first.restoreId, phase: first.phase },
      });
      expect(await exists(restoreLocations(l, first.restoreId).stagingDir)).toBe(true);
      expect(await entry(root, createFakeLock())).toMatchObject({ action: "blocked", reason: "interrupted" });
    });

    it("when the database restore fails with a known rollback", async () => {
      const { l, first } = await interruptedFirst();
      const err = await restore(root, { force: true, dumper: fakeDumper(target.db, { failRestore: true }) }).catch(
        (e) => e,
      );
      expect(err.message).toMatch(/left exactly as it was/);
      expect(readMaintenanceMarker(l.dataDir)).toMatchObject({
        info: { state: "interrupted", restoreId: first.restoreId, phase: first.phase },
      });
      expect(await exists(restoreLocations(l, first.restoreId).stagingDir)).toBe(true);
    });

    it("when it crashes while waiting: the next start brings the earlier restore back, and it can be resumed", async () => {
      const { first } = await interruptedFirst();
      const crashed = join(base, "crashed-forced-draining");
      await restore(root, {
        force: true,
        onCheckpoint: async (phase) => {
          if (phase !== "draining") return;
          await cp(root, crashed, { recursive: true });
          await fakeDumper(target.db).dump(join(crashed, "db.json"));
        },
      });
      const l = layout(crashed);
      await fakeDumper(recovery.db).restore(join(crashed, "db.json"));
      expect(readMaintenanceMarker(l.dataDir)).toMatchObject({
        info: { phase: "draining", supersedes: { restoreId: first.restoreId } },
      });
      expect(await entry(crashed, createFakeLock())).toMatchObject({
        action: "blocked",
        reason: "interrupted",
        info: { restoreId: first.restoreId },
      });
      await resumeRestore(environment(crashed, recovery.db));
      await expectFullyRestored(crashed, recovery.db);
    });
  });

  it("does not take a live directory for the installed one without this restore's id", async () => {
    const l = layout(root);
    faults.rename = (from, to) => {
      if (to === l.filesDir && from.includes(".restore-")) throw new Error("EXDEV: cannot install the restored files");
    };
    await restore(root).catch(() => undefined);
    faults.rename = null;
    const marker = readMaintenanceMarker(l.dataDir) as { info: { restoreId: string } };
    // The staged copy is gone, and the original files are still the live directory.
    await rm(restoreLocations(l, marker.info.restoreId).filesStaging, { recursive: true });
    const err = await resumeRestore(environment(root, target.db)).catch((e) => e);
    expect(err.message).toMatch(/is not the restored directory/);
    expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "interrupted" } });
    expect(await createDiskFileStore(l.filesDir).get("keep.txt")).not.toBeNull();
    expect(await createDiskFileStore(l.filesDir).get("receipt.pdf")).toBeNull();
  });

  it("an uncertain database failure (connection lost around COMMIT) keeps the journal and the copies", async () => {
    const l = layout(root);
    const err = await restore(root, { dumper: fakeDumper(target.db, { failAfterCommit: true }) }).catch((e) => e);
    expect(err.message).toMatch(/may or may not have been replaced/);
    expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "interrupted", phase: "database" } });
    expect(await orgNames(target.db)).toEqual(["Backed up Co"]); // it did commit
    expect((await leftovers(root)).length).toBeGreaterThan(0);
    expect(await entry(root, createFakeLock())).toMatchObject({ action: "blocked", reason: "interrupted" });
    await resumeRestore(environment(root, target.db));
    await expectFullyRestored(root, target.db);
  });

  it("a lock connection that dies mid-restore stops it before the database is touched, and it writes nothing", async () => {
    const lock = createFakeLock();
    const l = layout(root);
    const err = await restore(
      root,
      locked(lock, {
        onCheckpoint: (phase) => {
          if (phase === "database") lock.lose(SERVING_LOCK);
        },
      }),
    ).catch((e) => e);
    expect(err.message).toMatch(/connection that guarded this restore was lost/);
    expect(await orgNames(target.db)).toEqual(["Existing Co"]); // the last look before the database went
    // The marker is whatever the last checkpoint wrote; the next start reads it as an interrupted restore.
    expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "restoring", phase: "database" } });
    expect(await entry(root, createFakeLock())).toMatchObject({ action: "blocked", reason: "interrupted" });
  });

  it("a restore that lost its lock never overwrites the journal of the restore that took over", async () => {
    const lock = createFakeLock();
    const l = layout(root);
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let reachedGate: () => void = () => undefined;
    const atGate = new Promise<void>((resolve) => {
      reachedGate = resolve;
    });
    // A published its marker and is about to wait for the app ...
    const a = restore(
      root,
      locked(lock, {
        onCheckpoint: async (phase) => {
          if (phase !== "draining") return;
          reachedGate();
          await gate;
        },
      }),
    ).catch((e) => e);
    await atGate;
    lock.lose(RESTORE_LOCK); // ... its connection dies, and B takes over and gets interrupted after the database changed
    await restore(root, locked(lock, { migrate: failMigration })).catch(() => undefined);
    const afterB = await readFile(maintenanceFile(l.dataDir), "utf8");
    expect(JSON.parse(afterB)).toMatchObject({ state: "interrupted", phase: "key-installed" });
    openGate();
    const err = await a;
    expect(err.message).toMatch(/connection that guarded this restore was lost/);
    expect(await readFile(maintenanceFile(l.dataDir), "utf8")).toBe(afterB); // not a byte of B's journal changed
    expect(await entry(root, createFakeLock())).toMatchObject({
      action: "blocked",
      reason: "interrupted",
      info: { phase: "key-installed" },
    });
  });

  it("a restore never overwrites a marker that another process wrote", async () => {
    const l = layout(root);
    const other = { state: "interrupted", since: "2026-12-14T00:00:00Z", restoreId: "other", phase: "key-installed" };
    const err = await restore(root, {
      onCheckpoint: async (phase) => {
        if (phase === "database") await writeFile(maintenanceFile(l.dataDir), JSON.stringify(other));
      },
    }).catch((e) => e);
    expect(err.message).toMatch(/marker was changed by another process/);
    expect(JSON.parse(await readFile(maintenanceFile(l.dataDir), "utf8"))).toEqual(other);
    expect(await orgNames(target.db)).toEqual(["Existing Co"]);
  });

  it("flushes the directories that hold the staged copies before it records them, and stops on a real I/O error", async () => {
    const l = layout(root);
    const flushed: string[] = [];
    faults.sync = (path) => {
      flushed.push(path);
    };
    await restore(root);
    expect(flushed).toContain(l.backupDir); // `.restore-<id>` is an entry here
    expect(flushed).toContain(l.dataDir); // so are `.files.restore-<id>` and `.files.before-restore-<id>`
    expect(flushed).toContain(dirname(l.keyFile)); // the key's directory

    const second = await newInstall();
    faults.sync = (path) => {
      if (path === layout(second).backupDir) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
    };
    const err = await restore(second).catch((e) => e);
    expect(err.message).toMatch(/EIO/);
    expect(readMaintenanceMarker(layout(second).dataDir)).toEqual({ kind: "absent" }); // nothing was recorded
    expect(await orgNames(target.db)).toEqual(["Existing Co"]);
  });

  it("lets go of the restore lock when the marker can't be read after taking it", async () => {
    const l = layout(root);
    const lock = createFakeLock();
    // A directory where the marker file belongs: reading it fails with something other than "absent".
    await mkdir(maintenanceFile(l.dataDir), { recursive: true });
    const err = await resumeRestore(
      environment(root, target.db, { lock, lockPollMs: 5, restoreLockTimeoutMs: 100 }),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(lock.held(RESTORE_LOCK)).toEqual({ shared: 0, exclusive: false });
    await rm(maintenanceFile(l.dataDir), { recursive: true });
  });

  it("refuses a restore while another one holds the restore lock", async () => {
    const lock = createFakeLock();
    await lock.acquire(RESTORE_LOCK, { timeoutMs: 0 });
    const err = await restore(root, locked(lock)).catch((e) => e);
    expect(err.message).toMatch(/Another restore is running/);
    expect(await orgNames(target.db)).toEqual(["Existing Co"]);
    expect(await leftovers(root)).toEqual([]);
  });

  it("--secrets-only takes the restore lock too, and leaves no temporary key file", async () => {
    const l = layout(root);
    const lock = createFakeLock();
    const held = await lock.acquire(RESTORE_LOCK, { timeoutMs: 0 });
    const err = await restore(root, locked(lock, { secretsOnly: true })).catch((e) => e);
    expect(err.message).toMatch(/Another restore is running/);
    expect(Buffer.from((await readFile(l.keyFile, "utf8")).trim(), "base64")).toEqual(Buffer.from(OLD_KEY));
    await held?.();
    await restore(root, locked(lock, { secretsOnly: true }));
    expect(Buffer.from((await readFile(l.keyFile, "utf8")).trim(), "base64")).toEqual(Buffer.from(BACKUP_KEY));
    expect((await stat(l.keyFile)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(l.dataDir, "secrets"))).toEqual(["crowhr.key"]);
    expect(lock.held(RESTORE_LOCK)).toEqual({ shared: 0, exclusive: false });
  });

  it("checks for existing data again once the app has stopped, so a setup that finished meanwhile is not overwritten", async () => {
    const l = layout(root);
    await target.db.delete(schema.organisations); // an empty database: setup has not happened yet
    const lock = createFakeLock();
    const app = await lock.acquire(SERVING_LOCK, { timeoutMs: 0, shared: true });
    const done = restore(root, locked(lock, { force: false }));
    await vi.waitFor(() => expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ kind: "present" }));
    // The wizard finishes while the restore waits for the app to let go.
    await target.db.insert(schema.organisations).values({ id: ids.newId(), name: "Setup Co" });
    await app?.();
    const err = await done.catch((e) => e);
    expect(err.message).toMatch(/already has data/);
    expect(await orgNames(target.db)).toEqual(["Setup Co"]);
    expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
    expect(await leftovers(root)).toEqual([]);
  });

  describe("on start", () => {
    it("serves when there is no marker", async () => {
      expect((await entry(root, createFakeLock())).action).toBe("serve");
    });

    it("waits while a restore process is alive (it holds the restore lock) and leaves its marker alone", async () => {
      const l = layout(root);
      await writeMaintenance(l.dataDir, {
        state: "restoring",
        since: new Date().toISOString(),
        restoreId: "live",
        phase: "database",
      });
      const lock = createFakeLock();
      await lock.acquire(RESTORE_LOCK, { timeoutMs: 0 });
      expect(await entry(root, lock)).toMatchObject({ action: "blocked", reason: "running" });
      expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "restoring", phase: "database" } });
    });

    it("does not clear a completed restore's marker while a restore process is alive", async () => {
      const l = layout(root);
      await writeMaintenance(l.dataDir, { state: "restored", since: "x", restoreId: "done", phase: "migrated" });
      const lock = createFakeLock();
      await lock.acquire(RESTORE_LOCK, { timeoutMs: 0 });
      expect(await entry(root, lock)).toMatchObject({ action: "blocked", reason: "running" });
      expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "restored" } });
    });

    it("turns a marker whose restore process died into an interrupted restore with recovery instructions", async () => {
      const l = layout(root);
      await writeMaintenance(l.dataDir, {
        state: "restoring",
        since: new Date().toISOString(),
        restoreId: "dead",
        phase: "files-installed",
      });
      expect(await entry(root, createFakeLock())).toMatchObject({ action: "blocked", reason: "interrupted" });
      expect(readMaintenanceMarker(l.dataDir)).toMatchObject({
        info: { state: "interrupted", phase: "files-installed" },
      });
      expect(JSON.stringify(createMaintenanceProbe(l.dataDir)())).toContain("installing the encryption key");
    });

    it("stays offline for a marker from another version that does not say how far the restore got", async () => {
      const l = layout(root);
      await writeFile(
        maintenanceFile(l.dataDir),
        JSON.stringify({ state: "restoring", since: "2026-11-01T00:00:00Z" }),
      );
      const check = await entry(root, createFakeLock());
      expect(check).toMatchObject({ action: "blocked", reason: "interrupted" });
      expect(JSON.stringify(check)).toContain("different Crow HR version");
      expect(await exists(maintenanceFile(l.dataDir))).toBe(true);
    });

    it("keeps the app offline for a marker it cannot read, or with an unknown phase, instead of clearing it", async () => {
      const l = layout(root);
      for (const text of [
        '{"state":"restor',
        JSON.stringify({ state: "restoring", since: "x", phase: "teleporting" }),
      ]) {
        await writeFile(maintenanceFile(l.dataDir), text);
        expect(await entry(root, createFakeLock())).toMatchObject({ action: "blocked", reason: "unreadable" });
        expect(await exists(maintenanceFile(l.dataDir))).toBe(true);
        expect(createMaintenanceProbe(l.dataDir)()).not.toBeNull();
      }
    });

    it("clears a completed restore and its leftovers", async () => {
      const l = layout(root);
      await restore(root);
      // A crash during cleanup can leave the staged copies and the id file behind a `restored` marker.
      const marker = readMaintenanceMarker(l.dataDir) as { info: { restoreId: string } };
      const loc = restoreLocations(l, marker.info.restoreId);
      await mkdir(loc.stagingDir, { recursive: true });
      await writeFile(join(loc.stagingDir, "db.dump"), "x");
      await writeFile(join(l.filesDir, ".crowhr-restore-id"), marker.info.restoreId);
      expect((await entry(root, createFakeLock())).action).toBe("serve");
      expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
      expect(await leftovers(root)).toEqual([]);
      expect(await exists(join(l.filesDir, ".crowhr-restore-id"))).toBe(false);
    });
  });

  describe("the running app must have stopped before the database is replaced", () => {
    it("waits for the app to let go of the serving lock, and does not touch the database before", async () => {
      const l = layout(root);
      const events: string[] = [];
      const lock = createFakeLock();
      const app = await lock.acquire(SERVING_LOCK, { timeoutMs: 0, shared: true });
      const dumper = fakeDumper(target.db);
      const inner = dumper.restore;
      dumper.restore = async (file) => {
        events.push("database");
        await inner(file);
      };
      const done = restore(root, locked(lock, { dumper }));
      await vi.waitFor(() =>
        expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "restoring", phase: "draining" } }),
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(events).toEqual([]);
      expect(lock.held(SERVING_LOCK)).toEqual({ shared: 1, exclusive: false });
      await app?.();
      await done;
      expect(events).toEqual(["database"]);
      expect(lock.held(SERVING_LOCK)).toEqual({ shared: 0, exclusive: false }); // released again afterwards
      expect(lock.held(RESTORE_LOCK)).toEqual({ shared: 0, exclusive: false });
    });

    it("gives up without changing anything when the app does not let go in time", async () => {
      const l = layout(root);
      const lock = createFakeLock();
      await lock.acquire(SERVING_LOCK, { timeoutMs: 0, shared: true });
      const err = await restore(root, locked(lock, { servingTimeoutMs: 80 })).catch((e) => e);
      expect(err).toBeInstanceOf(RestoreError);
      expect(err.message).toContain("did not stop within");
      expect(err.message).toContain("Nothing was changed");
      expect(err.message).toContain("docker compose stop app");
      expect(await orgNames(target.db)).toEqual(["Existing Co"]);
      expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
      expect(await leftovers(root)).toEqual([]);
      expect(lock.held(RESTORE_LOCK)).toEqual({ shared: 0, exclusive: false });
    });

    it("waits for a request in progress and a running sweep, refuses new requests meanwhile, and the old process never serves again (R2)", async () => {
      const l = layout(root);
      const lock = createFakeLock();
      const probe = createMaintenanceProbe(l.dataDir);
      expect(probe()).toBeNull(); // warm: the probe has already answered "no maintenance"
      const tracker = createActivityTracker();
      const events: string[] = [];
      // A write that was accepted before the restore began, and a sweep that is still running.
      const leaveRequest = tracker.enter();
      let finishSweep: () => void = () => undefined;
      const sweep = new Promise<void>((resolve) => {
        finishSweep = resolve;
      });
      const releaseServing = (await lock.acquire(SERVING_LOCK, { timeoutMs: 0, shared: true })) as () => Promise<void>;
      let retired = 0;
      const agent = createServingAgent({
        probe,
        tracker,
        drainers: [() => sweep],
        releaseServing,
        restoreEnded: () => restoreHasEnded(lock),
        onRetired: () => {
          retired += 1;
        },
        onLockLost: () => undefined,
        pollMs: 5,
        retiredPollMs: 5,
      });
      agent.start();
      const app = new Hono();
      app.use("*", createMaintenanceGuard(agent.probe, tracker));
      app.post("/api/v1/work", (c) => c.json({ ok: true }));

      const dumper = fakeDumper(target.db);
      const inner = dumper.restore;
      dumper.restore = async (file) => {
        events.push("database replaced");
        await inner(file);
      };
      const done = restore(root, locked(lock, { dumper }));
      try {
        await vi.waitFor(() => expect(probe()?.state).toBe("restoring"));
        // New writes are refused at once, although the probe was warm a moment ago.
        expect((await app.request("/api/v1/work", { method: "POST" })).status).toBe(503);
        await new Promise((r) => setTimeout(r, 150));
        expect(events).toEqual([]);

        leaveRequest();
        events.push("request finished");
        await new Promise((r) => setTimeout(r, 150));
        expect(events).toEqual(["request finished"]); // the sweep still runs

        finishSweep();
        events.push("sweep finished");
        await done;
        expect(events).toEqual(["request finished", "sweep finished", "database replaced"]);
        await expectFullyRestored(root, target.db);

        // The restore is over, so the old process exits to be started again ...
        await vi.waitFor(() => expect(retired).toBe(1));
        // ... and even if a second server starts first and clears the finished restore's marker,
        // the old process does not start serving again with its old encryption key.
        expect((await entry(root, lock)).action).toBe("serve");
        expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
        expect((await app.request("/api/v1/work", { method: "POST" })).status).toBe(503);
      } finally {
        leaveRequest();
        finishSweep();
        await done.catch(() => undefined);
        agent.stop();
      }
    });
  });
});
