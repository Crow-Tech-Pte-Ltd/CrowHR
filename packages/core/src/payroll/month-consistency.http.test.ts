import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clientAs,
  createTestDb,
  createTestDeps,
  seedMember,
  type TestClient,
  type TestDb,
} from "../../testing/index.ts";
import { decideRun, type PayrollHttp, payrollHttp } from "../../testing/payroll-http.ts";
import { createApp } from "../app.ts";
import { companyProfiles } from "../db/schema/organisation.ts";
import { organisations } from "../db/schema/organisations.ts";
import { seedCompany } from "../testing/payroll-harness.ts";

/**
 * Finding P2: SDL is an employer-wide figure for the month (0.25% per employee, summed, rounded down to
 * the dollar once), and each run is charged the month's total less what earlier runs were charged.
 * A run for different employees, computed before another run of the month was approved, kept
 * charging as if that run didn't exist, so S$2.75 + S$2.75 was charged as S$2 + S$2 instead of S$5.
 * Every scenario here has a sequential control: the same two runs, the second computed after the
 * first was approved.
 */

let t: TestDb;
let p: PayrollHttp<"A" | "B">;
const api = "/api/v1/payroll";
let month = 0;

type Totals = { sdlChargedCents: number; sdlMonthCents: number; cpfEmployeeCents: number; netPayableCents: number };

const nextMonth = () => `2029-${String(++month).padStart(2, "0")}`;

async function bonusRun(
  key: "A" | "B",
  m: string,
  amountCents = 110_000,
  client: { admin: TestClient; ok: PayrollHttp<"A" | "B">["ok"]; co: { e: Record<string, string> } } = p,
): Promise<string> {
  const employeeId = client.co.e[key];
  const run = await client.ok<{ id: string }>(
    client.admin.post(`${api}/runs`, {
      kind: "off_cycle",
      offCycleReason: "bonus",
      month: m,
      employeeIds: [employeeId],
      payDate: `${m}-25`,
    }),
    201,
  );
  await client.ok(
    client.admin.post(`${api}/runs/${run.id}/items`, {
      employeeId,
      kind: "bonus",
      label: "Bonus",
      amountCents,
      wageClass: "AW",
      awPayableDate: `${m}-15`,
    }),
    201,
  );
  await client.ok(client.admin.post(`${api}/runs/${run.id}/compute`));
  return run.id;
}

const totalsOf = async (id: string): Promise<Totals> =>
  (await p.ok<{ run: { totals: Totals } }>(p.admin.get(`${api}/runs/${id}`))).run.totals;
const statusOf = async (id: string) =>
  (await p.ok<{ run: { status: string } }>(p.admin.get(`${api}/runs/${id}`))).run.status;
const submit = (id: string) => p.admin.post(`${api}/runs/${id}/submit`);
const messageOf = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message;

/** The SDL summary record (payment code 11) of the run's CPF EZPay file, in cents. */
async function ezpaySdl(id: string): Promise<number> {
  const res = await p.admin.get(`${api}/runs/${id}/files/cpf-ezpay`);
  expect(res.status).toBe(200);
  const lines = (await res.text()).split("\r\n").filter(Boolean);
  const record = lines.find((l) => l[1] === "0" && l.slice(26, 28) === "11");
  return record ? Number(record.slice(28, 40)) : 0;
}

/** What the month charged in total, from the runs' own totals and from their EZPay files. */
async function monthSdl(ids: string[]): Promise<{ totals: number; files: number }> {
  let totals = 0;
  let files = 0;
  for (const id of ids) {
    totals += (await totalsOf(id)).sdlChargedCents;
    files += await ezpaySdl(id);
  }
  return { totals, files };
}

/** First approved, second computed after it: the figures every other ordering has to reach. */
async function sequential(): Promise<{ first: Totals; second: Totals; sdl: number }> {
  const m = nextMonth();
  const a = await bonusRun("A", m);
  await p.ok(submit(a));
  await p.ok(decideRun(p.owner, a, "approved"));
  const b = await bonusRun("B", m);
  await p.ok(submit(b));
  await p.ok(decideRun(p.owner, b, "approved"));
  const sdl = await monthSdl([a, b]);
  expect(sdl.files).toBe(sdl.totals);
  return { first: await totalsOf(a), second: await totalsOf(b), sdl: sdl.totals };
}

