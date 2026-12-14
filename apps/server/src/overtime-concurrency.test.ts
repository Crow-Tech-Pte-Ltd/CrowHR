import { type Db, schema } from "@crowhr/core";
import { migrationsFolder } from "@crowhr/core/migrations-folder";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lockEmployeeAttendance } from "../../../packages/core/src/attendance/locks.ts";
import { punch } from "../../../packages/core/testing/attendance.ts";
import type { TestClient } from "../../../packages/core/testing/http.ts";
import { createLeaveWorld, type LeaveWorld } from "../../../packages/core/testing/leave.ts";
import { createPgAdvisoryLock } from "./db.ts";
import { runMigrations } from "./migrate/runner.ts";

/**
 * Overtime claims against punches changing at the same moment, on real PostgreSQL connections
 * (PGlite has one connection, so it can't show any of this). A table lock held from a separate
 * session stops the punch or correction after it started and before it can write, which is the
 * moment where the overtime on the day is about to change but nobody can see it yet.
 */
const SENT = "2026-11-13T02:00:00.000Z";
const at = (hhmm: string) => new Date(`2026-11-12T${hhmm}:00+08:00`).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!process.env.CROWHR_TEST_POSTGRES_URL)("overtime approval and punches on PostgreSQL", () => {
  let pool: pg.Pool;
  let w: LeaveWorld;
  const reset = () =>
    pool.query("drop schema if exists drizzle cascade; drop schema public cascade; create schema public;");

  beforeEach(async () => {
    pool = new pg.Pool({ connectionString: process.env.CROWHR_TEST_POSTGRES_URL, max: 12 });
    const db = drizzle({ client: pool, schema }) as unknown as Db;
    await reset();
    await runMigrations({ db, lock: createPgAdvisoryLock(pool), migrationsFolder });
    // Friday 13 Nov 2026, 10:00 SGT.
    w = await createLeaveWorld({ now: SENT, db: db as never });
  });
  afterEach(async () => {
    await w?.close();
    await reset();
    await pool.end();
  });

  /** Backends waiting for a lock right now, by what they wait for (relation, advisory, tuple, transactionid). */
  const waiting = async (kind?: string) => {
    const r = await pool.query<{ n: string }>(
      `select count(*)::text as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and ($1::text is null or wait_event = $1)`,
      [kind ?? null],
    );
    return Number(r.rows[0]?.n ?? 0);
  };
  const until = async (what: string, ready: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await ready()) return;
      await sleep(50);
    }
    throw new Error(`Timed out waiting for ${what}`);
  };
  /** A session that holds a lock on a table until `release()`. */
  const holdLock = async (table: string, mode: string) => {
    const client = await pool.connect();
    await client.query("begin");
    await client.query(`lock table ${table} in ${mode} mode`);
    return {
      release: async () => {
        await client.query("rollback");
        client.release();
      },
    };
  };

  const worked = async (staff: TestClient) => {
    await punch(staff, "in", at("09:00"), { sentAt: SENT, queued: true });
    const out = (await (await punch(staff, "out", at("20:30"), { sentAt: SENT, queued: true })).json()) as {
      id: string;
    };
    return out.id; // 150 minutes of overtime
  };
  const claim90 = (staff: TestClient) => staff.post("/api/v1/attendance/overtime", { date: "2026-11-12", minutes: 90 });
  const decideOn = async (requestId: string, decision: "approve" | "reject") => {
    const manager = await w.as("manager");
    const tasks = (await (await manager.get("/api/v1/approvals/tasks")).json()) as {
      items: { taskId: string; requestId: string }[];
    };
    const task = tasks.items.find((t) => t.requestId === requestId);
    if (!task) throw new Error("no task for that request");
    return manager.post(`/api/v1/approvals/tasks/${task.taskId}/decision`, { decision });
  };
  const claimsOf = async () =>
    (await (await (await w.as("staff")).get("/api/v1/attendance/overtime")).json()) as {
      items: { id: string; status: string; approvedMinutes: number | null; approvalRequestId: string }[];
    };

  it("a claim can't be made on a day while a correction to it is in flight", async () => {
    const staff = await w.as("staff");
    const outPunch = await worked(staff);
    const manager = await w.as("manager");

    // The correction (void the clock-out: no overtime left) starts, and is held before it writes.
    const writers = await holdLock("attendance_punches", "share");
    const correction = manager.post(`/api/v1/attendance/punches/${outPunch}/void`, { reason: "Clocked out late" });
    await until("the correction to reach its write", async () => (await waiting("relation")) >= 1);
    // The staff member claims against the timesheet as it still reads.
    const claim = claim90(staff);
    await Promise.race([claim, sleep(800)]);
    await writers.release();

    const [corrected, claimed] = await Promise.all([correction, claim]);
    expect(corrected.status, await corrected.clone().text()).toBe(200);
    expect(claimed.status, await claimed.clone().text()).toBe(400);
    expect(((await claimed.json()) as { error: { message: string } }).error.message).toMatch(/no overtime/i);
    expect((await claimsOf()).items).toEqual([]);
  });

  // The same employee id in capitals is the same employee: the lock must not tell them apart.
  it("a correction typed with the employee id in capitals still holds the employee's lock against a claim", async () => {
    const staff = await w.as("staff");
    await worked(staff);
    const hr = await w.as("hr");

    // HR adds a clock-in at 13:00 (no overtime left); it is held before it writes.
    const writers = await holdLock("attendance_punches", "share");
    const correction = hr.post("/api/v1/attendance/corrections", {
      employeeId: w.emp.staff.toUpperCase(),
      kind: "in",
      time: at("13:00"),
      reason: "Back from a long lunch",
    });
    await until("the correction to reach its write", async () => (await waiting("relation")) >= 1);
    const claim = claim90(staff);
    await Promise.race([claim, sleep(800)]);
    await writers.release();

    const [corrected, claimed] = await Promise.all([correction, claim]);
    expect(corrected.status, await corrected.clone().text()).toBe(201);
    expect(claimed.status, await claimed.clone().text()).toBe(400);
    expect((await claimsOf()).items).toEqual([]);
  });

  it("a claim made with the employee id in capitals still waits for a correction in flight", async () => {
    const staff = await w.as("staff");
    const outPunch = await worked(staff);
    const manager = await w.as("manager");

    const writers = await holdLock("attendance_punches", "share");
    const correction = manager.post(`/api/v1/attendance/punches/${outPunch}/void`, { reason: "Clocked out late" });
    await until("the correction to reach its write", async () => (await waiting("relation")) >= 1);
    const claim = staff.post("/api/v1/attendance/overtime", {
      employeeId: w.emp.staff.toUpperCase(),
      date: "2026-11-12",
      minutes: 90,
    });
    await Promise.race([claim, sleep(800)]);
    await writers.release();

    const [corrected, claimed] = await Promise.all([correction, claim]);
    expect(corrected.status, await corrected.clone().text()).toBe(200);
    expect(claimed.status, await claimed.clone().text()).toBe(400);
    expect((await claimsOf()).items).toEqual([]);
  });

  it("the attendance lock is one lock whichever way the ids are spelled", async () => {
    const db = drizzle({ client: pool, schema }) as unknown as Db;
    const org = w.orgId;
    const employee = w.emp.staff;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let holding = false;
    const first = db.transaction(async (tx) => {
      await lockEmployeeAttendance(tx, org, employee);
      holding = true;
      await gate;
    });
    await until("the first lock to be held", async () => holding);
    let second = false;
    const next = db
      .transaction(async (tx) => {
        await lockEmployeeAttendance(tx, org.toUpperCase(), employee.toUpperCase());
      })
      .then(() => {
        second = true;
      });
    try {
      await until("the second to wait on it", async () => (await waiting("advisory")) >= 1);
      expect(second).toBe(false);
    } finally {
      // Never leave the first transaction gated: a failed assertion would hang the pool teardown.
      release();
    }
    await Promise.all([first, next]);
    expect(second).toBe(true);
  });

  it("a punch synced while the claim is being approved is seen by the decision", async () => {
    const staff = await w.as("staff");
    await worked(staff);
    const created = (await (await claim90(staff)).json()) as { claim: { id: string; approvalRequestId: string } };

    // An offline "in" at 13:00 reaches the server: worked time on the day drops below the schedule.
    const writers = await holdLock("attendance_punches", "share");
    const synced = punch(staff, "in", at("13:00"), { sentAt: SENT, queued: true });
    await until("the punch to reach its write", async () => (await waiting("relation")) >= 1);
    const approval = decideOn(created.claim.approvalRequestId, "approve");
    await Promise.race([approval, sleep(800)]);
    await writers.release();

    const [punched, decided] = await Promise.all([synced, approval]);
    expect(punched.status, await punched.clone().text()).toBe(201);
    expect(decided.status, await decided.clone().text()).toBe(409);
    expect(((await claimsOf()).items[0] ?? {}) as object).toMatchObject({ status: "pending", approvedMinutes: null });
  });

  it("an HR correction that reopens a timesheet and an approval of the day's overtime don't deadlock", async () => {
    const staff = await w.as("staff");
    const outPunch = await worked(staff);
    const created = (await (await claim90(staff)).json()) as { claim: { id: string; approvalRequestId: string } };
    // The day's timesheet is approved afterwards (claims waiting don't stop that), so HR must reopen it.
    const hr = await w.as("hr");
    const settings = (await (await hr.get("/api/v1/attendance/settings")).json()) as Record<string, unknown>;
    const { effectivePdpaNotice: _e, ...rest } = settings;
    const saved = await hr.put("/api/v1/attendance/settings", {
      ...rest,
      timesheets: { approval: true, period: "monthly", submittedBy: "employee", payrollApprovedOnly: false },
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    await pool.query(
      `insert into attendance_timesheets (id, org_id, employee_id, period_start, period_end, status, submitted_by_membership_id, submitted_at, submitted_totals, decided_at)
       values (gen_random_uuid(), $1, $2, '2026-11-01', '2026-11-30', 'approved', $3, now(), $4::jsonb, now())`,
      [
        w.orgId,
        w.emp.staff,
        w.m.manager.membershipId,
        JSON.stringify({
          daysWorked: 1,
          workedMinutes: 630,
          lateCount: 0,
          lateMinutes: 0,
          earlyOutCount: 0,
          missingPunches: 0,
          otMinutes: 150,
          leaveDays: 0,
        }),
      ],
    );

    // The approval has the day locked and is reading the timesheet when HR's correction arrives.
    const reads = await holdLock("leave_request_days", "access exclusive");
    const approval = decideOn(created.claim.approvalRequestId, "approve");
    await until("the approval to be reading the timesheet", async () => (await waiting("relation")) >= 1);
    const correction = hr.post(`/api/v1/attendance/punches/${outPunch}/void`, {
      reason: "Clocked out late",
      reopen: true,
    });
    await until("the correction to be waiting", async () => (await waiting()) >= 2);
    await reads.release();

    const [decided, corrected] = await Promise.all([approval, correction]);
    expect(decided.status, await decided.clone().text()).toBe(200);
    expect(corrected.status, await corrected.clone().text()).toBe(200);
  });
});
