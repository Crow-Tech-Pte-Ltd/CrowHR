import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedAttendanceOnePerTable } from "../../testing/attendance.ts";
import {
  clientAs,
  createTestDb,
  createTestDeps,
  foreignIds,
  seedMember,
  seedOrg,
  sweepCrossOrg,
  type TestDb,
} from "../../testing/index.ts";
import { seedLeaveOnePerTable } from "../../testing/leave.ts";
import { seedSchedulingOnePerTable } from "../../testing/scheduling.ts";
import { createApp } from "../app.ts";
import { recordAudit, systemAuditContext } from "../audit/audit.ts";
import { invitations, memberships } from "../db/schema/access.ts";
import { sessions, ssoProviders } from "../db/schema/auth.ts";
import { lifecycleEvents, workPasses } from "../db/schema/employees.ts";
import { leaveAttachments } from "../db/schema/leave.ts";
import { emailOutbox, notificationPrefs, notifications, remindersSent } from "../db/schema/notifications.ts";
import { payrollPayslips, payrollRunItems } from "../db/schema/payroll.ts";
import {
  approvalComments,
  approvalPolicies,
  approvalPolicySteps,
  approvalRequests,
  approvalSteps,
  approvalTasks,
  delegations,
} from "../db/schema/workflows.ts";
import { buildActor } from "../employees/access.ts";
import { defaultPeoplePorts } from "../employees/ports.ts";
import { isUuidShaped } from "../http/canonical-ids.ts";
import { seedClaimsOnePerTable } from "../testing/claims-sweep.ts";
import { seedDocumentsOnePerTable } from "../testing/documents-sweep.ts";
import { seedPayrollOnePerTable } from "../testing/payroll-sweep.ts";
import { seedPeopleOnePerTable } from "../testing/people-sweep.ts";
import { orgScope } from "./org-scope.ts";

