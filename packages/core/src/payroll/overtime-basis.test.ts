import { describe, expect, it } from "vitest";
import { overtimeBasisOn, versionOn } from "./overtime-basis.ts";

const job = (
  effectiveFrom: string,
  effectiveTo: string | null,
  over: Partial<{ eaCovered: boolean; isWorkman: boolean; isManagerOrExecutive: boolean }> = {},
) => ({
  effectiveFrom,
  effectiveTo,
  eaCovered: true,
  isWorkman: false,
  isManagerOrExecutive: false,
  ...over,
});
const pay = (
  effectiveFrom: string,
  effectiveTo: string | null,
  payBasis: "monthly" | "hourly",
  amountCents: number,
) => ({
  effectiveFrom,
  effectiveTo,
  payBasis,
  amountCents,
});

describe("versionOn", () => {
  const rows = [
    { effectiveFrom: "2026-03-01", effectiveTo: "2026-06-01", n: 2 },
    { effectiveFrom: "2026-01-01", effectiveTo: "2026-03-01", n: 1 },
    { effectiveFrom: "2026-08-01", effectiveTo: null, n: 3 },
  ];
  it("takes the version in force, whichever order the rows come in; the end date is exclusive", () => {
    expect(versionOn(rows, "2026-02-28")?.n).toBe(1);
    expect(versionOn(rows, "2026-03-01")?.n).toBe(2);
    expect(versionOn(rows, "2027-01-01")?.n).toBe(3);
  });
  it("is null when nothing covers the date: not the first version, not the latest", () => {
    expect(versionOn(rows, "2025-12-31")).toBeNull();
    expect(versionOn(rows, "2026-07-15")).toBeNull();
    expect(versionOn([], "2026-10-15")).toBeNull();
  });
});

describe("overtimeBasisOn", () => {
  it("reads the pay and role of the work date, not the latest", () => {
    const basis = overtimeBasisOn(
      [pay("2020-01-01", "2026-11-01", "monthly", 300_000), pay("2026-11-01", null, "monthly", 260_000)],
      [job("2020-01-01", "2026-11-01", { isManagerOrExecutive: true }), job("2026-11-01", null, { isWorkman: true })],
      "2026-10-15",
      false,
    );
    expect(basis).toEqual({
      workDate: "2026-10-15",
      statutory: false,
      payBasis: "monthly",
      monthlyBasicCents: 300_000,
      isWorkman: false,
      isManagerOrExecutive: true,
      eaCovered: true,
    });
  });

  it("has no monthly basic on an hourly day", () => {
    const basis = overtimeBasisOn(
      [pay("2020-01-01", null, "hourly", 1_300)],
      [job("2020-01-01", null)],
      "2026-10-15",
      null,
    );
    expect(basis).toMatchObject({ payBasis: "hourly", monthlyBasicCents: null, statutory: null });
  });

  it("has no pay basis when no pay record covers the day, even if a later one exists", () => {
    const basis = overtimeBasisOn(
      [pay("2026-11-01", null, "monthly", 260_000)],
      [job("2020-01-01", null)],
      "2026-10-15",
      true,
    );
    expect(basis).toMatchObject({ payBasis: null, monthlyBasicCents: null, statutory: true, workDate: "2026-10-15" });
  });

  it("has no pay basis when no employment record covers the day", () => {
    const basis = overtimeBasisOn([pay("2020-01-01", null, "monthly", 260_000)], [], "2026-10-15", true);
    expect(basis).toMatchObject({ payBasis: null, monthlyBasicCents: null });
  });
});
