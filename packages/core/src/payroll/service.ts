import { computeSdl, computeSdlTotal, publicHolidays } from "@crowhr/sg-rules";
import { and, desc, eq, gte, inArray, isNull, like, ne, type SQL, sql } from "drizzle-orm";
import { orgScope } from "../access/org-scope.ts";
import { type AuditContext, recordAudit } from "../audit/audit.ts";
import { memberships } from "../db/schema/access.ts";
import { allowanceTypes, employees } from "../db/schema/employees.ts";
import { companyProfiles } from "../db/schema/organisation.ts";
import {
  type PayeeSnapshot,
  type PayrollRun,
  type PayrollRunStatus,
  payrollAllowanceSettings,
  payrollBackpayNotices,
  payrollFeedReservations,
  payrollPayslips,
  payrollRunItems,
  payrollRuns,
  payrollSettings,
  type RunTotals,
} from "../db/schema/payroll.ts";
import type { Db } from "../db/types.ts";
import type { AppDeps } from "../deps.ts";
import { singaporeToday } from "../employees/dates.ts";
import { isUniqueViolation } from "../employees/validation.ts";
import { AppError } from "../errors.ts";
import { canonicalUuid, sameUuid } from "../http/canonical-ids.ts";
import { notify } from "../notifications/notify.ts";
import { submitApproval, withdrawSubject } from "../workflows/engine.ts";
import { isEarningsInput, selfEarningsEditors } from "../workflows/payroll-eligibility.ts";
import { canonicalHash } from "./engine/canonical.ts";
import { computeEmployeePay } from "./engine/compute.ts";
import { dateLabel, dayOfWeek, daysInMonth, maxDate, minDate, monthBounds, monthLabel } from "./engine/dates.ts";
import {
  isBonusRun,
  type PayInput,
  type PayIssue,
  type PayResult,
  type RunItemInput,
  type RunItemKind,
} from "./engine/types.ts";
import { reserveFeeds, unavailableFeeds } from "./feed-reservations.ts";
import { appendHolidayPay } from "./holiday-pay.ts";
import { lockPayrollMonth } from "./month-lock.ts";
import { changedPayees, changedPayeesMessage, liveAccounts, toPayee } from "./payees.ts";
import { missingPayslipItems } from "./payslip.ts";
import { type ApprovalDecision, payrollPorts } from "./ports.ts";
import { DEDUCTION_CATEGORIES, type DeductionCategory, EA_S21, EA_S25, salaryDueBy } from "./rules.ts";
import { buildSnapshots, replacedChain, runEmployeeIds } from "./snapshot.ts";

/** Who is acting (built from the request by the routes; jobs and tests build it directly). */
export interface PayrollActor {
  orgId: string;
  userId: string;
  membershipId: string;
  employeeId: string | null;
  isOwner: boolean;
  audit: AuditContext;
}

const ACTIVE = ["draft", "in_review"] as const;

function conflict(message: string, details?: unknown): never {
  throw new AppError("conflict", message, details);
}

export async function loadRun(db: Db, orgId: string, runId: string): Promise<PayrollRun> {
  const [run] = await db
    .select()
    .from(payrollRuns)
    .where(and(eq(payrollRuns.orgId, orgId), eq(payrollRuns.id, runId)));
  if (!run) throw new AppError("not_found", "That payroll run doesn't exist or you can't see it.");
  return run;
}

/**
 * A conditional state change (finding #22): `UPDATE … WHERE status IN (from) [AND extra] RETURNING`.
 * Postgres re-checks the condition after waiting for a concurrent writer's row lock, so two racing
 * transitions (withdraw vs approve, compute vs submit, mark paid twice) can't both apply: the loser
 * gets a 409 from the run's current state and its transaction rolls back.
 */
async function transition(
  tx: Db,
  orgId: string,
  runId: string,
  from: readonly PayrollRunStatus[],
  set: Partial<typeof payrollRuns.$inferInsert>,
  extra?: SQL,
  onConflict?: (current: PayrollRun) => never,
): Promise<void> {
  const rows = await tx
    .update(payrollRuns)
    .set(set)
    .where(and(eq(payrollRuns.orgId, orgId), eq(payrollRuns.id, runId), inArray(payrollRuns.status, [...from]), extra))
    .returning({ id: payrollRuns.id });
  if (rows.length) return;
  const current = await loadRun(tx, orgId, runId);
  if (onConflict) onConflict(current);
  if (from.includes(current.status))
    conflict("This run changed while you were working on it. Reload it and try again.", { stale: true });
  if (from.length === 1 && from[0] === "draft") assertDraft(current);
  conflict(`This run is now ${current.status.replace("_", " ")}. Reload it and try again.`, { status: current.status });
}

/** Locks a draft run for an edit inside `tx` (items, delete): 409 if it left draft meanwhile. */
async function lockDraft(tx: Db, deps: AppDeps, run: PayrollRun, inputsChanged = true) {
  const now = deps.clock.now();
  await transition(
    tx,
    run.orgId,
    run.id,
    ["draft"],
    inputsChanged ? { inputsChangedAt: now, updatedAt: now } : { updatedAt: now },
  );
}

function assertDraft(run: PayrollRun) {
  if (run.status !== "draft") {
    conflict(
      run.status === "in_review"
        ? "This run is in review. Withdraw it to draft before changing it."
        : "This run is approved and locked. Reopen it to make an adjustment; the original figures are kept.",
    );
  }
}

// ---------------------------------------------------------------------------
// Settings

export interface PayrollSettingsView {
  payDay: number | null;
  cutoffDay: number | null;
  autoRelease: boolean;
  cpfAdviceCode: string;
  fwlSector: string | null;
  fwlTier: string | null;
  fwlSkill: string | null;
  debitBankBic: string | null;
  debitAccountMasked: string | null;
  debitAccountName: string | null;
}

export async function getSettings(db: Db, orgId: string): Promise<PayrollSettingsView> {
  const [s] = await db.select().from(payrollSettings).where(eq(payrollSettings.orgId, orgId));
  return {
    payDay: s?.payDay ?? null,
    cutoffDay: s?.cutoffDay ?? null,
    autoRelease: s?.autoRelease ?? false,
    cpfAdviceCode: s?.cpfAdviceCode ?? "01",
    fwlSector: s?.fwlSector ?? null,
    fwlTier: s?.fwlTier ?? null,
    fwlSkill: s?.fwlSkill ?? null,
    debitBankBic: s?.debitBankBic ?? null,
    debitAccountMasked: s?.debitAccountLast4 ? `••••${s.debitAccountLast4}` : null,
    debitAccountName: s?.debitAccountName ?? null,
  };
}

export interface SettingsInput {
  payDay?: number | null;
  cutoffDay?: number | null;
  autoRelease?: boolean;
  cpfAdviceCode?: string;
  fwlSector?: string | null;
  fwlTier?: string | null;
  fwlSkill?: string | null;
  debitBankBic?: string | null;
  debitAccountNumber?: string | null;
  debitAccountName?: string | null;
}

export async function updateSettings(deps: AppDeps, actor: PayrollActor, input: SettingsInput) {
  const patch: Partial<typeof payrollSettings.$inferInsert> = {};
  for (const k of [
    "payDay",
    "cutoffDay",
    "autoRelease",
    "cpfAdviceCode",
    "fwlSector",
    "fwlTier",
    "fwlSkill",
    "debitBankBic",
    "debitAccountName",
  ] as const) {
    if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = input[k];
  }
  if (input.debitAccountNumber !== undefined) {
    const digits = input.debitAccountNumber?.replace(/\D/g, "") ?? null;
    patch.debitAccountEnc = digits ? await deps.secretBox.encrypt("bank-account", digits) : null;
    patch.debitAccountLast4 = digits ? digits.slice(-4) : null;
  }
  await deps.db.transaction(async (tx) => {
    await tx
      .insert(payrollSettings)
      .values({ orgId: actor.orgId, ...patch, updatedAt: deps.clock.now() })
      .onConflictDoUpdate({ target: payrollSettings.orgId, set: { ...patch, updatedAt: deps.clock.now() } });
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.settings_updated",
      targetType: "payroll_settings",
      targetId: actor.orgId,
      diff: Object.fromEntries(
        Object.keys(input).map((k) => [
          k,
          k === "debitAccountNumber" ? { changed: true as const } : { to: (input as Record<string, unknown>)[k] },
        ]),
      ),
    });
  });
  return getSettings(deps.db, actor.orgId);
}

