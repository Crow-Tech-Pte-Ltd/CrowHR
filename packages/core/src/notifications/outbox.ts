import { and, eq, inArray, isNotNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import { singaporeDate } from "../access/scope.ts";
import { membershipRoles, memberships } from "../db/schema/access.ts";
import { emailOutbox, notifications, remindersSent } from "../db/schema/notifications.ts";
import { organisations } from "../db/schema/organisations.ts";
import type { AppDeps } from "../deps.ts";
import { type EmailPayload, renderEmail } from "./email-templates.ts";
import { NOTIFICATION_RETENTION_DAYS, notify } from "./notify.ts";

/**
 * Email outbox sweep (spec "Email notifications"; design decision 6). The first send is attempted
 * on the next tick; failures are retried after 1, 5, 30, 120 and 720 minutes, and an email still
 * failing after those five retries is marked `failed` (owners see it in Settings → Notifications).
 *
 * A sweep claims one email at a time with `FOR UPDATE SKIP LOCKED` and a 10-minute lease
 * (`status = sending`, `locked_until`), sends it, and records the outcome. Two replicas never send
 * the same email, a crashed sender strands one email (picked up again after the lease) rather than
 * a whole batch, and however long the earlier emails took, the lease only has to cover one SMTP
 * call (the SMTP client's own timeouts are well under a minute).
 *
 * `locked_until` doubles as the ownership token: only a sweep that holds a row's current
 * `locked_until` may renew the lease, send, or record the outcome, and each of those is a
 * conditional update on it. Right before the SMTP call the sweep renews its lease the same way; if
 * that updates nothing (the email was re-claimed while the sweep was busy with its lookups), or the
 * renewal's answer comes back with less than two minutes of lease left, it sends nothing. A sweep whose lease expires mid-send (a stalled connection) and whose email was
 * re-claimed by another sweep cannot turn a delivered email back into `queued` or `failed`. A
 * re-claim happens only after the old lease ended and sets a later `locked_until`, so two claims
 * never share a token.
 *
 * Times come from the clock as it runs during the sweep (`options.at`, or `now` plus the injected
 * clock's elapsed time since the sweep began), so a slow batch can't leave claims, `sent_at` or
 * retry times stuck at the start of the sweep. A sweep also stops claiming after
 * `SWEEP_MAX_EMAILS` emails or `SWEEP_MAX_MS` of running time and leaves the rest for the next
 * tick, so a long queue or steady arrivals can't keep one tick (and the scheduler behind it) busy.
 *
 * Residual limitation: SMTP gives no atomic "accepted and recorded", and a send that is still in
 * flight when its 10-minute lease ends cannot be told from a crashed one. If the process dies after
 * the mail server accepted a message but before the row is marked `sent`, or a connection stalls
 * for longer than the lease and then completes, the email can go out a second time. The late
 * sender never changes the row. docs/limitations.md lists this.
 */
export const RETRY_MINUTES = [1, 5, 30, 120, 720] as const;
const LEASE_MS = 10 * 60_000;
/**
 * The lease a sweep must still have left, after its renewal has been answered, to start an SMTP call.
 * The SMTP client gives up on its own within about a minute (15 s to connect, 30 s of socket silence),
 * so two minutes means the call ends, and the outcome is recorded, while the lease is still ours.
 */
const SEND_MARGIN_MS = 2 * 60_000;
/** Per-sweep budget: the rest of the queue waits for the next tick (the server ticks every 60 s). */
export const SWEEP_MAX_EMAILS = 500;
export const SWEEP_MAX_MS = 45_000;

export interface OutboxReport {
  sent: number;
  retried: number;
  failed: number;
  suppressed: number;
}

export interface SweepOptions {
  /** The running clock. Defaults to `now` plus the time elapsed on `deps.clock` since the call began. */
  at?: () => Date;
  /** Most emails to claim in this sweep (default `SWEEP_MAX_EMAILS`). */
  maxEmails?: number;
  /** Longest this sweep keeps claiming, in milliseconds on the running clock (default `SWEEP_MAX_MS`). */
  maxMs?: number;
}

export async function sweepOutbox(deps: AppDeps, now: Date, options: SweepOptions = {}): Promise<OutboxReport> {
  const report: OutboxReport = { sent: 0, retried: 0, failed: 0, suppressed: 0 };
  if (!deps.mailer) {
    // Mailer removed after emails were queued: drop them (in-app notifications already exist).
    const rows = await deps.db
      .update(emailOutbox)
      .set({ status: "suppressed", lastError: "Email is not configured on this server.", lockedUntil: null })
      .where(inArray(emailOutbox.status, ["queued", "sending"]))
      .returning({ id: emailOutbox.id });
    report.suppressed = rows.length;
    return report;
  }
  const mailer = deps.mailer;
  const clockAtStart = deps.clock.now().getTime();
  const at = options.at ?? (() => new Date(now.getTime() + Math.max(0, deps.clock.now().getTime() - clockAtStart)));
  const maxEmails = options.maxEmails ?? SWEEP_MAX_EMAILS;
  const maxMs = options.maxMs ?? SWEEP_MAX_MS;
  const sweepStartedAt = at().getTime();
  // Demo companies send no email (demo-companies "Guard rails"): whatever was queued for one is
  // dropped, and the claim below never picks one up.
  const dropped = await deps.db
    .update(emailOutbox)
    .set({ status: "suppressed", lastError: "Demo companies send no email.", lockedUntil: null })
    .where(and(inArray(emailOutbox.status, ["queued", "sending"]), inArray(emailOutbox.orgId, demoOrgIds(deps))))
    .returning({ id: emailOutbox.id });
  report.suppressed += dropped.length;
  const orgNames = new Map<string, string>();
  const failedOrgs = new Set<string>();
  let claimed = 0;
  for (;;) {
    if (claimed >= maxEmails || at().getTime() - sweepStartedAt >= maxMs) {
      deps.logger.info("Email outbox: sweep budget used, any email still due is sent on the next tick", { claimed });
      break;
    }
    const claim = await claimNext(deps, at());
    if (!claim) break;
    claimed++;
    const { row } = claim;
    let lease = claim.lease;
    /** Extends the lease for the SMTP call, only while this sweep still owns the row. */
    const renew = async () => {
      const next = new Date(at().getTime() + LEASE_MS);
      const updated = await deps.db
        .update(emailOutbox)
        .set({ lockedUntil: next })
        .where(and(eq(emailOutbox.id, row.id), eq(emailOutbox.status, "sending"), eq(emailOutbox.lockedUntil, lease)))
        .returning({ id: emailOutbox.id });
      if (updated.length) lease = next;
      return updated.length > 0;
    };
    /** Records the outcome only while this sweep still owns the row; false means another sweep took it over. */
    const settle = async (outcome: Partial<typeof emailOutbox.$inferInsert>) => {
      const updated = await deps.db
        .update(emailOutbox)
        .set(outcome)
        .where(and(eq(emailOutbox.id, row.id), eq(emailOutbox.status, "sending"), eq(emailOutbox.lockedUntil, lease)))
        .returning({ id: emailOutbox.id });
      if (!updated.length) {
        deps.logger.warn("Email outbox: the claim expired and another sweep took the email over", {
          emailId: row.id,
        });
      }
      return updated.length > 0;
    };
    try {
      let orgName = orgNames.get(row.orgId);
      if (orgName === undefined) {
        const [org] = await deps.db
          .select({ name: organisations.name })
          .from(organisations)
          .where(eq(organisations.id, row.orgId));
        orgName = org?.name ?? "Crow HR";
        orgNames.set(row.orgId, orgName);
      }
      const email = renderEmail(row.kind, row.payload as unknown as EmailPayload, { name: orgName }, deps.publicUrl);
      // The lookups above took time: make sure the claim is still ours (and fresh) before sending.
      if (!(await renew())) {
        deps.logger.warn("Email outbox: the claim expired before sending and another sweep took the email over", {
          emailId: row.id,
        });
        continue;
      }
      // The renewal's answer can itself arrive late (a slow database link): a renewal that succeeded
      // but is nearly or fully used up proves nothing. Not sending leaves the row `sending`; it is
      // picked up again once this lease ends.
      if (at().getTime() + SEND_MARGIN_MS > lease.getTime()) {
        deps.logger.warn("Email outbox: the lease renewal came back too late to send safely", { emailId: row.id });
        continue;
      }
      await mailer.send({ to: row.toAddress, subject: email.subject, text: email.text, html: email.html });
    } catch (err) {
      const failedAt = at();
      const failures = row.attempts + 1;
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      const retryIn = RETRY_MINUTES[failures - 1];
      if (retryIn === undefined) {
        if (await settle({ status: "failed", attempts: failures, lockedUntil: null, lastError: message })) {
          report.failed++;
          failedOrgs.add(row.orgId);
        }
      } else if (
        await settle({
          status: "queued",
          attempts: failures,
          nextAttemptAt: new Date(failedAt.getTime() + retryIn * 60_000),
          lockedUntil: null,
          lastError: message,
        })
      ) {
        report.retried++;
      }
      continue;
    }
    if (
      await settle({ status: "sent", sentAt: at(), attempts: row.attempts + 1, lockedUntil: null, lastError: null })
    ) {
      report.sent++;
    }
  }
  for (const orgId of failedOrgs) await tellOwnersAboutFailures(deps, orgId, at());
  return report;
}

function demoOrgIds(deps: AppDeps) {
  return deps.db.select({ id: organisations.id }).from(organisations).where(isNotNull(organisations.demoExpiresAt));
}

/**
 * Claims the next due email (queued and due, or `sending` with an expired lease) for one lease
 * period, or null when nothing is due. Rows locked by another sweep are skipped.
 */
async function claimNext(deps: AppDeps, claimedAt: Date) {
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(emailOutbox)
      .where(
        and(
          or(
            and(eq(emailOutbox.status, "queued"), lte(emailOutbox.nextAttemptAt, claimedAt)),
            and(eq(emailOutbox.status, "sending"), lt(emailOutbox.lockedUntil, claimedAt)),
          ),
          notInArray(emailOutbox.orgId, demoOrgIds(deps)),
        ),
      )
      .orderBy(emailOutbox.nextAttemptAt, emailOutbox.id)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!row) return null;
    const lease = new Date(claimedAt.getTime() + LEASE_MS);
    await tx.update(emailOutbox).set({ status: "sending", lockedUntil: lease }).where(eq(emailOutbox.id, row.id));
    return { row, lease };
  });
}

