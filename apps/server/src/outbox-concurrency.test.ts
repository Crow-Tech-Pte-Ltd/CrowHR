import { type Db, schema, tick } from "@crowhr/core";
import { migrationsFolder } from "@crowhr/core/migrations-folder";
import { createWorkflowWorld, movableClock, type WorkflowWorld } from "@crowhr/core/testing";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { createPgAdvisoryLock } from "./db.ts";
import { runMigrations } from "./migrate/runner.ts";

// The self-host CI job supplies a disposable database. PGlite serialises connections, so only a
// real server shows two sweeps claiming rows at the same moment (FOR UPDATE SKIP LOCKED).
describe.skipIf(!process.env.CROWHR_TEST_POSTGRES_URL)("email outbox on PostgreSQL", () => {
  type Mail = { to: string };
  const setup = async () => {
    const url = process.env.CROWHR_TEST_POSTGRES_URL;
    const first = new pg.Pool({ connectionString: url, max: 4 });
    const second = new pg.Pool({ connectionString: url, max: 4 });
    const dbA = drizzle({ client: first, schema }) as unknown as Db;
    const dbB = drizzle({ client: second, schema }) as unknown as Db;
    await first.query("drop schema if exists drizzle cascade; drop schema public cascade; create schema public;");
    await runMigrations({ db: dbA, lock: createPgAdvisoryLock(first), migrationsFolder });
    const clock = movableClock("2026-11-02T01:00:00.000Z");
    const world: WorkflowWorld = await createWorkflowWorld({ db: dbA, clock });
    const queue = async (count: number) => {
      const at = clock.now();
      await dbA.insert(schema.emailOutbox).values(
        Array.from({ length: count }, (_, i) => ({
          id: world.deps.ids.newId(),
          orgId: world.org.id,
          toAddress: `person-${String(i).padStart(3, "0")}@example.sg`,
          kind: "payslip_released",
          payload: { headline: "Your payslip is ready.", linkPath: "/payroll" },
          status: "queued" as const,
          nextAttemptAt: at,
          createdAt: at,
        })),
      );
    };
    const close = async () => {
      await world.close();
      await first.query("drop schema if exists drizzle cascade; drop schema public cascade; create schema public;");
      await first.end();
      await second.end();
    };
    return { clock, world, dbA, dbB, queue, close };
  };

  it("two replicas sweeping at the same moment send every email exactly once", async () => {
    const t = await setup();
    try {
      await t.queue(40);
      const sent: string[] = [];
      const mailer = {
        async send(m: Mail) {
          await new Promise((resolve) => setTimeout(resolve, 3));
          sent.push(m.to);
        },
      };
      const [a, b] = await Promise.all([
        tick({ ...t.world.deps, mailer }),
        tick({ ...t.world.deps, db: t.dbB, mailer }),
      ]);
      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);
      expect(a.emails.sent + b.emails.sent).toBe(40);
      expect(sent).toHaveLength(40);
      expect(new Set(sent).size).toBe(40);
      const rows = await t.dbA.select().from(schema.emailOutbox);
      expect(rows.every((r) => r.status === "sent" && r.attempts === 1 && r.lockedUntil === null)).toBe(true);
    } finally {
      await t.close();
    }
  });

  it("a replica whose send stalled past the lease cannot overwrite the delivery its replacement made", async () => {
    const t = await setup();
    try {
      await t.queue(1);
      let release: () => void = () => {};
      const hang = new Promise<void>((resolve) => {
        release = resolve;
      });
      let stalled = 0;
      const stalledMailer = {
        async send() {
          stalled++;
          await hang;
          throw new Error("read ETIMEDOUT");
        },
      };
      const delivered: string[] = [];
      const working = {
        async send(m: Mail) {
          delivered.push(m.to);
        },
      };
      const stale = tick({ ...t.world.deps, mailer: stalledMailer });
      const deadline = Date.now() + 10_000;
      while (stalled === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(stalled).toBe(1);
      t.clock.advance(11 * 60_000);
      const replacement = await tick({ ...t.world.deps, db: t.dbB, mailer: working });
      expect(replacement.emails.sent).toBe(1);
      const [afterReplacement] = await t.dbA.select().from(schema.emailOutbox);
      expect(afterReplacement).toMatchObject({ status: "sent", attempts: 1, lastError: null });
      release();
      const late = await stale;
      expect(late.emails).toMatchObject({ sent: 0, retried: 0, failed: 0 });
      const [after] = await t.dbA
        .select()
        .from(schema.emailOutbox)
        .where(eq(schema.emailOutbox.id, afterReplacement?.id as string));
      expect(after).toEqual(afterReplacement);
      expect(delivered).toHaveLength(1);
    } finally {
      await t.close();
    }
  });
});
