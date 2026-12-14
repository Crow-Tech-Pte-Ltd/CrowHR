import { sql } from "drizzle-orm";
import type { Db } from "../db/types.ts";

/**
 * Serialises everything that changes what one payroll month charges: submitting a run for review,
 * approving it and returning an approved run to draft (finding P1/P2).
 *
 * A month's runs depend on each other. CPF ceilings, SHG and the employer-wide SDL of a run count
 * the month's approved runs, and approval doesn't recompute, so two transactions that each checked
 * "nothing else is waiting" and "my figures are current" before the other committed would both go
 * through with figures that ignore the other run. Holding this lock from the first of those checks to
 * the commit makes the second transaction see the first's result instead.
 *
 * `pg_advisory_xact_lock` is released at the end of the transaction, so `tx` must be a transaction;
 * called on the root handle the lock would be dropped when the statement finished. Take it before
 * reading the month's runs: under READ COMMITTED each later statement then sees what the previous
 * lock holder committed. Keyed by organisation and month, so other months and organisations never
 * wait for each other.
 */
export async function lockPayrollMonth(tx: Db, orgId: string, month: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`payroll-month:${orgId}:${month}`}, 0))`);
}
