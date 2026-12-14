import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { punch } from "../../testing/attendance.ts";
import { createClaimsWorld, decide, json, line, managerOnlyPolicy, pngBytes, uploadAs } from "../../testing/claims.ts";
import { seedEmployee } from "../../testing/fixtures.ts";
import { clientAs, createTestDb, seedMember, seedOrg, type TestDb } from "../../testing/index.ts";
import { createLeaveWorld, type LeaveWorld } from "../../testing/leave.ts";
import { createMockIdp } from "../../testing/mock-oidc.ts";
import { payrollHttp } from "../../testing/payroll-http.ts";
import { createSchedulingWorld, ok } from "../../testing/scheduling.ts";
import { createApp } from "../app.ts";
import { membershipRoles } from "../db/schema/access.ts";
import { auditEvents } from "../db/schema/audit.ts";
import { ssoProviders } from "../db/schema/auth.ts";
import { claims } from "../db/schema/claims.ts";
import { employees } from "../db/schema/employees.ts";
import { leaveRequests } from "../db/schema/leave.ts";
import { payrollRuns } from "../db/schema/payroll.ts";
import { approvalRequests } from "../db/schema/workflows.ts";
import { uuidId } from "../http/canonical-ids.ts";
import { defineModule, defineRoute } from "../http/route.ts";

/**
 * Postgres `uuid` columns compare case-insensitively, JavaScript strings do not. An ID sent in
 * capitals (`A1B2…`) must therefore behave exactly like the same ID in lowercase: it can't slip
 * past a "not yourself" check, and it can't make an in-scope record look out of scope. Request
 * schemas declare record IDs with `uuidId()` (`http/canonical-ids.ts`), which hands handlers the
 * lowercase form; these tests pin the outcomes through real routes in each module, and that
 * text which merely looks like a UUID (a provider's client ID, a payment reference) stays as sent.
 */
const upper = (id: string) => id.toUpperCase();

