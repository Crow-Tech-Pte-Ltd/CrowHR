import { mkdir } from "node:fs/promises";
import type { Db } from "@crowhr/core";
import { schema } from "@crowhr/core";
import { migrationsFolder } from "@crowhr/core/migrations-folder";
import { drizzle as drizzleNodePg } from "drizzle-orm/node-postgres";
import pg from "pg";
import { type AdvisoryLock, type LockRelease, runMigrations } from "./migrate/runner.ts";
import { tracingPgClient } from "./monitoring/pg.ts";
import type { StartDatabaseSpan } from "./monitoring/sentry.ts";

export interface Database {
  db: Db;
  /** Applies pending drizzle-kit migrations from packages/core/drizzle (see migrate/runner.ts). */
  migrate(): Promise<void>;
  /** Cheap round trip, used while waiting for the database to come up. */
  probe(): Promise<void>;
  /** Session-level advisory lock on a dedicated connection (Postgres), or a no-op lock (PGlite). */
  lock: AdvisoryLock;
  close(): Promise<void>;
  /** "postgres" in production; "pglite" for local development and e2e. */
  driver: "postgres" | "pglite";
}

/**
 * `postgres://…` → node-postgres pool (production).
 * `pglite:memory` / `pglite:<dir>` → in-process PGlite. Development and local
 * e2e only: single process, no connection pooling, no pg_dump backups.
 */
export async function openDatabase(url: string, startSpan?: StartDatabaseSpan): Promise<Database> {
  if (url.startsWith("pglite:")) {
    // Loaded only for development URLs, so the production image can leave PGlite (27 MB) out.
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle: drizzlePglite } = await import("drizzle-orm/pglite");
    const target = url.slice("pglite:".length);
    let client: InstanceType<typeof PGlite>;
    if (target === "memory" || target === "") {
      client = new PGlite();
    } else {
      await mkdir(target, { recursive: true });
      client = new PGlite(target);
    }
    const db = drizzlePglite({ client, schema });
    const database: Database = {
      db,
      driver: "pglite",
      // One process owns a PGlite directory, so there is nobody to race with.
      lock: { acquire: async () => async () => undefined },
      probe: async () => {
        await client.query("select 1");
      },
      migrate: async () => {
        await runMigrations({ db, lock: database.lock, migrationsFolder });
      },
      close: () => client.close(),
    };
    return database;
  }

  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 5000,
    // The serving lock lives as long as one connection: let a silently dropped one be noticed.
    keepAlive: true,
    ...(startSpan ? { Client: tracingPgClient(startSpan) } : {}),
  });
  // An idle client losing its connection (database restart) must not crash the process.
  pool.on("error", () => undefined);
  const db = drizzleNodePg({ client: pool, schema });
  const database: Database = {
    db,
    driver: "postgres",
    lock: createPgAdvisoryLock(pool),
    probe: async () => {
      await pool.query("select 1");
    },
    migrate: async () => {
      await runMigrations({ db, lock: database.lock, migrationsFolder });
    },
    close: () => pool.end(),
  };
  return database;
}

/**
 * `pg_try_advisory_lock(hashtext(name))` (or the `_shared` variant) polled once a second on one
 * dedicated pool client, so the lock lives exactly as long as that session. A crashed holder
 * releases it automatically when its connection drops; a holder that is still running is told
 * through `onLost`, because it no longer holds the lock.
 */
export function createPgAdvisoryLock(pool: pg.Pool): AdvisoryLock {
  return {
    async acquire(name, { timeoutMs, onWait, shared = false, onLost, pollMs = 1000 }) {
      const client = await pool.connect();
      const started = Date.now();
      let lastNotice = 0;
      let lost = false;
      const tryLock = shared ? "pg_try_advisory_lock_shared" : "pg_try_advisory_lock";
      const unlock = shared ? "pg_advisory_unlock_shared" : "pg_advisory_unlock";
      const dropped = () => {
        if (lost) return;
        lost = true;
        onLost?.();
      };
      // A dead connection emits 'error' (then 'end'); without a listener that would crash the process.
      client.on("error", dropped);
      client.on("end", dropped);
      const detach = () => {
        client.off("error", dropped);
        client.off("end", dropped);
      };
      try {
        for (;;) {
          const res = await client.query<{ ok: boolean }>(`select ${tryLock}(hashtext($1)) as ok`, [name]);
          if (res.rows[0]?.ok) break;
          const waited = Date.now() - started;
          if (waited >= timeoutMs) {
            detach();
            client.release();
            return null;
          }
          if (waited - lastNotice >= 5000 || lastNotice === 0) {
            lastNotice = waited || 1;
            onWait?.(Math.round(waited / 1000));
          }
          await new Promise((r) => setTimeout(r, pollMs));
        }
      } catch (err) {
        detach();
        client.release(true);
        throw err;
      }
      let released = false;
      const release: LockRelease = async () => {
        if (released) return;
        released = true;
        try {
          if (!lost) await client.query(`select ${unlock}(hashtext($1))`, [name]);
        } finally {
          detach();
          client.release(lost);
        }
      };
      // A session lock exists exactly as long as its connection, so asking the connection is the proof.
      release.alive = async () => {
        if (released || lost) return false;
        try {
          await client.query("select 1");
          return !lost;
        } catch {
          dropped();
          return false;
        }
      };
      return release;
    },
  };
}
