import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, seedMember, type TestDb } from "../../testing/index.ts";
import { type PayrollHttp, payrollHttp } from "../../testing/payroll-http.ts";
import { overtimeClaims } from "../db/schema/attendance.ts";
import { compensationRecords, employmentRecords } from "../db/schema/employees.ts";
import { canonicalJson } from "./engine/canonical.ts";
import { computeEmployeePay } from "./engine/compute.ts";
import type { PayInput, PayResult } from "./engine/types.ts";

/**
 * Overtime from attendance is paid in a later run than the one it was worked in, and a pay or role
 * change in between must not change how it is paid: contractual overtime stays contractual, a Part 4
 * employee keeps the statutory rate on the pay of the day. A late October claim paid in November.
 */

const FED = [
  "salaryFalls",
  "salaryRises",
  "outsideAct",
  "madeManager",
  "wasManager",
  "wasHourly",
  "entered",
  "firstPayLater",
] as const;
/** Paid for dated overtime typed in on the run, not fed from attendance. */
const MANUAL = ["datedManual", "undatedManual"] as const;
const PEOPLE = [...FED, ...MANUAL] as const;
type Key = (typeof PEOPLE)[number];

let t: TestDb;
let p: PayrollHttp<Key>;
let runId: string;
const api = "/api/v1/payroll";
const claim: Record<Key, string> = {} as Record<Key, string>;

/** The employee's pay is `before` until `from`, and what it was seeded as (S$2,600.00 a month) after. */
async function paidBefore(key: Key, from: string, before: { payBasis: "monthly" | "hourly"; amountCents: number }) {
  const [current] = await t.db
    .select()
    .from(compensationRecords)
    .where(eq(compensationRecords.employeeId, p.co.e[key]));
  if (!current) throw new Error("no pay record");
  await t.db
    .update(compensationRecords)
    .set({ ...before, effectiveTo: from })
    .where(eq(compensationRecords.id, current.id));
  await t.db
    .insert(compensationRecords)
    .values({ ...current, id: p.co.h.deps.ids.newId(), effectiveFrom: from, effectiveTo: null });
}