beforeAll(async () => {
  t = await createTestDb();
  p = await payrollHttp(t, [
    {
      key: "A",
      name: "Aw Chee Keong",
      dob: "1990-04-12",
      residency: "citizen",
      hireDate: "2020-01-06",
      basicCents: 400_000,
    },
    {
      key: "B",
      name: "Bala Krishnan",
      dob: "1991-05-20",
      residency: "citizen",
      hireDate: "2020-03-02",
      basicCents: 300_000,
    },
  ]);
}, 60_000);
afterAll(() => t.close());

describe("SDL across the runs of one month", () => {
  it("control: a second run computed after the first was approved is charged the month's difference", async () => {
    const control = await sequential();
    // 0.25% × S$1,100 = S$2.75 each. Together S$5.50 → S$5 (rounded down once); the first run was
    // charged S$2, so the second carries the other S$3.
    expect(control.first.sdlChargedCents).toBe(200);
    expect(control.second.sdlChargedCents).toBe(300);
    expect(control.second.sdlMonthCents).toBe(500);
    expect(control.sdl).toBe(500);
  });

  it("a run computed before the other was approved can't be submitted until it is recomputed", async () => {
    const control = await sequential();
    const m = nextMonth();
    const a = await bonusRun("A", m);
    const b = await bonusRun("B", m);
    // Computed independently: each believes it is the only run of the month.
    expect((await totalsOf(b)).sdlChargedCents).toBe(200);
    await p.ok(submit(a));
    await p.ok(decideRun(p.owner, a, "approved"));
    const stale = await submit(b);
    expect(stale.status).toBe(409);
    expect(await messageOf(stale)).toMatch(/Recompute the run/);
    expect(await statusOf(b)).toBe("draft");
    await p.ok(p.admin.post(`${api}/runs/${b}/compute`));
    await p.ok(submit(b));
    await p.ok(decideRun(p.owner, b, "approved"));
    expect(await totalsOf(a)).toMatchObject(control.first);
    expect(await totalsOf(b)).toMatchObject(control.second);
    const sdl = await monthSdl([a, b]);
    expect(sdl).toEqual({ totals: control.sdl, files: control.sdl });
  });

  it("two runs of different employees waiting together: the second approval is refused until it is recomputed", async () => {
    const control = await sequential();
    const m = nextMonth();
    const a = await bonusRun("A", m);
    const b = await bonusRun("B", m);
    // Different employees don't share CPF ceilings, so both may wait for approval at once.
    await p.ok(submit(a));
    await p.ok(submit(b));
    await p.ok(decideRun(p.owner, a, "approved"));
    const refused = await decideRun(p.owner, b, "approved");
    expect(refused.status).toBe(409);
    expect(await messageOf(refused)).toMatch(/SDL|Recompute/);
    // Nothing was approved: the run still waits, and its figures are untouched.
    expect(await statusOf(b)).toBe("in_review");
    expect((await totalsOf(b)).sdlChargedCents).toBe(200);
    // Withdraw, recompute with the first run's SDL counted, and approve.
    await p.ok(p.admin.post(`${api}/runs/${b}/withdraw`));
    await p.ok(p.admin.post(`${api}/runs/${b}/compute`));
    await p.ok(submit(b));
    await p.ok(decideRun(p.owner, b, "approved"));
    expect(await totalsOf(b)).toMatchObject(control.second);
    const sdl = await monthSdl([a, b]);
    expect(sdl).toEqual({ totals: control.sdl, files: control.sdl });
  });

  it("approving in the other order reaches the same month total", async () => {
    const control = await sequential();
    const m = nextMonth();
    const a = await bonusRun("A", m);
    const b = await bonusRun("B", m);
    await p.ok(submit(a));
    await p.ok(submit(b));
    await p.ok(decideRun(p.owner, b, "approved"));
    expect((await decideRun(p.owner, a, "approved")).status).toBe(409);
    await p.ok(p.admin.post(`${api}/runs/${a}/withdraw`));
    await p.ok(p.admin.post(`${api}/runs/${a}/compute`));
    await p.ok(submit(a));
    await p.ok(decideRun(p.owner, a, "approved"));
    expect((await monthSdl([a, b])).totals).toBe(control.sdl);
  });

  it("a run whose SDL didn't change is approved as before", async () => {
    // A's S$1,100 is S$2.75. B's S$100 bonus is S$0.25, which the S$2 minimum lifts to S$2, so the
    // month is S$2.75 + S$2.00 = S$4.75 → S$4: S$2 for each run, in whichever order they are approved.
    const m = nextMonth();
    const a = await bonusRun("A", m);
    const b = await bonusRun("B", m, 10_000);
    await p.ok(submit(a));
    await p.ok(submit(b));
    await p.ok(decideRun(p.owner, a, "approved"));
    await p.ok(decideRun(p.owner, b, "approved"));
    expect([(await totalsOf(a)).sdlChargedCents, (await totalsOf(b)).sdlChargedCents]).toEqual([200, 200]);
  });

  it("an adjustment that changes the month's SDL makes a run computed before it stale", async () => {
    const m = nextMonth();
    const a = await bonusRun("A", m);
    await p.ok(submit(a));
    await p.ok(decideRun(p.owner, a, "approved"));
    const b = await bonusRun("B", m);
    // B was computed with A's S$1,100 counted: S$5.50 → S$5, less A's S$2.
    expect((await totalsOf(b)).sdlChargedCents).toBe(300);
    const adj = await p.ok<{ id: string }>(p.admin.post(`${api}/runs/${a}/reopen`, { reason: "Bonus raised" }), 201);
    const detail = await p.ok<{ items: { id: string }[] }>(p.admin.get(`${api}/runs/${adj.id}/employees/${p.co.e.A}`));
    const bonus = detail.items[0] as { id: string };
    await p.ok(
      p.admin.put(`${api}/runs/${adj.id}/items/${bonus.id}`, {
        employeeId: p.co.e.A,
        kind: "bonus",
        label: "Bonus",
        amountCents: 200_000,
        wageClass: "AW",
        awPayableDate: `${m}-15`,
      }),
      204,
    );
    await p.ok(p.admin.post(`${api}/runs/${adj.id}/compute`));
    await p.ok(submit(adj.id));
    await p.ok(decideRun(p.owner, adj.id, "approved"));
    const stale = await submit(b);
    expect(stale.status).toBe(409);
    await p.ok(p.admin.post(`${api}/runs/${b}/compute`));
    // A's S$2,000 is S$5.00, B's S$2.75: S$7.75 → S$7, less the S$5 already charged for A (S$2 + S$3).
    expect((await totalsOf(b)).sdlChargedCents).toBe(200);
    await p.ok(submit(b));
    await p.ok(decideRun(p.owner, b, "approved"));
  });

  it("runs of other months and other organisations don't make a run stale", async () => {
    const m = nextMonth();
    const other = nextMonth();
    const b = await bonusRun("B", m);
    // Another month's run for A, approved while B waits.
    const elsewhereInTime = await bonusRun("A", other);
    await p.ok(submit(elsewhereInTime));
    await p.ok(decideRun(p.owner, elsewhereInTime, "approved"));

    // Another organisation's run for the same month. The harness gives every company the same UEN,
    // so this one's moves aside first.
    await t.db.update(companyProfiles).set({ uen: "201900001A" }).where(eq(companyProfiles.orgId, p.co.h.orgId));
    await t.db.update(organisations).set({ uen: "201900001A" }).where(eq(organisations.id, p.co.h.orgId));
    const co = await seedCompany(
      createTestDeps(t.db),
      [
        {
          key: "A",
          name: "Chua Beng Huat",
          dob: "1988-02-02",
          residency: "citizen",
          hireDate: "2019-01-07",
          basicCents: 400_000,
        },
      ],
      { slug: "other-org", orgName: "Other Pte. Ltd." },
    );
    const admin = await clientAs(
      createApp(co.h.deps),
      co.h.deps,
      await seedMember(co.h.deps, co.h.orgId, { roles: ["payroll_admin"] }),
    );
    const owner = await clientAs(
      createApp(co.h.deps),
      co.h.deps,
      await seedMember(co.h.deps, co.h.orgId, { roles: ["owner"] }),
    );
    const foreign = await bonusRun("A", m, 110_000, { admin, co, ok: p.ok });
    await p.ok(admin.post(`${api}/runs/${foreign}/submit`));
    await p.ok(decideRun(owner, foreign, "approved"));

    await p.ok(submit(b));
    await p.ok(decideRun(p.owner, b, "approved"));
    expect((await totalsOf(b)).sdlChargedCents).toBe(200);
  });
});
