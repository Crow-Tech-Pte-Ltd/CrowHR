import { describe, expect, it } from "vitest";
import { canonicalHash, canonicalJson } from "./canonical.ts";
import { computeEmployeePay } from "./compute.ts";
import fixture from "./fixtures/overtime-stored-baab9025.json" with { type: "json" };
import type { PayInput, PayResult } from "./types.ts";

/**
 * Payslips stored before overtime was priced on the day it was worked. The fixture is two stored
 * snapshots (input, result and their hashes) taken from a November 2026 run computed by commit
 * baab9025, before `overtimeBasis` and `eaCovered` existed in a snapshot: late fed overtime, a dated
 * and an undated manual item priced on the pay at the end of the period, and an undated item
 * blocked for pay above the Part 4 ceiling. Replaying a stored snapshot must give the stored result
 * byte for byte, whatever the engine learned since, or old payslips and their IR8A figures move.
 */
const slips = fixture.slips as unknown as Record<
  string,
  { input: PayInput; result: PayResult; inputHash: string; resultHash: string }
>;

describe("replaying snapshots stored before overtime was priced on the day worked", () => {
  for (const [name, stored] of Object.entries(slips)) {
    it(`employee ${name}: same result and same hashes`, async () => {
      const replayed = computeEmployeePay(structuredClone(stored.input));
      expect(canonicalJson(replayed)).toBe(canonicalJson(stored.result));
      expect(await canonicalHash(replayed)).toBe(stored.resultHash);
      expect(await canonicalHash(stored.input)).toBe(stored.inputHash);
    });
  }

  it("the fixture is what it claims to be: no basis anywhere, the figures of the old pricing", () => {
    for (const stored of Object.values(slips)) {
      expect(stored.input.items.some((i) => "overtimeBasis" in i)).toBe(false);
      expect("eaCovered" in stored.input.employee).toBe(false);
    }
    expect(slips.A?.result.totals.overtimeCents).toBe(7_140);
    expect(slips.B?.result.issues.map((i) => i.code)).toContain("OT_NOT_STATUTORY");
  });
});
