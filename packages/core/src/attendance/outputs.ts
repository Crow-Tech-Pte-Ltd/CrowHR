import { and, asc, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import { orgScope } from "../access/org-scope.ts";
import { type AttendanceTimesheet, attendancePunches, overtimeClaims } from "../db/schema/attendance.ts";
import { leaveRequestDays, leaveRequests, leaveTypes } from "../db/schema/leave.ts";
import type { Db } from "../db/types.ts";
import type { AppDeps } from "../deps.ts";
import { datesBetween, dayInfo, loadEmployeesTime, scheduleOn } from "../leave/calendar.ts";
import { leaveCalendar } from "../leave/outputs.ts";
import type {
  ApprovedOvertime,
  DaysWorkedSource,
  HoursWorkedSource,
  OvertimeSource,
  RosterDaysWorked,
} from "../payroll/ports.ts";
import { approvedOverlapping } from "./locks.ts";
import { loadAttendanceSettings } from "./settings.ts";
import { timesheets } from "./timesheet.ts";

/** The payroll overtime feed (spec "Payroll overtime feed"): implements `payroll/ports.ts` `OvertimeSource`. */
export type { ApprovedOvertime, DaysWorkedSource, OvertimeSource, RosterDaysWorked };

/** Payroll is limited to approved timesheets (add-timesheet-approval spec "Payroll from approved timesheets"). */
async function payrollLimited(db: Db, orgId: string): Promise<boolean> {
  const s = await loadAttendanceSettings(db, orgId);
  return s.timesheetApproval && s.payrollApprovedTimesheetsOnly;
}

const covers = (approved: readonly AttendanceTimesheet[], employeeId: string, date: string) =>
  approved.some((a) => a.employeeId === employeeId && a.periodStart <= date && date <= a.periodEnd);

/**
 * Approved claims dated within [periodStart, periodEnd], one entry per claim (period = that date),
 * with the Part 4 classification the claim was approved under (`statutory`; payroll's feed only,
 * the public API leaves it out).
 * When payroll is limited to approved timesheets, only claims dated inside one; the others are
 * listed once their timesheet is approved (payroll reads unpaid claims from earlier periods too).
 */
export async function listApprovedOvertime(db: Db, orgId: string, periodStart: string, periodEnd: string) {
  const rows = await db
    .select()
    .from(overtimeClaims)
    .where(
      orgScope(db, orgId).where(
        overtimeClaims,
        eq(overtimeClaims.status, "approved"),
        gte(overtimeClaims.workDate, periodStart),
        lte(overtimeClaims.workDate, periodEnd),
      ),
    )
    .orderBy(asc(overtimeClaims.employeeId), asc(overtimeClaims.workDate));
  let payable = rows;
  if (rows.length && (await payrollLimited(db, orgId))) {
    const approved = await approvedOverlapping(
      db,
      orgId,
      [...new Set(rows.map((r) => r.employeeId))],
      periodStart,
      periodEnd,
    );
    payable = rows.filter((r) => covers(approved, r.employeeId, r.workDate));
  }
  return payable.map(
    (r): ApprovedOvertime => ({
      sourceId: r.id,
      employeeId: r.employeeId,
      minutes: r.approvedMinutes ?? r.claimedMinutes,
      periodStart: r.workDate,
      periodEnd: r.workDate,
      statutory: r.statutory,
    }),
  );
}

export function attendanceOvertimeSource(deps: Pick<AppDeps, "db">): OvertimeSource {
  return { listApproved: (orgId, from, to) => listApprovedOvertime(deps.db, orgId, from, to) };
}

/**
 * Days worked for rostered staff (no fixed week), for payroll's incomplete-month formula (EA s 20A:
 * "days worked" includes public holidays and paid leave, excludes no-pay leave). Only employees who
 * clock in through attendance in the period are listed: without punches attendance knows nothing,
 * and payroll keeps asking for the figures by hand.
 * Scheduled days (the roster's required days) come from scheduling's `ScheduledDaysSource`.
 */
export async function listRosterDaysWorked(db: Db, orgId: string, periodStart: string, periodEnd: string) {
  const org = orgScope(db, orgId);
  const punched = await db
    .selectDistinct({ employeeId: attendancePunches.employeeId })
    .from(attendancePunches)
    .where(
      org.where(
        attendancePunches,
        isNull(attendancePunches.voidedAt),
        gte(attendancePunches.workDate, periodStart),
        lte(attendancePunches.workDate, periodEnd),
      ),
    );
  if (!punched.length) return [];
  const ids = punched.map((p) => p.employeeId);
  const times = await loadEmployeesTime(db, orgId, ids);
  const rostered = [...times.values()].filter((t) =>
    datesBetween(periodStart, periodEnd).some((d) => scheduleOn(t, d)?.version.days === null),
  );
  if (!rostered.length) return [];
  const sheets = await timesheets(
    db,
    orgId,
    rostered.map((t) => t.employeeId),
    periodStart,
    periodEnd,
    periodEnd,
  );
  const paidLeave = await db
    .select({
      employeeId: leaveRequestDays.employeeId,
      date: leaveRequestDays.date,
      hundredths: leaveRequestDays.hundredths,
    })
    .from(leaveRequestDays)
    .innerJoin(
      leaveRequests,
      and(eq(leaveRequests.orgId, leaveRequestDays.orgId), eq(leaveRequests.id, leaveRequestDays.requestId)),
    )
    .innerJoin(
      leaveTypes,
      and(eq(leaveTypes.orgId, leaveRequestDays.orgId), eq(leaveTypes.id, leaveRequestDays.leaveTypeId)),
    )
    .where(
      org.where(
        leaveRequestDays,
        inArray(
          leaveRequestDays.employeeId,
          rostered.map((t) => t.employeeId),
        ),
        gte(leaveRequestDays.date, periodStart),
        lte(leaveRequestDays.date, periodEnd),
        eq(leaveTypes.paid, true),
        eq(leaveRequests.unit, "days"),
        inArray(leaveRequests.status, ["approved", "cancellation_pending"]),
      ),
    );
  // Limited to approved timesheets: only employees whose employed days are all inside one.
  const approved = (await payrollLimited(db, orgId))
    ? await approvedOverlapping(
        db,
        orgId,
        rostered.map((t) => t.employeeId),
        periodStart,
        periodEnd,
      )
    : null;
  const covered = (employeeId: string) =>
    !approved ||
    (sheets.days.get(employeeId) ?? [])
      .filter((d) => d.dayType !== "not_employed")
      .every((d) => covers(approved, employeeId, d.date));
  return rostered.flatMap((t): RosterDaysWorked[] => {
    if (!covered(t.employeeId)) return [];
    let halves = 0;
    for (const day of sheets.days.get(t.employeeId) ?? []) {
      if (day.dayType === "not_employed") continue;
      // A public holiday counts as a day worked unless it falls on the rostered rest day, the same
      // rule as scheduling's scheduled days (otherwise worked could exceed scheduled, and no-pay
      // leave in the month would go undeducted).
      if (day.workedMinutes > 0 || (dayInfo(t, day.date).holiday && day.dayType !== "rest")) {
        halves += 2;
        continue;
      }
      const leave = paidLeave
        .filter((l) => l.employeeId === t.employeeId && l.date === day.date)
        .reduce((s, l) => s + l.hundredths, 0);
      halves += Math.min(2, Math.round(leave / 50));
    }
    return [
      {
        sourceId: `days-worked:${t.employeeId}:${periodStart}:${periodEnd}`,
        employeeId: t.employeeId,
        daysWorked: halves / 2,
        periodStart,
        periodEnd,
      },
    ];
  });
}

export function attendanceDaysWorkedSource(deps: Pick<AppDeps, "db">): DaysWorkedSource {
  return { listDaysWorked: (orgId, from, to) => listRosterDaysWorked(deps.db, orgId, from, to) };
}

export function attendanceHoursWorkedSource({ db }: Pick<AppDeps, "db">): HoursWorkedSource {
  return {
    async listApproved(orgId, employeeIds, from, to) {
      if (!(await payrollLimited(db, orgId))) return null;
      const approved = await approvedOverlapping(db, orgId, employeeIds, from, to);
      if (!approved.length) return [];
      // Leave approval doesn't lock against attendance approval. If leave came later, keep the
      // signed-off minutes but flag the new pay implication before the run is submitted.
      const ids = [...new Set(approved.map((ts) => ts.employeeId))];
      const leave = await leaveCalendar({ db }).entries(orgId, ids, from, to);
      const approvedLeave = new Set(
        leave.filter((entry) => entry.status === "approved").map((entry) => `${entry.employeeId}:${entry.date}`),
      );
      return approved.map((ts) => ({
        id: ts.id,
        employeeId: ts.employeeId,
        periodStart: ts.periodStart,
        periodEnd: ts.periodEnd,
        days:
          ts.approvedTotals?.payrollDays?.map((day) =>
            !day.review && approvedLeave.has(`${ts.employeeId}:${day.date}`) ? { ...day, review: "leave" } : day,
          ) ?? null,
      }));
    },
  };
}