async function employmentBefore(
  key: Key,
  from: string,
  before: Partial<{ eaCovered: boolean; isManagerOrExecutive: boolean }>,
) {
  const [current] = await t.db.select().from(employmentRecords).where(eq(employmentRecords.employeeId, p.co.e[key]));
  if (!current) throw new Error("no employment record");
  await t.db
    .update(employmentRecords)
    .set({ ...before, effectiveTo: from })
    .where(eq(employmentRecords.id, current.id));
  await t.db
    .insert(employmentRecords)
    .values({ ...current, id: p.co.h.deps.ids.newId(), effectiveFrom: from, effectiveTo: null });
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
  const member = await seedMember(p.co.h.deps, p.co.h.orgId, { employeeId: p.co.e.salaryFalls });
  // Each worked 2 h on 15 October 2026 and was approved after the October run: paid in November.
  const approved = async (key: Key, statutory: boolean) => {
    claim[key] = p.co.h.deps.ids.newId();
    await t.db.insert(overtimeClaims).values({
      id: claim[key],
      orgId: p.co.h.orgId,
      employeeId: p.co.e[key],
      workDate: "2026-10-15",
      computedMinutes: 120,
      claimedMinutes: 120,
      approvedMinutes: 120,
      statutory,
      status: "approved",
      createdByMembershipId: member.membershipId,
    });
  };
  // S$3,000 in October is above the S$2,600 Part 4 ceiling, so contractual; S$2,600 in November.
  await paidBefore("salaryFalls", "2026-11-01", { payBasis: "monthly", amountCents: 300_000 });
  await approved("salaryFalls", false);
  // S$2,600 in October is covered; S$3,000 from November.
  await t.db
    .update(compensationRecords)
    .set({ amountCents: 300_000 })
    .where(eq(compensationRecords.employeeId, p.co.e.salaryRises));
  await paidBefore("salaryRises", "2026-11-01", { payBasis: "monthly", amountCents: 260_000 });
  await approved("salaryRises", true);
  // Not covered by the Employment Act at all.
  await t.db
    .update(employmentRecords)
    .set({ eaCovered: false })
    .where(eq(employmentRecords.employeeId, p.co.e.outsideAct));
  await approved("outsideAct", false);
  // Promoted to manager on 1 November: Part 4 overtime in October.
  await t.db
    .update(employmentRecords)
    .set({ isManagerOrExecutive: true })
    .where(eq(employmentRecords.employeeId, p.co.e.madeManager));
  await employmentBefore("madeManager", "2026-11-01", { isManagerOrExecutive: false });
  await approved("madeManager", true);
  // A manager in October, no longer one in November: contractual overtime.
  await employmentBefore("wasManager", "2026-11-01", { isManagerOrExecutive: true });
  await approved("wasManager", false);
  // Paid by the hour in October (S$13 an hour is within Part 4), monthly in November.
  await paidBefore("wasHourly", "2026-11-01", { payBasis: "hourly", amountCents: 1_300 });
  await approved("wasHourly", true);
  // Contractual, with the amount entered on the run.
  await t.db
    .update(compensationRecords)
    .set({ amountCents: 300_000 })
    .where(eq(compensationRecords.employeeId, p.co.e.entered));
  await approved("entered", false);

  // The first pay record starts in November: nothing says what October pay was.
  await t.db
    .update(compensationRecords)
    .set({ effectiveFrom: "2026-11-01" })
    .where(eq(compensationRecords.employeeId, p.co.e.firstPayLater));
  await approved("firstPayLater", true);
  // S$3,000 in October, S$2,600 in November, with the overtime typed in on the run.
  await paidBefore("datedManual", "2026-11-01", { payBasis: "monthly", amountCents: 300_000 });
  await paidBefore("undatedManual", "2026-11-01", { payBasis: "monthly", amountCents: 300_000 });

  runId = (
    await p.ok<{ id: string }>(
      p.admin.post(`${api}/runs`, { kind: "regular", month: "2026-11", payDate: "2026-11-28" }),
      201,
    )
  ).id;
  await p.ok(
    p.admin.post(`${api}/runs/${runId}/items`, {
      employeeId: p.co.e.entered,
      kind: "overtime",
      label: "Contractual OT",
      minutes: 120,
      amountCents: 7_500,
      overtimeSourceId: claim.entered,
    }),
    201,
  );
  const manual = (key: Key, body: Record<string, unknown>) =>
    p.ok(p.admin.post(`${api}/runs/${runId}/items`, { employeeId: p.co.e[key], kind: "overtime", ...body }), 201);
  await manual("datedManual", {
    label: "October OT",
    minutes: 120,
    periodStart: "2026-10-15",
    periodEnd: "2026-10-15",
  });
  await manual("undatedManual", { label: "OT", minutes: 120 });
  await p.ok(p.admin.post(`${api}/runs/${runId}/compute`));
});
afterAll(() => t.close());

async function slip(key: Key) {
  return p.ok<{
    input: PayInput;
    result: PayResult;
  }>(p.admin.get(`${api}/runs/${runId}/employees/${p.co.e[key]}`));
}
const blocking = (r: PayResult) => r.issues.filter((i) => i.severity === "blocking").map((i) => i.code);
const otCents = (r: PayResult) => r.totals.overtimeCents;

