import { type Db, schema } from "@crowhr/core";
import { migrationsFolder } from "@crowhr/core/migrations-folder";
import type { TestDb } from "@crowhr/core/testing";
import { decideRun, type PayrollHttp, payrollHttp } from "@crowhr/core/testing/payroll";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgAdvisoryLock } from "./db.ts";
import { runMigrations } from "./migrate/runner.ts";

/**
 * The payroll month lock against real PostgreSQL connections. PGlite has one session and serialises
 * transactions, so the in-process race tests can't show that submit, approve and return to draft
 * really wait for each other. The self-host CI job supplies a disposable database.
 *
 * Together they show: a lock on the month's key (organisation and month, `payroll/month-lock.ts`)
 * held by another session stops each of the three transitions until it is released, and leaves other
 * months alone; and requests racing for real, with no hold, still end in the same figures as doing
 * the work one after the other.
 */
describe.skipIf(!process.env.CROWHR_TEST_POSTGRES_URL)("payroll month consistency on PostgreSQL", () => {
  const api = "/api/v1/payroll";
  let pool: pg.Pool;
  let p: PayrollHttp<"A" | "B">;
  let month = 0;
  const nextMonth = () => `2029-${String(++month).padStart(2, "0")}`;
  const reset = () =>
    pool.query("drop schema if exists drizzle cascade; drop schema public cascade; create schema public;");

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.CROWHR_TEST_POSTGRES_URL, max: 12 });
    const db = drizzle({ client: pool, schema }) as unknown as Db;
    await reset();
    await runMigrations({ db, lock: createPgAdvisoryLock(pool), migrationsFolder });
    p = await payrollHttp({ db } as unknown as TestDb, [
      {
        key: "A",
        name: "Aw Chee Keong",
        dob: "1990-04-12",
        residency: "citizen",
        hireDate: "2020-01-06",
        basicCents: 400_000,
      },
      {
        key: "B",
        name: "Bala Krishnan",
        dob: "1991-05-20",
        residency: "citizen",
        hireDate: "2020-03-02",
        basicCents: 300_000,
      },
    ]);
  }, 120_000);

  afterAll(async () => {
    if (pool) {
      await reset();
      await pool.end();
    }
  });

  async function bonusRun(key: "A" | "B", m: string, amountCents = 110_000): Promise<string> {
    const employeeId = p.co.e[key];
    const run = await p.ok<{ id: string }>(
      p.admin.post(`${api}/runs`, {
        kind: "off_cycle",
        offCycleReason: "bonus",
        month: m,
        employeeIds: [employeeId],
        payDate: `${m}-25`,
      }),
      201,
    );
    await p.ok(
      p.admin.post(`${api}/runs/${run.id}/items`, {
        employeeId,
        kind: "bonus",
        label: "Bonus",
        amountCents,
        wageClass: "AW",
        awPayableDate: `${m}-15`,
      }),
      201,
    );
    await p.ok(p.admin.post(`${api}/runs/${run.id}/compute`));
    return run.id;
  }

  const submit = (id: string) => p.admin.post(`${api}/runs/${id}/submit`);
  const compute = (id: string) => p.admin.post(`${api}/runs/${id}/compute`);
  const statusOf = async (id: string) =>
    (await p.ok<{ run: { status: string } }>(p.admin.get(`${api}/runs/${id}`))).run.status;
  const sdlOf = async (id: string) =>
    (await p.ok<{ run: { totals: { sdlChargedCents: number } } }>(p.admin.get(`${api}/runs/${id}`))).run.totals
      .sdlChargedCents;

  /**
   * Another session holds the month's lock, as a transition that is part-way through would. The key
   * is the one `lockPayrollMonth` takes; if that changes, these tests must follow it.
   */
  async function holdMonth(month: string) {
    const client = await pool.connect();
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `payroll-month:${p.co.h.orgId}:${month}`,
    ]);
    return async () => {
      await client.query("rollback");
      client.release();
    };
  }

  const sleep = (ms: number) => new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), ms));
  /** "waiting" when `pending` hasn't settled after `ms`. */
  const settledWithin = (pending: Promise<unknown>, ms: number) =>
    Promise.race([pending.then(() => "settled" as const), sleep(ms)]);

  it("submit waits while another session holds the month's lock, and other months don't", async () => {
    const m = nextMonth();
    const elsewhere = nextMonth();
    const a = await bonusRun("A", m);
    const other = await bonusRun("A", elsewhere);
    const release = await holdMonth(m);
    let submitting: Promise<Response> | undefined;
    try {
      submitting = submit(a);
      expect(await settledWithin(submitting, 1_500)).toBe("waiting");
      expect(await statusOf(a)).toBe("draft");
      // Another month isn't blocked by it.
      expect((await submit(other)).status).toBe(200);
    } finally {
      await release();
    }
    expect((await submitting)?.status).toBe(200);
    expect(await statusOf(a)).toBe("in_review");
  });

  it("approval waits while another session holds the month's lock", async () => {
    const m = nextMonth();
    const a = await bonusRun("A", m);
    await p.ok(submit(a));
    const release = await holdMonth(m);
    let deciding: Promise<Response> | undefined;
    try {
      deciding = decideRun(p.owner, a, "approved");
      expect(await settledWithin(deciding, 1_500)).toBe("waiting");
      expect(await statusOf(a)).toBe("in_review");
    } finally {
      await release();
    }
    expect((await deciding)?.status).toBe(200);
    expect(await statusOf(a)).toBe("approved");
  });

  it("returning a run to draft waits while another session holds the month's lock", async () => {
    const m = nextMonth();
    const a = await bonusRun("A", m);
    await p.ok(submit(a));
    await p.ok(decideRun(p.owner, a, "approved"));
    const release = await holdMonth(m);
    let returning: Promise<Response> | undefined;
    try {
      returning = p.admin.post(`${api}/runs/${a}/return-to-draft`, { reason: "Correct bank details" });
      expect(await settledWithin(returning, 1_500)).toBe("waiting");
      expect(await statusOf(a)).toBe("approved");
    } finally {
      await release();
    }
    expect((await returning)?.status).toBe(200);
    expect(await statusOf(a)).toBe("draft");
  });

  it("two overlapping runs submitted at once: exactly one enters review, every time", async () => {
    for (let round = 0; round < 4; round++) {
      const m = nextMonth();
      const first = await bonusRun("A", m);
      const second = await bonusRun("A", m);
      const results = await Promise.all([submit(first), submit(second)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const statuses = [await statusOf(first), await statusOf(second)].sort();
      expect(statuses).toEqual(["draft", "in_review"]);
    }
  });

  it("approving one run while submitting another for different employees ends in the sequential SDL", async () => {
    for (let round = 0; round < 3; round++) {
      const m = nextMonth();
      const a = await bonusRun("A", m);
      const b = await bonusRun("B", m);
      await p.ok(submit(a));
      const [approval, submission] = await Promise.all([decideRun(p.owner, a, "approved"), submit(b)]);
      expect(approval.status).toBe(200);
      // Submitted before the approval it may wait for it; after, it is stale. Either way B is recomputed
      // with A's SDL counted before it is approved.
      expect([200, 409]).toContain(submission.status);
      if (submission.status === 200) {
        expect((await decideRun(p.owner, b, "approved")).status).toBe(409);
        await p.ok(p.admin.post(`${api}/runs/${b}/withdraw`));
      }
      await p.ok(compute(b));
      await p.ok(submit(b));
      await p.ok(decideRun(p.owner, b, "approved"));
      // S$1,100 each is S$2.75: together S$5.50 → S$5, whatever the order.
      expect([await sdlOf(a), await sdlOf(b)]).toEqual([200, 300]);
    }
  });
});