export async function listAllowanceSettings(db: Db, orgId: string) {
  const rows = await db
    .select({ type: allowanceTypes, s: payrollAllowanceSettings })
    .from(allowanceTypes)
    .leftJoin(
      payrollAllowanceSettings,
      and(
        eq(payrollAllowanceSettings.orgId, allowanceTypes.orgId),
        eq(payrollAllowanceSettings.allowanceTypeId, allowanceTypes.id),
      ),
    )
    .where(eq(allowanceTypes.orgId, orgId));
  return rows
    .map(({ type, s }) => ({
      allowanceTypeId: type.id,
      code: type.code,
      name: type.name,
      cpfLiable: s?.cpfLiable ?? true,
      prorate: s?.prorate ?? true,
      grossRateIncluded: s?.grossRateIncluded ?? null,
    }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

export async function setAllowanceSetting(
  deps: AppDeps,
  actor: PayrollActor,
  allowanceTypeId: string,
  input: { cpfLiable: boolean; prorate: boolean; grossRateIncluded?: boolean | null },
) {
  const [type] = await deps.db
    .select()
    .from(allowanceTypes)
    .where(and(eq(allowanceTypes.orgId, actor.orgId), eq(allowanceTypes.id, allowanceTypeId)));
  if (!type) throw new AppError("not_found", "That allowance type doesn't exist or you can't see it.");
  await deps.db.transaction(async (tx) => {
    await tx
      .insert(payrollAllowanceSettings)
      .values({ orgId: actor.orgId, allowanceTypeId, ...input })
      .onConflictDoUpdate({
        target: [payrollAllowanceSettings.orgId, payrollAllowanceSettings.allowanceTypeId],
        set: { ...input, updatedAt: deps.clock.now() },
      });
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.allowance_setting_updated",
      targetType: "allowance_type",
      targetId: allowanceTypeId,
      diff: {
        cpfLiable: { to: input.cpfLiable },
        prorate: { to: input.prorate },
        grossRateIncluded: { to: input.grossRateIncluded },
      },
    });
  });
  return (await listAllowanceSettings(deps.db, actor.orgId)).find((a) => a.allowanceTypeId === allowanceTypeId);
}

// ---------------------------------------------------------------------------
// Runs

export interface CreateRunInput {
  kind: "regular" | "off_cycle";
  month: string;
  payDate?: string | null;
  offCycleReason?: "final_pay" | "bonus" | null;
  employeeIds?: string[] | null;
}

export function defaultPayDate(month: string, payDay: number | null): string {
  const { end } = monthBounds(month);
  if (payDay === null) return end;
  const [y, m] = month.split("-").map(Number) as [number, number];
  return `${month}-${String(Math.min(payDay, daysInMonth(y, m))).padStart(2, "0")}`;
}

export async function createRun(deps: AppDeps, actor: PayrollActor, input: CreateRunInput): Promise<PayrollRun> {
  const { db } = deps;
  const { start, end } = monthBounds(input.month);
  const settings = await getSettings(db, actor.orgId);
  const payDate = input.payDate ?? defaultPayDate(input.month, settings.payDay);
  if (payDate < start)
    throw new AppError("validation_failed", "The pay date must be on or after the start of the period.", {
      issues: [{ path: "payDate", message: "Choose a date on or after the first day of the month." }],
    });
  let employeeIds: string[] | null = null;
  if (input.kind === "off_cycle") {
    if (!input.offCycleReason)
      throw new AppError("validation_failed", "Choose why this off-cycle run is needed: final pay or bonus.", {
        issues: [{ path: "offCycleReason", message: "Choose final pay or bonus." }],
      });
    const ids = [...new Set((input.employeeIds ?? []).map(canonicalUuid))].sort();
    if (ids.length === 0)
      throw new AppError("validation_failed", "Choose at least one employee for an off-cycle run.", {
        issues: [{ path: "employeeIds", message: "Choose at least one employee." }],
      });
    const found = await db
      .select({ id: employees.id })
      .from(employees)
      .where(and(eq(employees.orgId, actor.orgId), inArray(employees.id, ids)));
    if (found.length !== ids.length)
      throw new AppError("not_found", "One of those employees doesn't exist or you can't see them.");
    if (input.offCycleReason === "final_pay") {
      // One final pay run per employee and month: a second one would pay the part month again.
      const finalPay = await db
        .select({ id: payrollRuns.id, employeeIds: payrollRuns.employeeIds })
        .from(payrollRuns)
        .where(
          and(
            eq(payrollRuns.orgId, actor.orgId),
            eq(payrollRuns.month, input.month),
            eq(payrollRuns.kind, "off_cycle"),
            eq(payrollRuns.offCycleReason, "final_pay"),
          ),
        );
      // Runs saved before IDs were canonicalised may hold them in capitals: compare canonical forms.
      const earlier = finalPay.find((r) => (r.employeeIds ?? []).some((id) => ids.includes(canonicalUuid(id))));
      if (earlier)
        conflict(
          `${ids.length === 1 ? "This employee" : "One of these employees"} already has a final pay run for ${monthLabel(input.month)}. Reopen it to add notice pay or other amounts, or add them to it while it is a draft.`,
          { runId: earlier.id },
        );
      const regular = await db
        .select({ id: payrollRuns.id, status: payrollRuns.status })
        .from(payrollRuns)
        .where(
          and(eq(payrollRuns.orgId, actor.orgId), eq(payrollRuns.month, input.month), eq(payrollRuns.kind, "regular")),
        );
      const inReview = regular.find((r) => r.status === "in_review");
      if (inReview) {
        const inIt = await db
          .select({ employeeId: payrollPayslips.employeeId })
          .from(payrollPayslips)
          .where(
            and(
              eq(payrollPayslips.orgId, actor.orgId),
              eq(payrollPayslips.runId, inReview.id),
              inArray(payrollPayslips.employeeId, ids),
            ),
          );
        // Approval does not recompute, so approving both runs would pay the month twice.
        if (inIt.length > 0)
          conflict(
            `${monthLabel(input.month)}'s regular payroll is waiting for approval and already pays ${inIt.length === 1 ? "this employee" : "these employees"}. Pay the final pay in that run, or have it rejected, create the final pay run, then recompute and resubmit the regular run.`,
            { runId: inReview.id },
          );
      }
      const locked = regular.find((r) => r.status === "approved" || r.status === "paid");
      if (locked) {
        const inIt = await db
          .select({ employeeId: payrollPayslips.employeeId })
          .from(payrollPayslips)
          .where(
            and(
              eq(payrollPayslips.orgId, actor.orgId),
              eq(payrollPayslips.runId, locked.id),
              inArray(payrollPayslips.employeeId, ids),
            ),
          );
        if (inIt.length > 0)
          conflict(
            `${monthLabel(input.month)}'s regular payroll already paid ${inIt.length === 1 ? "this employee" : "these employees"}. Reopen it to adjust their final pay instead.`,
          );
      }
    }
    employeeIds = ids;
  } else {
    const [existing] = await db
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(
        and(eq(payrollRuns.orgId, actor.orgId), eq(payrollRuns.month, input.month), eq(payrollRuns.kind, "regular")),
      );
    if (existing)
      conflict(
        `There is already a regular payroll run for ${monthLabel(input.month)}. Open it, or reopen it to make an adjustment.`,
        { runId: existing.id },
      );
  }
  const id = deps.ids.newId();
  const now = deps.clock.now();
  await db
    .transaction(async (tx) => {
      await tx.insert(payrollRuns).values({
        id,
        orgId: actor.orgId,
        kind: input.kind,
        offCycleReason: input.kind === "off_cycle" ? (input.offCycleReason ?? null) : null,
        month: input.month,
        periodStart: start,
        periodEnd: end,
        payDate,
        employeeIds,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      });
      await recordAudit(tx, deps, actor.audit, {
        action: "payroll.run_created",
        targetType: "payroll_run",
        targetId: id,
        meta: {
          kind: input.kind,
          month: input.month,
          offCycleReason: input.offCycleReason ?? null,
          employees: employeeIds?.length ?? null,
        },
      });
    })
    .catch((err: unknown) => {
      // Two requests for the month's regular run at once: the database keeps one.
      if (isUniqueViolation(err, "payroll_runs_one_regular_per_month"))
        conflict(
          `There is already a regular payroll run for ${monthLabel(input.month)}. Open it, or reopen it to make an adjustment.`,
        );
      throw err;
    });
  return loadRun(db, actor.orgId, id);
}

export async function updateRun(deps: AppDeps, actor: PayrollActor, runId: string, input: { payDate: string }) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  assertDraft(run);
  if (input.payDate < run.periodStart)
    throw new AppError("validation_failed", "The pay date must be on or after the start of the period.", {
      issues: [{ path: "payDate", message: "Choose a date on or after the first day of the month." }],
    });
  await deps.db.transaction(async (tx) => {
    await transition(tx, actor.orgId, run.id, ["draft"], {
      payDate: input.payDate,
      inputsChangedAt: deps.clock.now(),
      updatedAt: deps.clock.now(),
    });
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.run_updated",
      targetType: "payroll_run",
      targetId: run.id,
      diff: { payDate: { from: run.payDate, to: input.payDate } },
    });
  });
  return loadRun(deps.db, actor.orgId, runId);
}

export async function deleteRun(deps: AppDeps, actor: PayrollActor, runId: string) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  assertDraft(run);
  await deps.db.transaction(async (tx) => {
    await lockDraft(tx, deps, run, false);
    await payrollPorts(deps).reimbursements.release(tx, actor.orgId, run.id);
    await tx.delete(payrollRuns).where(and(eq(payrollRuns.id, run.id), eq(payrollRuns.status, "draft")));
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.run_deleted",
      targetType: "payroll_run",
      targetId: run.id,
      meta: { month: run.month, kind: run.kind },
    });
  });
}

// ---------------------------------------------------------------------------
// Items

export interface ItemInput {
  overtimeSourceId?: string | null;
  holidayDate?: string | null;
  employeeId: string;
  kind: RunItemKind;
  label: string;
  amountCents?: number | null;
  wageClass?: "OW" | "AW" | null;
  cpfLiable?: boolean;
  awPayableDate?: string | null;
  minutes?: number | null;
  days?: number | null;
  date?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  deductionCategory?: DeductionCategory | null;
}

