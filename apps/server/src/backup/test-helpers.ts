import { readFile, writeFile } from "node:fs/promises";
import { type Db, schema } from "@crowhr/core";
import type { AdvisoryLock, LockRelease } from "../migrate/runner.ts";
import { DatabaseUnchangedError, type DbDumper } from "./pg-tools.ts";

/**
 * Stand-in for pg_dump/pg_restore on PGlite (which has no pg_dump binary): serialises the
 * organisations, system_settings and secret_key_checks tables. Exercises the archive and restore orchestration;
 * the real tools are covered by the Postgres round-trip test and the compose smoke test.
 */
export function fakeDumper(
  db: Db,
  options: {
    /** The restore fails and rolls back (a known, unchanged database). */
    failRestore?: boolean;
    /** The restore commits, then reports a failure (a connection lost around COMMIT). */
    failAfterCommit?: boolean;
  } = {},
): DbDumper & { dumps: number } {
  const d = {
    kind: "fake",
    dumps: 0,
    async dump(outFile: string) {
      d.dumps += 1;
      const organisations = await db.select().from(schema.organisations);
      const settings = await db.select().from(schema.systemSettings);
      const keyChecks = await db.select().from(schema.secretKeyChecks);
      await writeFile(outFile, JSON.stringify({ organisations, settings, keyChecks }));
    },
    async restore(dumpFile: string) {
      const data = JSON.parse(await readFile(dumpFile, "utf8"));
      await db.transaction(async (tx) => {
        await tx.delete(schema.organisations);
        await tx.delete(schema.systemSettings);
        await tx.delete(schema.secretKeyChecks);
        for (const o of data.organisations) {
          await tx
            .insert(schema.organisations)
            .values({ ...o, createdAt: new Date(o.createdAt), updatedAt: new Date(o.updatedAt) });
        }
        for (const s of data.settings)
          await tx.insert(schema.systemSettings).values({ ...s, updatedAt: new Date(s.updatedAt) });
        for (const k of data.keyChecks ?? [])
          await tx.insert(schema.secretKeyChecks).values({ ...k, createdAt: new Date(k.createdAt) });
        if (options.failRestore) throw new DatabaseUnchangedError("simulated pg_restore failure");
      });
      if (options.failAfterCommit) throw new Error("simulated lost connection after COMMIT");
    },
  };
  return d;
}

/**
 * In-memory stand-in for Postgres advisory locks, with the same shared/exclusive rules, for tests
 * that have no Postgres. `lose(name)` simulates the holders' connections dying.
 */
export function createFakeLock(): AdvisoryLock & {
  lose(name: string): void;
  held(name: string): { shared: number; exclusive: boolean };
} {
  interface Holder {
    lost: boolean;
    onLost?: () => void;
  }
  const state = new Map<string, { shared: number; exclusive: boolean; holders: Holder[] }>();
  const get = (name: string) => {
    let s = state.get(name);
    if (!s) {
      s = { shared: 0, exclusive: false, holders: [] };
      state.set(name, s);
    }
    return s;
  };
  return {
    async acquire(name, { timeoutMs, shared = false, onWait, onLost, pollMs = 5 }) {
      const started = Date.now();
      let announced = false;
      for (;;) {
        const s = get(name);
        if (shared ? !s.exclusive : !s.exclusive && s.shared === 0) {
          if (shared) s.shared += 1;
          else s.exclusive = true;
          const holder: Holder = { lost: false, ...(onLost ? { onLost } : {}) };
          s.holders.push(holder);
          let released = false;
          const release: LockRelease = async () => {
            if (released || holder.lost) return;
            released = true;
            const now = get(name);
            if (shared) now.shared -= 1;
            else now.exclusive = false;
            now.holders = now.holders.filter((h) => h !== holder);
          };
          release.alive = async () => !released && !holder.lost;
          return release;
        }
        if (Date.now() - started >= timeoutMs) return null;
        if (!announced) {
          announced = true;
          onWait?.(0);
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
    },
    lose(name) {
      const s = get(name);
      const holders = s.holders;
      s.holders = [];
      s.shared = 0;
      s.exclusive = false;
      for (const holder of holders) {
        holder.lost = true;
        holder.onLost?.();
      }
    },
    held(name) {
      const s = get(name);
      return { shared: s.shared, exclusive: s.exclusive };
    },
  };
}
