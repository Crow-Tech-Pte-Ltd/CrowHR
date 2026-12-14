import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../testing/index.ts";
import { decideRun, type PayrollHttp, payrollHttp } from "../../testing/payroll-http.ts";
import { payrollRuns } from "../db/schema/payroll.ts";

/**
 * What a run's figures rest on in its month, and what has to stay true when one of the runs changes
 * (review of finding P1/P2): the SDL that stands after an adjustment, which runs can leave approval
 * while others depend on them, and a computation that lands while a run is being submitted.
 */

let t: TestDb;
let p: PayrollHttp<"A" | "B">;
const api = "/api/v1/payroll";
let month = 0;

/** A month no other test of this file used: January to December 2029, then 2030. */
const nextMonth = () => {
  month += 1;
  return `${2029 + Math.floor((month - 1) / 12)}-${String(((month - 1) % 12) + 1).padStart(2, "0")}`;
};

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
const returnToDraft = (id: string) => p.admin.post(`${api}/runs/${id}/return-to-draft`, { reason: "Bank details" });
const messageOf = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;
const statusOf = async (id: string) =>
  (await p.ok<{ run: { status: string } }>(p.admin.get(`${api}/runs/${id}`))).run.status;
const sdlOf = async (id: string) =>
  (await p.ok<{ run: { totals: { sdlChargedCents: number } } }>(p.admin.get(`${api}/runs/${id}`))).run.totals
    .sdlChargedCents;

async function approve(id: string) {
  await p.ok(submit(id));
  await p.ok(decideRun(p.owner, id, "approved"));
}

/** The SDL summary record (payment code 11) of the run's CPF EZPay file, in cents. */
async function ezpaySdl(id: string): Promise<number> {
  const res = await p.admin.get(`${api}/runs/${id}/files/cpf-ezpay`);
  expect([res.status, res.status === 200 ? "" : await res.clone().text()]).toEqual([200, ""]);
  const lines = (await res.text()).split("\r\n").filter(Boolean);
  const record = lines.find((l) => l[1] === "0" && l.slice(26, 28) === "11");
  return record ? Number(record.slice(28, 40)) : 0;
}

/**
 * Two bonuses for A in one month that were computed independently and are both approved, as
 * history from before the month was serialised can be: each believes it is A's only run and
 * charged S$2 for S$2.75, although A's S$2,200 → S$5.50 owes S$5. The second is approved straight
 * in the database.
 */
async function legacyPair(m: string): Promise<{ first: string; second: string }> {
  const first = await bonusRun("A", m);
  const second = await bonusRun("A", m);
  await approve(first);
  await t.db
    .update(payrollRuns)
    .set({ status: "approved", decidedAt: new Date("2026-10-31T01:00:00.000Z") })
    .where(eq(payrollRuns.id, second));
  expect([await sdlOf(first), await sdlOf(second)]).toEqual([200, 200]);
  return { first, second };
}

/** Reopens `runId` as an adjustment that pays `amountCents` instead, computed and approved. */
async function adjustBonus(runId: string, key: "A" | "B", m: string, amountCents: number): Promise<string> {
  const adj = await p.ok<{ id: string }>(
    p.admin.post(`${api}/runs/${runId}/reopen`, { reason: "Bonus corrected" }),
    201,
  );
  const detail = await p.ok<{ items: { id: string }[] }>(p.admin.get(`${api}/runs/${adj.id}/employees/${p.co.e[key]}`));
  await p.ok(
    p.admin.put(`${api}/runs/${adj.id}/items/${(detail.items[0] as { id: string }).id}`, {
      employeeId: p.co.e[key],
      kind: "bonus",
      label: "Bonus",
      amountCents,
      wageClass: "AW",
      awPayableDate: `${m}-15`,
    }),
    204,
  );
  await p.ok(compute(adj.id));
  await approve(adj.id);
  return adj.id;
}

