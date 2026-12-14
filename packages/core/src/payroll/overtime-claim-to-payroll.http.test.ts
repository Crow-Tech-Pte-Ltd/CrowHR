import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { punch } from "../../testing/attendance.ts";
import { clientAs, createTestDb, seedMember, type TestClient, type TestDb } from "../../testing/index.ts";
import { type PayrollHttp, payrollHttp } from "../../testing/payroll-http.ts";
import { overtimeClaims } from "../db/schema/attendance.ts";
import { compensationRecords, employmentRecords } from "../db/schema/employees.ts";
import type { PayInput, PayResult } from "./engine/types.ts";

/**
 * Overtime from the first punch to the payslip, with nothing seeded in between: the employee works
 * late on Thursday Wednesday 28 October 2026 and claims it, the approver approves it, and November's run pays
 * it. How the claim is classified (statutory or contractual) is decided when it is made, from the
 * pay and employment records of that day, and payroll must go on from there.
 */
const PEOPLE = ["covered", "salaryFalls", "noPayRecord", "noJobRecord"] as const;
type Key = (typeof PEOPLE)[number];

let t: TestDb;
let p: PayrollHttp<Key>;
let runId: string;
const api = "/api/v1/payroll";
/** The test clock: 31 October 2026, 09:00 Singapore time. */
const SENT = "2026-10-31T01:00:00.000Z";
const claimOf: Partial<Record<Key, string>> = {};

async function claimAndApprove(key: Key) {
  const staff: TestClient = await clientAs(
    p.app,
    p.co.h.deps,
    await seedMember(p.co.h.deps, p.co.h.orgId, { employeeId: p.co.e[key] }),
  );
  // 09:00 to 20:30: two and a half hours past the working day.
  for (const [kind, hhmm] of [
    ["in", "09:00"],
    ["out", "20:30"],
  ] as const) {
    const res = await punch(staff, kind, new Date(`2026-10-28T${hhmm}:00+08:00`).toISOString(), {
      sentAt: SENT,
      queued: true,
    });
    expect(res.status, await res.clone().text()).toBe(201);
  }
  const made = await staff.post("/api/v1/attendance/overtime", {
    date: "2026-10-28",
    minutes: 120,
    reason: "Stocktake",
  });
  expect(made.status, await made.clone().text()).toBe(201);
  const { claim } = (await made.json()) as { claim: { id: string; approvalRequestId: string } };
  claimOf[key] = claim.id;
  // No manager above them: the owner decides.
  const tasks = await p.ok<{ items: { taskId: string; requestId: string }[] }>(p.owner.get("/api/v1/approvals/tasks"));
  const task = tasks.items.find((x) => x.requestId === claim.approvalRequestId);
  await p.ok(p.owner.post(`/api/v1/approvals/tasks/${task?.taskId}/decision`, { decision: "approve" }));
}

beforeAll(async () => {
  t = await createTestDb();
  p = await payrollHttp(
    t,
    PEOPLE.map((key, i) => ({
      key,
      name: `Person ${i + 1}`,
      dob: "1990-01-01",
      residency: "citizen" as const,
      hireDate: "2020-01-01",
      basicCents: 260_000,
    })),
  );
  // S$3,000 in October (above the Part 4 ceiling), S$2,600 from November.
  const [current] = await t.db
    .select()
    .from(compensationRecords)
    .where(eq(compensationRecords.employeeId, p.co.e.salaryFalls));
  if (!current) throw new Error("no pay record");
  await t.db
    .update(compensationRecords)
    .set({ amountCents: 300_000, effectiveTo: "2026-11-01" })
    .where(eq(compensationRecords.id, current.id));
  await t.db
    .insert(compensationRecords)
    .values({ ...current, id: p.co.h.deps.ids.newId(), effectiveFrom: "2026-11-01", effectiveTo: null });
  // Nothing says what October pay was: the first pay record starts in November.
  await t.db
    .update(compensationRecords)
    .set({ effectiveFrom: "2026-11-01" })
    .where(eq(compensationRecords.employeeId, p.co.e.noPayRecord));

  for (const key of ["covered", "salaryFalls", "noPayRecord"] as const) await claimAndApprove(key);

  runId = (
    await p.ok<{ id: string }>(
      p.admin.post(`${api}/runs`, { kind: "regular", month: "2026-11", payDate: "2026-11-28" }),
      201,
    )
  ).id;
  await p.ok(p.admin.post(`${api}/runs/${runId}/compute`));
}, 120_000);
afterAll(() => t.close());

async function slip(key: Key) {
  return p.ok<{ input: PayInput; result: PayResult }>(p.admin.get(`${api}/runs/${runId}/employees/${p.co.e[key]}`));
}
const blocking = (r: PayResult) => r.issues.filter((i) => i.severity === "blocking").map((i) => i.code);
const statutoryOf = async (key: Key) => {
  const [row] = await t.db
    .select()
    .from(overtimeClaims)
    .where(eq(overtimeClaims.id, claimOf[key] ?? ""));
  return row?.statutory;
};

describe("a claim made through attendance reaches the payslip the way it was classified that day", () => {
  it("statutory overtime on S$2,600 pay is paid at the statutory rate", async () => {
    expect(await statutoryOf("covered")).toBe(true);
    const { result } = await slip("covered");
    expect(blocking(result)).toEqual([]);
    expect(result.totals.overtimeCents).toBe(4_080);
  });

  it("a claim from a S$3,000 October stays contractual after pay falls to S$2,600", async () => {
    expect(await statutoryOf("salaryFalls")).toBe(false);
    const { result } = await slip("salaryFalls");
    expect(blocking(result)).toEqual(["OT_NOT_STATUTORY"]);
    expect(result.totals.overtimeCents).toBe(0);
  });

  it("with no pay record for the day, payroll asks for the amount rather than calling it not statutory", async () => {
    // The claim could not show Part 4 applied, so it is filed contractual; that is not an answer
    // about the employee, and payroll must not turn it into one.
    expect(await statutoryOf("noPayRecord")).toBe(false);
    const { result } = await slip("noPayRecord");
    expect(blocking(result)).toEqual(["OT_AMOUNT_REQUIRED"]);
    expect(result.issues.find((i) => i.code === "OT_AMOUNT_REQUIRED")?.message).toMatch(
      /no pay or employment record covers 28 Oct 2026/,
    );
    expect(result.totals.overtimeCents).toBe(0);
  });
});

describe("with no employment record for the day", () => {
  it("a record that starts later does not stand in for it: the claim is contractual", async () => {
    // Hired in 2020, but the job record in force on 28 October starts only on 1 November here.
    await t.db
      .update(employmentRecords)
      .set({ effectiveFrom: "2026-11-01" })
      .where(eq(employmentRecords.employeeId, p.co.e.noJobRecord));
    await claimAndApprove("noJobRecord");
    expect(await statutoryOf("noJobRecord")).toBe(false);
    await p.ok(p.admin.post(`${api}/runs/${runId}/compute`));
    const { result } = await slip("noJobRecord");
    expect(blocking(result)).toEqual(["OT_AMOUNT_REQUIRED"]);
  });
});
