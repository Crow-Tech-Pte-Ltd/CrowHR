import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCapturingMailer, createWorkflowWorld, movableClock, type WorkflowWorld } from "../../testing/index.ts";
import { emailOutbox, notifications } from "../db/schema/notifications.ts";
import { organisations } from "../db/schema/organisations.ts";
import { tick } from "../jobs/tick.ts";
import type { Transition } from "../workflows/types.ts";
import { notify } from "./notify.ts";
import { RETRY_MINUTES, sweepOutbox } from "./outbox.ts";

const MIN = 60_000;

describe("email outbox", () => {
  let w: WorkflowWorld;
  const clock = movableClock("2026-10-31T01:00:00.000Z");
  const mailer = createCapturingMailer();
  beforeEach(async () => {
    clock.set("2026-10-31T01:00:00.000Z");
    mailer.sent.length = 0;
    mailer.failing = false;
    w = await createWorkflowWorld({ clock, mailer });
  });
  afterEach(() => w.close());

  const queue = () =>
    notify(w.deps.db, w.deps, {
      orgId: w.org.id,
      recipients: [w.m.staff.membershipId],
      kind: "payslip_released",
      title: "Payslip ready",
      link: "/payroll",
      email: { headline: "Your payslip is ready.", linkPath: "/payroll" },
    });
  const row = async () => (await w.deps.db.select().from(emailOutbox))[0];

  it("retries after 1, 5, 30, 120 and 720 minutes, then marks the email failed and tells owners", async () => {
    expect(RETRY_MINUTES).toEqual([1, 5, 30, 120, 720]);
    await queue();
    mailer.failing = true;
    await tick(w.deps); // first attempt fails
    for (const wait of RETRY_MINUTES) {
      expect((await row())?.status).toBe("queued");
      clock.advance(wait * MIN - 1_000);
      await tick(w.deps);
      expect((await row())?.attempts).toBe(RETRY_MINUTES.indexOf(wait) + 1); // not yet
      clock.advance(1_000);
      await tick(w.deps);
    }
    expect(await row()).toMatchObject({
      status: "failed",
      attempts: 6,
      lastError: expect.stringMatching(/ECONNREFUSED/),
    });
    const owners = await w.deps.db.select().from(notifications).where(eq(notifications.kind, "email_delivery_failed"));
    expect(owners.map((n) => n.recipientMembershipId)).toEqual([w.m.owner.membershipId]);
    expect(mailer.sent).toEqual([]);
  });

  it("SMTP outage of 3 hours: retried on schedule and sent once the server recovers", async () => {
    await queue();
    mailer.failing = true;
    const start = clock.now().getTime();
    while (clock.now().getTime() - start < 3 * 60 * MIN) {
      await tick(w.deps);
      clock.advance(MIN);
    }
    expect((await row())?.status).toBe("queued");
    mailer.failing = false;
    for (let i = 0; i < 12 * 60 && (await row())?.status !== "sent"; i += 10) {
      clock.advance(10 * MIN);
      await tick(w.deps);
    }
    expect(await row()).toMatchObject({ status: "sent" });
    expect(mailer.sent).toHaveLength(1);
  });

  it("queued emails are suppressed when the mailer is removed", async () => {
    await queue();
    const withoutMailer = { ...w.deps, mailer: undefined };
    const report = await tick(withoutMailer);
    expect(report.emails.suppressed).toBe(1);
    expect((await row())?.status).toBe("suppressed");
  });

  it("two concurrent sweeps send an email once", async () => {
    await queue();
    await Promise.all([tick(w.deps), tick(w.deps)]);
    expect(mailer.sent).toHaveLength(1);
  });

  it("a sender that crashed mid-send is picked up again after the lease", async () => {
    await queue();
    await w.deps.db
      .update(emailOutbox)
      .set({ status: "sending", lockedUntil: new Date(clock.now().getTime() + 10 * MIN) });
    await tick(w.deps);
    expect(mailer.sent).toHaveLength(0);
    clock.advance(11 * MIN);
    await tick(w.deps);
    expect(mailer.sent).toHaveLength(1);
  });

  describe("slow deliveries (the clock keeps running while mail is sent)", () => {
    type Message = { to: string; subject: string; text: string; html?: string };
    const SEND_MS = 10_000;
    const queueMany = async (count: number) => {
      const at = clock.now();
      await w.deps.db.insert(emailOutbox).values(
        Array.from({ length: count }, (_, i) => ({
          id: w.deps.ids.newId(),
          orgId: w.org.id,
          toAddress: `person-${String(i).padStart(3, "0")}@example.sg`,
          kind: "payslip_released",
          payload: { headline: "Your payslip is ready.", linkPath: "/payroll" },
          status: "queued" as const,
          nextAttemptAt: at,
          createdAt: at,
        })),
      );
    };
    const rows = () => w.deps.db.select().from(emailOutbox);
    /** Lifts the per-sweep budget so one sweep runs as long as there is mail (the lease tests need that). */
    const noBudget = { maxEmails: Number.POSITIVE_INFINITY, maxMs: Number.POSITIVE_INFINITY };

    it("100 emails at 10 seconds each: a second sweep after the 10-minute lease sends none of them twice", async () => {
      await queueMany(100);
      const delivered: string[] = [];
      let maxClaimed = 0;
      let second: Promise<unknown> | undefined;
      const started = clock.now().getTime();
      const slow = {
        async send(message: Message) {
          // The SMTP call takes ten seconds of the (injected) clock; another replica sweeps as soon as
          // the first claim is older than the lease.
          clock.advance(SEND_MS);
          if (!second && clock.now().getTime() - started > 11 * MIN) second = sweepOutbox(deps, clock.now(), noBudget);
          const claimed = (await rows()).filter((r) => r.status === "sending").length;
          maxClaimed = Math.max(maxClaimed, claimed);
          delivered.push(message.to);
        },
      };
      const deps = { ...w.deps, mailer: slow };
      await sweepOutbox(deps, clock.now(), noBudget);
      expect(second).toBeDefined(); // the second sweep really did start while the first was still sending
      await second;
      expect(delivered).toHaveLength(100);
      expect(new Set(delivered).size).toBe(100);
      const final = await rows();
      expect(final.every((r) => r.status === "sent" && r.attempts === 1 && r.lockedUntil === null)).toBe(true);
      // A sweep holds one email at a time, so a crash or a long batch never strands (or re-sends) a hundred.
      expect(maxClaimed).toBeLessThanOrEqual(2);
    }, 60_000);

    it.each([
      ["fails", true],
      ["succeeds", false],
    ])(
      "a stale worker whose send %s after its replacement delivered leaves the row sent",
      async (_label, staleFails) => {
        await queueMany(1);
        let calls = 0;
        let release: () => void = () => {};
        const hang = new Promise<void>((resolve) => {
          release = resolve;
        });
        const sent: Message[] = [];
        const mailer = {
          async send(message: Message) {
            calls++;
            if (calls === 1) {
              // Worker A: stuck on a dead connection until after the lease has expired.
              await hang;
              if (staleFails) throw new Error("read ETIMEDOUT");
            }
            sent.push(message);
          },
        };
        const deps = { ...w.deps, mailer };
        const stale = tick(deps);
        await vi.waitFor(() => expect(calls).toBe(1), { interval: 5 });
        clock.advance(11 * MIN);
        const replacement = await tick(deps);
        expect(replacement.emails.sent).toBe(1);
        const [afterReplacement] = await rows();
        expect(afterReplacement).toMatchObject({ status: "sent", attempts: 1, lastError: null });
        release();
        const late = await stale;
        expect((await rows())[0]).toEqual(afterReplacement);
        expect(late.emails).toMatchObject({ sent: 0, retried: 0, failed: 0 });
        expect(sent).toHaveLength(staleFails ? 1 : 2); // a late success is an unavoidable duplicate; it must not rewrite the row
      },
    );

    it("re-checks its claim right before sending: a sweep paused after claiming sends nothing once another took over", async () => {
      await queueMany(1);
      // Worker A claims the email, then stalls on its organisation-name lookup (before any SMTP call).
      let reached = false;
      let resume: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const db = new Proxy(w.deps.db, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== "function") return value;
          if (prop !== "select") return value.bind(target);
          return (...args: unknown[]) => {
            const builder = value.apply(target, args);
            const lookup = (args[0] as { name?: unknown } | undefined)?.name === organisations.name;
            if (!lookup) return builder;
            return {
              from: (table: unknown) => ({
                where: (condition: unknown) => {
                  reached = true;
                  return gate.then(() => builder.from(table).where(condition));
                },
              }),
            };
          };
        },
      });
      const sentByA: Message[] = [];
      const sentByB: Message[] = [];
      const stalled = sweepOutbox(
        { ...w.deps, db, mailer: { send: async (m: Message) => void sentByA.push(m) } },
        clock.now(),
      );
      await vi.waitFor(() => expect(reached).toBe(true), { interval: 5 });
      expect((await rows())[0]?.status).toBe("sending");
      // The lease runs out; worker B claims the same email and delivers it.
      clock.advance(11 * MIN);
      const b = await sweepOutbox(
        { ...w.deps, mailer: { send: async (m: Message) => void sentByB.push(m) } },
        clock.now(),
      );
      expect(b.sent).toBe(1);
      const afterB = (await rows())[0];
      resume();
      const a = await stalled;
      expect(sentByA).toEqual([]); // the stalled sweep noticed it no longer owned the email
      expect(sentByB).toHaveLength(1);
      expect(a).toMatchObject({ sent: 0, retried: 0, failed: 0 });
      expect((await rows())[0]).toEqual(afterB);
    });

    it("does not send on a renewal whose answer arrived after the lease had run out", async () => {
      await queueMany(1);
      // Worker A's lease renewal reaches the database, but the answer is held up (a slow network).
      let held = false;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const delayRenewal = <T extends object>(builder: T, renewal: boolean): T =>
        new Proxy(builder, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== "function" || prop === "then")
              return typeof value === "function" ? value.bind(target) : value;
            return (...args: unknown[]) => {
              const next = value.apply(target, args);
              if (prop === "set") {
                const keys = Object.keys((args[0] ?? {}) as object);
                return delayRenewal(next, keys.length === 1 && keys[0] === "lockedUntil");
              }
              if (prop === "returning" && renewal) {
                return Promise.resolve(next).then(async (rows) => {
                  held = true;
                  await gate;
                  return rows;
                });
              }
              return delayRenewal(next, renewal);
            };
          },
        });
      const db = new Proxy(w.deps.db, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== "function") return value;
          if (prop !== "update") return value.bind(target);
          return (...args: unknown[]) => delayRenewal(value.apply(target, args), false);
        },
      });
      const sentByA: Message[] = [];
      const sentByB: Message[] = [];
      const delayed = sweepOutbox(
        { ...w.deps, db, mailer: { send: async (m: Message) => void sentByA.push(m) } },
        clock.now(),
      );
      await vi.waitFor(() => expect(held).toBe(true), { interval: 5 });
      clock.advance(11 * MIN); // the renewed lease has expired by the time A hears back
      const b = await sweepOutbox(
        { ...w.deps, mailer: { send: async (m: Message) => void sentByB.push(m) } },
        clock.now(),
      );
      expect(b.sent).toBe(1);
      const afterB = (await rows())[0];
      release();
      const a = await delayed;
      expect(sentByA).toEqual([]);
      expect(sentByB).toHaveLength(1);
      expect(a).toMatchObject({ sent: 0, retried: 0, failed: 0 });
      expect((await rows())[0]).toEqual(afterB);
    });

    it("keeps the time from earlier sweeps of the same tick: a retry is due a minute after the failure, not before", async () => {
      await queueMany(1);
      const startedAt = clock.now().getTime();
      const slowTransition: Transition = {
        id: "slow_transition",
        async run() {
          clock.advance(90_000); // an earlier sweep of this tick takes 90 seconds
          return 0;
        },
      };
      const deps = {
        ...w.deps,
        workflowPlugins: [...(w.deps.workflowPlugins ?? []), { name: "slow", transitions: [slowTransition] }],
        mailer: {
          async send() {
            throw new Error("550 mailbox busy");
          },
        },
      };
      await tick(deps);
      expect((await rows())[0]?.nextAttemptAt.getTime()).toBe(startedAt + 90_000 + RETRY_MINUTES[0] * MIN);
    });

    it("an explicit tick time is an offset from the moment the tick began, whatever the clock reads", async () => {
      await queueMany(1);
      const explicit = new Date(clock.now().getTime() + 24 * 60 * MIN);
      const slowTransition: Transition = {
        id: "slow_transition",
        async run() {
          clock.advance(90_000);
          return 0;
        },
      };
      const deps = {
        ...w.deps,
        workflowPlugins: [...(w.deps.workflowPlugins ?? []), { name: "slow", transitions: [slowTransition] }],
        mailer: {
          async send() {
            throw new Error("550 mailbox busy");
          },
        },
      };
      // The email is not due yet at the stated time of the tick, so it is left alone.
      await tick(deps, new Date(clock.now().getTime() - 60 * MIN));
      expect((await rows())[0]).toMatchObject({ status: "queued", attempts: 0 });
      await tick(deps, explicit);
      expect((await rows())[0]?.nextAttemptAt.getTime()).toBe(explicit.getTime() + 90_000 + RETRY_MINUTES[0] * MIN);
    });

    it("stops a sweep after its time budget and leaves the rest for the next tick", async () => {
      await queueMany(100);
      const delivered: string[] = [];
      const slow = {
        async send(message: Message) {
          clock.advance(SEND_MS);
          delivered.push(message.to);
        },
      };
      const deps = { ...w.deps, mailer: slow };
      const first = await tick(deps);
      // 45 seconds of budget at 10 seconds an email: the claim at 50 seconds is not made.
      expect(first.emails.sent).toBe(5);
      expect((await rows()).filter((r) => r.status === "queued")).toHaveLength(95);
      for (let i = 0; i < 40 && delivered.length < 100; i++) {
        clock.advance(MIN);
        await tick(deps);
      }
      expect(delivered).toHaveLength(100);
      expect(new Set(delivered).size).toBe(100);
    }, 60_000);

    it("a steady stream of new email does not keep one sweep running", async () => {
      await queueMany(1);
      let arrivals = 0;
      const startedAt = clock.now().getTime();
      const deps = {
        ...w.deps,
        mailer: {
          async send() {
            clock.advance(SEND_MS);
            arrivals++;
            await queueMany(1); // another email arrives while this one is being sent
          },
        },
      };
      const report = await tick(deps);
      expect(report.emails.sent).toBe(5);
      expect(arrivals).toBe(5);
      expect(clock.now().getTime() - startedAt).toBeLessThanOrEqual(60_000);
      expect((await rows()).filter((r) => r.status === "queued").length).toBeGreaterThan(0);
    });

    it("caps the number of emails per sweep", async () => {
      await queueMany(30);
      const first = await sweepOutbox(w.deps, clock.now(), { maxEmails: 20 });
      expect(first.sent).toBe(20);
      const second = await sweepOutbox(w.deps, clock.now(), { maxEmails: 20 });
      expect(second.sent).toBe(10);
      expect((await rows()).every((r) => r.status === "sent")).toBe(true);
      expect(mailer.sent).toHaveLength(30);
    });

    it("schedules a retry from the time the send failed, not from when the sweep started", async () => {
      await queueMany(1);
      const startedAt = clock.now().getTime();
      const deps = {
        ...w.deps,
        mailer: {
          async send() {
            clock.advance(30_000);
            throw new Error("550 mailbox busy");
          },
        },
      };
      await tick(deps);
      const [failed] = await rows();
      expect(failed?.status).toBe("queued");
      expect(failed?.nextAttemptAt.getTime()).toBe(startedAt + 30_000 + RETRY_MINUTES[0] * MIN);
    });

    it("records the time the email was actually sent", async () => {
      await queueMany(1);
      const startedAt = clock.now().getTime();
      await tick({
        ...w.deps,
        mailer: {
          async send() {
            clock.advance(SEND_MS);
          },
        },
      });
      expect((await rows())[0]?.sentAt?.getTime()).toBe(startedAt + SEND_MS);
    });

    it("an email that cannot be rendered goes through the retry ladder and doesn't stop the others", async () => {
      await queueMany(2);
      await w.deps.db
        .update(emailOutbox)
        .set({ payload: {} })
        .where(eq(emailOutbox.toAddress, "person-000@example.sg"));
      const report = await tick(w.deps);
      const byAddress = Object.fromEntries((await rows()).map((r) => [r.toAddress, r]));
      expect(report.errors).toEqual([]);
      expect(report.emails).toMatchObject({ sent: 1, retried: 1 });
      expect(byAddress["person-001@example.sg"]).toMatchObject({ status: "sent" });
      expect(byAddress["person-000@example.sg"]).toMatchObject({ status: "queued", attempts: 1 });
    });
  });
});
