import { and, eq, getTableName } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clientAs, createTestDb, createTestDeps, seedMember, type TestDb } from "../../testing/index.ts";
import { decideRun, type PayrollHttp, payrollHttp } from "../../testing/payroll-http.ts";
import { createApp } from "../app.ts";
import { auditEvents } from "../db/schema/audit.ts";
import { notifications } from "../db/schema/notifications.ts";
import { companyProfiles } from "../db/schema/organisation.ts";
import { organisations } from "../db/schema/organisations.ts";
import { approvalRequests, approvalTasks } from "../db/schema/workflows.ts";
import { seedCompany } from "../testing/payroll-harness.ts";

/**
 * Review finding #22: payroll state changes are conditional (UPDATE … WHERE status = expected), so
 * two requests that both read the run before either writes can't both apply. `holdTransactions(n)`
 * makes the race deterministic: the first n transactions wait until all n requests have read the
 * run, then run one after another in arrival order.
 */

let t: TestDb;
let p: PayrollHttp<"A">;
const api = "/api/v1/payroll";
let month = 0;

function holdTransactions(n: number) {
  const db = p.co.h.deps.db as unknown as { transaction: (...args: unknown[]) => Promise<unknown> };
  const original = db.transaction;
  let arrived = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const timer = setTimeout(() => release(), 2_000);
  const restore = () => {
    db.transaction = original;
    clearTimeout(timer);
    release();
  };
  db.transaction = async (...args: unknown[]) => {
    arrived += 1;
    if (arrived >= n) restore();
    await gate;
    return original.apply(db, args);
  };
  return restore;
}

/**
 * Records, for every top-level transaction, the statements it issues in order: "lock" for a
 * `pg_advisory_xact_lock`, `select:`/`insert:`/`update:`/`delete:` and the table for the others. PGlite
 * serialises transactions, so the barrier tests alone pass without any lock; this shows where the lock
 * is taken relative to the reads and writes it has to guard.
 */
function recordStatements() {
  const db = p.co.h.deps.db as unknown as {
    transaction: (cb: (tx: object) => Promise<unknown>, ...rest: unknown[]) => Promise<unknown>;
  };
  const original = db.transaction;
  const transactions: string[][] = [];
  const nameOf = (table: unknown) => {
    try {
      return getTableName(table as never);
    } catch {
      return "?";
    }
  };
  const recording = (tx: Record<string, unknown>, log: string[]) =>
    new Proxy(tx, {
      get(target, prop) {
        const value = target[prop as string];
        if (typeof value !== "function") return value;
        const fn = value as (...args: unknown[]) => unknown;
        if (prop === "execute")
          return (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            log.push(/pg_advisory_xact_lock/.test(new PgDialect().sqlToQuery(query).sql) ? "lock" : "execute");
            return fn.call(target, query);
          };
        if (prop === "select" || prop === "selectDistinct")
          return (...args: unknown[]) => {
            const builder = fn.apply(target, args) as Record<string, unknown>;
            return new Proxy(builder, {
              get(b, key) {
                const member = b[key as string];
                if (key !== "from") return typeof member === "function" ? (member as () => unknown).bind(b) : member;
                return (table: unknown) => {
                  log.push(`select:${nameOf(table)}`);
                  return (member as (t: unknown) => unknown).call(b, table);
                };
              },
            });
          };
        if (prop === "insert" || prop === "update" || prop === "delete")
          return (table: unknown) => {
            log.push(`${String(prop)}:${nameOf(table)}`);
            return fn.call(target, table);
          };
        return fn.bind(target);
      },
    });
  db.transaction = (cb, ...rest) =>
    original.call(
      db,
      (tx: object) => {
        const log: string[] = [];
        transactions.push(log);
        return cb(recording(tx as Record<string, unknown>, log));
      },
      ...rest,
    );
  return {
    transactions,
    stop: () => {
      db.transaction = original;
    },
  };
}