function validateItem(run: PayrollRun, input: ItemInput) {
  const issues: { path: string; message: string }[] = [];
  if (
    input.holidayDate &&
    (input.kind !== "other_earning" || input.holidayDate < run.periodStart || input.holidayDate > run.periodEnd)
  )
    issues.push({
      path: "holidayDate",
      message: "Use an other earning item and a holiday date within the run's period.",
    });
  const needsAmount = ["bonus", "commission", "backpay", "other_earning", "deduction"].includes(input.kind);
  if (input.overtimeSourceId && input.kind !== "overtime")
    issues.push({ path: "overtimeSourceId", message: "Only an overtime item can override approved overtime." });
  if (needsAmount && (input.amountCents === null || input.amountCents === undefined || input.amountCents <= 0)) {
    issues.push({ path: "amountCents", message: "Enter an amount greater than S$0.00." });
  }
  if ((input.kind === "overtime" || input.kind === "hours") && !(input.minutes && input.minutes > 0)) {
    issues.push({ path: "minutes", message: "Enter the time in minutes, more than 0." });
  }
  if (
    (input.kind === "scheduled_days" || input.kind === "days_worked") &&
    !(input.days !== null && input.days !== undefined && input.days >= 0 && Number.isInteger(input.days * 2))
  ) {
    issues.push({ path: "days", message: "Enter the number of days in half days (e.g. 22 or 21.5)." });
  }
  if (input.kind === "unpaid_leave" && !(input.days && input.days > 0 && Number.isInteger(input.days * 2))) {
    issues.push({ path: "days", message: "Enter the days of no-pay leave in half days (e.g. 1 or 1.5)." });
  }
  if (input.kind === "deduction" && !input.deductionCategory) {
    issues.push({
      path: "deductionCategory",
      message: `Choose the deduction category (${Object.values(DEDUCTION_CATEGORIES)
        .map((c) => c.label)
        .join(", ")}).`,
    });
  }
  if (input.wageClass === "AW" && !input.awPayableDate) {
    issues.push({
      path: "awPayableDate",
      message: `Enter the date this AW became due and payable (${dateLabel(run.periodStart)}–${dateLabel(run.periodEnd)}).`,
    });
  }
  if (input.date && (input.date < run.periodStart || input.date > run.periodEnd)) {
    issues.push({
      path: "date",
      message: `Choose a date within the period (${dateLabel(run.periodStart)}–${dateLabel(run.periodEnd)}).`,
    });
  }
  if (input.periodStart && input.periodEnd && input.periodStart > input.periodEnd) {
    issues.push({ path: "periodEnd", message: "The overtime period must end on or after it starts." });
  }
  if (issues.length) throw new AppError("validation_failed", issues[0]?.message ?? "Check the item.", { issues });
}

function itemValues(input: ItemInput) {
  return {
    employeeId: input.employeeId,
    overtimeSourceId: input.overtimeSourceId ?? null,
    holidayDate: input.holidayDate ?? null,
    kind: input.kind,
    label: input.label.trim(),
    amountCents: input.amountCents ?? null,
    wageClass:
      input.wageClass ??
      (["bonus"].includes(input.kind)
        ? "AW"
        : ["commission", "backpay", "other_earning"].includes(input.kind)
          ? "OW"
          : null),
    cpfLiable: input.cpfLiable ?? true,
    awPayableDate: input.awPayableDate ?? null,
    minutes: input.minutes ?? null,
    halfDays: input.days === null || input.days === undefined ? null : Math.round(input.days * 2),
    itemDate: input.date ?? null,
    periodStart: input.periodStart ?? null,
    periodEnd: input.periodEnd ?? null,
    deductionCategory: input.deductionCategory ?? null,
  };
}

async function assertEmployeeInRun(db: Db, run: PayrollRun, employeeId: string) {
  const ids = await runEmployeeIds(db, run);
  if (!ids.includes(canonicalUuid(employeeId)))
    throw new AppError("not_found", "That employee isn't in this payroll run.");
}

/** A run item's unique keys, answered as the fix (one holiday amount and one OT override per run). */
async function withItemConflicts(db: Db, work: (tx: Db) => Promise<void>): Promise<void> {
  try {
    await db.transaction(work);
  } catch (err) {
    if (isUniqueViolation(err, "payroll_run_items_holiday_unique"))
      conflict("This employee already has an item for that public holiday in this run. Edit that item instead.");
    if (isUniqueViolation(err, "payroll_run_items_ot_source_unique"))
      conflict("This run already has an item for that overtime claim. Edit that item instead.");
    throw err;
  }
}

export async function addItem(deps: AppDeps, actor: PayrollActor, runId: string, input: ItemInput) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  assertDraft(run);
  await assertEmployeeInRun(deps.db, run, input.employeeId);
  validateItem(run, input);
  if (input.overtimeSourceId) {
    const overtime = await payrollPorts(deps).overtime.listApproved(actor.orgId, "0001-01-01", run.periodEnd);
    if (!overtime.some((o) => o.sourceId === input.overtimeSourceId && o.employeeId === input.employeeId))
      throw new AppError("not_found", "That approved overtime claim doesn't exist or isn't for this employee.");
  }
  const id = deps.ids.newId();
  await withItemConflicts(deps.db, async (tx) => {
    await lockDraft(tx, deps, run);
    await tx.insert(payrollRunItems).values({
      id,
      orgId: actor.orgId,
      runId: run.id,
      ...itemValues(input),
      createdBy: actor.userId,
      createdAt: deps.clock.now(),
    });
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.item_added",
      targetType: "payroll_run",
      targetId: run.id,
      meta: {
        itemId: id,
        employeeId: input.employeeId,
        kind: input.kind,
        selfEarnings: sameUuid(actor.employeeId, input.employeeId) && isEarningsInput(input.kind),
      },
      diff: { amountCents: { changed: true } },
    });
  });
  return id;
}

export async function updateItem(deps: AppDeps, actor: PayrollActor, runId: string, itemId: string, input: ItemInput) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  assertDraft(run);
  const [existing] = await deps.db
    .select()
    .from(payrollRunItems)
    .where(
      and(eq(payrollRunItems.orgId, actor.orgId), eq(payrollRunItems.runId, run.id), eq(payrollRunItems.id, itemId)),
    );
  if (!existing) throw new AppError("not_found", "That pay item doesn't exist or you can't see it.");
  await assertEmployeeInRun(deps.db, run, input.employeeId);
  validateItem(run, input);
  if (input.overtimeSourceId) {
    const overtime = await payrollPorts(deps).overtime.listApproved(actor.orgId, "0001-01-01", run.periodEnd);
    if (!overtime.some((o) => o.sourceId === input.overtimeSourceId && o.employeeId === input.employeeId))
      throw new AppError("not_found", "That approved overtime claim doesn't exist or isn't for this employee.");
  }
  await withItemConflicts(deps.db, async (tx) => {
    await lockDraft(tx, deps, run);
    await tx.update(payrollRunItems).set(itemValues(input)).where(eq(payrollRunItems.id, itemId));
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.item_updated",
      targetType: "payroll_run",
      targetId: run.id,
      meta: {
        itemId,
        employeeId: input.employeeId,
        kind: input.kind,
        selfEarnings: sameUuid(actor.employeeId, input.employeeId) && isEarningsInput(input.kind),
      },
      diff: { amountCents: { changed: true } },
    });
  });
}

export async function deleteItem(deps: AppDeps, actor: PayrollActor, runId: string, itemId: string) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  assertDraft(run);
  const [existing] = await deps.db
    .select()
    .from(payrollRunItems)
    .where(
      and(eq(payrollRunItems.orgId, actor.orgId), eq(payrollRunItems.runId, run.id), eq(payrollRunItems.id, itemId)),
    );
  if (!existing) throw new AppError("not_found", "That pay item doesn't exist or you can't see it.");
  await deps.db.transaction(async (tx) => {
    await lockDraft(tx, deps, run);
    await tx.delete(payrollRunItems).where(eq(payrollRunItems.id, itemId));
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.item_deleted",
      targetType: "payroll_run",
      targetId: run.id,
      meta: { itemId, kind: existing.kind },
    });
  });
}

// ---------------------------------------------------------------------------
// Compute

interface Computed {
  input: PayInput;
  inputHash: string;
  result: PayResult;
  resultHash: string;
  /** The bank account to pay, as at the pay date (finding #10). */
  payee: PayeeSnapshot | null;
}

async function computeAll(deps: AppDeps, run: PayrollRun): Promise<{ computed: Computed[]; claimIds: string[] }> {
  const ports = payrollPorts(deps);
  // An adjustment carries the reimbursements its replaced chain reserved or paid (finding #8).
  const carryFromRunIds = run.kind === "adjustment" ? await replacedChain(deps.db, run.orgId, run) : [];
  const bonusOnly = isBonusRun(run);
  const claims = bonusOnly
    ? []
    : await ports.reimbursements.listPayable(run.orgId, run.periodEnd, { runId: run.id, carryFromRunIds });
  const unavailable = await unavailableFeeds(deps.db, run, carryFromRunIds);
  const overtime = bonusOnly
    ? []
    : (await ports.overtime.listApproved(run.orgId, "0001-01-01", run.periodEnd)).filter(
        (o) => !unavailable.has(`attendance:${o.sourceId}`),
      );
  const unpaidLeave = bonusOnly ? [] : await ports.unpaidLeave.listUnpaid(run.orgId, run.periodStart, run.periodEnd);
  const daysWorked = bonusOnly ? [] : await ports.daysWorked.listDaysWorked(run.orgId, run.periodStart, run.periodEnd);
  const scheduledDays = bonusOnly
    ? []
    : await ports.scheduledDays.listScheduledDays(run.orgId, run.periodStart, run.periodEnd);
  // A request approved after this run's pay date belongs to a later run, even within the same month.
  const encashments = bonusOnly
    ? []
    : await ports.encashments.listApproved(run.orgId, minDate(run.periodEnd, run.payDate));
  const inputs = await buildSnapshots(deps.db, {
    run,
    claims,
    overtime,
    unpaidLeave,
    daysWorked,
    hoursWorked: bonusOnly ? undefined : ports.hoursWorked,
    scheduledDays,
    encashments,
  });
  // Preserve the exact earning/payable date from the replaced chain, including legacy paid feeds.
  if (carryFromRunIds.length) {
    const prior = await deps.db
      .select()
      .from(payrollPayslips)
      .where(orgScope(deps.db, run.orgId).where(payrollPayslips, inArray(payrollPayslips.runId, carryFromRunIds)));
    for (const input of inputs) {
      const carried = new Map<string, RunItemInput>();
      for (const runId of carryFromRunIds)
        for (const slip of prior.filter((s) => s.runId === runId && s.employeeId === input.employee.id))
          for (const item of slip.input.items)
            if (item.id.startsWith("encashment:") && !carried.has(item.id)) carried.set(item.id, item);
      input.items = input.items.filter((i) => !carried.has(i.id)).concat([...carried.values()]);
    }
  }
  await appendHolidayPay(deps, run, inputs);
  for (const input of inputs) input.items = input.items.filter((i) => !unavailable.has(i.id));
  const accounts = await liveAccounts(
    deps.db,
    run.orgId,
    inputs.map((i) => i.employee.id),
    run.payDate,
  );
  const computed: Computed[] = [];
  for (const input of inputs) {
    const result = computeEmployeePay(input);
    computed.push({
      input,
      inputHash: await canonicalHash(input),
      result,
      resultHash: await canonicalHash(result),
      payee: toPayee(accounts.get(input.employee.id)),
    });
  }
  const inRun = new Set(inputs.map((i) => i.employee.id));
  return {
    computed,
    claimIds: [
      ...new Set(
        claims
          .filter((c) => inRun.has(c.employeeId) && !c.carriedFromRunId)
          .map((c) => c.claimId)
          .sort(),
      ),
    ],
  };
}

