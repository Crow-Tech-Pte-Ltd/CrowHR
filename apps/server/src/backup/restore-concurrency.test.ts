import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMemoryLogger, createUuidV7Generator, type Db, schema, systemClock } from "@crowhr/core";
import { migrationsFolder } from "@crowhr/core/migrations-folder";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPgAdvisoryLock } from "../db.ts";
import { createDiskFileStore } from "../disk-file-store.ts";
import { readBundledMigrations, runMigrations } from "../migrate/runner.ts";
import { runBackup } from "./backup.ts";
import { maintenanceFile, readMaintenanceMarker } from "./maintenance.ts";
import { createActivityTracker, createServingAgent, RESTORE_LOCK, SERVING_LOCK } from "./maintenance-agent.ts";
import { createPgDumper, DatabaseUnchangedError, type DbDumper } from "./pg-tools.ts";
import { enterServing, restoreBackup, restoreHasEnded, resumeRestore } from "./restore.ts";

/**
 * Concurrency and interruption of a restore against a real PostgreSQL (pg_dump, pg_restore, psql and
 * advisory locks across separate connections and processes). Runs when CROWHR_TEST_POSTGRES_URL points
 * at a disposable database, one test file at a time (every test resets the same database).
 */
const url = process.env.CROWHR_TEST_POSTGRES_URL;
const ids = createUuidV7Generator(systemClock);
const bundledTags = readBundledMigrations(migrationsFolder).map((m) => m.tag);
const KEY = new Uint8Array(32).fill(5);

