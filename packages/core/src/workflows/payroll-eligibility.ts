import { and, eq, inArray, or, sql } from "drizzle-orm";
import { orgScope } from "../access/org-scope.ts";
import { memberships } from "../db/schema/access.ts";
import { auditEvents } from "../db/schema/audit.ts";
import { payrollRunItems } from "../db/schema/payroll.ts";
import { users } from "../db/schema/users.ts";
import type { Db } from "../db/types.ts";

const EARNINGS_KINDS = ["bonus", "commission", "backpay", "other_earning", "overtime", "hours", "days_worked"];

/**
 * Immutable audit provenance survives item edits/deletion and a later grant of the owner role.
 *
 * "Own earnings" is re-derived from the IDs in every event (the editor's employee record equals the
 * item's employee, in canonical lowercase, and the item sets earnings), never from the stored
 * `selfEarnings` flag alone: an event written before request IDs were canonicalised can say
 * `selfEarnings: false` for an employee ID typed in capitals. The audit event is left untouched.
 */
export async function selfEarningsEditors(db: Db, orgId: string, runId: string) {
  return db
    .selectDistinct({ membershipId: memberships.id, name: users.displayName })
    .from(auditEvents)
    .innerJoin(
      memberships,
      and(eq(memberships.orgId, auditEvents.orgId), eq(memberships.id, auditEvents.actorMembershipId)),
    )
    .innerJoin(users, eq(users.id, memberships.userId))
    .leftJoin(
      payrollRunItems,
      and(
        eq(payrollRunItems.orgId, auditEvents.orgId),
        eq(payrollRunItems.runId, runId),
        sql`${payrollRunItems.id}::text = lower(${auditEvents.meta}->>'itemId')`,
      ),
    )
    .where(
      orgScope(db, orgId).where(
        auditEvents,
        eq(auditEvents.targetType, "payroll_run"),
        eq(auditEvents.targetId, runId),
        inArray(auditEvents.action, ["payroll.item_added", "payroll.item_updated"]),
        or(
          sql`${auditEvents.meta}->>'selfEarnings' = 'true'`,
          // Events from before the flag existed, or recorded with capitals in the employee ID, can say
          // false or nothing. Adds name the employee; updates can use the item.
          and(
            sql`${memberships.employeeId}::text = lower(coalesce(${auditEvents.meta}->>'employeeId', ${payrollRunItems.employeeId}::text))`,
            inArray(sql<string>`${auditEvents.meta}->>'kind'`, EARNINGS_KINDS),
          ),
        ),
      ),
    );
}

/** Inputs that set earnings, including worked time for hourly/daily paid staff. */
export function isEarningsInput(kind: string): boolean {
  return EARNINGS_KINDS.includes(kind);
}
