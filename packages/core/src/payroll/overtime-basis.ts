import { covers, type Interval } from "../employees/effective.ts";
import type { OvertimeBasis } from "./engine/types.ts";

/**
 * The Employment Act Part 4 facts of the day overtime was worked (see `OvertimeBasis`). Late
 * overtime is paid in a later run; resolving pay and role as they were on the work date keeps a pay
 * rise, pay cut or promotion since then from changing how it is paid.
 */

interface Compensation extends Interval {
  payBasis: "monthly" | "hourly";
  amountCents: number;
}

interface Employment extends Interval {
  eaCovered: boolean;
  isWorkman: boolean;
  isManagerOrExecutive: boolean;
}

/** The version in force on `date`: null when none covers it (no guess from an earlier or later one). */
export function versionOn<T extends Interval>(rows: readonly T[], date: string): T | null {
  return rows.find((r) => covers(r, date)) ?? null;
}

/**
 * Always a basis: with no pay or employment record covering the day its `payBasis` is null, which
 * the engine answers by asking for an amount instead of pricing overtime on pay from another date
 * (a salary that only started a month later, or one that has ended).
 */
export function overtimeBasisOn(
  comps: readonly Compensation[],
  jobs: readonly Employment[],
  workDate: string,
  statutory: boolean | null,
): OvertimeBasis {
  const comp = versionOn(comps, workDate);
  const job = versionOn(jobs, workDate);
  return {
    workDate,
    statutory,
    payBasis: comp && job ? comp.payBasis : null,
    monthlyBasicCents: comp && job && comp.payBasis === "monthly" ? comp.amountCents : null,
    isWorkman: job?.isWorkman ?? false,
    isManagerOrExecutive: job?.isManagerOrExecutive ?? false,
    eaCovered: job?.eaCovered ?? true,
  };
}