describe("IDs sent in capitals behave like lowercase IDs (leave world)", () => {
  let w: LeaveWorld;
  beforeEach(async () => {
    // Friday 13 Nov 2026, 10:00 SGT.
    w = await createLeaveWorld({ now: "2026-11-13T02:00:00.000Z" });
  });
  afterEach(() => w.close());

  const correction = (employeeId: string) => ({
    employeeId,
    kind: "in",
    time: "2026-11-12T09:00:00+08:00",
    reason: "Missed punch",
  });

  it("HR can't correct their own attendance by capitalising their employee ID", async () => {
    const hr = await w.as("hr");
    const lower = await hr.post("/api/v1/attendance/corrections", correction(w.emp.hr));
    expect(lower.status).toBe(403);
    const res = await hr.post("/api/v1/attendance/corrections", correction(upper(w.emp.hr)));
    expect(res.status, await res.clone().text()).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("self_change_requires_approval");
  });

  it("a manager can correct a report's attendance whatever the case of the ID", async () => {
    const manager = await w.as("manager");
    const res = await manager.post("/api/v1/attendance/corrections", correction(upper(w.emp.staff)));
    expect(res.status, await res.clone().text()).toBe(201);
    // The record is stored once, under the canonical ID.
    const sheet = await manager.get(
      `/api/v1/attendance/timesheet?employeeId=${upper(w.emp.staff)}&from=2026-11-12&to=2026-11-12`,
    );
    expect(sheet.status).toBe(200);
  });

  it("an employee can read their own timesheet with a capitalised employee ID, and a manager a report's", async () => {
    const url = (id: string) => `/api/v1/attendance/timesheet?employeeId=${id}&from=2026-11-12&to=2026-11-12`;
    expect((await (await w.as("staff")).get(url(upper(w.emp.staff)))).status).toBe(200);
    expect((await (await w.as("manager")).get(url(upper(w.emp.staff)))).status).toBe(200);
    // Still no access to someone outside the scope, in either case.
    expect((await (await w.as("manager")).get(url(upper(w.emp.other)))).status).toBe(404);
    expect((await (await w.as("staff")).get(url(upper(w.emp.hr)))).status).toBe(404);
  });

  it("leave applied for yourself with a capitalised employee ID is your own, not 'on behalf'", async () => {
    const types = (await (await (await w.as("staff")).get("/api/v1/leave/types")).json()) as {
      items: { id: string; code: string }[];
    };
    const annual = types.items.find((t) => t.code === "annual")?.id as string;
    for (const who of ["staff", "hr"] as const) {
      const client = await w.as(who);
      const res = await client.post("/api/v1/leave/requests", {
        leaveTypeId: annual,
        employeeId: upper(w.emp[who]),
        startDate: who === "staff" ? "2026-11-18" : "2026-11-19",
        endDate: who === "staff" ? "2026-11-18" : "2026-11-19",
      });
      expect(res.status, `${who}: ${await res.clone().text()}`).toBe(201);
      const body = (await res.json()) as { id: string; onBehalf: boolean };
      expect(body.onBehalf, who).toBe(false);
      const [row] = await w.deps.db.select().from(leaveRequests).where(eq(leaveRequests.id, body.id));
      expect(row?.onBehalf, who).toBe(false);
      expect(row?.employeeId).toBe(w.emp[who]);
    }
  });

  it("an employee can claim overtime for themselves with a capitalised employee ID", async () => {
    const staff = await w.as("staff");
    const sent = "2026-11-13T02:00:00.000Z";
    await punch(staff, "in", new Date("2026-11-12T09:00:00+08:00").toISOString(), { sentAt: sent, queued: true });
    await punch(staff, "out", new Date("2026-11-12T20:30:00+08:00").toISOString(), { sentAt: sent, queued: true });
    const res = await staff.post("/api/v1/attendance/overtime", {
      employeeId: upper(w.emp.staff),
      date: "2026-11-12",
      minutes: 60,
    });
    expect(res.status, await res.clone().text()).toBe(201);
  });

  it("a payroll admin can't change their own bank details by capitalising their employee ID", async () => {
    // Farah is an employee and also a payroll admin: the segregation-of-duties case.
    await w.deps.db.insert(membershipRoles).values({
      orgId: w.orgId,
      membershipId: w.m.other.membershipId,
      role: "payroll_admin",
      grantedAt: w.deps.clock.now(),
    });
    const farah = await w.as("other");
    const body = {
      bankCode: "DBSSSGSG",
      accountNumber: "0123456789",
      holderName: "Farah Hassan",
      effectiveFrom: "2026-11-01",
    };
    const lower = await farah.post(`/api/v1/employees/${w.emp.other}/bank-accounts`, body);
    expect(lower.status).toBe(403);
    const res = await farah.post(`/api/v1/employees/${upper(w.emp.other)}/bank-accounts`, body);
    expect(res.status, await res.clone().text()).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("self_change_requires_approval");
    // Their pay, through a lifecycle event, too.
    const pay = await farah.post(`/api/v1/employees/${upper(w.emp.other)}/events`, {
      type: "salary_change",
      effectiveDate: "2027-01-01",
      compensation: { payBasis: "monthly", amountCents: 900_000 },
    });
    expect(pay.status, await pay.clone().text()).toBe(403);
    expect(((await pay.json()) as { error: { code: string } }).error.code).toBe("self_change_requires_approval");
  });

  it("out-of-office cover can't be set to yourself, and your own membership ID works in any case", async () => {
    const staff = await w.as("staff");
    const cover = { startsOn: "2026-11-14", endsOn: "2026-11-20" };
    const toSelf = await staff.post("/api/v1/approvals/delegations", {
      ...cover,
      toMembershipId: upper(w.m.staff.membershipId),
    });
    expect(toSelf.status, await toSelf.clone().text()).toBe(400);
    const own = await staff.post("/api/v1/approvals/delegations", {
      ...cover,
      fromMembershipId: upper(w.m.staff.membershipId),
      toMembershipId: w.m.manager.membershipId,
    });
    expect(own.status, await own.clone().text()).toBe(201);
    // Someone else's membership in capitals is still refused for an ordinary member.
    const others = await staff.post("/api/v1/approvals/delegations", {
      ...cover,
      fromMembershipId: upper(w.m.hr.membershipId),
      toMembershipId: w.m.manager.membershipId,
    });
    expect(others.status).toBe(403);
  });

  it("Grant.canAccessEmployee folds case itself, as a second line of defence behind the API", async () => {
    // The handler hands the grant an upper-case ID directly, bypassing the request schema.
    const probe = defineModule({
      name: "grant-probe",
      basePath: "/grant-probe",
      routes: [
        defineRoute({
          method: "get",
          path: "/:id",
          summary: "Ask the grant about an ID in capitals",
          access: { permission: "attendance:read" },
          request: { params: z.object({ id: uuidId() }) },
          responses: { 200: z.object({ upper: z.boolean(), lower: z.boolean() }) },
          handler: async ({ grant, params }) => ({
            upper: await grant.canAccessEmployee(params.id.toUpperCase()),
            lower: await grant.canAccessEmployee(params.id),
          }),
        }),
      ],
    });
    const app = createApp(w.deps, { modules: [probe] });
    const ask = async (who: "manager" | "staff", id: string) => {
      const res = await (await clientAs(app, w.deps, w.m[who])).get(`/api/v1/grant-probe/${id}`);
      expect(res.status, await res.clone().text()).toBe(200);
      return (await res.json()) as { upper: boolean; lower: boolean };
    };
    expect(await ask("manager", w.emp.staff)).toEqual({ upper: true, lower: true }); // a report
    expect(await ask("manager", w.emp.other)).toEqual({ upper: false, lower: false }); // not a report
    expect(await ask("staff", w.emp.staff)).toEqual({ upper: true, lower: true }); // themselves
  });

  it("another organisation's records in the same database are a plain 404 in either case", async () => {
    // Organisation B really has this employee: the 404 must come from org scoping, not from a missing row.
    const other = await seedOrg(w.deps, { slug: "org-b" });
    const foreign = await seedEmployee(w.deps, other.id);
    expect(await w.deps.db.select({ id: employees.id }).from(employees).where(eq(employees.id, foreign))).toHaveLength(
      1,
    );
    const owner = await w.as("owner");
    const hr = await w.as("hr");
    for (const id of [foreign, upper(foreign)]) {
      expect((await owner.get(`/api/v1/employees/${id}`)).status, id).toBe(404);
      expect((await owner.get(`/api/v1/employees/${id}/compensation`)).status, id).toBe(404);
      expect(
        (await owner.get(`/api/v1/attendance/timesheet?employeeId=${id}&from=2026-11-12&to=2026-11-12`)).status,
        id,
      ).toBe(404);
      expect((await hr.post("/api/v1/attendance/corrections", correction(id))).status, id).toBe(404);
    }
  });

  it("an OIDC client ID or tenant ID that looks like a UUID is stored exactly as pasted", async () => {
    // Provider identifiers belong to the identity provider, not to us: the case they were issued in stays.
    const clientId = upper("0194b2c3-d4e5-7f60-9a1b-2c3d4e5f6a7b");
    const tenantId = upper("01a18f78-7a80-7bf0-8566-0113bb827b62");
    const owner = await w.as("owner");
    // Adding the provider fetches its discovery document, so Entra is stood in for by the mock IdP.
    const entra = await createMockIdp({
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
      clientId,
      clientSecret: "s3cret",
    });
    (w.deps as { httpFetch?: typeof fetch }).httpFetch = entra.fetch as typeof fetch;
    const res = await owner.post("/api/v1/security/providers", {
      kind: "entra",
      clientId,
      clientSecret: "s3cret",
      tenantId,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const [row] = await w.deps.db.select().from(ssoProviders).where(eq(ssoProviders.orgId, w.orgId));
    expect(row).toMatchObject({ clientId, tenantId });
  });
});

describe("IDs sent in capitals behave like lowercase IDs (claims)", () => {
  it("an employee files a claim for themselves with capitalised employee, claim type and receipt IDs", async () => {
    const w = await createClaimsWorld({ now: "2026-10-31T02:00:00.000Z" });
    try {
      const meals = await w.type({ code: "MEALS", name: "Meals", category: "meals" });
      const staff = await w.as("staff");
      const upload = await uploadAs(staff, pngBytes(21), "receipt.png");
      expect(upload.status).toBe(201);
      const receipt = await json(upload);
      const res = await staff.post("/api/v1/claims", {
        employeeId: upper(w.emp.staff),
        lines: [line(upper(meals), { amountMinor: 1200, receiptIds: [upper(receipt.id)] })],
      });
      expect(res.status, await res.clone().text()).toBe(201);
      const claim = await json(res);
      expect(claim.employee.id).toBe(w.emp.staff);
      expect(claim.lines[0].receipts.map((r: { id: string }) => r.id)).toEqual([receipt.id]);
    } finally {
      await w.t.close();
    }
  });

  it("a payment reference that looks like a UUID is kept exactly as typed, in the claim and its audit event", async () => {
    const w = await createClaimsWorld({ now: "2026-11-03T02:00:00.000Z" });
    try {
      const transport = await w.type({ code: "TRANSPORT", name: "Transport" });
      await managerOnlyPolicy(w);
      const claim = await json(
        await (await w.as("staff")).post("/api/v1/claims", {
          lines: [line(transport, { expenseDate: "2026-11-02" })],
          submit: true,
        }),
      );
      expect((await decide(w, "manager", claim.id, "approve")).status).toBe(200);
      const reference = upper("0194b2c3-d4e5-7f60-9a1b-2c3d4e5f6a7b");
      const res = await (await w.as("payroll")).post("/api/v1/claims/mark-paid", {
        claimIds: [upper(claim.id)],
        paidOn: "2026-11-04",
        reference,
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const [row] = await w.deps.db.select().from(claims).where(eq(claims.id, claim.id));
      expect(row?.paidReference).toBe(reference);
      const events = (await w.deps.db.select().from(auditEvents).where(eq(auditEvents.targetId, claim.id))).filter(
        (e) => e.action === "claim.paid",
      );
      expect(events.map((e) => (e.meta as { reference?: string }).reference)).toEqual([reference]);
    } finally {
      await w.t.close();
    }
  });
});

describe("IDs sent in capitals behave like lowercase IDs (payroll self-earnings)", () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await createTestDb();
  });
  afterEach(() => t.close());

  it("adding your own bonus under a capitalised employee ID is still flagged, so you can't approve the run", async () => {
    const p = await payrollHttp(t, [
      {
        key: "A",
        name: "Aw Chee Keong",
        dob: "1990-04-12",
        residency: "citizen",
        hireDate: "2020-01-06",
        basicCents: 400_000,
      },
    ]);
    const deps = p.co.h.deps;
    const orgId = p.co.h.orgId;
    const editor = await seedMember(deps, orgId, {
      displayName: "Aw Chee Keong",
      roles: ["owner", "payroll_admin"],
      employeeId: p.co.e.A,
    });
    const self = await clientAs(p.app, deps, editor);
    const run = await p.ok<{ id: string }>(
      p.admin.post("/api/v1/payroll/runs", { kind: "regular", month: "2026-10", payDate: "2026-10-30" }),
      201,
    );
    await p.ok(
      self.post(`/api/v1/payroll/runs/${run.id}/items`, {
        employeeId: upper(p.co.e.A),
        kind: "bonus",
        label: "Self bonus",
        amountCents: 100_000,
        wageClass: "AW",
        awPayableDate: "2026-10-20",
      }),
      201,
    );
    await p.ok(p.admin.post(`/api/v1/payroll/runs/${run.id}/compute`));
    await p.ok(p.admin.post(`/api/v1/payroll/runs/${run.id}/submit`));
    const [request] = await deps.db
      .select()
      .from(approvalRequests)
      .where(and(eq(approvalRequests.orgId, orgId), eq(approvalRequests.subjectId, run.id)));
    expect(request?.excludedDeciderMembershipIds).toContain(editor.membershipId);
  });
});

describe("payroll runs saved with capitals in employeeIds, before IDs were canonicalised", () => {
  let t: TestDb;
  beforeEach(async () => {
    t = await createTestDb();
  });
  afterEach(() => t.close());
  const api = "/api/v1/payroll";

  it("keep working: items can be added, a second final-pay run is refused and the regular run leaves them out", async () => {
    const person = (key: "A" | "B", name: string, basicCents: number) => ({
      key,
      name,
      dob: "1990-04-12",
      residency: "citizen" as const,
      hireDate: "2020-01-06",
      basicCents,
    });
    const p = await payrollHttp(t, [person("A", "Aw Chee Keong", 400_000), person("B", "Bala Krishnan", 300_000)]);
    const finalPay = { kind: "off_cycle", month: "2026-10", offCycleReason: "final_pay", payDate: "2026-10-14" };
    const run = await p.ok<{ id: string }>(p.admin.post(`${api}/runs`, { ...finalPay, employeeIds: [p.co.e.B] }), 201);
    // What an earlier version stored when the request named the employee in capitals.
    await p.co.h.deps.db
      .update(payrollRuns)
      .set({ employeeIds: [upper(p.co.e.B)] })
      .where(eq(payrollRuns.id, run.id));
    for (const id of [p.co.e.B, upper(p.co.e.B)]) {
      await p.ok(
        p.admin.post(`${api}/runs/${run.id}/items`, {
          employeeId: id,
          kind: "other_earning",
          label: "Notice pay",
          amountCents: 5_000,
          wageClass: "OW",
        }),
        201,
      );
    }
    for (const id of [p.co.e.B, upper(p.co.e.B)]) {
      const again = await p.admin.post(`${api}/runs`, { ...finalPay, employeeIds: [id] });
      expect(again.status, id).toBe(409);
    }
    const regular = await p.ok<{ id: string }>(
      p.admin.post(`${api}/runs`, { kind: "regular", month: "2026-10", payDate: "2026-10-30" }),
      201,
    );
    await p.ok(p.admin.post(`${api}/runs/${regular.id}/compute`));
    const overview = await p.ok<{ rows: { employeeId: string }[] }>(p.admin.get(`${api}/runs/${regular.id}`));
    expect(overview.rows.map((r) => r.employeeId)).toEqual([p.co.e.A]);
  });
});

describe("IDs sent in capitals behave like lowercase IDs (scheduling)", () => {
  it("a shift can't be given away to yourself by capitalising your employee ID", async () => {
    const w = await createSchedulingWorld();
    try {
      const api = "/api/v1/scheduling";
      const manager = await w.as("manager");
      const ali = await w.asCrew("crewA");
      const rosterId = (
        await ok<{ id: string }>(manager.post(`${api}/rosters`, { weekStart: "2026-11-09", locationId: w.locationId }))
      ).id;
      const shift = (
        await ok<{ id: string }>(
          manager.post(`${api}/rosters/${rosterId}/shifts`, {
            employeeId: w.crew.crewA,
            date: "2026-11-13",
            startTime: "07:00",
            endTime: "15:00",
            breakMinutes: 30,
          }),
          201,
        )
      ).id;
      await ok(manager.post(`${api}/rosters/${rosterId}/publish`, {}));
      for (const peer of [w.crew.crewA, upper(w.crew.crewA)]) {
        const res = await ali.post(`${api}/swaps`, { kind: "giveaway", shiftId: shift, peerEmployeeId: peer });
        expect(res.status, `${peer}: ${await res.clone().text()}`).toBe(400);
      }
    } finally {
      await w.close();
    }
  });
});