async function runInputHash(run: PayrollRun, computed: Computed[]): Promise<string> {
  return canonicalHash({
    payDate: run.payDate,
    employees: computed.map((c) => [c.input.employee.id, c.inputHash]),
    // A bank change makes the run stale like any other input (finding #10).
    payees: computed.map((c) => [c.input.employee.id, c.payee]),
  });
}

const MOM_GROSS_RATE = "https://www.mom.gov.sg/employment-practices/salary/monthly-and-daily-salary";

/**
 * Allowances paid in this run that have no gross-rate answer yet. Asked up front, every run, so it is
 * settled before a public holiday on an off day blocks payroll or an encashment request is refused.
 */
function unclassifiedAllowances(run: PayrollRun, inputs: readonly PayInput[]): PayIssue | null {
  if (isBonusRun(run)) return null;
  const names = new Map<string, string>();
  for (const input of inputs)
    for (const a of input.allowances)
      if (a.grossRateIncluded === null || a.grossRateIncluded === undefined) names.set(a.code, a.name);
  if (!names.size) return null;
  const codes = [...names.keys()].sort();
  const list = codes.map((c) => names.get(c)).join(", ");
  return {
    code: "ALLOWANCE_GROSS_RATE_UNSET",
    severity: "warning",
    message: `${list} ${codes.length === 1 ? "isn't" : "aren't"} classified for the gross rate of pay yet. Payroll needs it to pay a public holiday that falls on an off day, and leave encashment needs it too. Set it in Payroll → Allowance treatment: include fixed salary allowances; exclude travelling, food and housing allowances and variable payments.`,
    source: MOM_GROSS_RATE,
    ref: { allowanceCodes: codes },
  };
}

async function runLevelIssues(
  db: Db,
  run: PayrollRun,
  headcount: number,
  inputs: readonly PayInput[] = [],
): Promise<PayIssue[]> {
  const issues: PayIssue[] = [];
  const unclassified = unclassifiedAllowances(run, inputs);
  if (unclassified) issues.push(unclassified);
  const [profile] = await db.select().from(companyProfiles).where(eq(companyProfiles.orgId, run.orgId));
  const missing = [
    !profile?.legalName && "legal name",
    !profile?.uen && "UEN",
    !profile?.csn && "CPF Submission Number (CSN)",
    !(profile?.addressStreet && profile.postalCode) && "registered address",
  ].filter(Boolean);
  if (missing.length) {
    issues.push({
      code: "COMPANY_PROFILE_INCOMPLETE",
      severity: "blocking",
      message: `Payroll can't be finalised until the company profile has its ${missing.join(", ")}. Add ${missing.length === 1 ? "it" : "them"} in Settings → Company.`,
      source: null,
    });
  }
  if (headcount === 0) {
    issues.push({
      code: "NO_EMPLOYEES",
      severity: "blocking",
      message: `Nobody is employed in ${monthLabel(run.month)} for this run. Check hire dates in People.`,
      source: null,
    });
  }
  const due = salaryDueBy(run.periodEnd);
  if (run.payDate > due) {
    issues.push({
      code: "EA_SALARY_PAID_LATE",
      severity: "warning",
      message: `Salary must be paid within 7 days after the salary period ends (by ${dateLabel(due)}; EA s 21, calendar days). The pay date is ${dateLabel(run.payDate)}.`,
      source: EA_S21,
    });
  }
  const dow = dayOfWeek(run.payDate);
  let holiday: string | null = null;
  try {
    holiday =
      publicHolidays(Number(run.payDate.slice(0, 4))).find(
        (h) => h.date === run.payDate || h.observedOn === run.payDate,
      )?.name ?? null;
  } catch {
    holiday = null;
  }
  if (dow === 0 || dow === 6 || holiday) {
    issues.push({
      code: "PAY_DATE_NOT_WORKING_DAY",
      severity: "info",
      message: `The pay date ${dateLabel(run.payDate)} is ${holiday ? `a public holiday (${holiday})` : dow === 0 ? "a Sunday" : "a Saturday"}. Payment into the employee's bank account may be made on any day (EA s 25(2)), but some transfers only credit on the next banking day; cash and cheque must be paid on a working day.`,
      source: EA_S25,
    });
  }
  const unfinished = await db
    .select({ month: payrollRuns.month })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.orgId, run.orgId),
        eq(payrollRuns.kind, "regular"),
        inArray(payrollRuns.status, ["draft", "in_review"]),
        ne(payrollRuns.id, run.id),
      ),
    );
  const earlierOpen = unfinished
    .map((r) => r.month)
    .filter((m) => m < run.month && m.slice(0, 4) === run.month.slice(0, 4))
    .sort();
  if (earlierOpen.length) {
    issues.push({
      code: "EARLIER_MONTH_NOT_FINALISED",
      severity: "warning",
      message: `${monthLabel(earlierOpen[0] as string)} payroll is not approved yet, so this run's CPF year-to-date figures leave it out. Approve the earlier month first, then recompute this run.`,
      source: null,
    });
  }
  if (run.kind === "adjustment") {
    const [later] = await db
      .select({ id: payrollRuns.id, month: payrollRuns.month })
      .from(payrollRuns)
      .where(
        and(
          eq(payrollRuns.orgId, run.orgId),
          inArray(payrollRuns.status, ["approved", "paid"]),
          ne(payrollRuns.id, run.id),
        ),
      )
      .orderBy(desc(payrollRuns.month))
      .limit(1);
    if (later && later.month > run.month && later.month.slice(0, 4) === run.month.slice(0, 4)) {
      issues.push({
        code: "ADJUSTMENT_LATER_MONTHS",
        severity: "warning",
        message: `${monthLabel(later.month)} was already finalised with CPF year-to-date figures from before this adjustment. The AW ceiling is reconciled again in December or the last month of employment.`,
        source: null,
      });
    }
  }
  return issues;
}

async function totalsFor(db: Db, run: PayrollRun, computed: Computed[], runIssues: PayIssue[]): Promise<RunTotals> {
  const t: RunTotals = {
    headcount: computed.length,
    grossCents: 0,
    netCents: 0,
    netPayableCents: 0,
    reimbursementsCents: 0,
    cpfEmployeeCents: 0,
    cpfEmployerCents: 0,
    cpfEmployeeShareAbsorbedCents: 0,
    cpfAwRecoveredCents: 0,
    cpfTotalChargedCents: 0,
    shgCents: 0,
    shgChargedByFund: {},
    shgDonors: {},
    sdlChargedCents: 0,
    sdlMonthCents: 0,
    fwlCents: 0,
    employerCostCents: 0,
    blocking: runIssues.filter((i) => i.severity === "blocking").length,
    warnings: runIssues.filter((i) => i.severity === "warning").length,
  };
  for (const { result: r } of computed) {
    t.grossCents += r.totals.grossCents;
    t.netCents += r.totals.netCents;
    t.netPayableCents += r.totals.netPayableCents;
    t.reimbursementsCents += r.totals.reimbursementsCents;
    t.cpfEmployeeCents += r.totals.cpfEmployeeCents;
    t.cpfEmployerCents += r.totals.cpfEmployerCents;
    t.cpfTotalChargedCents += r.charged.cpfTotalCents;
    t.cpfEmployeeShareAbsorbedCents =
      (t.cpfEmployeeShareAbsorbedCents ?? 0) + (r.totals.cpfEmployeeShareAbsorbedCents ?? 0);
    t.cpfAwRecoveredCents = (t.cpfAwRecoveredCents ?? 0) + (r.totals.cpfAwRecoveredCents ?? 0);
    t.shgCents += r.totals.shgCents;
    for (const [f, v] of Object.entries(r.charged.shgCents)) {
      t.shgChargedByFund[f] = (t.shgChargedByFund[f] ?? 0) + (v ?? 0);
      if ((v ?? 0) > 0) t.shgDonors[f] = (t.shgDonors[f] ?? 0) + 1;
    }
    t.fwlCents += r.totals.fwlCents;
    t.blocking += r.issues.filter((i) => i.severity === "blocking").length;
    t.warnings += r.issues.filter((i) => i.severity === "warning").length;
  }
  const sdl = await monthSdl(
    db,
    run,
    computed.map((c) => ({ employeeId: c.input.employee.id, wagesCents: c.result.totals.totalWagesCents })),
  );
  t.sdlMonthCents = sdl.sdlMonthCents;
  t.sdlChargedCents = sdl.sdlChargedCents;
  t.employerCostCents = t.cpfEmployerCents + (t.cpfEmployeeShareAbsorbedCents ?? 0) + t.sdlChargedCents + t.fwlCents;
  return t;
}