describe.skipIf(!url)("restore against a real PostgreSQL", () => {
  const databaseUrl = url as string;
  let pool: pg.Pool;
  let appPool: pg.Pool; // a second "process": its own connections
  let db: Db;
  let dir: string;
  let archive: string;
  let installs = 0;

  const reset = () =>
    pool.query("drop schema if exists drizzle cascade; drop schema public cascade; create schema public;");
  const lockOf = (p: pg.Pool) => createPgAdvisoryLock(p);
  /** Kills the connections that hold an advisory lock, as a crash, a failover or a firewall would. */
  const terminateHolders = (name: string, mode: "ShareLock" | "ExclusiveLock") =>
    pool.query(
      `select pg_terminate_backend(pid) from pg_locks
        where locktype = 'advisory' and granted and mode = $2 and pid <> pg_backend_pid()
          and database = (select oid from pg_database where datname = current_database())
          and ((classid::bigint << 32) | objid::bigint) = hashtext($1)::bigint`,
      [name, mode],
    );
  const names = async () => (await pool.query("select name from organisations order by name")).rows.map((r) => r.name);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 6 });
    appPool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    db = drizzle({ client: pool, schema }) as unknown as Db;
  });
  afterAll(async () => {
    await reset();
    await pool.end();
    await appPool.end();
  });

  const layout = (root: string) => ({
    backupDir: join(root, "backups"),
    dataDir: join(root, "data"),
    filesDir: join(root, "data", "files"),
    keyFile: join(root, "data", "secrets", "crowhr.key"),
  });
  let root: string;
  let dumper: DbDumper;

  /** A migrated database holding "Before Backup", its backup, then "After Backup" and an install with files of its own. */
  async function prepare(): Promise<void> {
    installs += 1;
    root = join(dir, `install-${installs}`);
    const l = layout(root);
    await reset();
    await runMigrations({ db, lock: lockOf(pool), migrationsFolder });
    await db.insert(schema.organisations).values({ id: ids.newId(), name: "Before Backup Pte. Ltd." });
    await createDiskFileStore(l.filesDir).put("receipt.pdf", new TextEncoder().encode("%PDF restored"), {
      contentType: "application/pdf",
    });
    const backup = await runBackup({
      db,
      dumper,
      backupDir: l.backupDir,
      filesDir: l.filesDir,
      key: KEY,
      passphrase: null,
      trigger: "manual",
      schemaTag: bundledTags.at(-1) ?? null,
      newId: () => ids.newId(),
    });
    archive = backup.path;
    await db.insert(schema.organisations).values({ id: ids.newId(), name: "After Backup Pte. Ltd." });
    await rm(l.filesDir, { recursive: true });
    await createDiskFileStore(l.filesDir).put("keep.txt", new TextEncoder().encode("old file"), {
      contentType: "text/plain",
    });
    await mkdir(join(l.dataDir, "secrets"), { recursive: true });
    await writeFile(l.keyFile, `${Buffer.from(new Uint8Array(32).fill(9)).toString("base64")}\n`, { mode: 0o600 });
  }

  beforeEach(async () => {
    dir ??= await mkdtemp(join(tmpdir(), "crowhr-pg-concurrency-"));
    dumper = createPgDumper(databaseUrl);
    await prepare();
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const restoreOptions = (over: Partial<Parameters<typeof restoreBackup>[0]> = {}) => ({
    archive,
    passphrase: null,
    db,
    dumper,
    ...layout(root),
    envKey: null,
    bundledTags,
    force: true,
    secretsOnly: false,
    migrate: () => runMigrations({ db, lock: lockOf(pool), migrationsFolder }),
    lock: lockOf(pool),
    lockPollMs: 50,
    servingTimeoutMs: 20_000,
    restoreLockTimeoutMs: 1_000,
    ...over,
  });

  it("lock modes: shared holders coexist, an exclusive request waits for them, and a dropped connection frees the lock", async () => {
    const holder = lockOf(appPool);
    const other = lockOf(pool);
    const a = await holder.acquire(SERVING_LOCK, { timeoutMs: 0, shared: true });
    const b = await other.acquire(SERVING_LOCK, { timeoutMs: 0, shared: true });
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(await other.acquire(SERVING_LOCK, { timeoutMs: 100, pollMs: 20 })).toBeNull(); // exclusive: held shared
    await b?.();
    const lost = vi.fn();
    const c = await lockOf(appPool).acquire("crowhr:test-lost", { timeoutMs: 0, shared: true, onLost: lost });
    expect(c).not.toBeNull();
    // Kill the connection that holds it, as a crashed or disconnected app would.
    await pool.query(
      `select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and granted and mode = 'ShareLock' and pid <> pg_backend_pid() and database = (select oid from pg_database where datname = current_database())`,
    );
    await vi.waitFor(() => expect(lost).toHaveBeenCalled());
    const exclusive = await other.acquire(SERVING_LOCK, { timeoutMs: 2000, pollMs: 20 });
    expect(exclusive).not.toBeNull(); // the dead holder no longer counts
    expect(await lockOf(appPool).acquire(SERVING_LOCK, { timeoutMs: 0, shared: true })).toBeNull(); // exclusive: no new app
    await exclusive?.();
    await c?.().catch(() => undefined);
    await a?.();
  });

  it("a restore waits for the app, then replaces the database; the app steps aside and exits once it is over", async () => {
    const l = layout(root);
    const tracker = createActivityTracker();
    const leaveRequest = tracker.enter();
    const releaseServing = (await lockOf(appPool).acquire(SERVING_LOCK, {
      timeoutMs: 0,
      shared: true,
    })) as () => Promise<void>;
    let retired = 0;
    const appLock = lockOf(appPool);
    const agent = createServingAgent({
      probe: () => {
        const read = readMaintenanceMarker(l.dataDir);
        return read.kind === "present" ? read.info : null;
      },
      tracker,
      releaseServing,
      restoreEnded: () => restoreHasEnded(appLock),
      onRetired: () => {
        retired += 1;
      },
      onLockLost: () => undefined,
      pollMs: 20,
      retiredPollMs: 50,
    });
    agent.start();
    let replaced = false;
    const wrapped: DbDumper = {
      kind: dumper.kind,
      dump: (f) => dumper.dump(f),
      restore: async (f) => {
        replaced = true;
        await dumper.restore(f);
      },
    };
    const done = restoreBackup(restoreOptions({ dumper: wrapped }));
    try {
      await vi.waitFor(() => expect(agent.retired).toBe(true));
      await new Promise((r) => setTimeout(r, 300));
      expect(replaced).toBe(false); // a request is still in progress
      leaveRequest();
      const result = await done;
      expect(result.restored.database).toBe(true);
      expect(replaced).toBe(true);
      expect(await names()).toEqual(["Before Backup Pte. Ltd."]);
      await vi.waitFor(() => expect(retired).toBe(1));
    } finally {
      leaveRequest();
      agent.stop();
      await done.catch(() => undefined);
    }
  });

  it("gives up cleanly when an app never lets go", async () => {
    const l = layout(root);
    const app = await lockOf(appPool).acquire(SERVING_LOCK, { timeoutMs: 0, shared: true });
    const err = await restoreBackup(restoreOptions({ servingTimeoutMs: 300 })).catch((e) => e);
    expect(err.message).toMatch(/did not stop within/);
    expect(await names()).toEqual(["After Backup Pte. Ltd.", "Before Backup Pte. Ltd."]);
    expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
    await app?.();
    // And the next restore works.
    await restoreBackup(restoreOptions());
    expect(await names()).toEqual(["Before Backup Pte. Ltd."]);
  });

  it("an interrupted restore stays offline, a starting app cannot serve, and --resume finishes it with the real tools", async () => {
    const l = layout(root);
    const err = await restoreBackup(
      restoreOptions({
        migrate: async () => {
          throw new Error("migration failed");
        },
      }),
    ).catch((e) => e);
    expect(err.message).toMatch(/stopped while upgrading the database schema: migration failed/);
    expect(await names()).toEqual(["Before Backup Pte. Ltd."]); // the database was replaced
    const entry = await enterServing({ ...l, lock: lockOf(appPool), logger: createMemoryLogger() });
    expect(entry).toMatchObject({ action: "blocked", reason: "interrupted", info: { phase: "key-installed" } });
    // Another app cannot sneak in while the restore is being resumed, and a parked one holds no lock.
    const result = await resumeRestore({ ...restoreOptions(), archive: undefined } as never);
    expect(result.resumed).toBe(true);
    const after = await enterServing({ ...l, lock: lockOf(appPool), logger: createMemoryLogger() });
    expect(after.action).toBe("serve");
    if (after.action === "serve") await after.releaseServing();
    expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
    expect(new TextDecoder().decode((await createDiskFileStore(l.filesDir).get("receipt.pdf"))?.data)).toBe(
      "%PDF restored",
    );
  });

  it("a commit that is acknowledged as a failure is treated as uncertain, not as a rollback", async () => {
    const l = layout(root);
    const lying: DbDumper = {
      kind: dumper.kind,
      dump: (f) => dumper.dump(f),
      restore: async (f) => {
        await dumper.restore(f); // committed ...
        throw new Error("psql: connection to server was lost"); // ... but we were told it failed
      },
    };
    const err = await restoreBackup(restoreOptions({ dumper: lying })).catch((e) => e);
    expect(err.message).toMatch(/may or may not have been replaced/);
    expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "interrupted", phase: "database" } });
    expect(await names()).toEqual(["Before Backup Pte. Ltd."]);
    expect((await readdirSafe(l.backupDir)).some((n) => n.startsWith(".restore-"))).toBe(true);
    await resumeRestore(restoreOptions() as never);
    expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "restored" } });
  });

  it("does not overwrite a setup that finished while the restore waited for the app", async () => {
    const l = layout(root);
    await db.delete(schema.organisations);
    const app = await lockOf(appPool).acquire(SERVING_LOCK, { timeoutMs: 0, shared: true });
    const done = restoreBackup(restoreOptions({ force: false }));
    await vi.waitFor(() => expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ kind: "present" }));
    await db.insert(schema.organisations).values({ id: ids.newId(), name: "Setup Co" });
    await app?.();
    const err = await done.catch((e) => e);
    expect(err.message).toMatch(/already has data/);
    expect(await names()).toEqual(["Setup Co"]);
    expect(readMaintenanceMarker(l.dataDir)).toEqual({ kind: "absent" });
  });

  it("--secrets-only waits for a running restore instead of racing it", async () => {
    const holder = await lockOf(appPool).acquire(RESTORE_LOCK, { timeoutMs: 0 });
    const err = await restoreBackup(restoreOptions({ secretsOnly: true, restoreLockTimeoutMs: 200 })).catch((e) => e);
    expect(err.message).toMatch(/Another restore is running/);
    await holder?.();
    await restoreBackup(restoreOptions({ secretsOnly: true }));
    const l = layout(root);
    expect(Buffer.from((await readFile(l.keyFile, "utf8")).trim(), "base64")).toEqual(Buffer.from(KEY));
  });

  it("a restore whose lock connection was killed never overwrites the journal of the restore that took over", async () => {
    const l = layout(root);
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let reachedGate: () => void = () => undefined;
    const atGate = new Promise<void>((resolve) => {
      reachedGate = resolve;
    });
    // A (its own connections) published its marker and is about to wait for the app ...
    const a = restoreBackup(
      restoreOptions({
        lock: lockOf(appPool),
        onCheckpoint: async (phase) => {
          if (phase !== "draining") return;
          reachedGate();
          await gate;
        },
      }),
    ).catch((e) => e);
    await atGate;
    await terminateHolders(RESTORE_LOCK, "ExclusiveLock"); // ... its restore-lock connection is killed ...
    // ... B takes over, replaces the database and is interrupted by a failing migration.
    await restoreBackup(
      restoreOptions({
        migrate: async () => {
          throw new Error("migration failed");
        },
      }),
    ).catch(() => undefined);
    const afterB = await readFile(maintenanceFile(l.dataDir), "utf8");
    expect(JSON.parse(afterB)).toMatchObject({ state: "interrupted", phase: "key-installed" });
    expect(await names()).toEqual(["Before Backup Pte. Ltd."]);
    openGate();
    const err = await a;
    expect(err.message).toMatch(/connection that guarded this restore was lost/);
    expect(await readFile(maintenanceFile(l.dataDir), "utf8")).toBe(afterB);
    const entry = await enterServing({ ...l, lock: lockOf(appPool), logger: createMemoryLogger() });
    expect(entry).toMatchObject({ action: "blocked", reason: "interrupted", info: { phase: "key-installed" } });
  });

  describe("what counts as 'the database was not changed'", () => {
    let dumpFile: string;
    beforeEach(async () => {
      dumpFile = join(root, "check.dump");
      await mkdir(root, { recursive: true });
      await dumper.dump(dumpFile);
    });
    const withPsql = async (script: string) => {
      const path = join(root, "fake-psql.sh");
      await writeFile(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return createPgDumper(databaseUrl, { psql: path });
    };

    it("is only a program that never started, or psql reporting a failed statement (exit 3)", async () => {
      expect(
        await createPgDumper(databaseUrl, { psql: join(root, "no-such-psql") })
          .restore(dumpFile)
          .catch((e) => e),
      ).toBeInstanceOf(DatabaseUnchangedError);
      await writeFile(join(root, "not-executable"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
      expect(
        await createPgDumper(databaseUrl, { psql: join(root, "not-executable") })
          .restore(dumpFile)
          .catch((e) => e),
      ).toBeInstanceOf(DatabaseUnchangedError);
      expect(
        await (await withPsql("cat >/dev/null; echo 'ERROR: boom' >&2; exit 3")).restore(dumpFile).catch((e) => e),
      ).toBeInstanceOf(DatabaseUnchangedError);
    });

    it("is not a connection that dropped, a killed psql, or a psql that stopped reading its input", async () => {
      for (const script of [
        "cat >/dev/null; exit 2", // connection to the server lost
        "cat >/dev/null; kill -9 $$", // killed (an out-of-memory kill, say) possibly around COMMIT
        "exec 0<&-; exit 2", // closed its input and left: writing the rest fails with a broken pipe
        "exec 0<&-; sleep 0.2; exit 1",
      ]) {
        const err = await (await withPsql(script)).restore(dumpFile).catch((e) => e);
        expect(err, script).toBeInstanceOf(Error);
        expect(err, script).not.toBeInstanceOf(DatabaseUnchangedError);
        expect(err.message, script).toMatch(/may or may not have been changed/);
      }
      expect(await names()).toEqual(["After Backup Pte. Ltd.", "Before Backup Pte. Ltd."]); // the fakes never ran SQL
    });

    it("keeps the journal and the copies when psql ends in an unknown state during a real restore", async () => {
      const l = layout(root);
      const err = await restoreBackup(restoreOptions({ dumper: await withPsql("cat >/dev/null; exit 2") })).catch(
        (e) => e,
      );
      expect(err.message).toMatch(/may or may not have been replaced/);
      expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "interrupted", phase: "database" } });
      expect((await readdirSafe(l.backupDir)).some((n) => n.startsWith(".restore-"))).toBe(true);
    });
  });

  describe("with real app processes", () => {
    const children: ChildProcess[] = [];
    afterEach(async () => {
      for (const child of children.splice(0)) {
        if (child.exitCode === null) {
          const closed = once(child, "close");
          child.kill("SIGTERM");
          await closed;
        }
      }
    });

    async function freePort(): Promise<number> {
      const probe = createServer();
      probe.listen(0, "127.0.0.1");
      await once(probe, "listening");
      const port = (probe.address() as { port: number }).port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      return port;
    }

    async function startApp(dataDir: string) {
      const port = await freePort();
      const appUrl = `http://127.0.0.1:${port}`;
      const child = spawn(
        "bun",
        ["--no-env-file", "--no-install", fileURLToPath(new URL("../main.ts", import.meta.url))],
        {
          env: {
            PATH: process.env.PATH,
            NODE_ENV: "development",
            PUBLIC_URL: appUrl,
            HOST: "127.0.0.1",
            PORT: String(port),
            DATABASE_URL: databaseUrl,
            DATA_DIR: dataDir,
            BACKUP_DIR: join(dataDir, "..", "backups"),
            BACKUP_TIME: "off",
            SETUP_GATE: "false",
            LOG_LEVEL: "info",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      children.push(child);
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream?.on("data", (chunk: Buffer) => {
          output = `${output}${chunk}`.slice(-6000);
        });
      }
      const health = async () => {
        if (child.exitCode !== null) return null;
        return (await fetch(`${appUrl}/api/health`).catch(() => null))?.status ?? null;
      };
      return { child, appUrl, health, output: () => output };
    }

    it("a pre-restore app exits when the restore is over and never serves again; a new one serves the restored data", async () => {
      const l = layout(root);
      // Two apps on one database and one data volume, as after a restart race.
      const first = await startApp(l.dataDir);
      await vi.waitFor(async () => expect(await first.health()).toBe(200), { timeout: 40_000, interval: 250 });
      const second = await startApp(l.dataDir);
      await vi.waitFor(async () => expect(await second.health()).toBe(200), { timeout: 40_000, interval: 250 });

      const key = new Uint8Array(Buffer.from((await readFile(l.keyFile, "utf8")).trim(), "base64"));
      // The apps booted against a database with data in it, and generated or kept their key files; the
      // backup below carries `key`, and the restore installs it.
      const backup = await runBackup({
        db,
        dumper,
        backupDir: l.backupDir,
        filesDir: l.filesDir,
        key,
        passphrase: null,
        trigger: "manual",
        schemaTag: bundledTags.at(-1) ?? null,
        newId: () => ids.newId(),
      });
      await db.insert(schema.organisations).values({ id: ids.newId(), name: "Later Co" });

      const closing = [once(first.child, "close"), once(second.child, "close")];
      const result = await restoreBackup(restoreOptions({ archive: backup.path, servingTimeoutMs: 40_000 }));
      expect(result.restored.database).toBe(true);
      // Both pre-restore apps stepped aside before the database was replaced, and exit afterwards.
      const exits = await Promise.all(closing);
      expect(exits.map(([code]) => code)).toEqual([0, 0]);
      expect(first.output()).toContain("Stopped for a restore");

      expect(readMaintenanceMarker(l.dataDir)).toMatchObject({ info: { state: "restored" } });
      const third = await startApp(l.dataDir);
      await vi.waitFor(async () => expect(await third.health()).toBe(200), { timeout: 40_000, interval: 250 });
      await expect(stat(maintenanceFile(l.dataDir))).rejects.toThrow();
      expect(await names()).not.toContain("Later Co");
    }, 150_000);

    const exitOf = async (child: ChildProcess, ms: number) => {
      const timedOut = Symbol("timeout");
      const result = await Promise.race([
        once(child, "close"),
        new Promise<typeof timedOut>((r) => setTimeout(() => r(timedOut), ms)),
      ]);
      return result === timedOut ? "still running" : (result as [number | null])[0];
    };

    it("an app whose serving connection dies stops at once instead of carrying on without the lock", async () => {
      const l = layout(root);
      const app = await startApp(l.dataDir);
      await vi.waitFor(async () => expect(await app.health()).toBe(200), { timeout: 40_000, interval: 250 });
      await terminateHolders(SERVING_LOCK, "ShareLock");
      expect(await exitOf(app.child, 20_000)).toBe(1);
      expect(app.output()).toContain("serving lock was lost");
    }, 90_000);

    it("a start-up failure after the app has taken its serving lock still exits (and gives the lock back)", async () => {
      const l = layout(root);
      const first = await startApp(l.dataDir); // stores the key check value in the database
      await vi.waitFor(async () => expect(await first.health()).toBe(200), { timeout: 40_000, interval: 250 });
      first.child.kill("SIGTERM");
      await exitOf(first.child, 20_000);
      // A new volume without the key: the app refuses to invent another key for data it cannot read.
      const second = await startApp(join(dir, `empty-volume-${installs}`));
      const code = await exitOf(second.child, 40_000);
      expect(code, second.output()).not.toBe("still running");
      expect(code).not.toBe(0);
      expect(second.output()).toContain("cannot start");
      // Nothing is left holding the serving lock.
      const exclusive = await lockOf(pool).acquire(SERVING_LOCK, { timeoutMs: 3000, pollMs: 50 });
      expect(exclusive).not.toBeNull();
      await exclusive?.();
    }, 120_000);
  });
});

async function readdirSafe(path: string): Promise<string[]> {
  return (await import("node:fs/promises")).readdir(path).catch(() => []);
}
