import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ClaimsWorld, createClaimsWorld, decide, json, line, managerOnlyPolicy } from "../../testing/claims.ts";
import { claimLines, claims, claimTypes } from "../db/schema/claims.ts";
import { assertWithinCaps, claimCapUsage, usageForTypes } from "./caps.ts";

/**
 * Loading eligible claim types must cost a bounded number of queries however many capped types an
 * organisation has (it used to run two aggregate queries per monthly or yearly capped type), and
 * the batched cap figures must equal an independent recount of the employee's claim lines.
 */

type Cap = {
  typeId: string;
  period: string;
  periodLabel: string;
  capCents: number;
  usedCents: number;
  pendingCents: number;
  remainingCents: number;
} | null;

/** Counts every statement PGlite receives while `fn` runs. */
async function countQueries(world: ClaimsWorld, fn: () => Promise<unknown>): Promise<number> {
  const pg = world.t.pglite as unknown as Record<string, (...args: unknown[]) => unknown>;
  const originals = new Map<string, (...args: unknown[]) => unknown>();
  let n = 0;
  for (const name of ["query", "exec"]) {
    const original = pg[name] as (...args: unknown[]) => unknown;
    originals.set(name, original);
    pg[name] = (...args: unknown[]) => {
      n++;
      return original.apply(world.t.pglite, args);
    };
  }
  try {
    await fn();
  } finally {
    for (const [name, original] of originals) pg[name] = original;
  }
  return n;
}

describe("eligible claim types: query cost", () => {
  it("runs the same number of queries for 0, 1, 10 and 50 capped types", async () => {
    const counts: Record<number, number> = {};
    for (const n of [0, 1, 10, 50]) {
      const world = await createClaimsWorld({ now: "2026-10-31T02:00:00.000Z" });
      try {
        // Alternate monthly and yearly caps: each used to cost two aggregate queries.
        for (let i = 0; i < n; i++) {
          await world.type({
            code: `CAP${String(i).padStart(2, "0")}`,
            name: `Capped ${String(i).padStart(2, "0")}`,
            capCents: 50_000,
            capPeriod: i % 2 === 0 ? "monthly" : "yearly",
          });
        }
        const staff = await world.as("staff");
        await staff.get("/api/v1/claims/eligible-types?date=2026-10-31"); // sign in, warm caches
        counts[n] = await countQueries(world, async () => {
          const res = await staff.get("/api/v1/claims/eligible-types?date=2026-10-31");
          expect(res.status).toBe(200);
          expect((await json(res)).items).toHaveLength(n);
        });
      } finally {
        await world.t.close();
      }
    }
    // One aggregate serves every capped type: any number of them costs a single query more than none.
    expect(counts[1]).toBe((counts[0] as number) + 1);
    expect(counts[10]).toBe(counts[1]);
    expect(counts[50]).toBe(counts[1]);
  });
});