/** The approved and paid runs of one month with each payslip's wages: what the month's SDL is rebuilt from. */
interface MonthRuns {
  runs: { id: string; totals: RunTotals | null; supersededByRunId: string | null }[];
  slips: { employeeId: string; runId: string; wagesCents: number; countsRun: boolean }[];
}

/**
 * One batched read of the month: its approved and paid runs (superseded originals included) and
 * their payslips' own wages (`totals.totalWagesCents`, what the engine adds up for SDL). With
 * `countsRunId`, each payslip also says whether it counted that run among the month's earlier runs
 * (`monthBefore.runIds`).
 */
async function loadMonthRuns(db: Db, orgId: string, month: string, countsRunId?: string): Promise<MonthRuns> {
  const runs = await db
    .select({ id: payrollRuns.id, totals: payrollRuns.totals, supersededByRunId: payrollRuns.supersededByRunId })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.orgId, orgId),
        eq(payrollRuns.month, month),
        inArray(payrollRuns.status, ["approved", "paid"]),
      ),
    );
  if (runs.length === 0) return { runs, slips: [] };
  const slips = await db
    .select({
      employeeId: payrollPayslips.employeeId,
      runId: payrollPayslips.runId,
      wagesCents: sql<number>`${payrollPayslips.result}->'totals'->'totalWagesCents'`,
      countsRun: countsRunId
        ? sql<boolean>`coalesce(${payrollPayslips.input}->'monthBefore'->'runIds' @> ${JSON.stringify([countsRunId])}::jsonb, false)`
        : sql<boolean>`false`,
    })
    .from(payrollPayslips)
    .where(
      and(
        eq(payrollPayslips.orgId, orgId),
        inArray(
          payrollPayslips.runId,
          runs.map((r) => r.id),
        ),
      ),
    );
  return { runs, slips };
}

/**
 * The employer's SDL for a month, rounded down to the dollar once, from each employee's total wages
 * in the `standing` runs plus `own` (the run being worked out). The statutory per-employee figure
 * (rate, minimum, maximum) is taken on that total, as the engine does for a payslip; an employee the
 * engine reports an SDL issue for counts as nothing here too.
 */
function monthSdlTotalCents(
  month: string,
  snapshot: MonthRuns,
  standing: ReadonlySet<string>,
  own: readonly { employeeId: string; wagesCents: number }[] = [],
): number {
  const wages = new Map<string, number>();
  for (const s of snapshot.slips)
    if (standing.has(s.runId)) wages.set(s.employeeId, (wages.get(s.employeeId) ?? 0) + s.wagesCents);
  for (const o of own) wages.set(o.employeeId, (wages.get(o.employeeId) ?? 0) + o.wagesCents);
  const units = [...wages.values()].map((totalWagesCents) => {
    try {
      return { units1e4Cent: computeSdl({ month, totalWagesCents }).units1e4Cent };
    } catch {
      return { units1e4Cent: 0 };
    }
  });
  return computeSdlTotal(units).payableCents;
}

/**
 * SDL is an employer-wide figure: the month's total, rounded once (sg-rules computeSdlTotal), less what
 * the month's approved runs already charged. It depends on the other runs of the month, not only on
 * this run's employees, so a run computed before another one was approved is stale (`assertFresh`,
 * `assertMonthCurrent`).
 *
 * The total is rebuilt from wages, never from the cumulative SDL a payslip happened to record: each
 * employee's wages are summed over the runs that stand (approved or paid, not superseded by an
 * adjustment, not this run's own replaced chain) plus this run's, and the statutory computation is
 * applied once to that sum. A payslip's cumulative figure goes out of date as soon as an earlier run
 * is adjusted, and two runs computed without seeing each other would each hide half of it.
 */
async function monthSdl(
  db: Db,
  run: PayrollRun,
  own: readonly { employeeId: string; wagesCents: number }[],
): Promise<{ sdlMonthCents: number; sdlChargedCents: number }> {
  const month = await loadMonthRuns(db, run.orgId, run.month);
  const chain = new Set(await replacedChain(db, run.orgId, run));
  const others = month.runs.filter((r) => r.id !== run.id);
  const standing = new Set(others.filter((r) => !r.supersededByRunId && !chain.has(r.id)).map((r) => r.id));
  const sdlMonthCents = monthSdlTotalCents(run.month, month, standing, own);
  return {
    sdlMonthCents,
    sdlChargedCents: sdlMonthCents - others.reduce((sum, o) => sum + (o.totals?.sdlChargedCents ?? 0), 0),
  };
}

export async function computeRun(deps: AppDeps, actor: PayrollActor, runId: string) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  assertDraft(run);
  const { computed, claimIds } = await computeAll(deps, run);
  const runIssues = await runLevelIssues(
    deps.db,
    run,
    computed.length,
    computed.map((c) => c.input),
  );
  const totals = await totalsFor(deps.db, run, computed, runIssues);
  const inputHash = await runInputHash(run, computed);
  const resultHash = await canonicalHash(computed.map((c) => [c.input.employee.id, c.resultHash]));
  const now = deps.clock.now();
  await deps.db.transaction(async (tx) => {
    // First statement: holds the run's row lock and refuses a run that left draft meanwhile.
    await transition(tx, actor.orgId, run.id, ["draft"], {
      computedAt: now,
      inputHash,
      resultHash,
      totals,
      issues: runIssues,
      updatedAt: now,
    });
    await reserveFeeds(
      tx,
      run,
      computed.map((c) => c.input),
      run.kind === "adjustment" ? await replacedChain(tx, run.orgId, run) : [],
    );
    const ports = payrollPorts(deps);
    await ports.reimbursements.release(tx, actor.orgId, run.id);
    if (claimIds.length) await ports.reimbursements.reserve(tx, actor.orgId, run.id, claimIds);
    await tx
      .delete(payrollPayslips)
      .where(and(eq(payrollPayslips.orgId, actor.orgId), eq(payrollPayslips.runId, run.id)));
    // Keep each statement well below PostgreSQL's bind parameter limit.
    const batchSize = 100;
    for (let i = 0; i < computed.length; i += batchSize) {
      await tx.insert(payrollPayslips).values(
        computed.slice(i, i + batchSize).map((c) => ({
          id: deps.ids.newId(),
          orgId: actor.orgId,
          runId: run.id,
          employeeId: c.input.employee.id,
          employeeNumber: c.input.employee.employeeNumber,
          employeeName: c.input.employee.legalName,
          input: c.input,
          inputHash: c.inputHash,
          result: c.result,
          resultHash: c.resultHash,
          grossCents: c.result.totals.grossCents,
          netCents: c.result.totals.netCents,
          netPayableCents: c.result.totals.netPayableCents,
          cpfEmployeeCents: c.result.totals.cpfEmployeeCents,
          cpfEmployerCents: c.result.totals.cpfEmployerCents,
          blockingCount: c.result.issues.filter((i) => i.severity === "blocking").length,
          warningCount: c.result.issues.filter((i) => i.severity === "warning").length,
          payee: c.payee,
          createdAt: now,
        })),
      );
    }
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.run_computed",
      targetType: "payroll_run",
      targetId: run.id,
      meta: { headcount: computed.length, inputHash, resultHash, blocking: totals.blocking, warnings: totals.warnings },
    });
  });
  return loadRun(deps.db, actor.orgId, runId);
}

/**
 * What this run charges for SDL changed under it: another run of the month was approved, returned or
 * replaced. Only the charge decides (it is what payroll, the cost report and the EZPay file use); the
 * month total beside it moves with any other run's wages, even when the charge stays the same.
 */
const sdlChanged = (run: PayrollRun, sdl: { sdlChargedCents: number }) =>
  run.totals !== null && run.totals.sdlChargedCents !== sdl.sdlChargedCents;

/**
 * 409 when the live records, or what the month's other runs charged, no longer match what was
 * computed. Runs inside the submit transaction, under the month lock (`deps.db` is that transaction).
 */
async function assertFresh(deps: AppDeps, run: PayrollRun) {
  if (!run.computedAt || !run.inputHash) conflict("Compute the run before submitting it.");
  const { computed } = await computeAll(deps, run);
  const hash = await runInputHash(run, computed);
  if (hash !== run.inputHash) {
    conflict(
      "Employee records or earlier runs changed after this run was computed. Recompute the run, review the changes, then submit again.",
      { stale: true },
    );
  }
  // SDL covers the whole employer, so another run of the month for different employees changes it
  // without touching any of this run's employee inputs (finding P2).
  const sdl = await monthSdl(
    deps.db,
    run,
    computed.map((c) => ({ employeeId: c.input.employee.id, wagesCents: c.result.totals.totalWagesCents })),
  );
  if (sdlChanged(run, sdl)) {
    conflict(
      `Another ${monthLabel(run.month)} run was approved or changed after this run was computed, and SDL is charged once across the whole month. Recompute the run, review the changes, then submit again.`,
      { stale: true, sdl: true },
    );
  }
}

/**
 * Approval doesn't recompute, so before accepting a reviewed computation, check that the month's other
 * runs still contribute what they did when it was computed (the same-month dependencies only: later
 * edits to an employee's record keep their existing rules). Runs under the month lock, inside the
 * decision's transaction. Two things depend on the other runs:
 * - each employee's CPF ceilings, SHG and CDAC for the month count the month's approved runs that
 *   paid them (`monthBefore.runIds` of the stored payslip);
 * - the employer-wide SDL charge (`monthSdl`), from the stored payslips' own wages.
 */