async function newRun(): Promise<string> {
  month += 1;
  const m = `2027-${String(month).padStart(2, "0")}`;
  const run = await p.ok<{ id: string }>(
    p.admin.post(`${api}/runs`, { kind: "regular", month: m, payDate: `${m}-25` }),
    201,
  );
  await p.ok(p.admin.post(`${api}/runs/${run.id}/compute`));
  return run.id;
}

async function approvedRun(): Promise<string> {
  const id = await newRun();
  await p.ok(p.admin.post(`${api}/runs/${id}/submit`));
  await p.ok(decideRun(p.owner, id, "approved"));
  return id;
}

async function runOf(id: string) {
  const body = await p.ok<{ run: { status: string; releasedAt: string | null } }>(p.admin.get(`${api}/runs/${id}`));
  return body.run;
}

async function pendingTask(runId: string) {
  const [req] = await t.db.select().from(approvalRequests).where(eq(approvalRequests.subjectId, runId));
  const [task] = await t.db
    .select()
    .from(approvalTasks)
    .where(and(eq(approvalTasks.requestId, req?.id as string), eq(approvalTasks.status, "pending")));
  return task?.id as string;
}

async function auditCount(action: string, targetId: string) {
  const rows = await t.db
    .select({ id: auditEvents.id })
    .from(auditEvents)
    .where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, targetId)));
  return rows.length;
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
  ]);
  await p.ok(
    p.admin.put(`${api}/allowance-settings/${p.co.allowances.transport}`, {
      cpfLiable: true,
      prorate: true,
      grossRateIncluded: false,
    }),
  );
}, 60_000);
afterAll(() => t.close());