describe("late approved overtime keeps the classification and pay of the day it was worked", () => {
  it("contractual overtime from a S$3,000 October does not become statutory because November pay is S$2,600", async () => {
    const { result } = await slip("salaryFalls");
    expect(blocking(result)).toEqual(["OT_NOT_STATUTORY"]);
    expect(otCents(result)).toBe(0);
  });

  it("statutory overtime from a S$2,600 October is paid at S$40.80 although November pay is S$3,000", async () => {
    const { result } = await slip("salaryRises");
    expect(blocking(result)).toEqual([]);
    expect(otCents(result)).toBe(4_080);
  });

  it("an employee outside the Employment Act gets no automatic overtime", async () => {
    const { result } = await slip("outsideAct");
    expect(blocking(result)).toEqual(["OT_NOT_STATUTORY"]);
    expect(otCents(result)).toBe(0);
  });

  it("follows the manager or executive status of the day worked, in both directions", async () => {
    const promoted = await slip("madeManager");
    expect(blocking(promoted.result)).toEqual([]);
    expect(otCents(promoted.result)).toBe(4_080);
    const demoted = await slip("wasManager");
    expect(blocking(demoted.result)).toEqual(["OT_NOT_STATUTORY"]);
    expect(otCents(demoted.result)).toBe(0);
  });

  it("asks for an amount when October pay was hourly, even though November pay is monthly", async () => {
    const { result } = await slip("wasHourly");
    expect(blocking(result)).toEqual(["OT_AMOUNT_REQUIRED"]);
    expect(otCents(result)).toBe(0);
  });

  it("an amount entered on the run is paid as entered", async () => {
    const { result } = await slip("entered");
    expect(blocking(result)).toEqual([]);
    expect(otCents(result)).toBe(7_500);
  });

  it("asks for an amount when no pay record covers the day, rather than using one from another date", async () => {
    const { result, input } = await slip("firstPayLater");
    expect(blocking(result)).toEqual(["OT_AMOUNT_REQUIRED"]);
    expect(otCents(result)).toBe(0);
    expect(result.issues.find((i) => i.code === "OT_AMOUNT_REQUIRED")?.message).toContain("15 Oct 2026");
    expect(input.items.find((i) => i.id === `attendance:${claim.firstPayLater}`)?.overtimeBasis).toMatchObject({
      payBasis: null,
      monthlyBasicCents: null,
    });
  });

  it("overtime typed in with its dates is priced on the day it was worked too", async () => {
    // S$3,000 on 15 October is above the Part 4 ceiling, whatever November pay is.
    const { result, input } = await slip("datedManual");
    expect(blocking(result)).toEqual(["OT_NOT_STATUTORY"]);
    expect(otCents(result)).toBe(0);
    const item = input.items.find((i) => i.kind === "overtime");
    expect(item?.source).toBe("manual");
    expect(item?.overtimeBasis).toMatchObject({ workDate: "2026-10-15", statutory: null, monthlyBasicCents: 300_000 });
  });

  it("overtime typed in without dates is the run's own period, priced on the pay at its end", async () => {
    const { result, input } = await slip("undatedManual");
    expect(blocking(result)).toEqual([]);
    expect(otCents(result)).toBe(4_080);
    expect(input.items.find((i) => i.kind === "overtime")).not.toHaveProperty("overtimeBasis");
  });

  it("snapshots the basis on the item, and replaying the stored snapshot gives the stored result", async () => {
    for (const key of FED) {
      const { input, result } = await slip(key);
      const item = input.items.find((i) => i.id === `attendance:${claim[key]}`);
      expect(item?.overtimeBasis, key).toMatchObject({ workDate: "2026-10-15" });
      expect(canonicalJson(computeEmployeePay(input)), key).toBe(canonicalJson(result));
    }
    const { input } = await slip("salaryFalls");
    expect(input.items.find((i) => i.id === `attendance:${claim.salaryFalls}`)?.overtimeBasis).toEqual({
      workDate: "2026-10-15",
      statutory: false,
      payBasis: "monthly",
      monthlyBasicCents: 300_000,
      isWorkman: false,
      isManagerOrExecutive: false,
      eaCovered: true,
    });
  });

  it("recomputing the run again changes nothing", async () => {
    const before = await Promise.all(PEOPLE.map(async (k) => canonicalJson((await slip(k)).result)));
    await p.ok(p.admin.post(`${api}/runs/${runId}/compute`));
    const after = await Promise.all(PEOPLE.map(async (k) => canonicalJson((await slip(k)).result)));
    expect(after).toEqual(before);
    const [row] = await t.db
      .select({ id: overtimeClaims.id })
      .from(overtimeClaims)
      .where(and(eq(overtimeClaims.orgId, p.co.h.orgId), eq(overtimeClaims.id, claim.entered)));
    expect(row?.id).toBe(claim.entered);
  });
});