async function assertMonthCurrent(db: Db, run: PayrollRun) {
  const slips = await db
    .select({ employeeId: payrollPayslips.employeeId, input: payrollPayslips.input, result: payrollPayslips.result })
    .from(payrollPayslips)
    .where(and(eq(payrollPayslips.orgId, run.orgId), eq(payrollPayslips.runId, run.id)));
  const ids = slips.map((s) => s.employeeId);
  const paidByOthers = ids.length
    ? await db
        .select({ employeeId: payrollPayslips.employeeId, runId: payrollPayslips.runId })
        .from(payrollPayslips)
        .innerJoin(
          payrollRuns,
          and(eq(payrollRuns.orgId, payrollPayslips.orgId), eq(payrollRuns.id, payrollPayslips.runId)),
        )
        .where(
          and(
            eq(payrollPayslips.orgId, run.orgId),
            inArray(payrollPayslips.employeeId, ids),
            eq(payrollRuns.month, run.month),
            inArray(payrollRuns.status, ["approved", "paid"]),
            ne(payrollRuns.id, run.id),
          ),
        )
    : [];
  const stale = (why: string, details: Record<string, unknown>): never =>
    conflict(
      `${why} This run can't be approved with these figures: withdraw it to draft, recompute it, then submit it again.`,
      {
        stale: true,
        ...details,
      },
    );
  for (const s of slips) {
    const reviewed = [...(s.input.monthBefore?.runIds ?? [])].sort().join(",");
    const now = paidByOthers
      .filter((o) => o.employeeId === s.employeeId)
      .map((o) => o.runId)
      .sort()
      .join(",");
    if (reviewed !== now)
      stale(
        `Another ${monthLabel(run.month)} run that paid ${s.input.employee.legalName} was approved or changed after this run was computed, so their CPF for the month is out of date.`,
        { employeeId: s.employeeId },
      );
  }
  const sdl = await monthSdl(
    db,
    run,
    slips.map((s) => ({ employeeId: s.employeeId, wagesCents: s.result.totals.totalWagesCents })),
  );
  if (sdlChanged(run, sdl))
    stale(
      `Another ${monthLabel(run.month)} run was approved or changed after this run was computed, so its SDL charge is out of date.`,
      { sdl: true },
    );
}

// ---------------------------------------------------------------------------
// Lifecycle

const runKindLabel = (r: { kind: PayrollRun["kind"]; offCycleReason: PayrollRun["offCycleReason"] }) =>
  r.kind === "regular"
    ? "regular"
    : r.kind === "adjustment"
      ? "adjustment"
      : r.offCycleReason === "bonus"
        ? "bonus"
        : "final pay";

/**
 * Another run of the same month, for some of the same employees, waiting for approval. Each run's
 * CPF ceilings, SHG and SDL count only the month's approved runs and approval does not recompute,
 * so both approved together would charge the month as if the other run didn't exist.
 */
async function assertNoSameMonthReview(db: Db, run: PayrollRun) {
  const others = await db
    .select({ id: payrollRuns.id, kind: payrollRuns.kind, offCycleReason: payrollRuns.offCycleReason })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.orgId, run.orgId),
        eq(payrollRuns.month, run.month),
        eq(payrollRuns.status, "in_review"),
        ne(payrollRuns.id, run.id),
      ),
    );
  if (!others.length) return;
  const slips = await db
    .select({ runId: payrollPayslips.runId, employeeId: payrollPayslips.employeeId })
    .from(payrollPayslips)
    .where(
      and(eq(payrollPayslips.orgId, run.orgId), inArray(payrollPayslips.runId, [run.id, ...others.map((o) => o.id)])),
    );
  const mine = new Set(slips.filter((s) => s.runId === run.id).map((s) => s.employeeId));
  const other = others.find((o) => slips.some((s) => s.runId === o.id && mine.has(s.employeeId)));
  if (!other) return;
  conflict(
    `${monthLabel(run.month)}'s ${runKindLabel(other)} run for some of the same employees is waiting for approval, and its pay counts towards this run's CPF ceilings. Have it approved or rejected first, then recompute this run and submit it.`,
    { runId: other.id },
  );
}

export async function submitRun(deps: AppDeps, actor: PayrollActor, runId: string) {
  const early = await loadRun(deps.db, actor.orgId, runId);
  assertDraft(early);
  await deps.db.transaction(async (tx) => {
    // The month lock first: from here to the commit nothing else can enter review, be approved or be
    // returned to draft for this month, so the checks below stay true when the run is written
    // (finding P1: two submissions each saw nothing else waiting). Everything after it reads
    // through `tx`: the run, the month's other runs and the freshness check.
    await lockPayrollMonth(tx, actor.orgId, early.month);
    const run = await loadRun(tx, actor.orgId, runId);
    assertDraft(run);
    await assertNoSameMonthReview(tx, run);
    await assertFresh({ ...deps, db: tx }, run);
    const runIssues = await runLevelIssues(tx, run, run.totals?.headcount ?? 0);
    const blocking =
      (run.totals?.blocking ?? 0) -
      (run.issues ?? []).filter((i) => i.severity === "blocking").length +
      runIssues.filter((i) => i.severity === "blocking").length;
    if (blocking > 0) {
      conflict(
        `Resolve the ${blocking} blocking ${blocking === 1 ? "issue" : "issues"} first; they are listed at the top of the run.`,
        { blocking },
      );
    }
    // Still refuses if the run is recomputed or its inputs edited after the freshness check above.
    await transition(
      tx,
      actor.orgId,
      run.id,
      ["draft"],
      {
        status: "in_review",
        submittedBy: actor.userId,
        submittedAt: deps.clock.now(),
        // A rejected run is undecided again (returning a month to draft compares decision times).
        decidedBy: null,
        decidedAt: null,
        selfApproved: false,
        decisionComment: null,
        updatedAt: deps.clock.now(),
      },
      and(
        eq(payrollRuns.inputHash, run.inputHash as string),
        eq(payrollRuns.resultHash, run.resultHash as string),
        run.inputsChangedAt
          ? eq(payrollRuns.inputsChangedAt, run.inputsChangedAt)
          : isNull(payrollRuns.inputsChangedAt),
        // The employer-wide SDL charge is in neither hash: a computation that committed since the
        // freshness check rewrote the totals (a different SDL on the same inputs) and must not be
        // submitted over. The totals are what `assertFresh` just validated.
        run.totals ? sql`${payrollRuns.totals} = ${JSON.stringify(run.totals)}::jsonb` : undefined,
      ),
    );
    const { requestId } = await submitApproval(tx, deps, actor.audit, {
      orgId: actor.orgId,
      subjectType: "payroll_run",
      subjectId: run.id,
      requesterMembershipId: actor.membershipId,
      requesterEmployeeId: actor.employeeId,
      attributes: { amountCents: run.totals?.netPayableCents ?? 0, typeCode: run.kind },
      excludedDeciderMembershipIds: (await selfEarningsEditors(tx, actor.orgId, run.id)).map((m) => m.membershipId),
    });
    await tx.update(payrollRuns).set({ approvalRequestId: requestId }).where(eq(payrollRuns.id, run.id));
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.run_submitted",
      targetType: "payroll_run",
      targetId: run.id,
      meta: { approvalRequestId: requestId, inputHash: run.inputHash },
    });
  });
  return loadRun(deps.db, actor.orgId, runId);
}

export async function withdrawRun(deps: AppDeps, actor: PayrollActor, runId: string) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  if (run.status !== "in_review") conflict("Only a run in review can be withdrawn to draft.");
  await deps.db.transaction(async (tx) => {
    // Lock order request → run, as in a decision (decideTask locks the request, the adapter then the run).
    const withdrawn = await withdrawSubject(tx, deps, actor.audit, {
      orgId: actor.orgId,
      subjectType: "payroll_run",
      subjectId: run.id,
    });
    // The adapter's onWithdrawn returned the run to draft under the request lock.
    if (!withdrawn) conflict("This run's approval was already decided. Reload it to see the outcome.");
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.run_withdrawn",
      targetType: "payroll_run",
      targetId: run.id,
    });
  });
  return loadRun(deps.db, actor.orgId, runId);
}

/**
 * The approval adapter's state change, inside the caller's (the engine's) transaction. Exported for
 * `approval.ts`. Approval locks the run; rejection returns it to draft with the comment.
 */