describe("concurrent payroll transitions", () => {
  it("approve and withdraw: exactly one wins and the run agrees with its request", async () => {
    const id = await newRun();
    await p.ok(p.admin.post(`${api}/runs/${id}/submit`));
    const task = await pendingTask(id);
    const done = holdTransactions(2);
    const [a, w] = await Promise.all([
      p.owner.post(`/api/v1/approvals/tasks/${task}/decision`, { decision: "approve" }),
      p.admin.post(`${api}/runs/${id}/withdraw`),
    ]);
    done();
    expect([w.status, a.status].filter((s) => s === 200)).toHaveLength(1);
    const run = await runOf(id);
    const [req] = await t.db.select().from(approvalRequests).where(eq(approvalRequests.subjectId, id));
    expect(run.status).toBe(w.status === 200 ? "draft" : "approved");
    expect(req?.status).toBe(w.status === 200 ? "withdrawn" : "approved");
  });

  it("adding an item while submitting: never both", async () => {
    const id = await newRun();
    const done = holdTransactions(2);
    const [s, i] = await Promise.all([
      p.admin.post(`${api}/runs/${id}/submit`),
      p.admin.post(`${api}/runs/${id}/items`, {
        employeeId: p.co.e.A,
        kind: "other_earning",
        label: "Late item",
        amountCents: 10_000,
      }),
    ]);
    done();
    expect([s.status, i.status].filter((x) => x < 300)).toHaveLength(1);
    expect([s.status, i.status].filter((x) => x === 409)).toHaveLength(1);
  });

  it("refuses a computation that reaches its write after the run was submitted", async () => {
    const id = await newRun();
    const db = p.co.h.deps.db as unknown as { transaction: (...args: unknown[]) => Promise<unknown> };
    const original = db.transaction;
    let arrived: () => void = () => {};
    const entered = new Promise<void>((r) => {
      arrived = r;
    });
    let resume: () => void = () => {};
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    db.transaction = async (...args: unknown[]) => {
      db.transaction = original;
      arrived();
      await gate;
      return original.apply(db, args);
    };
    const computation = p.admin.post(`${api}/runs/${id}/compute`);
    try {
      await entered;
      await p.ok(p.admin.post(`${api}/runs/${id}/submit`));
    } finally {
      db.transaction = original;
      resume();
    }
    expect((await computation).status).toBe(409);
    expect((await runOf(id)).status).toBe("in_review");
    expect(await auditCount("payroll.run_computed", id)).toBe(1);
  });

  it("mark paid twice: one 200, one 409, one audit event", async () => {
    const id = await approvedRun();
    const done = holdTransactions(2);
    const results = await Promise.all([
      p.admin.post(`${api}/runs/${id}/mark-paid`),
      p.admin.post(`${api}/runs/${id}/mark-paid`),
    ]);
    done();
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await auditCount("payroll.run_paid", id)).toBe(1);
  });

  it("release twice: released and employees notified once", async () => {
    const id = await approvedRun();
    const done = holdTransactions(2);
    const results = await Promise.all([
      p.admin.post(`${api}/runs/${id}/release`),
      p.admin.post(`${api}/runs/${id}/release`),
    ]);
    done();
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await auditCount("payslip.released", id)).toBe(1);
    expect((await runOf(id)).releasedAt).not.toBeNull();
    const notes = await t.db.select().from(notifications).where(eq(notifications.kind, "payslip_released"));
    expect(new Set(notes.map((n) => n.subjectId)).size).toBe(notes.length);
  });

  it("release cannot succeed after a concurrent return to draft", async () => {
    const id = await approvedRun();
    const db = p.co.h.deps.db as unknown as { transaction: (...args: unknown[]) => Promise<unknown> };
    const original = db.transaction;
    let arrived: () => void = () => {};
    const entered = new Promise<void>((r) => {
      arrived = r;
    });
    let resume: () => void = () => {};
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    db.transaction = async (...args: unknown[]) => {
      db.transaction = original;
      arrived();
      await gate;
      return original.apply(db, args);
    };
    const releasing = p.admin.post(`${api}/runs/${id}/release`);
    try {
      await entered;
      await p.ok(p.admin.post(`${api}/runs/${id}/return-to-draft`, { reason: "Correct bank details" }));
    } finally {
      db.transaction = original;
      resume();
    }
    expect((await releasing).status).toBe(409);
    expect((await runOf(id)).status).toBe("draft");
    expect(await auditCount("payslip.released", id)).toBe(0);
  });

  it("an approved run with an open adjustment can't return to draft, even when the two race", async () => {
    const id = await approvedRun();
    const adj = await p.ok<{ id: string }>(p.admin.post(`${api}/runs/${id}/reopen`, { reason: "Missed item" }), 201);
    const res = await p.admin.post(`${api}/runs/${id}/return-to-draft`, { reason: "Correct bank details" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/adjustment of this run/);
    expect((await runOf(id)).status).toBe("approved");
    // The adjustment draft can be deleted, and then the run can return to draft.
    expect((await p.admin.delete(`${api}/runs/${adj.id}`)).status).toBe(204);
    const raced = await approvedRun();
    const done = holdTransactions(2);
    const results = await Promise.all([
      p.admin.post(`${api}/runs/${raced}/reopen`, { reason: "First" }),
      p.admin.post(`${api}/runs/${raced}/return-to-draft`, { reason: "Second" }),
    ]);
    done();
    // Never both: either the reopen wins (the run stays approved) or the return does (no adjustment).
    const [reopened, returned] = results.map((r) => r.status);
    expect([reopened, returned].sort()).toEqual(reopened === 201 ? [201, 409] : [200, 409]);
    expect((await runOf(raced)).status).toBe(reopened === 201 ? "approved" : "draft");
  });

  it("two regular runs for one month created at once: one 201, one 409 (not 500)", async () => {
    const done = holdTransactions(2);
    const results = await Promise.all([
      p.admin.post(`${api}/runs`, { kind: "regular", month: "2028-01" }),
      p.admin.post(`${api}/runs`, { kind: "regular", month: "2028-01" }),
    ]);
    done();
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const lost = results.find((r) => r.status === 409) as Response;
    expect(((await lost.json()) as { error: { message: string } }).error.message).toMatch(
      /already a regular payroll run for January 2028/,
    );
  });

  it("a second item for the same public holiday: 409 that says to edit the first", async () => {
    const id = await newRun();
    const { run } = await p.ok<{ run: { periodStart: string } }>(p.admin.get(`${api}/runs/${id}`));
    const item = {
      employeeId: p.co.e.A,
      kind: "other_earning",
      label: "Public holiday pay",
      amountCents: 18_000,
      wageClass: "OW",
      holidayDate: run.periodStart,
    };
    await p.ok(p.admin.post(`${api}/runs/${id}/items`, item), 201);
    const res = await p.admin.post(`${api}/runs/${id}/items`, item);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/Edit that item/);
  });

  it("a run resubmitted after a rejection is undecided again, so it still blocks returning the month to draft", async () => {
    const regular = await newRun();
    const { run } = await p.ok<{ run: { month: string; periodStart: string } }>(p.admin.get(`${api}/runs/${regular}`));
    const bonus = await p.ok<{ id: string }>(
      p.admin.post(`${api}/runs`, {
        kind: "off_cycle",
        offCycleReason: "bonus",
        month: run.month,
        employeeIds: [p.co.e.A],
      }),
      201,
    );
    await p.ok(
      p.admin.post(`${api}/runs/${bonus.id}/items`, {
        employeeId: p.co.e.A,
        kind: "bonus",
        label: "Bonus",
        amountCents: 50_000,
        wageClass: "AW",
        awPayableDate: run.periodStart,
      }),
      201,
    );
    await p.ok(p.admin.post(`${api}/runs/${bonus.id}/compute`));
    await p.ok(p.admin.post(`${api}/runs/${bonus.id}/submit`));
    await p.ok(decideRun(p.owner, bonus.id, "rejected", "Wrong amount"));
    await p.ok(p.admin.post(`${api}/runs/${regular}/submit`));
    await p.ok(decideRun(p.owner, regular, "approved"));
    await p.ok(p.admin.post(`${api}/runs/${bonus.id}/compute`));
    await p.ok(p.admin.post(`${api}/runs/${bonus.id}/submit`));
    const resubmitted = await p.ok<{ run: { status: string; decidedAt: string | null } }>(
      p.admin.get(`${api}/runs/${bonus.id}`),
    );
    expect(resubmitted.run).toMatchObject({ status: "in_review", decidedAt: null });
    expect((await p.admin.post(`${api}/runs/${regular}/return-to-draft`, { reason: "Bank details" })).status).toBe(409);
  });

  it("two runs of one month can't wait for approval together: the second would ignore the first's CPF", async () => {
    const regular = await newRun();
    const { run } = await p.ok<{ run: { month: string; periodStart: string } }>(p.admin.get(`${api}/runs/${regular}`));
    await p.ok(p.admin.post(`${api}/runs/${regular}/submit`));
    const bonus = await p.ok<{ id: string }>(
      p.admin.post(`${api}/runs`, {
        kind: "off_cycle",
        offCycleReason: "bonus",
        month: run.month,
        employeeIds: [p.co.e.A],
      }),
      201,
    );
    await p.ok(
      p.admin.post(`${api}/runs/${bonus.id}/items`, {
        employeeId: p.co.e.A,
        kind: "commission",
        label: "Commission",
        amountCents: 500_000,
        wageClass: "OW",
      }),
      201,
    );
    await p.ok(p.admin.post(`${api}/runs/${bonus.id}/compute`));
    const res = await p.admin.post(`${api}/runs/${bonus.id}/submit`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /waiting for approval.*recompute this run/,
    );
    // Once the regular run is decided, the bonus run is recomputed with it and can go.
    await p.ok(decideRun(p.owner, regular, "approved"));
    expect((await p.admin.post(`${api}/runs/${bonus.id}/submit`)).status).toBe(409); // stale: recompute first
    await p.ok(p.admin.post(`${api}/runs/${bonus.id}/compute`));
    await p.ok(p.admin.post(`${api}/runs/${bonus.id}/submit`));
  });

  // Finding P1: the same-month review exclusion held only when the runs were submitted one after
  // the other. Both submissions read "nothing else is waiting" before either committed.
  describe("two bonus runs of one employee and month", () => {
    type Totals = {
      cpfEmployeeCents: number;
      cpfTotalChargedCents: number;
      netPayableCents: number;
      sdlChargedCents: number;
      employerCostCents: number;
    };
    const totalsOf = async (id: string): Promise<Totals> =>
      (await p.ok<{ run: { totals: Totals } }>(p.admin.get(`${api}/runs/${id}`))).run.totals;
    const sum = (rows: Totals[]): Totals => ({
      cpfEmployeeCents: rows.reduce((s, r) => s + r.cpfEmployeeCents, 0),
      cpfTotalChargedCents: rows.reduce((s, r) => s + r.cpfTotalChargedCents, 0),
      netPayableCents: rows.reduce((s, r) => s + r.netPayableCents, 0),
      sdlChargedCents: rows.reduce((s, r) => s + r.sdlChargedCents, 0),
      employerCostCents: rows.reduce((s, r) => s + r.employerCostCents, 0),
    });

    /** A computed S$600 bonus run for A in `month`. */
    async function bonusRun(month: string, amountCents = 60_000): Promise<string> {
      const run = await p.ok<{ id: string }>(
        p.admin.post(`${api}/runs`, {
          kind: "off_cycle",
          offCycleReason: "bonus",
          month,
          employeeIds: [p.co.e.A],
          payDate: `${month}-25`,
        }),
        201,
      );
      await p.ok(
        p.admin.post(`${api}/runs/${run.id}/items`, {
          employeeId: p.co.e.A,
          kind: "bonus",
          label: "Bonus",
          amountCents,
          wageClass: "AW",
          awPayableDate: `${month}-15`,
        }),
        201,
      );
      await p.ok(p.admin.post(`${api}/runs/${run.id}/compute`));
      return run.id;
    }

    /** Whatever order the two were submitted in, the loser is recomputed after the winner is approved. */
    async function finish(winner: string, loser: string): Promise<Totals> {
      await p.ok(decideRun(p.owner, winner, "approved"));
      const stale = await p.admin.post(`${api}/runs/${loser}/submit`);
      expect(stale.status).toBe(409);
      await p.ok(p.admin.post(`${api}/runs/${loser}/compute`));
      await p.ok(p.admin.post(`${api}/runs/${loser}/submit`));
      await p.ok(decideRun(p.owner, loser, "approved"));
      return sum([await totalsOf(winner), await totalsOf(loser)]);
    }

    it("sequential control: the second run is recomputed with the first's CPF", async () => {
      const first = await bonusRun("2029-01");
      const second = await bonusRun("2029-01");
      await p.ok(p.admin.post(`${api}/runs/${first}/submit`));
      const waiting = await p.admin.post(`${api}/runs/${second}/submit`);
      expect(waiting.status).toBe(409);
      expect(((await waiting.json()) as { error: { message: string } }).error.message).toMatch(/waiting for approval/);
      const total = await finish(first, second);
      // Two S$600 AW payments on top of nothing else in the month: employee 20% each = S$120 + S$120.
      expect(total.cpfEmployeeCents).toBe(24_000);
      expect(total.cpfTotalChargedCents).toBe(2 * 60_000 * 0.37);
    });

    it("submitted at once: exactly one enters review, and the totals match the sequential control", async () => {
      const control = await bonusRun("2029-02");
      const controlSecond = await bonusRun("2029-02");
      await p.ok(p.admin.post(`${api}/runs/${control}/submit`));
      const sequential = await finish(control, controlSecond);

      const a = await bonusRun("2029-03");
      const b = await bonusRun("2029-03");
      const done = holdTransactions(2);
      const results = await Promise.all([
        p.admin.post(`${api}/runs/${a}/submit`),
        p.admin.post(`${api}/runs/${b}/submit`),
      ]);
      done();
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const lost = results.find((r) => r.status === 409) as Response;
      expect(((await lost.json()) as { error: { message: string } }).error.message).toMatch(/waiting for approval/);
      const [winner, loser] = results[0]?.status === 200 ? [a, b] : [b, a];
      expect((await runOf(winner)).status).toBe("in_review");
      expect((await runOf(loser)).status).toBe("draft");
      expect(await finish(winner, loser)).toEqual(sequential);
    });

    it("a submission racing the other run's approval is refused too", async () => {
      const a = await bonusRun("2029-04");
      const b = await bonusRun("2029-04");
      await p.ok(p.admin.post(`${api}/runs/${a}/submit`));
      const task = await pendingTask(a);
      const done = holdTransactions(2);
      const [approval, submission] = await Promise.all([
        p.owner.post(`/api/v1/approvals/tasks/${task}/decision`, { decision: "approve" }),
        p.admin.post(`${api}/runs/${b}/submit`),
      ]);
      done();
      expect(approval.status).toBe(200);
      // Either it saw A still waiting, or A approved and its own figures are stale: never in review.
      expect(submission.status).toBe(409);
      expect((await runOf(b)).status).toBe("draft");
    });

    it("returning an approved run to draft while another run of the month is submitted: never both", async () => {
      const approved = await bonusRun("2029-07");
      await p.ok(p.admin.post(`${api}/runs/${approved}/submit`));
      await p.ok(decideRun(p.owner, approved, "approved"));
      // Computed on top of the approved run's CPF.
      const next = await bonusRun("2029-07");
      const done = holdTransactions(2);
      const [submitted, returned] = await Promise.all([
        p.admin.post(`${api}/runs/${next}/submit`),
        p.admin.post(`${api}/runs/${approved}/return-to-draft`, { reason: "Correct bank details" }),
      ]);
      done();
      expect([submitted.status, returned.status].filter((s) => s === 200)).toHaveLength(1);
      expect([submitted.status, returned.status].filter((s) => s === 409)).toHaveLength(1);
      // The run that is left waiting never rests on figures of a run that is no longer approved.
      expect([await runOf(next).then((r) => r.status), await runOf(approved).then((r) => r.status)]).toEqual(
        submitted.status === 200 ? ["in_review", "approved"] : ["draft", "draft"],
      );
    });

    describe("where the month lock is taken", () => {
      /** The statements of the one transaction that took the lock. */
      const lockedTransaction = (transactions: string[][]) => {
        const locked = transactions.filter((log) => log.includes("lock"));
        expect(locked).toHaveLength(1);
        return locked[0] as string[];
      };

      it("submit: first statement of its transaction, before the same-month check and the freshness reads", async () => {
        const id = await bonusRun("2029-08");
        const recorded = recordStatements();
        try {
          await p.ok(p.admin.post(`${api}/runs/${id}/submit`));
        } finally {
          recorded.stop();
        }
        const log = lockedTransaction(recorded.transactions);
        expect(log.indexOf("lock")).toBe(0);
        // The same-month review check and the freshness check (feed reservations, payslips, employees)
        // all read after it, and the run is written last.
        expect(log.slice(1)).toEqual(
          expect.arrayContaining(["select:payroll_runs", "select:payroll_feed_reservations"]),
        );
        expect(log.indexOf("update:payroll_runs")).toBeGreaterThan(log.indexOf("select:payroll_feed_reservations"));
      });

      it("approve: before the month's other runs are re-checked and before the run is approved", async () => {
        const id = await bonusRun("2029-09");
        await p.ok(p.admin.post(`${api}/runs/${id}/submit`));
        const recorded = recordStatements();
        try {
          await p.ok(decideRun(p.owner, id, "approved"));
        } finally {
          recorded.stop();
        }
        const log = lockedTransaction(recorded.transactions);
        const lock = log.indexOf("lock");
        // The decision's own bookkeeping comes first; nothing that reads the month's payslips or writes
        // the run does.
        expect(log.slice(0, lock)).not.toContain("select:payroll_payslips");
        expect(log.slice(0, lock)).not.toContain("update:payroll_runs");
        const after = log.slice(lock + 1);
        expect(after.indexOf("select:payroll_payslips")).toBeGreaterThanOrEqual(0);
        expect(after.indexOf("select:payroll_payslips")).toBeLessThan(after.indexOf("update:payroll_runs"));
      });

      it("return to draft: first statement of its transaction, before the dependent-run re-check and the write", async () => {
        const id = await bonusRun("2029-10");
        await p.ok(p.admin.post(`${api}/runs/${id}/submit`));
        await p.ok(decideRun(p.owner, id, "approved"));
        const recorded = recordStatements();
        try {
          await p.ok(p.admin.post(`${api}/runs/${id}/return-to-draft`, { reason: "Correct bank details" }));
        } finally {
          recorded.stop();
        }
        const log = lockedTransaction(recorded.transactions);
        expect(log.indexOf("lock")).toBe(0);
        expect(log.indexOf("select:payroll_runs")).toBeGreaterThan(0);
        expect(log.indexOf("update:payroll_runs")).toBeGreaterThan(log.indexOf("select:payroll_runs"));
      });
    });

    it("different months and different organisations don't wait for each other", async () => {
      const march = await bonusRun("2029-05");
      const april = await bonusRun("2029-06");
      // Another organisation in the same database, with its own bonus run for the same month. The
      // harness gives every company the same UEN, so this one's moves aside first.
      await t.db.update(companyProfiles).set({ uen: "201900001A" }).where(eq(companyProfiles.orgId, p.co.h.orgId));
      await t.db.update(organisations).set({ uen: "201900001A" }).where(eq(organisations.id, p.co.h.orgId));
      const elsewhereCo = await seedCompany(
        createTestDeps(t.db),
        [
          {
            key: "A",
            name: "Chua Beng Huat",
            dob: "1988-02-02",
            residency: "citizen",
            hireDate: "2019-01-07",
            basicCents: 400_000,
          },
        ],
        { slug: "other-org", orgName: "Other Pte. Ltd." },
      );
      const otherApp = createApp(elsewhereCo.h.deps);
      const otherAdmin = await clientAs(
        otherApp,
        elsewhereCo.h.deps,
        await seedMember(elsewhereCo.h.deps, elsewhereCo.h.orgId, { roles: ["payroll_admin"] }),
      );
      const elsewhere = await p.ok<{ id: string }>(
        otherAdmin.post(`${api}/runs`, {
          kind: "off_cycle",
          offCycleReason: "bonus",
          month: "2029-05",
          employeeIds: [elsewhereCo.e.A],
          payDate: "2029-05-25",
        }),
        201,
      );
      await p.ok(
        otherAdmin.post(`${api}/runs/${elsewhere.id}/items`, {
          employeeId: elsewhereCo.e.A,
          kind: "bonus",
          label: "Bonus",
          amountCents: 60_000,
          wageClass: "AW",
          awPayableDate: "2029-05-15",
        }),
        201,
      );
      await p.ok(otherAdmin.post(`${api}/runs/${elsewhere.id}/compute`));
      const done = holdTransactions(3);
      const results = await Promise.all([
        p.admin.post(`${api}/runs/${march}/submit`),
        p.admin.post(`${api}/runs/${april}/submit`),
        otherAdmin.post(`${api}/runs/${elsewhere.id}/submit`),
      ]);
      done();
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    });
  });

  it("reopen twice: one adjustment, one 409", async () => {
    const id = await approvedRun();
    const done = holdTransactions(2);
    const results = await Promise.all([
      p.admin.post(`${api}/runs/${id}/reopen`, { reason: "First" }),
      p.admin.post(`${api}/runs/${id}/reopen`, { reason: "Second" }),
    ]);
    done();
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });
});
