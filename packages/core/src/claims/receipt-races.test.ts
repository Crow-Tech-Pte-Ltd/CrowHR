import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ClaimsWorld, createClaimsWorld, json, line, pngBytes, uploadAs } from "../../testing/claims.ts";
import { systemAuditContext } from "../audit/audit.ts";
import { claimLineFiles, claims } from "../db/schema/claims.ts";
import { files } from "../db/schema/files.ts";
import { AppError } from "../errors.ts";
import { sweepUnattachedReceipts } from "./receipt-cleanup.ts";
import { createAndSubmit, createDraft, deleteReceipt, updateDraft } from "./service.ts";

/**
 * Deleting a receipt while a claim is being given that same receipt. The two requests can
 * interleave between their reads and their writes, so each is held at the start of its
 * transaction while the other runs to completion: both orders, for a new draft, an edited draft
 * and a claim submitted straight away. Whichever wins, a claim never ends up pointing at a
 * receipt that was deleted: the delete is refused (409 in_use) or the claim is refused
 * (400, "a receipt is missing").
 *
 * PGlite has one connection, so these tests prove the logic of "check again under the lock" (the
 * second request re-reads what the first committed). The Postgres row locks themselves are
 * checked below only by the statements that take them.
 */

type Tx = (...args: unknown[]) => Promise<unknown>;

/**
 * Holds the next transaction at its start until `release()`. Later transactions run as usual, so
 * other requests complete while it waits. `arrived` resolves once the held transaction was asked for.
 */
function holdNextTransaction(world: ClaimsWorld) {
  const db = world.deps.db as unknown as { transaction: Tx };
  const original = db.transaction;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let arrive: () => void = () => {};
  const arrived = new Promise<void>((r) => {
    arrive = r;
  });
  let held = false;
  db.transaction = async (...args: unknown[]) => {
    if (held) return original.apply(db, args);
    held = true;
    arrive();
    await gate;
    return original.apply(db, args);
  };
  const safety = setTimeout(release, 5_000);
  return {
    arrived,
    release: () => {
      clearTimeout(safety);
      release();
    },
    restore: () => {
      clearTimeout(safety);
      release();
      db.transaction = original;
    },
  };
}

/** The SQL every transaction sends to the database while `fn` runs, in order. */
async function transactionStatements(world: ClaimsWorld, fn: () => Promise<unknown>): Promise<string[]> {
  type Q = (sql: string, ...rest: unknown[]) => unknown;
  const pg = world.t.pglite as unknown as { transaction: (cb: (tx: { query: Q }) => unknown) => unknown };
  const original = pg.transaction;
  const seen: string[] = [];
  pg.transaction = function transaction(cb) {
    return original.call(pg, (tx) => {
      const query = tx.query.bind(tx);
      tx.query = (sql, ...rest) => {
        seen.push(String(sql));
        return query(sql, ...rest);
      };
      return cb(tx);
    });
  };
  try {
    await fn();
  } finally {
    pg.transaction = original;
  }
  return seen;
}