export async function applyDecision(
  tx: Db,
  deps: AppDeps,
  audit: AuditContext,
  orgId: string,
  runId: string,
  decision: ApprovalDecision,
) {
  const run = await loadRun(tx, orgId, runId);
  if (run.status !== "in_review") conflict("This run is not waiting for a decision.");
  if (decision.outcome === "rejected") {
    await transition(tx, orgId, run.id, ["in_review"], {
      status: "draft",
      approvalRequestId: null,
      decidedBy: decision.decidedByUserId,
      decidedAt: decision.decidedAt,
      decisionComment: decision.comment,
      updatedAt: deps.clock.now(),
    });
    await recordAudit(tx, deps, audit, {
      action: "payroll.run_rejected",
      targetType: "payroll_run",
      targetId: run.id,
      meta: { comment: decision.comment },
    });
    return;
  }
  // Approval doesn't recompute: under the month lock, make sure the month's other runs still add up
  // with the figures that were reviewed (findings P1 and P2), then record the approval.
  await lockPayrollMonth(tx, orgId, run.month);
  await assertMonthCurrent(tx, run);
  await transition(tx, orgId, run.id, ["in_review"], {
    status: "approved",
    decidedBy: decision.decidedByUserId,
    decidedAt: decision.decidedAt,
    decisionComment: decision.comment,
    selfApproved: decision.selfApproved,
    updatedAt: deps.clock.now(),
  });
  // The approver approves these payees: refuse if a bank account changed after compute.
  const payees = await tx
    .select({
      employeeId: payrollPayslips.employeeId,
      employeeName: payrollPayslips.employeeName,
      payee: payrollPayslips.payee,
    })
    .from(payrollPayslips)
    .where(and(eq(payrollPayslips.orgId, orgId), eq(payrollPayslips.runId, run.id)));
  const changed = await changedPayees(tx, orgId, run.payDate, payees);
  if (changed.length) conflict(changedPayeesMessage(changed, "approval"), { changedPayees: changed });
  // Back pay paid by this run settles the employee's open back-pay notices.
  const paidBackpay = await tx
    .select({ employeeId: payrollRunItems.employeeId })
    .from(payrollRunItems)
    .where(
      and(eq(payrollRunItems.orgId, orgId), eq(payrollRunItems.runId, run.id), eq(payrollRunItems.kind, "backpay")),
    );
  if (paidBackpay.length) {
    await tx
      .update(payrollBackpayNotices)
      .set({ resolvedRunId: run.id })
      .where(
        and(
          eq(payrollBackpayNotices.orgId, orgId),
          inArray(payrollBackpayNotices.employeeId, [...new Set(paidBackpay.map((b) => b.employeeId))]),
          isNull(payrollBackpayNotices.resolvedRunId),
        ),
      );
  }
  if (run.kind === "adjustment" && run.adjustsRunId) {
    await tx
      .update(payrollRuns)
      .set({ supersededByRunId: run.id, updatedAt: deps.clock.now() })
      .where(and(eq(payrollRuns.orgId, orgId), eq(payrollRuns.id, run.adjustsRunId)));
  }
  await recordAudit(tx, deps, audit, {
    action: "payroll.run_approved",
    targetType: "payroll_run",
    targetId: run.id,
    meta: { selfApproved: decision.selfApproved, resultHash: run.resultHash, supersedes: run.adjustsRunId },
  });
  const [s] = await tx.select().from(payrollSettings).where(eq(payrollSettings.orgId, orgId));
  if (s?.autoRelease) {
    const missing = await releaseProblems(tx, orgId, run.id);
    if (missing.length === 0) await doRelease(tx, deps, audit, orgId, run.id, decision.decidedByUserId, true);
  }
}

async function releaseProblems(db: Db, orgId: string, runId: string) {
  const slips = await db
    .select()
    .from(payrollPayslips)
    .where(and(eq(payrollPayslips.orgId, orgId), eq(payrollPayslips.runId, runId)));
  const problems: { employeeName: string; missing: string[] }[] = [];
  for (const s of slips) {
    const missing = missingPayslipItems(s.input, s.result);
    if (missing.length) problems.push({ employeeName: s.employeeName, missing });
  }
  return problems;
}

async function doRelease(
  tx: Db,
  deps: AppDeps,
  audit: AuditContext,
  orgId: string,
  runId: string,
  userId: string,
  auto: boolean,
) {
  const now = deps.clock.now();
  const claimed = await tx
    .update(payrollRuns)
    .set({ releasedAt: now, releasedBy: userId, updatedAt: now })
    .where(
      and(
        eq(payrollRuns.orgId, orgId),
        eq(payrollRuns.id, runId),
        inArray(payrollRuns.status, ["approved", "paid"]),
        isNull(payrollRuns.releasedAt),
      ),
    )
    .returning({ id: payrollRuns.id });
  if (!claimed.length) {
    const current = await loadRun(tx, orgId, runId);
    if (current.status !== "approved" && current.status !== "paid")
      conflict("This run is no longer approved. Reload it before releasing payslips.");
    // A concurrent release already notified employees.
    return;
  }
  await tx
    .update(payrollPayslips)
    .set({ releasedAt: now })
    .where(and(eq(payrollPayslips.orgId, orgId), eq(payrollPayslips.runId, runId)));
  await recordAudit(tx, deps, audit, {
    action: "payslip.released",
    targetType: "payroll_run",
    targetId: runId,
    meta: { auto },
  });
  await notifyPayslipsReleased(tx, deps, orgId, runId);
}

/**
 * Tells each employee their payslip is ready (in-app, and email when configured), in the release
 * transaction. The notification names the month only: never an amount (notifications spec "Email
 * notifications"). Employees without an active membership get nothing.
 */
async function notifyPayslipsReleased(tx: Db, deps: AppDeps, orgId: string, runId: string) {
  const run = await loadRun(tx, orgId, runId);
  const slips = await tx
    .select({ id: payrollPayslips.id, employeeId: payrollPayslips.employeeId })
    .from(payrollPayslips)
    .where(and(eq(payrollPayslips.orgId, orgId), eq(payrollPayslips.runId, runId)));
  if (!slips.length) return;
  const members = await tx
    .select({ id: memberships.id, employeeId: memberships.employeeId })
    .from(memberships)
    .where(
      and(
        eq(memberships.orgId, orgId),
        eq(memberships.status, "active"),
        inArray(
          memberships.employeeId,
          slips.map((s) => s.employeeId),
        ),
      ),
    );
  const kind =
    run.kind === "adjustment"
      ? "revised payslip"
      : run.kind === "off_cycle"
        ? run.offCycleReason === "final_pay"
          ? "final pay payslip"
          : "bonus payslip"
        : "payslip";
  const title = `Your ${kind} for ${monthLabel(run.month)}`;
  for (const s of slips) {
    const recipients = members.filter((m) => m.employeeId === s.employeeId).map((m) => m.id);
    if (!recipients.length) continue;
    const link = `/me/payslips/${s.id}`;
    await notify(tx, deps, {
      orgId,
      recipients,
      kind: "payslip_released",
      title: `${title} is ready`,
      body: `Paid on ${dateLabel(run.payDate)}.`,
      link,
      subjectType: "payslip",
      subjectId: s.id,
      email: {
        headline: `${title} is ready.`,
        detail: `Paid on ${dateLabel(run.payDate)}.`,
        linkPath: link,
        actionLabel: "View payslip",
      },
    });
  }
}

export async function releaseRun(deps: AppDeps, actor: PayrollActor, runId: string) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  if (run.status !== "approved" && run.status !== "paid")
    conflict("Payslips can be released only after the run is approved.");
  if (run.releasedAt) return run;
  const problems = await releaseProblems(deps.db, actor.orgId, run.id);
  if (problems.length) {
    const first = problems[0] as { employeeName: string; missing: string[] };
    throw new AppError(
      "conflict",
      `Payslips can't be released: ${first.employeeName}'s payslip is missing ${first.missing.join(", ")}. ${first.missing.includes("Employer's full name") ? "Add the legal name in Settings → Company." : "Fix the record and reopen the run."}`,
      { problems },
    );
  }
  await deps.db.transaction(async (tx) => doRelease(tx, deps, actor.audit, actor.orgId, run.id, actor.userId, false));
  return loadRun(deps.db, actor.orgId, runId);
}

export async function markPaid(deps: AppDeps, actor: PayrollActor, runId: string) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  if (run.status !== "approved")
    conflict(run.status === "paid" ? "This run is already marked paid." : "Approve the run before marking it paid.");
  await deps.db.transaction(async (tx) => {
    await transition(
      tx,
      actor.orgId,
      run.id,
      ["approved"],
      { status: "paid", paidAt: deps.clock.now(), paidBy: actor.userId, updatedAt: deps.clock.now() },
      undefined,
      (current) =>
        conflict(
          current.status === "paid" ? "This run is already marked paid." : "Approve the run before marking it paid.",
        ),
    );
    const carryFromRunIds = run.kind === "adjustment" ? await replacedChain(tx, actor.orgId, run) : [];
    await payrollPorts(deps).reimbursements.markPaid(tx, actor.orgId, run.id, run.payDate, { carryFromRunIds });
    if (carryFromRunIds.length)
      await tx
        .update(payrollFeedReservations)
        .set({ runId: run.id })
        .where(
          and(eq(payrollFeedReservations.orgId, actor.orgId), inArray(payrollFeedReservations.runId, carryFromRunIds)),
        );
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.run_paid",
      targetType: "payroll_run",
      targetId: run.id,
      meta: { payDate: run.payDate },
    });
  });
  return loadRun(deps.db, actor.orgId, runId);
}

interface DependentRun {
  /** The run that rests on the returned one; unknown when only the month's SDL does. */
  id: string | null;
  month: string;
  kind: PayrollRun["kind"] | null;
  offCycleReason: PayrollRun["offCycleReason"];
  /** In `run`'s own month (CPF and SDL dependency), not a later month (year-to-date dependency). */
  sameMonth: boolean;
}

/**
 * A run whose figures rest on `run`'s being approved, so `run` can't leave approval without it.
 * - A run of the same month is dependent when one of its payslips counts `run` among the month's
 *   earlier runs (CPF ceilings, SHG), or when the other runs' SDL charges no longer cover the month
 *   without `run`: what the month would owe with `run` out of it (an adjustment's original standing
 *   again) must equal the charges the other runs carry as they stand, superseded originals included,
 *   or one of them was worked out on top of `run`. A history that was already short or over before
 *   `run` was approved therefore holds `run` too: reopen it to adjust instead.
 *   Both come from one batched read of the month, never from approval times, which can be equal.
 * - A run waiting for approval, in this month or a later one of the year, always counts; so does a
 *   later month decided at or after `run` (its CPF year-to-date figures). Approval times only order
 *   months here, and a tie or a missing time counts as dependent.
 */
