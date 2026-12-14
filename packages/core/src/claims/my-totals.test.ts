import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ClaimsWorld, createClaimsWorld, decide, json, line, managerOnlyPolicy } from "../../testing/claims.ts";
import { claims } from "../db/schema/claims.ts";

/**
 * "Paid this year" on the employee's claims strip (`GET /claims/me/totals`): claims paid on a date
 * in the Singapore calendar year of today. A payment scheduled for next January (dated up to 31
 * days ahead) belongs to next year, so it must not show in this year's total.
 */
describe("my claim totals: paid this year", () => {
  let w: ClaimsWorld;
  let type: string;
  beforeEach(async () => {
    w = await createClaimsWorld({ now: "2026-12-20T02:00:00.000Z" });
    type = await w.type({ code: "TRANSPORT", name: "Transport" });
    await managerOnlyPolicy(w);
  });
  afterEach(() => w.t.close());

  /** An approved claim for the staff member, marked paid outside payroll on `paidOn`. */
  const paidClaim = async (amountMinor: number, paidOn: string) => {
    const created = await json(
      await (await w.as("staff")).post("/api/v1/claims", {
        lines: [line(type, { amountMinor, expenseDate: "2026-12-18" })],
        submit: true,
      }),
    );
    expect((await decide(w, "manager", created.id, "approve")).status).toBe(200);
    const res = await (await w.as("payroll")).post("/api/v1/claims/mark-paid", {
      claimIds: [created.id],
      paidOn,
      reference: "FAST",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return created.id as string;
  };
  const paidThisYear = async () =>
    (await json(await (await w.as("staff")).get("/api/v1/claims/me/totals"))).paidThisYearCents as number;

  it("leaves out a payment scheduled for next January", async () => {
    await paidClaim(1850, "2027-01-02");
    expect(await paidThisYear()).toBe(0);
    await paidClaim(2000, "2026-12-21");
    // Only the payment dated this year counts.
    expect(await paidThisYear()).toBe(2000);
  });

  it("counts 1 January and 31 December of the year, and nothing before or after", async () => {
    await paidClaim(1000, "2026-12-31");
    await paidClaim(500, "2027-01-01");
    // A payment can't be dated before the claim was approved through the API: set these two directly.
    const lastYear = await paidClaim(300, "2026-12-20");
    const firstDay = await paidClaim(200, "2026-12-20");
    await w.deps.db.update(claims).set({ paidOn: "2025-12-31" }).where(eq(claims.id, lastYear));
    await w.deps.db.update(claims).set({ paidOn: "2026-01-01" }).where(eq(claims.id, firstDay));
    // 2026: 31 Dec (S$10) and 1 Jan (S$2) count; 31 Dec 2025 and 1 Jan 2027 don't.
    expect(await paidThisYear()).toBe(1200);
  });

  it("rolls over at midnight in Singapore, not UTC", async () => {
    await paidClaim(1850, "2027-01-02");
    await paidClaim(1000, "2026-12-31");
    // 23:59:59 on 31 December in Singapore (15:59:59 UTC): still 2026.
    w.clock.set("2026-12-31T15:59:59.000Z");
    expect(await paidThisYear()).toBe(1000);
    // Midnight in Singapore (16:00 UTC): it is 2027, so the January payment counts and December's doesn't.
    w.clock.set("2026-12-31T16:00:00.000Z");
    expect(await paidThisYear()).toBe(1850);
  });
});
