import { and, eq, gte, inArray, lt, ne, or, sql } from "drizzle-orm";
import { type CapPeriod, type ClaimStatus, claimLines, claims } from "../db/schema/claims.ts";
import type { Db } from "../db/types.ts";
import { displayMonth } from "../employees/dates.ts";
import { AppError } from "../errors.ts";
import { sgd } from "./money.ts";
import type { ClaimTypeRow } from "./types.ts";

/**
 * Caps (spec "Caps", design decision 2). Per employee and claim type, counted by the line's
 * expense date in its Asia/Singapore calendar month or year (expense dates are already SGT
 * calendar dates). `used` = approved + paid claims, `pending` = submitted claims.
 *
 * - Submit: this claim + used + pending ≤ cap.
 * - Approve: this claim + used ≤ cap (other submitted claims no longer count).
 * - Per-claim caps: the sum of this claim's lines of the type.
 *
 * Both take `pg_advisory_xact_lock` on (org, employee, type) first, so two concurrent
 * submissions or approvals for the same employee and type serialise and the second sees the
 * first. Locks are taken in a stable order (sorted type IDs) so two claims never deadlock.
 */

export interface CapPeriodRange {
  period: Exclude<CapPeriod, "none" | "per_claim">;
  from: string; // inclusive
  to: string; // exclusive
  label: string;
}

export function periodOf(period: Exclude<CapPeriod, "none" | "per_claim">, date: string): CapPeriodRange {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  if (period === "yearly") return { period, from: `${y}-01-01`, to: `${y + 1}-01-01`, label: String(y) };
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return {
    period,
    from: `${y}-${String(m).padStart(2, "0")}-01`,
    to: `${ny}-${String(nm).padStart(2, "0")}-01`,
    label: displayMonth(y, m),
  };
}