async function dependentRunOf(db: Db, run: PayrollRun): Promise<DependentRun | undefined> {
  const year = run.month.slice(0, 4);
  const later = (
    await db
      .select()
      .from(payrollRuns)
      .where(
        and(
          eq(payrollRuns.orgId, run.orgId),
          inArray(payrollRuns.status, ["approved", "paid", "in_review"]),
          ne(payrollRuns.id, run.id),
          like(payrollRuns.month, `${year}-%`),
          gte(payrollRuns.month, run.month),
        ),
      )
  ).find(
    (r) =>
      r.status === "in_review" ||
      (r.month > run.month && (r.decidedAt === null || run.decidedAt === null || r.decidedAt >= run.decidedAt)),
  );
  if (later)
    return {
      id: later.id,
      month: later.month,
      kind: later.kind,
      offCycleReason: later.offCycleReason,
      sameMonth: later.month === run.month,
    };
  const month = await loadMonthRuns(db, run.orgId, run.month, run.id);
  const counting = month.slips.find((s) => s.countsRun);
  if (counting) {
    const r = await loadRun(db, run.orgId, counting.runId);
    return { id: r.id, month: r.month, kind: r.kind, offCycleReason: r.offCycleReason, sameMonth: true };
  }
  // What the month would owe without `run` (an adjustment's original standing again) must be exactly
  // what the other runs charged as they stand: otherwise one of them was worked out on top of `run`.
  const without = new Set(
    month.runs
      .filter((r) => r.id !== run.id && (!r.supersededByRunId || r.supersededByRunId === run.id))
      .map((r) => r.id),
  );
  const chargedByOthers = month.runs.reduce(
    (sum, r) => sum + (r.id === run.id ? 0 : (r.totals?.sdlChargedCents ?? 0)),
    0,
  );
  if (monthSdlTotalCents(run.month, month, without) !== chargedByOthers)
    return { id: null, month: run.month, kind: null, offCycleReason: null, sameMonth: true };
  return undefined;
}

/**
 * Approved but not paid → draft, to recompute and approve again (finding #10: a payee's bank account
 * changed after approval). Undoes approval's side effects: payslips are un-released, back-pay notices
 * reopen, an adjustment stops superseding its original. Refused once a later run of the year was
 * approved on top of this one (its CPF year-to-date figures): reopen the run instead.
 */
export async function returnToDraft(deps: AppDeps, actor: PayrollActor, runId: string, reason: string) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  if (run.status !== "approved")
    conflict(
      run.status === "paid"
        ? "This run is marked paid. Reopen it to make an adjustment instead."
        : "Only an approved run can be returned to draft.",
    );
  if (!reason.trim())
    throw new AppError("validation_failed", "Say why the run is returned to draft.", {
      issues: [{ path: "reason", message: "Add a reason, e.g. 'Ravi's new bank account'." }],
    });
  if (run.supersededByRunId) conflict("A later adjustment already replaced this run.");
  const blockedBy = (blocker: DependentRun) =>
    conflict(
      blocker.sameMonth
        ? `${blocker.kind ? `${monthLabel(blocker.month)}'s ${runKindLabel({ kind: blocker.kind, offCycleReason: blocker.offCycleReason })} run` : `Another ${monthLabel(blocker.month)} run`} was computed on top of this run: its CPF or SDL counts this run's figures. Reopen this run to make an adjustment instead.`
        : `${monthLabel(blocker.month)} payroll was approved or submitted after this run and used its CPF year-to-date figures. Reopen this run to make an adjustment instead.`,
      blocker.id ? { runId: blocker.id } : undefined,
    );
  const blocker = await dependentRunOf(deps.db, run);
  if (blocker) blockedBy(blocker);
  const now = deps.clock.now();
  // An open adjustment replaces this run's figures: as a draft this run could be edited, approved
  // again and paid alongside it, and it could no longer be deleted.
  const openAdjustment = async (db: Db) =>
    (
      await db
        .select({ id: payrollRuns.id })
        .from(payrollRuns)
        .where(
          and(
            eq(payrollRuns.orgId, actor.orgId),
            eq(payrollRuns.adjustsRunId, run.id),
            inArray(payrollRuns.status, [...ACTIVE]),
          ),
        )
    )[0];
  const adjustmentConflict = (id: string) =>
    conflict(
      "An adjustment of this run is open. Finish it, or delete the adjustment draft before returning this run to draft.",
      { runId: id },
    );
  const open = await openAdjustment(deps.db);
  if (open) adjustmentConflict(open.id);
  await deps.db.transaction(async (tx) => {
    // Leaving the month's approved runs changes what its other runs would charge: take the month
    // lock, and look again for a run submitted on top of this one meanwhile (finding P1).
    await lockPayrollMonth(tx, actor.orgId, run.month);
    const submittedMeanwhile = await dependentRunOf(tx, run);
    if (submittedMeanwhile) blockedBy(submittedMeanwhile);
    await transition(tx, actor.orgId, run.id, ["approved"], {
      status: "draft",
      approvalRequestId: null,
      decidedBy: null,
      decidedAt: null,
      selfApproved: false,
      decisionComment: `Returned to draft: ${reason.trim()}`,
      releasedAt: null,
      releasedBy: null,
      updatedAt: now,
    });
    // Under the run's row lock: a reopen that committed meanwhile is seen here.
    const raced = await openAdjustment(tx);
    if (raced) adjustmentConflict(raced.id);
    await tx
      .update(payrollPayslips)
      .set({ releasedAt: null })
      .where(and(eq(payrollPayslips.orgId, actor.orgId), eq(payrollPayslips.runId, run.id)));
    await tx
      .update(payrollBackpayNotices)
      .set({ resolvedRunId: null })
      .where(and(eq(payrollBackpayNotices.orgId, actor.orgId), eq(payrollBackpayNotices.resolvedRunId, run.id)));
    if (run.kind === "adjustment" && run.adjustsRunId) {
      await tx
        .update(payrollRuns)
        .set({ supersededByRunId: null, updatedAt: now })
        .where(
          and(
            eq(payrollRuns.orgId, actor.orgId),
            eq(payrollRuns.id, run.adjustsRunId),
            eq(payrollRuns.supersededByRunId, run.id),
          ),
        );
    }
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.run_returned_to_draft",
      targetType: "payroll_run",
      targetId: run.id,
      meta: { reason: reason.trim(), wasReleased: run.releasedAt !== null },
    });
  });
  return loadRun(deps.db, actor.orgId, runId);
}

/** Reopen = a new adjustment run starting from a copy of the original's items. The original never changes. */
export async function reopenRun(deps: AppDeps, actor: PayrollActor, runId: string, reason: string) {
  const run = await loadRun(deps.db, actor.orgId, runId);
  if (run.status !== "approved" && run.status !== "paid")
    conflict("Only an approved or paid run can be reopened. A draft can be edited directly.");
  if (run.supersededByRunId)
    conflict("This run was already corrected by a later adjustment. Reopen that adjustment instead.", {
      runId: run.supersededByRunId,
    });
  const [open] = await deps.db
    .select({ id: payrollRuns.id })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.orgId, actor.orgId),
        eq(payrollRuns.adjustsRunId, run.id),
        inArray(payrollRuns.status, [...ACTIVE]),
      ),
    );
  if (open) conflict("An adjustment of this run is already open.", { runId: open.id });
  if (!reason.trim())
    throw new AppError("validation_failed", "Say why the run is being reopened.", {
      issues: [{ path: "reason", message: "Add a reason, e.g. 'Missed transport allowance for Ravi'." }],
    });
  const slips = await deps.db
    .select({ employeeId: payrollPayslips.employeeId })
    .from(payrollPayslips)
    .where(and(eq(payrollPayslips.orgId, actor.orgId), eq(payrollPayslips.runId, run.id)));
  const items = await deps.db
    .select()
    .from(payrollRunItems)
    .where(and(eq(payrollRunItems.orgId, actor.orgId), eq(payrollRunItems.runId, run.id)));
  const today = singaporeToday(deps.clock.now());
  const id = deps.ids.newId();
  const now = deps.clock.now();
  await deps.db.transaction(async (tx) => {
    // Re-check under the original's row lock: a concurrent reopen may have won.
    const [locked] = await tx
      .select()
      .from(payrollRuns)
      .where(and(eq(payrollRuns.orgId, actor.orgId), eq(payrollRuns.id, run.id)))
      .for("update");
    if (!locked || (locked.status !== "approved" && locked.status !== "paid") || locked.supersededByRunId)
      conflict("This run changed while you were reopening it. Reload it and try again.");
    const [raced] = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(
        and(
          eq(payrollRuns.orgId, actor.orgId),
          eq(payrollRuns.adjustsRunId, run.id),
          inArray(payrollRuns.status, [...ACTIVE]),
        ),
      );
    if (raced) conflict("An adjustment of this run is already open.", { runId: raced.id });
    await tx.insert(payrollRuns).values({
      id,
      orgId: actor.orgId,
      kind: "adjustment",
      offCycleReason: run.offCycleReason,
      month: run.month,
      periodStart: run.periodStart,
      periodEnd: run.periodEnd,
      payDate: maxDate(today, run.payDate),
      employeeIds: slips.map((s) => s.employeeId).sort(),
      adjustsRunId: run.id,
      reopenReason: reason.trim(),
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    });
    for (const i of items.sort((a, b) => (a.id < b.id ? -1 : 1))) {
      await tx.insert(payrollRunItems).values({
        ...i,
        id: deps.ids.newId(),
        runId: id,
        copiedFromItemId: i.id,
        createdBy: actor.userId,
        createdAt: now,
      });
    }
    await recordAudit(tx, deps, actor.audit, {
      action: "payroll.run_reopened",
      targetType: "payroll_run",
      targetId: run.id,
      meta: { adjustmentRunId: id, reason: reason.trim(), items: items.length },
    });
  });
  return loadRun(deps.db, actor.orgId, id);
}