describe("cap figures", () => {
  let w: ClaimsWorld;
  let monthly: string;
  let yearly: string;
  let perClaim: string;
  let open: string;
  beforeEach(async () => {
    w = await createClaimsWorld({ now: "2026-10-31T02:00:00.000Z" });
    await managerOnlyPolicy(w);
    monthly = await w.type({ code: "MEALS", name: "Meals", capCents: 10_000, capPeriod: "monthly" });
    yearly = await w.type({ code: "DENTAL", name: "Dental", capCents: 30_000, capPeriod: "yearly" });
    perClaim = await w.type({ code: "TAXI", name: "Taxi", capCents: 5000, capPeriod: "per_claim" });
    open = await w.type({ code: "OTHER", name: "Other" });
  });
  afterEach(() => w.t.close());

  const submit = async (lines: unknown[], who: "staff" | "other" = "staff") => {
    const res = await (await w.as(who)).post("/api/v1/claims", { lines, submit: true });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await json(res)).id as string;
  };

  /** Claims for staff in every status, across months and years; and for `other`, who must never count. */
  const seedHistory = async () => {
    // Early January: a claim for the last days of 2025 and one for the first days of 2026, both approved.
    w.clock.set("2026-01-05T02:00:00.000Z");
    const lastYear = await submit([line(yearly, { amountMinor: 2500, expenseDate: "2025-12-31" })]);
    expect((await decide(w, "manager", lastYear, "approve")).status).toBe(200);
    const newYear = await submit([line(yearly, { amountMinor: 1000, expenseDate: "2026-01-01" })]);
    expect((await decide(w, "manager", newYear, "approve")).status).toBe(200);
    w.clock.set("2026-10-31T02:00:00.000Z");
    const approved = await submit([line(monthly, { amountMinor: 2000, expenseDate: "2026-10-05" })]);
    expect((await decide(w, "manager", approved, "approve")).status).toBe(200);
    const toPay = await submit([
      line(monthly, { amountMinor: 1500, expenseDate: "2026-10-20" }),
      line(yearly, { amountMinor: 7000, expenseDate: "2026-08-20" }),
    ]);
    expect((await decide(w, "manager", toPay, "approve")).status).toBe(200);
    const paid = await (await w.as("payroll")).post("/api/v1/claims/mark-paid", {
      claimIds: [toPay],
      paidOn: "2026-10-31",
      reference: "FAST",
    });
    expect(paid.status).toBe(200);
    await submit([
      line(monthly, { amountMinor: 900, expenseDate: "2026-10-28" }),
      line(yearly, { amountMinor: 4000, expenseDate: "2026-09-01" }),
      line(open, { amountMinor: 123 }),
    ]);
    await submit([line(monthly, { amountMinor: 800, expenseDate: "2026-09-29" })]);
    const rejected = await submit([line(monthly, { amountMinor: 3000, expenseDate: "2026-10-10" })]);
    expect((await decide(w, "manager", rejected, "reject", "No")).status).toBe(200);
    // A draft counts for nothing.
    const draft = await (await w.as("staff")).post("/api/v1/claims", {
      lines: [line(monthly, { amountMinor: 1100, expenseDate: "2026-10-12" })],
    });
    expect(draft.status).toBe(201);
    const others = await submit([line(monthly, { amountMinor: 9000 })], "other");
    expect((await decide(w, "manager", others, "approve")).status).toBe(200);
  };

  /** What the cap figures must be, recounted from every line the employee has (not from the SQL under test). */
  const recount = async (typeId: string, date: string, exclude: string | null = null) => {
    const [type] = await w.deps.db.select().from(claimTypes).where(eq(claimTypes.id, typeId));
    if (!type || type.capPeriod === "none" || type.capCents === null) return null;
    if (type.capPeriod === "per_claim") return { usedCents: 0, pendingCents: 0, remainingCents: type.capCents };
    const rows = await w.deps.db
      .select({ cents: claimLines.sgdCents, on: claimLines.expenseDate, status: claims.status, id: claims.id })
      .from(claimLines)
      .innerJoin(claims, and(eq(claims.orgId, claimLines.orgId), eq(claims.id, claimLines.claimId)))
      .where(and(eq(claimLines.claimTypeId, typeId), eq(claims.employeeId, w.emp.staff)));
    const prefix = date.slice(0, type.capPeriod === "yearly" ? 4 : 7);
    const sum = (statuses: string[]) =>
      rows
        .filter((r) => r.on.startsWith(prefix) && statuses.includes(r.status) && r.id !== exclude)
        .reduce((s, r) => s + r.cents, 0);
    const usedCents = sum(["approved", "paid"]);
    const pendingCents = sum(["submitted"]);
    return { usedCents, pendingCents, remainingCents: Math.max(0, type.capCents - usedCents - pendingCents) };
  };

  const eligible = async (date: string, exclude?: string) => {
    const res = await (await w.as("staff")).get(
      `/api/v1/claims/eligible-types?date=${date}${exclude ? `&excludeClaimId=${exclude}` : ""}`,
    );
    expect(res.status).toBe(200);
    const items = (await json(res)).items as { id: string; code: string; cap: Cap }[];
    return new Map(items.map((i) => [i.code, i]));
  };

  it("eligible-types equals an independent recount for monthly, yearly, per-claim and uncapped types", async () => {
    await seedHistory();
    const ids: Record<string, string> = { MEALS: monthly, DENTAL: yearly, TAXI: perClaim, OTHER: open };
    for (const date of ["2026-10-31", "2026-10-01", "2026-09-10", "2026-03-31", "2027-01-02", "2025-12-30"]) {
      const items = await eligible(date);
      expect([...items.keys()].sort()).toEqual(["DENTAL", "MEALS", "OTHER", "TAXI"]);
      expect(items.get("OTHER")?.cap).toBeNull();
      for (const code of ["MEALS", "DENTAL", "TAXI"]) {
        expect(items.get(code)?.cap, `${code} on ${date}`).toMatchObject(
          (await recount(ids[code] as string, date)) as object,
        );
      }
    }
    // Spot checks of the recount itself, so a wrong oracle can't pass quietly.
    const oct = await eligible("2026-10-31");
    expect(oct.get("MEALS")?.cap).toMatchObject({
      period: "monthly",
      periodLabel: "October 2026",
      usedCents: 3500,
      pendingCents: 900,
      remainingCents: 5600,
    });
    expect(oct.get("DENTAL")?.cap).toMatchObject({
      period: "yearly",
      periodLabel: "2026",
      usedCents: 8000,
      pendingCents: 4000,
      remainingCents: 18_000,
    });
    expect(oct.get("TAXI")?.cap).toMatchObject({ period: "per_claim", periodLabel: "per claim", remainingCents: 5000 });
  });

  it("leaves out the claim being edited (excludeClaimId)", async () => {
    await seedHistory();
    const pending = await submit([line(monthly, { amountMinor: 700, expenseDate: "2026-10-14" })]);
    expect((await eligible("2026-10-31")).get("MEALS")?.cap).toMatchObject({ pendingCents: 1600 });
    const without = await eligible("2026-10-31", pending);
    expect(without.get("MEALS")?.cap).toMatchObject({ pendingCents: 900 });
    expect(without.get("MEALS")?.cap).toMatchObject(
      await recount(monthly, "2026-10-31", pending).then((r) => r as object),
    );
  });

  it("claimCapUsage gives each (type, period) group its own figures in one query", async () => {
    await seedHistory();
    const types = new Map((await w.deps.db.select().from(claimTypes)).map((t) => [t.id, t]));
    // One claim whose lines touch two months of the monthly type, the yearly type in two years, a
    // per-claim type and an uncapped one.
    const lines = [
      { index: 0, claimTypeId: monthly, expenseDate: "2026-10-30", sgdCents: 100 },
      { index: 1, claimTypeId: monthly, expenseDate: "2026-09-02", sgdCents: 200 },
      { index: 2, claimTypeId: monthly, expenseDate: "2026-10-02", sgdCents: 300 },
      { index: 3, claimTypeId: yearly, expenseDate: "2026-02-01", sgdCents: 400 },
      { index: 4, claimTypeId: yearly, expenseDate: "2025-12-31", sgdCents: 500 },
      { index: 5, claimTypeId: perClaim, expenseDate: "2026-10-30", sgdCents: 600 },
      { index: 6, claimTypeId: open, expenseDate: "2026-10-30", sgdCents: 700 },
    ];
    const input = { orgId: w.orgId, employeeId: w.emp.staff, claimId: w.deps.ids.newId(), lines, types };
    const usage = await claimCapUsage(w.deps.db, input);
    expect(usage.map((u) => `${u.typeCode}:${u.periodLabel}:${u.claimCents}`).sort()).toEqual([
      "DENTAL:2025:500",
      "DENTAL:2026:400",
      "MEALS:October 2026:400",
      "MEALS:September 2026:200",
      "TAXI:per claim:600",
    ]);
    const sampleDate: Record<string, string> = {
      "DENTAL:2025": "2025-12-31",
      "DENTAL:2026": "2026-02-01",
      "MEALS:October 2026": "2026-10-30",
      "MEALS:September 2026": "2026-09-02",
      "TAXI:per claim": "2026-10-30",
    };
    for (const u of usage) {
      expect({ usedCents: u.usedCents, pendingCents: u.pendingCents, remainingCents: u.remainingCents }).toEqual(
        await recount(u.typeId, sampleDate[`${u.typeCode}:${u.periodLabel}`] as string),
      );
    }
    expect(usage.find((u) => u.typeCode === "DENTAL" && u.periodLabel === "2025")).toMatchObject({
      usedCents: 2500,
      pendingCents: 0,
    });
    // Five groups, one aggregate query (it used to be two per group).
    expect(await countQueries(w, () => claimCapUsage(w.deps.db, input))).toBe(1);
  });

  it("usageForTypes answers in the order asked, null for a type without a cap, and runs no query when nothing is capped", async () => {
    await seedHistory();
    const rows = await w.deps.db.select().from(claimTypes);
    const byCode = (code: string) => rows.find((t) => t.code === code) as (typeof rows)[number];
    const ask = (items: { type: (typeof rows)[number]; date: string }[]) =>
      usageForTypes(w.deps.db, { orgId: w.orgId, employeeId: w.emp.staff, items, excludeClaimId: null });
    const result = await ask([
      { type: byCode("OTHER"), date: "2026-10-31" },
      { type: byCode("DENTAL"), date: "2026-10-31" },
      { type: byCode("MEALS"), date: "2026-10-31" },
      { type: byCode("MEALS"), date: "2026-09-30" },
    ]);
    expect(result.map((r) => r && `${r.typeCode}:${r.periodLabel}:${r.usedCents}:${r.pendingCents}`)).toEqual([
      null,
      "DENTAL:2026:8000:4000",
      "MEALS:October 2026:3500:900",
      "MEALS:September 2026:0:800",
    ]);
    expect(await countQueries(w, () => ask([{ type: byCode("OTHER"), date: "2026-10-31" }]))).toBe(0);
    expect(await countQueries(w, () => ask([{ type: byCode("TAXI"), date: "2026-10-31" }]))).toBe(0);
  });

  it("counts the period the caller asked for even when the type's cap period changed after the row was read", async () => {
    await seedHistory();
    // The caller holds a monthly row; HR switches the type to yearly before the usage is read.
    const [stale] = await w.deps.db.select().from(claimTypes).where(eq(claimTypes.id, monthly));
    expect(stale?.capPeriod).toBe("monthly");
    await w.deps.db.update(claimTypes).set({ capPeriod: "yearly" }).where(eq(claimTypes.id, monthly));
    const [usage] = await usageForTypes(w.deps.db, {
      orgId: w.orgId,
      employeeId: w.emp.staff,
      items: [{ type: stale as NonNullable<typeof stale>, date: "2026-10-31" }],
      excludeClaimId: null,
    });
    expect(usage).toMatchObject({ period: "monthly", periodLabel: "October 2026", usedCents: 3500, pendingCents: 900 });
    // So a further S$60 is still stopped: S$35 approved + S$9 waiting + S$60 is over the S$100 cap.
    const capUsage = await claimCapUsage(w.deps.db, {
      orgId: w.orgId,
      employeeId: w.emp.staff,
      claimId: w.deps.ids.newId(),
      lines: [{ index: 0, claimTypeId: monthly, expenseDate: "2026-10-31", sgdCents: 6000 }],
      types: new Map([[monthly, stale as NonNullable<typeof stale>]]),
    });
    expect(() => assertWithinCaps(capUsage, "submit")).toThrowError(/cap of S\$100\.00/);
  });

  it("does not depend on the database's DateStyle", async () => {
    await seedHistory();
    const rows = await w.deps.db.select().from(claimTypes);
    const byCode = (code: string) => rows.find((t) => t.code === code) as (typeof rows)[number];
    const ask = () =>
      usageForTypes(w.deps.db, {
        orgId: w.orgId,
        employeeId: w.emp.staff,
        items: [
          { type: byCode("MEALS"), date: "2026-10-31" },
          { type: byCode("DENTAL"), date: "2026-10-31" },
        ],
        excludeClaimId: null,
      });
    const figures = async () => (await ask()).map((u) => u && [u.usedCents, u.pendingCents]);
    expect(await figures()).toEqual([
      [3500, 900],
      [8000, 4000],
    ]);
    await w.t.pglite.exec("SET DateStyle = 'SQL, DMY'");
    try {
      expect(await figures()).toEqual([
        [3500, 900],
        [8000, 4000],
      ]);
    } finally {
      await w.t.pglite.exec("SET DateStyle = 'ISO, MDY'");
    }
  });
});