/** One in-app notice per organisation per day when emails could not be delivered. */
async function tellOwnersAboutFailures(deps: AppDeps, orgId: string, now: Date) {
  await deps.db.transaction(async (tx) => {
    const fresh = await tx
      .insert(remindersSent)
      .values({ orgId, source: "email_failed", subjectKey: orgId, threshold: singaporeDate(now), sentAt: now })
      .onConflictDoNothing()
      .returning({ k: remindersSent.subjectKey });
    if (!fresh.length) return;
    const owners = await tx
      .select({ id: membershipRoles.membershipId })
      .from(membershipRoles)
      .innerJoin(memberships, eq(memberships.id, membershipRoles.membershipId))
      .where(
        and(eq(membershipRoles.orgId, orgId), eq(membershipRoles.role, "owner"), eq(memberships.status, "active")),
      );
    await notify(
      tx,
      { ...deps, mailer: undefined },
      {
        orgId,
        recipients: owners.map((o) => o.id),
        kind: "email_delivery_failed",
        title: "Some emails could not be delivered",
        body: "Check the mail server settings. In-app notifications were not affected.",
        link: "/settings/notifications",
      },
    );
  });
}

/** Deletes notifications older than 180 days. */
export async function sweepNotificationRetention(deps: AppDeps, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - NOTIFICATION_RETENTION_DAYS * 86_400_000);
  const rows = await deps.db
    .delete(notifications)
    .where(lt(notifications.createdAt, cutoff))
    .returning({ id: notifications.id });
  return rows.length;
}

/** Counts for Settings → Notifications. */
export async function outboxStatus(deps: AppDeps, orgId: string) {
  const rows = await deps.db
    .select({ status: emailOutbox.status, n: sql<number>`count(*)::int` })
    .from(emailOutbox)
    .where(eq(emailOutbox.orgId, orgId))
    .groupBy(emailOutbox.status);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)])) as Partial<Record<string, number>>;
}