beforeAll(async () => {
  t = await createTestDb();
  p = await payrollHttp(t, [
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
}, 60_000);
afterAll(() => t.close());

describe("the SDL that stands after an adjustment", () => {
  it("a run that lowers an earlier bonus leaves no obsolete SDL behind", async () => {
    const m = nextMonth();
    const first = await bonusRun("A", m);
    await approve(first);
    // The files are downloaded as each run is approved: a replaced run's file can't be generated again.
    const filed = [await ezpaySdl(first)];
    const second = await bonusRun("A", m);
    await approve(second);
    filed.push(await ezpaySdl(second));
    // A's S$1,100 + S$1,100 = S$2,200 → S$5.50 (S$5): S$2 for the first run and S$3 for the second.
    expect([await sdlOf(first), await sdlOf(second)]).toEqual([200, 300]);
    const adjustment = await adjustBonus(first, "A", m, 90_000);
    // (A lowered bonus refunds CPF, which an EZPay file can't carry: the adjustment has no file.)
    // The first bonus is now S$900: A's month is S$2,000 → S$5.00, which is what was already charged.
    expect(await sdlOf(adjustment)).toBe(0);
    const other = await bonusRun("B", m);
    // A stands at S$5.00 (not the S$5.50 the second run saw), B adds S$2.75: S$7.75 → S$7, S$5 charged so far.
    expect(await sdlOf(other)).toBe(200);
    await approve(other);
    filed.push(await ezpaySdl(other));
    let total = 0;
    for (const id of [first, second, adjustment, other]) total += await sdlOf(id);
    expect([total, filed.reduce((sum, c) => sum + c, 0)]).toEqual([700, 700]);
  });

  it("two bonuses computed independently and both approved (legacy) both count towards the employee's SDL", async () => {
    const m = nextMonth();
    await legacyPair(m);
    const other = await bonusRun("B", m);
    // A's two payments are S$2,200 → S$5.50, B adds S$2.75: S$8.25 → S$8, less the S$4 charged so far.
    expect(await sdlOf(other)).toBe(400);
  });

  it("raising an earlier bonus still counts the higher cumulative SDL", async () => {
    const m = nextMonth();
    const first = await bonusRun("A", m);
    await approve(first);
    const second = await bonusRun("A", m);
    await approve(second);
    const adjustment = await adjustBonus(first, "A", m, 200_000);
    // A: S$2,000 + S$1,100 = S$3,100 → S$7.75; S$5 charged so far, so the adjustment adds S$2.
    expect(await sdlOf(adjustment)).toBe(200);
    const other = await bonusRun("B", m);
    // A stands at S$7.75 and B adds S$2.75: S$10.50 → S$10, S$7 charged so far.
    expect(await sdlOf(other)).toBe(300);
  });
});

describe("returning a run to draft", () => {
  it("is refused while a run of the month for other employees was computed on top of it", async () => {
    const m = nextMonth();
    const a = await bonusRun("A", m);
    await approve(a);
    const b = await bonusRun("B", m);
    await approve(b);
    // B's SDL (S$3) counts A's S$2: without A it would be S$2 and the month would be S$4, not S$5.
    expect(await sdlOf(b)).toBe(300);
    const refused = await returnToDraft(a);
    expect(refused.status).toBe(409);
    expect(await messageOf(refused)).toMatch(/computed on top of this run|used its/);
    expect(await statusOf(a)).toBe("approved");
    // Nothing is computed on top of B, so it can go back; then A is free too.
    await p.ok(returnToDraft(b));
    await p.ok(returnToDraft(a));
    expect([await statusOf(a), await statusOf(b)]).toEqual(["draft", "draft"]);
  });

  it("is refused while a run for the same employee was computed on top of it", async () => {
    const m = nextMonth();
    const first = await bonusRun("A", m);
    await approve(first);
    const second = await bonusRun("A", m);
    await approve(second);
    expect((await returnToDraft(first)).status).toBe(409);
    await p.ok(returnToDraft(second));
    await p.ok(returnToDraft(first));
  });

  it("three runs for one employee: the last can be returned, the earlier ones can't while later runs rest on them", async () => {
    const m = nextMonth();
    const first = await bonusRun("A", m);
    await approve(first);
    const second = await bonusRun("A", m);
    await approve(second);
    const third = await bonusRun("A", m);
    await approve(third);
    // S$1,100 each: S$2.75, S$5.50, S$8.25 → S$2, S$5, S$8 in total.
    expect([await sdlOf(first), await sdlOf(second), await sdlOf(third)]).toEqual([200, 300, 300]);
    expect((await returnToDraft(first)).status).toBe(409);
    expect((await returnToDraft(second)).status).toBe(409);
    await p.ok(returnToDraft(third));
    // With the third gone, the second is the last.
    await p.ok(returnToDraft(second));
    expect([await statusOf(first), await statusOf(second), await statusOf(third)]).toEqual([
      "approved",
      "draft",
      "draft",
    ]);
  });

  it("an adjustment can be returned when nothing was computed on top of it, and its original stands again", async () => {
    const m = nextMonth();
    const original = await bonusRun("A", m);
    await approve(original);
    const adjustment = await adjustBonus(original, "A", m, 90_000);
    await p.ok(returnToDraft(adjustment));
    expect(await statusOf(adjustment)).toBe("draft");
    // The original stands in the month again: B sees A's S$1,100.
    const other = await bonusRun("B", m);
    expect(await sdlOf(other)).toBe(300);
  });

  it("an adjustment can't be returned while a run was computed on top of it", async () => {
    const m = nextMonth();
    const original = await bonusRun("A", m);
    await approve(original);
    const adjustment = await adjustBonus(original, "A", m, 200_000);
    // A is S$2,000 → S$5.00: S$3 more than the S$2 charged for the original.
    expect(await sdlOf(adjustment)).toBe(300);
    const other = await bonusRun("B", m);
    await approve(other);
    // S$5.00 + S$2.75 = S$7.75 → S$7: B carries S$2. With the original's S$2.75 back (and the
    // adjustment's S$3 gone) A would be S$2.75 and the month S$5.50 → S$5: B would carry S$3.
    expect(await sdlOf(other)).toBe(200);
    expect((await returnToDraft(adjustment)).status).toBe(409);
    await p.ok(returnToDraft(other));
    await p.ok(returnToDraft(adjustment));
  });

  it("either run of a legacy pair (independently approved, each charged S$2) can be returned", async () => {
    const m = nextMonth();
    const { first, second } = await legacyPair(m);
    // Without the second, the first alone owes S$2 and charged S$2: nothing rests on the second.
    await p.ok(returnToDraft(second));
    expect(await statusOf(second)).toBe("draft");
    // Alone, the first is just as free to go back.
    await p.ok(returnToDraft(first));
    expect([await statusOf(first), await statusOf(second)]).toEqual(["draft", "draft"]);
  });

  it("the other order works too: the first of a legacy pair can be returned and the second stays correctly charged", async () => {
    const m = nextMonth();
    const { first, second } = await legacyPair(m);
    await p.ok(returnToDraft(first));
    expect(await sdlOf(second)).toBe(200);
    // Recomputing the returned run charges what the month owes on top of the second: S$5 less S$2.
    await p.ok(compute(first));
    expect(await sdlOf(first)).toBe(300);
  });

  it("a run computed on top of a legacy pair keeps both runs from being returned", async () => {
    const m = nextMonth();
    const { first, second } = await legacyPair(m);
    const other = await bonusRun("B", m);
    await approve(other);
    // A's S$2,200 and B's S$1,100 → S$8.25 (S$8): B carries S$8 less the S$4 charged so far.
    expect(await sdlOf(other)).toBe(400);
    // Without the first run, A's remaining S$2.75 and B's S$2.75 owe S$5 while the second run (S$2) and B
    // (S$4) carry S$6; the same the other way round.
    expect((await returnToDraft(first)).status).toBe(409);
    expect((await returnToDraft(second)).status).toBe(409);
    // B can't leave either: its S$4 carries the S$1 the pair under-charged, so without it A's two
    // runs (S$4 charged) would no longer cover the S$5 A owes. Reopening B adjusts it instead.
    expect((await returnToDraft(other)).status).toBe(409);
    expect([await statusOf(first), await statusOf(second), await statusOf(other)]).toEqual([
      "approved",
      "approved",
      "approved",
    ]);
  });

  it("is allowed for the later run when the earlier one doesn't depend on it", async () => {
    const m = nextMonth();
    const b = await bonusRun("B", m);
    await approve(b);
    const a = await bonusRun("A", m);
    await approve(a);
    // A was computed on top of B, not the other way round: B is the one that can't go back.
    expect((await returnToDraft(b)).status).toBe(409);
    await p.ok(returnToDraft(a));
  });

  it("is allowed when the other run's SDL charge doesn't change without it", async () => {
    const m = nextMonth();
    const a = await bonusRun("A", m);
    await approve(a);
    // B's S$100 bonus is lifted to the S$2 minimum whether or not A is in the month.
    const b = await bonusRun("B", m, 10_000);
    await approve(b);
    expect(await sdlOf(b)).toBe(200);
    await p.ok(returnToDraft(a));
  });
});

describe("a computation landing while a run is submitted", () => {
  /**
   * Wraps the transaction handed to `db.transaction` so that, just before the update that puts a run
   * in review, `simulate` runs on the same transaction: what a concurrent computation that committed
   * after the submission validated the run would have written (PGlite has one session, so the
   * interleaving can't happen for real).
   */
  function beforeReviewUpdate(simulate: (tx: { execute: (q: unknown) => Promise<unknown> }) => Promise<void>) {
    const db = p.co.h.deps.db as unknown as {
      transaction: (cb: (tx: object) => Promise<unknown>, ...rest: unknown[]) => Promise<unknown>;
    };
    const original = db.transaction;
    let fired = 0;
    type Chain = Record<string | symbol, unknown> & { then: PromiseLike<unknown>["then"] };
    const deferred = (query: Chain, tx: Chain): Chain =>
      new Proxy(query, {
        get(target, prop) {
          if (prop === "then")
            return (res: never, rej: never) => {
              fired += 1;
              return simulate(tx as never).then(() => target.then(res, rej));
            };
          const value = target[prop];
          return typeof value === "function"
            ? (...args: unknown[]) => deferred((value as (...a: unknown[]) => Chain).apply(target, args), tx)
            : value;
        },
      });
    const intercept = (tx: Chain): Chain =>
      new Proxy(tx, {
        get(target, prop) {
          const value = target[prop];
          if (typeof value !== "function") return value;
          if (prop !== "update") return value.bind(target);
          return (table: unknown) => {
            const builder = (value as (t: unknown) => Chain).call(target, table) as Chain & {
              set: (values: { status?: string }) => Chain;
            };
            if (table !== payrollRuns) return builder;
            return new Proxy(builder, {
              get(b, p2) {
                if (p2 !== "set") return typeof b[p2] === "function" ? (b[p2] as () => unknown).bind(b) : b[p2];
                return (values: { status?: string }) => {
                  const query = b.set(values);
                  return values.status === "in_review" ? deferred(query, target) : query;
                };
              },
            });
          };
        },
      });
    db.transaction = (cb, ...rest) => original.call(db, (tx: object) => cb(intercept(tx as Chain)), ...rest);
    return {
      fired: () => fired,
      restore: () => {
        db.transaction = original;
      },
    };
  }

  it("a recomputed SDL that lands after the check can't be submitted over", async () => {
    const m = nextMonth();
    const a = await bonusRun("A", m);
    await approve(a);
    const b = await bonusRun("B", m);
    expect(await sdlOf(b)).toBe(300);
    // The submission validates B against A's approved S$2 (S$3 is right) ...
    const hook = beforeReviewUpdate(async (tx) => {
      // ... and a computation that read the month without A commits S$2 for B before the update.
      await tx.execute(
        sql`update payroll_runs set totals = jsonb_set(totals, '{sdlChargedCents}', '200'::jsonb) where id = ${b}`,
      );
    });
    let res: Response;
    try {
      res = await submit(b);
    } finally {
      hook.restore();
    }
    expect(hook.fired()).toBeGreaterThan(0);
    expect(res.status).toBe(409);
    expect(await statusOf(b)).toBe("draft");
    // Recomputing and submitting again works, with A's SDL counted.
    await p.ok(compute(b));
    expect(await sdlOf(b)).toBe(300);
    await approve(b);
  });
});