export async function lockCaps(db: Db, orgId: string, employeeId: string, typeIds: readonly string[]) {
  for (const typeId of [...new Set(typeIds)].sort()) {
    await db.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`claims:${orgId}:${employeeId}:${typeId}`}, 0))`,
    );
  }
}

export interface CapUsage {
  typeId: string;
  typeCode: string;
  typeName: string;
  period: Exclude<CapPeriod, "none">;
  periodLabel: string;
  capCents: number;
  usedCents: number;
  pendingCents: number;
  /** Cap minus used minus pending (not counting this claim), never below 0. */
  remainingCents: number;
  /** This claim's lines of the type in the period. */
  claimCents: number;
}

const usageKey = (typeId: string, from: string) => `${typeId}:${from}`;

/**
 * Used (approved + paid) and pending (submitted) cents of the employee for each wanted (type,
 * period), in one grouped query however many there are. Lines count by their expense date inside
 * the period; `excludeClaimId` leaves one claim out. Keys are `usageKey(typeId, range.from)`; a
 * period with no lines is absent.
 *
 * Each line is labelled with the `from` of the requested range it falls in, built from the ranges
 * the caller passed (not from the type's cap period in the database or from a date-to-text cast,
 * which depend on what is stored now and on the session's DateStyle), so the keys always match the
 * ones asked for. A type is asked for one cap period at a time, so its ranges never overlap.
 */
async function periodUsage(
  db: Db,
  input: {
    orgId: string;
    employeeId: string;
    excludeClaimId: string | null;
    wanted: readonly { typeId: string; range: CapPeriodRange }[];
  },
): Promise<Map<string, { usedCents: number; pendingCents: number }>> {
  const out = new Map<string, { usedCents: number; pendingCents: number }>();
  // Types sharing a period share one date predicate (the usual case is one month and one year).
  const byRange = new Map<string, { from: string; to: string; typeIds: Set<string> }>();
  for (const { typeId, range } of input.wanted) {
    const r = byRange.get(`${range.from}/${range.to}`) ?? { from: range.from, to: range.to, typeIds: new Set() };
    r.typeIds.add(typeId);
    byRange.set(`${range.from}/${range.to}`, r);
  }
  if (!byRange.size) return out;
  const ranges = [...byRange.values()].map((r) => ({
    from: r.from,
    matches: and(
      inArray(claimLines.claimTypeId, [...r.typeIds]),
      gte(claimLines.expenseDate, r.from),
      lt(claimLines.expenseDate, r.to),
    ),
  }));
  const periodFrom = sql<string>`case ${sql.join(
    ranges.map((r) => sql`when ${r.matches} then ${r.from}::text`),
    sql` `,
  )} end`.as("period_from");
  const counted: ClaimStatus[] = ["approved", "paid", "submitted"];
  const lines = db
    .select({
      typeId: claimLines.claimTypeId,
      periodFrom,
      status: claims.status,
      cents: claimLines.sgdCents,
    })
    .from(claimLines)
    .innerJoin(claims, and(eq(claims.orgId, claimLines.orgId), eq(claims.id, claimLines.claimId)))
    .where(
      and(
        eq(claimLines.orgId, input.orgId),
        eq(claims.employeeId, input.employeeId),
        inArray(claims.status, counted),
        input.excludeClaimId ? ne(claims.id, input.excludeClaimId) : undefined,
        or(...ranges.map((r) => r.matches)),
      ),
    )
    .as("period_lines");
  const rows = await db
    .select({
      typeId: lines.typeId,
      from: lines.periodFrom,
      used: sql<string>`coalesce(sum(case when ${lines.status} in ('approved', 'paid') then ${lines.cents} end), 0)::text`,
      pending: sql<string>`coalesce(sum(case when ${lines.status} = 'submitted' then ${lines.cents} end), 0)::text`,
    })
    .from(lines)
    .groupBy(lines.typeId, lines.periodFrom);
  for (const r of rows) {
    out.set(usageKey(r.typeId, r.from), { usedCents: Number(r.used), pendingCents: Number(r.pending) });
  }
  return out;
}

/**
 * Usage of capped types in the period containing each item's `date` (excluding `excludeClaimId`),
 * in the order given: `null` for a type without a cap. One query for all of them.
 */
export async function usageForTypes(
  db: Db,
  input: {
    orgId: string;
    employeeId: string;
    items: readonly { type: ClaimTypeRow; date: string }[];
    excludeClaimId: string | null;
  },
): Promise<(Omit<CapUsage, "claimCents"> | null)[]> {
  const wanted: { typeId: string; range: CapPeriodRange }[] = [];
  for (const { type: t, date } of input.items) {
    if (t.capPeriod === "none" || t.capPeriod === "per_claim" || t.capCents === null) continue;
    wanted.push({ typeId: t.id, range: periodOf(t.capPeriod, date) });
  }
  const used = await periodUsage(db, {
    orgId: input.orgId,
    employeeId: input.employeeId,
    excludeClaimId: input.excludeClaimId,
    wanted,
  });
  return input.items.map(({ type: t, date }) => {
    if (t.capPeriod === "none" || t.capCents === null) return null;
    if (t.capPeriod === "per_claim") {
      return {
        typeId: t.id,
        typeCode: t.code,
        typeName: t.name,
        period: "per_claim",
        periodLabel: "per claim",
        capCents: t.capCents,
        usedCents: 0,
        pendingCents: 0,
        remainingCents: t.capCents,
      };
    }
    const range = periodOf(t.capPeriod, date);
    const { usedCents, pendingCents } = used.get(usageKey(t.id, range.from)) ?? { usedCents: 0, pendingCents: 0 };
    return {
      typeId: t.id,
      typeCode: t.code,
      typeName: t.name,
      period: t.capPeriod,
      periodLabel: range.label,
      capCents: t.capCents,
      usedCents,
      pendingCents,
      remainingCents: Math.max(0, t.capCents - usedCents - pendingCents),
    };
  });
}

interface LineForCap {
  index: number;
  claimTypeId: string;
  expenseDate: string;
  sgdCents: number;
}

/** Usage for every (capped type, period) the claim's lines touch. */
export async function claimCapUsage(
  db: Db,
  input: {
    orgId: string;
    employeeId: string;
    claimId: string;
    lines: readonly LineForCap[];
    types: ReadonlyMap<string, ClaimTypeRow>;
  },
): Promise<CapUsage[]> {
  const groups = new Map<string, { type: ClaimTypeRow; date: string; cents: number }>();
  for (const line of input.lines) {
    const type = input.types.get(line.claimTypeId);
    if (!type || type.capPeriod === "none" || type.capCents === null) continue;
    const key =
      type.capPeriod === "per_claim" ? type.id : `${type.id}:${periodOf(type.capPeriod, line.expenseDate).from}`;
    const g = groups.get(key) ?? { type, date: line.expenseDate, cents: 0 };
    g.cents += line.sgdCents;
    groups.set(key, g);
  }
  const grouped = [...groups.values()];
  const usage = await usageForTypes(db, {
    orgId: input.orgId,
    employeeId: input.employeeId,
    items: grouped.map((g) => ({ type: g.type, date: g.date })),
    excludeClaimId: input.claimId,
  });
  const out: CapUsage[] = [];
  grouped.forEach((g, i) => {
    const u = usage[i];
    if (u) out.push({ ...u, claimCents: g.cents });
  });
  return out;
}

/**
 * Throws 422 `cap_exceeded` for the first (type, period) the claim would take past its cap.
 * `stage` = submit counts pending claims; approve counts only approved and paid ones.
 */
export function assertWithinCaps(usage: readonly CapUsage[], stage: "submit" | "approve"): void {
  for (const u of usage) {
    const counted = u.usedCents + (stage === "submit" ? u.pendingCents : 0);
    if (u.claimCents + counted <= u.capCents) continue;
    const remaining = Math.max(0, u.capCents - counted);
    const pending = stage === "submit" ? u.pendingCents : 0;
    const when = u.period === "per_claim" ? "per claim" : `for ${u.periodLabel}`;
    throw new AppError(
      "cap_exceeded",
      `${u.typeName} has a ${capPhrase(u.period)} cap of ${sgd(u.capCents)}: used ${sgd(u.usedCents)}, pending ${sgd(pending)}, remaining ${sgd(remaining)} ${when}. This claim asks for ${sgd(u.claimCents)}. Reduce the amount to ${sgd(remaining)} or less${stage === "approve" ? ", or reject the claim with this reason" : ""}.`,
      {
        typeId: u.typeId,
        typeCode: u.typeCode,
        typeName: u.typeName,
        period: u.period,
        periodLabel: u.periodLabel,
        capCents: u.capCents,
        usedCents: u.usedCents,
        pendingCents: pending,
        remainingCents: remaining,
        claimCents: u.claimCents,
      },
    );
  }
}

function capPhrase(period: CapUsage["period"]): string {
  return period === "per_claim" ? "per-claim" : period;
}