describe("receipt deletion racing a claim that attaches the receipt", () => {
  let w: ClaimsWorld;
  let transport: string;
  let receiptId: string;
  beforeEach(async () => {
    w = await createClaimsWorld({ now: "2026-10-31T02:00:00.000Z" });
    transport = await w.type({ code: "TRANSPORT", name: "Transport", receiptRule: "always" });
    const up = await json(await uploadAs(await w.as("staff"), pngBytes(11), "taxi.png"));
    receiptId = up.id;
  });
  afterEach(() => w.t.close());

  const staff = () => w.actor("staff");
  const withReceipt = () => ({ lines: [line(transport, { receiptIds: [receiptId] })] });
  const fileRow = async () => (await w.deps.db.select().from(files).where(eq(files.id, receiptId)))[0];
  const links = () => w.deps.db.select().from(claimLineFiles).where(eq(claimLineFiles.fileId, receiptId));
  const reject = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      if (err instanceof AppError) return err;
      throw err;
    }
    return null;
  };

  /** The three ways a claim gets the receipt; an edited draft starts from a draft without it. */
  const WAYS = ["a new draft", "an edited draft", "a claim submitted at once"] as const;
  const attach = async (way: (typeof WAYS)[number], draft: string | null) => {
    if (way === "an edited draft") return updateDraft(w.deps, staff(), draft as string, withReceipt());
    if (way === "a new draft") return createDraft(w.deps, staff(), withReceipt());
    return createAndSubmit(w.deps, staff(), withReceipt());
  };
  const startingDraft = (way: (typeof WAYS)[number]) =>
    way === "an edited draft" ? createDraft(w.deps, staff(), { lines: [line(transport)] }) : Promise.resolve(null);

  for (const way of WAYS) {
    it(`delete starts first, ${way} commits meanwhile: the delete is refused and the receipt stays`, async () => {
      const draft = await startingDraft(way);
      const hold = holdNextTransaction(w);
      try {
        const deleting = reject(deleteReceipt(w.deps, staff(), receiptId));
        await hold.arrived;
        await attach(way, draft);
        hold.release();
        expect((await deleting)?.code).toBe("in_use");
      } finally {
        hold.restore();
      }
      expect((await fileRow())?.deletedAt).toBeNull();
      expect(await links()).toHaveLength(1);
      // The receipt still downloads for the claimant, through the claim.
      const res = await (await w.as("staff")).get(`/api/v1/claims/receipts/${receiptId}`);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(pngBytes(11));
    });

    it(`${way} starts first, the delete commits meanwhile: the claim is refused and keeps no link to it`, async () => {
      const draft = await startingDraft(way);
      const hold = holdNextTransaction(w);
      try {
        const attaching = reject(attach(way, draft));
        await hold.arrived;
        await deleteReceipt(w.deps, staff(), receiptId);
        hold.release();
        const refused = await attaching;
        expect(refused?.code).toBe("validation_failed");
        expect(JSON.stringify(refused?.details)).toContain("a receipt is missing");
      } finally {
        hold.restore();
      }
      expect((await fileRow())?.deletedAt).not.toBeNull();
      expect(await links()).toHaveLength(0);
      // Nothing was submitted, and no new claim was left behind (only the draft we started from).
      expect(await w.deps.db.select().from(claims).where(eq(claims.status, "submitted"))).toHaveLength(0);
      expect((await w.deps.db.select().from(claims)).map((c) => c.id)).toEqual(draft ? [draft] : []);
    });
  }

  it("a submitted claim keeps its required receipt: reported, listed and downloadable", async () => {
    const hold = holdNextTransaction(w);
    let claimId = "";
    try {
      const deleting = reject(deleteReceipt(w.deps, staff(), receiptId));
      await hold.arrived;
      claimId = await createAndSubmit(w.deps, staff(), withReceipt());
      hold.release();
      expect((await deleting)?.code).toBe("in_use");
    } finally {
      hold.restore();
    }
    const claim = await json(await (await w.as("staff")).get(`/api/v1/claims/${claimId}`));
    expect(claim.status).toBe("submitted");
    expect(claim.lines[0]).toMatchObject({ receiptRequired: true, receiptCount: 1 });
    expect(claim.lines[0].receipts).toHaveLength(1);
    expect(claim.lines[0].receipts[0]).toMatchObject({ id: receiptId, removed: false });
    expect((await (await w.as("staff")).get(claim.lines[0].receipts[0].url)).status).toBe(200);
    expect((await (await w.as("manager")).get(`/api/v1/claims/receipts/${receiptId}`)).status).toBe(200);
  });

  it("once a draft has the receipt, deleting it is refused outright", async () => {
    await createDraft(w.deps, staff(), withReceipt());
    expect((await reject(deleteReceipt(w.deps, staff(), receiptId)))?.code).toBe("in_use");
    expect((await fileRow())?.deletedAt).toBeNull();
  });

  it("once the receipt is deleted, no claim can be given it", async () => {
    await deleteReceipt(w.deps, staff(), receiptId);
    expect((await reject(createDraft(w.deps, staff(), withReceipt())))?.code).toBe("validation_failed");
    expect((await reject(createAndSubmit(w.deps, staff(), withReceipt())))?.code).toBe("validation_failed");
    expect(await links()).toHaveLength(0);
  });

  it("the weekly cleanup removing the file first refuses the claim instead of failing on a missing row", async () => {
    const hold = holdNextTransaction(w);
    try {
      const attaching = reject(createDraft(w.deps, staff(), withReceipt()));
      await hold.arrived;
      w.clock.advance(8 * 86_400_000);
      const swept = await sweepUnattachedReceipts(w.deps.db, w.deps, {
        now: w.clock.now(),
        audit: (orgId) => systemAuditContext(orgId, "system", "test"),
      });
      expect(swept).toBe(1);
      hold.release();
      const refused = await attaching;
      expect(refused?.code).toBe("validation_failed");
      expect(JSON.stringify(refused?.details)).toContain("a receipt is missing");
    } finally {
      hold.restore();
    }
    expect(await fileRow()).toBeUndefined();
    expect(await w.deps.db.select().from(claims)).toHaveLength(0);
  });

  // PGlite can't make two transactions wait for each other's row locks, so check the statements
  // that make Postgres do it: both sides lock the file row before they look at links or deletion.
  it("takes the file row lock before checking links (delete) or inserting links (claim)", async () => {
    const at = (statements: string[], pattern: RegExp) => statements.findIndex((q) => pattern.test(q));
    const attachStatements = await transactionStatements(w, () => createDraft(w.deps, staff(), withReceipt()));
    const lockShare = at(attachStatements, /from "files".* for share/s);
    expect(lockShare).toBeGreaterThanOrEqual(0);
    expect(lockShare).toBeLessThan(at(attachStatements, /insert into "claim_line_files"/));

    const other = await json(await uploadAs(await w.as("staff"), pngBytes(12), "other.png"));
    const deleteStatements = await transactionStatements(w, () => deleteReceipt(w.deps, staff(), other.id));
    const lockUpdate = at(deleteStatements, /from "files".* for update/s);
    expect(lockUpdate).toBeGreaterThanOrEqual(0);
    expect(lockUpdate).toBeLessThan(at(deleteStatements, /from "claim_line_files"/));
    expect(lockUpdate).toBeLessThan(at(deleteStatements, /update "files" set "deleted_at"/));
  });
});