describe("cross-organisation isolation", () => {
  let t: TestDb;
  let deps: ReturnType<typeof createTestDeps>;
  let app: ReturnType<typeof createApp>;
  let a: { id: string; slug: string };
  let b: { id: string; slug: string };
  beforeAll(async () => {
    t = await createTestDb();
    deps = createTestDeps(t.db);
    app = createApp(deps);
    a = await seedOrg(deps, { slug: "org-a" });
    b = await seedOrg(deps, { slug: "org-b" });
    // One of everything in org B.
    const ownerB = await seedMember(deps, b.id, { roles: ["owner"] });
    await seedMember(deps, b.id, { status: "invited", email: "invitee-b@example.sg" });
    const now = deps.clock.now();
    await deps.db.insert(invitations).values({
      id: deps.ids.newId(),
      orgId: b.id,
      email: "invitee-b@example.sg",
      membershipId: ownerB.membershipId,
      tokenHash: "f".repeat(64),
      expiresAt: now,
      createdAt: now,
    });
    await deps.db.insert(ssoProviders).values({
      id: deps.ids.newId(),
      orgId: b.id,
      kind: "oidc",
      displayName: "B IdP",
      issuer: "https://idp.b",
      clientId: "b",
      clientSecretEnc: "x",
      createdAt: now,
      updatedAt: now,
    });
    await deps.db.insert(sessions).values({
      id: "e".repeat(64),
      orgId: b.id,
      userId: ownerB.userId,
      membershipId: ownerB.membershipId,
      authMethod: "password",
      createdAt: now,
      lastSeenAt: now,
      authenticatedAt: now,
      absoluteExpiresAt: new Date(now.getTime() + 3_600_000),
    });
    await recordAudit(deps.db, deps, systemAuditContext(b.id, "system", "seed"), { action: "x.seed", targetType: "t" });
    // People module: one row in each of its tables.
    const ownerActorB = buildActor({
      db: deps.db,
      orgId: b.id,
      userId: ownerB.userId,
      requestId: null,
      roles: ["owner"],
      employeeId: null,
      today: "2026-10-31",
    });
    const employeeB = await seedPeopleOnePerTable(deps, defaultPeoplePorts(deps), ownerActorB);
    // Payroll module: one row in each of its tables.
    await seedPayrollOnePerTable(deps, b.id, employeeB);
    // Claims module: one row in each of its tables (types, claims, lines, files, counters, settings).
    await seedClaimsOnePerTable(deps, b.id, ownerB.membershipId);
    // Leave (WS5): one row per leave table.
    await seedLeaveOnePerTable(deps, b.id, employeeB, ownerB.membershipId);
    // Attendance (WS5): one punch and one overtime claim.
    await seedAttendanceOnePerTable(deps, b.id, employeeB, ownerB.membershipId);
    // Scheduling (WS5b): a template, a published roster with one shift, a publication and a swap.
    await seedSchedulingOnePerTable(deps, b.id, employeeB, ownerB.membershipId);
    // Documents (WS6): categories, templates, a document with version, view, acknowledgement, request, review.
    await seedDocumentsOnePerTable(deps, b.id, ownerB.membershipId);
    // Workflows and notifications (one row per table).
    const staffB = await seedMember(deps, b.id, { email: "staff-b@example.sg" });
    const policyId = deps.ids.newId();
    await deps.db
      .insert(approvalPolicies)
      .values({ id: policyId, orgId: b.id, subjectType: "leave", name: "B", isDefault: true });
    await deps.db.insert(approvalPolicySteps).values({ orgId: b.id, policyId, position: 1, approverRule: "manager" });
    const requestId = deps.ids.newId();
    await deps.db.insert(approvalRequests).values({
      id: requestId,
      orgId: b.id,
      subjectType: "leave",
      subjectId: deps.ids.newId(),
      requesterMembershipId: staffB.membershipId,
      policyName: "B",
      status: "pending",
      title: "B leave",
      submittedAt: now,
    });
    await deps.db.insert(approvalSteps).values({
      orgId: b.id,
      requestId,
      position: 1,
      approverRule: "role:owner",
      escalateAfterDays: 3,
      status: "active",
    });
    await deps.db.insert(approvalTasks).values({
      id: deps.ids.newId(),
      orgId: b.id,
      requestId,
      position: 1,
      assigneeMembershipId: ownerB.membershipId,
      origin: "resolved",
      status: "pending",
      createdAt: now,
    });
    await deps.db.insert(approvalComments).values({
      id: deps.ids.newId(),
      orgId: b.id,
      requestId,
      authorMembershipId: ownerB.membershipId,
      body: "B",
      createdAt: now,
    });
    await deps.db.insert(delegations).values({
      id: deps.ids.newId(),
      orgId: b.id,
      fromMembershipId: ownerB.membershipId,
      toMembershipId: staffB.membershipId,
      startsOn: "2026-10-01",
      endsOn: "2026-12-31",
      createdByMembershipId: ownerB.membershipId,
      createdAt: now,
    });
    await deps.db.insert(notifications).values({
      id: deps.ids.newId(),
      orgId: b.id,
      recipientMembershipId: ownerB.membershipId,
      kind: "task_assigned",
      category: "approvals",
      title: "B",
      link: "/inbox",
      createdAt: now,
    });
    await deps.db.insert(notificationPrefs).values({
      orgId: b.id,
      membershipId: ownerB.membershipId,
      category: "updates",
      emailEnabled: false,
      updatedAt: now,
    });
    await deps.db.insert(emailOutbox).values({
      id: deps.ids.newId(),
      orgId: b.id,
      toAddress: "owner-b@example.sg",
      kind: "task_assigned",
      payload: { headline: "B", linkPath: "/" },
      status: "failed",
      nextAttemptAt: now,
      createdAt: now,
    });
    await deps.db
      .insert(remindersSent)
      .values({ orgId: b.id, source: "work_pass_expiry", subjectKey: "b", threshold: "d30", sentAt: now });
  });
  afterAll(() => t.close());

  /**
   * Real parent/child pairs of org B for every nested route, so a handler that only leaks a record
   * that truly belongs to its parent is caught (unrelated foreign IDs would never meet).
   */
  const realPairsOfB = async () => {
    const pair = async (rows: Promise<{ a: string; b: string }[]>, a: string, b: string) =>
      (await rows).map((r) => ({ [a]: r.a, [b]: r.b }));
    const ofB = <T extends { orgId: unknown }>(table: T) => eq(table.orgId as never, b.id);
    const relatedIdsOfB = [
      ...(await pair(
        deps.db
          .select({ a: payrollPayslips.runId, b: payrollPayslips.id })
          .from(payrollPayslips)
          .where(ofB(payrollPayslips)),
        "runId",
        "payslipId",
      )),
      ...(await pair(
        deps.db
          .select({ a: payrollPayslips.runId, b: payrollPayslips.employeeId })
          .from(payrollPayslips)
          .where(ofB(payrollPayslips)),
        "runId",
        "employeeId",
      )),
      ...(await pair(
        deps.db
          .select({ a: payrollRunItems.runId, b: payrollRunItems.id })
          .from(payrollRunItems)
          .where(ofB(payrollRunItems)),
        "runId",
        "itemId",
      )),
      ...(await pair(
        deps.db
          .select({ a: lifecycleEvents.employeeId, b: lifecycleEvents.id })
          .from(lifecycleEvents)
          .where(ofB(lifecycleEvents)),
        "id",
        "eventId",
      )),
      ...(await pair(
        deps.db.select({ a: workPasses.employeeId, b: workPasses.id }).from(workPasses).where(ofB(workPasses)),
        "id",
        "passId",
      )),
      ...(await pair(
        deps.db
          .select({ a: leaveAttachments.requestId, b: leaveAttachments.id })
          .from(leaveAttachments)
          .where(ofB(leaveAttachments)),
        "id",
        "attachmentId",
      )),
      ...(await pair(
        deps.db.select({ a: sessions.membershipId, b: sessions.id }).from(sessions).where(ofB(sessions)),
        "id",
        "sessionId",
      )),
    ];
    return relatedIdsOfB;
  };

  /** Routes whose path holds a parent and a child ID: the sweep must call each with a real pair of org B's. */
  const ROUTES_WITH_PAIRS = [
    "DELETE /api/v1/members/:id/sessions/:sessionId",
    "DELETE /api/v1/payroll/runs/:runId/items/:itemId",
    "GET /api/v1/leave/requests/:id/attachments/:attachmentId",
    "GET /api/v1/payroll/runs/:runId/employees/:employeeId",
    "GET /api/v1/payroll/runs/:runId/payslips/:payslipId",
    "GET /api/v1/payroll/runs/:runId/payslips/:payslipId/pdf",
    "PATCH /api/v1/employees/:id/work-passes/:passId",
    "POST /api/v1/employees/:id/events/:eventId/cancel",
    "PUT /api/v1/payroll/runs/:runId/items/:itemId",
  ];
  const routesWithRealPairs = (exercised: Record<string, { related: number }>) =>
    Object.entries(exercised)
      .filter(([, e]) => e.related > 0)
      .map(([name]) => name)
      .sort();

  it("answers 404 on every routed record of another organisation, as an owner", async () => {
    const ownerA = await clientAs(app, deps, await seedMember(deps, a.id, { roles: ["owner"] }));
    const ids = await foreignIds(deps.db, b.id);
    expect(ids.length).toBeGreaterThanOrEqual(6);
    const relatedIdsOfB = await realPairsOfB();
    const result = await sweepCrossOrg({ app, ownerOfA: ownerA, idsOfB: ids, relatedIdsOfB });
    expect(result.untestable).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.checked.length).toBeGreaterThan(10);
    // Every route with a parent and a child ID in its path was called with a real pair of org B's.
    expect(result.nestedWithoutPairs).toEqual([]);
    expect(routesWithRealPairs(result.exercised)).toEqual(ROUTES_WITH_PAIRS);
    // The structure mutation routes take a kind and a record ID: both must have been exercised
    // with a valid kind (an earlier sweep counted them as checked while every request failed validation).
    expect(result.checked).toEqual(
      expect.arrayContaining([
        "PATCH /api/v1/organisation/structure/:kind/:id",
        "POST /api/v1/organisation/structure/:kind/:id/archive",
      ]),
    );
    // Routes whose path names no record at all (a kind, an income year): nothing foreign to send.
    // A new route landing here must be a deliberate choice, so the list is spelled out.
    expect(result.notApplicable.sort()).toEqual([
      "GET /api/v1/organisation/structure/:kind",
      "GET /api/v1/payroll/years/:year/ir8a",
      "GET /api/v1/payroll/years/:year/ir8a/appendices",
      "GET /api/v1/payroll/years/:year/ir8a/file",
      "GET /api/v1/people/imports/templates/:kind",
      "POST /api/v1/organisation/structure/:kind",
      "POST /api/v1/payroll/years/:year/ir8a/appendices",
      "POST /api/v1/people/imports/:kind/preview",
    ]);
  }, 240_000); // Sweeps every routed record of every module (~26 s alone; documents added ~15 routes and 8 tables, and under a full parallel run it needs headroom).

  it("answers 404 for another organisation's records however the IDs are capitalised", async () => {
    // Postgres treats `A1B2…` and `a1b2…` as one UUID: an upper-case ID must not find a foreign record,
    // and must not turn a clean 404 into a 400 or 500.
    const ownerA = await clientAs(app, deps, await seedMember(deps, a.id, { roles: ["owner"] }));
    // Only UUIDs are capitalised: other identifiers (session token hashes) are case-sensitive, so
    // capitalising them would point at a record that doesn't exist and prove nothing.
    const upper = (id: string) => (isUuidShaped(id) ? id.toUpperCase() : id);
    // Keep every foreign ID (a nested route's pair needs both of its IDs in the list) and check that
    // enough of them are UUIDs that actually change spelling.
    const ids = await foreignIds(deps.db, b.id);
    expect(ids.filter((id) => upper(id) !== id).length).toBeGreaterThanOrEqual(6);
    // The same real parent/child pairs, every UUID capitalised: a nested route must still find that the
    // child belongs to its parent in org B, and still answer 404 to org A.
    const pairs = (await realPairsOfB()).map((pair) =>
      Object.fromEntries(Object.entries(pair).map(([name, id]) => [name, upper(id)])),
    );
    expect(pairs.flatMap((pair) => Object.values(pair)).some((id) => id !== id.toLowerCase())).toBe(true);
    const result = await sweepCrossOrg({
      app,
      ownerOfA: ownerA,
      idsOfB: ids.map(upper),
      relatedIdsOfB: pairs,
    });
    expect(result.untestable).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.checked.length).toBeGreaterThan(10);
    expect(result.nestedWithoutPairs).toEqual([]);
    expect(routesWithRealPairs(result.exercised)).toEqual(ROUTES_WITH_PAIRS);
  }, 240_000);

  it("orgScope never returns another organisation's row", async () => {
    const [m] = await deps.db.select().from(memberships).where(orgScope(deps.db, b.id).where(memberships));
    expect(m).toBeDefined();
    expect(await orgScope(deps.db, a.id).findById(memberships, m?.id as string)).toBeNull();
    await expect(orgScope(deps.db, a.id).getById(memberships, m?.id as string, "member")).rejects.toThrow(
      "doesn't exist",
    );
    expect(orgScope(deps.db, a.id).values({ x: 1, orgId: b.id }).orgId).toBe(a.id);
  });

  it("the database rejects a cross-org reference (composite FK)", async () => {
    const memberOfB = (await deps.db.select().from(memberships).where(orgScope(deps.db, b.id).where(memberships)))[0];
    await expect(
      deps.db.insert(invitations).values({
        id: deps.ids.newId(),
        orgId: a.id,
        email: "x@a.sg",
        membershipId: memberOfB?.id as string,
        tokenHash: "a".repeat(64),
        expiresAt: deps.clock.now(),
      }),
    ).rejects.toThrow();
  });
});
