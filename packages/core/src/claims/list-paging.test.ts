import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ClaimsWorld, createClaimsWorld, json } from "../../testing/claims.ts";
import { claims } from "../db/schema/claims.ts";
import { listClaims } from "./service.ts";

/**
 * Claim lists (My claims, All claims) page with limit/offset, so every sort needs a unique last key:
 * with many claims tied on the sort column (one batch import, one approval run, the same total) a
 * page could repeat a claim that the previous page showed and skip another.
 */
describe("claim lists page through tied rows exactly once", () => {
  let w: ClaimsWorld;
  beforeEach(async () => {
    w = await createClaimsWorld({ now: "2026-10-31T02:00:00.000Z" });
  });
  afterEach(() => w.t.close());

  const SORTS = ["createdAt", "submittedAt", "approvedOn", "totalCents", "claimNumber"] as const;
  const TOTAL = 151;
  const STAMPS = 22;

  /** 151 claims for staff and Siti on 22 shared timestamps, two totals, two approval dates; some drafts without a number. */
  const seed = async () => {
    const rows = Array.from({ length: TOTAL }, (_, i) => {
      const draft = i % 9 === 0;
      const mine = i % 3 !== 0;
      const stamp = new Date(Date.UTC(2026, 9, 1 + (i % STAMPS), 2, 0, 0));
      const who = mine ? "staff" : "other";
      return {
        id: w.deps.ids.newId(),
        orgId: w.orgId,
        employeeId: mine ? w.emp.staff : w.emp.other,
        claimNumber: draft ? null : `C-${String(i + 1).padStart(4, "0")}`,
        status: draft ? ("draft" as const) : i % 2 ? ("approved" as const) : ("submitted" as const),
        totalCents: i % 2 ? 1000 : 2000,
        createdByMembershipId: w.m[who].membershipId,
        createdAt: stamp,
        updatedAt: stamp,
        submittedAt: draft ? null : stamp,
        approvedOn: !draft && i % 2 ? (i % 4 === 1 ? "2026-10-20" : "2026-10-21") : null,
      };
    });
    await w.deps.db.insert(claims).values(rows);
    return rows;
  };

  /** Every id of the list, page by page. */
  const pageThrough = async (who: "staff" | "owner", sort: string, mine: boolean) => {
    const pageSize = 10;
    const seen: string[] = [];
    let total = 0;
    for (let page = 1; page <= Math.ceil(TOTAL / pageSize) + 1; page++) {
      const res = await listClaims(w.deps, w.actor(who), { page, pageSize, sort, mine });
      total = res.total;
      seen.push(...res.items.map((i) => i.id));
      if (res.items.length < pageSize) break;
    }
    return { seen, total };
  };

  for (const [scope, who, mine] of [
    ["My claims", "staff", true],
    ["All claims", "owner", false],
  ] as const) {
    it(`${scope}: every sort, both directions, lists each claim once and in a stable order`, async () => {
      const rows = await seed();
      // My claims: the employee's own, drafts included. All claims: everyone's except others' drafts.
      const expected = rows
        .filter((r) => (mine ? r.employeeId === w.emp.staff : r.status !== "draft"))
        .map((r) => r.id)
        .sort();
      expect(expected.length).toBeGreaterThan(80);
      for (const sort of SORTS) {
        for (const dir of ["", "-"]) {
          const first = await pageThrough(who, `${dir}${sort}`, mine);
          expect(first.total, `${dir}${sort}`).toBe(expected.length);
          expect(new Set(first.seen).size, `${dir}${sort} repeats a claim`).toBe(first.seen.length);
          expect([...first.seen].sort(), `${dir}${sort} skips a claim`).toEqual(expected);
          // The same request twice gives the same order.
          expect((await pageThrough(who, `${dir}${sort}`, mine)).seen, `${dir}${sort} order`).toEqual(first.seen);
        }
      }
    });
  }

  it("the routes page the same way (default sort)", async () => {
    const rows = await seed();
    for (const [who, mine, expectedCount] of [
      ["staff", true, rows.filter((r) => r.employeeId === w.emp.staff).length],
      ["owner", false, rows.filter((r) => r.status !== "draft").length],
    ] as const) {
      const client = await w.as(who);
      const seen: string[] = [];
      for (let page = 1; page <= 20; page++) {
        const body = await json(await client.get(`/api/v1/claims?mine=${mine}&page=${page}&pageSize=25`));
        expect(body.total).toBe(expectedCount);
        seen.push(...body.items.map((i: { id: string }) => i.id));
        if (body.items.length < 25) break;
      }
      expect(seen).toHaveLength(expectedCount);
      expect(new Set(seen).size).toBe(expectedCount);
    }
  });
});
