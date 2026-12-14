import { describe, expect, it } from "vitest";
import {
  type EligibilityQuery,
  eligibilityStatus,
  loadedTypes,
  reconcileLineTypes,
  settleLineTypes,
} from "./eligibility.ts";

const ok = (...ids: string[]): EligibilityQuery => ({
  status: "success",
  fetchStatus: "idle",
  data: { items: ids.map((id) => ({ id })) },
});
const loading: EligibilityQuery = { status: "pending", fetchStatus: "fetching" };
const failed: EligibilityQuery = { status: "error", fetchStatus: "idle" };

describe("eligibility status", () => {
  it("is ready only when every date's request has succeeded and nothing is in flight", () => {
    expect(eligibilityStatus([ok("a"), ok("b")])).toBe("ready");
    expect(eligibilityStatus([])).toBe("ready");
  });

  it("is loading while any request is pending", () => {
    expect(eligibilityStatus([ok("a"), loading])).toBe("loading");
  });

  it("is an error when a request failed, never an empty list of types", () => {
    expect(eligibilityStatus([failed])).toBe("error");
    // The failure wins over a sibling still loading, so the retry is offered straight away.
    expect(eligibilityStatus([loading, failed])).toBe("error");
    expect(eligibilityStatus([ok("a"), failed])).toBe("error");
  });

  it("is still loading while a cached result is being refetched", () => {
    // A cached response is reported as `success` while the request behind it is in flight; it must
    // not count as ready, because the refetch may fail or answer differently.
    expect(eligibilityStatus([{ status: "success", fetchStatus: "fetching", data: { items: [] } }])).toBe("loading");
    expect(eligibilityStatus([{ status: "success", fetchStatus: "paused", data: { items: [] } }])).toBe("loading");
  });

  it("treats a retry of a failed request as loading, and its failure as an error again", () => {
    const retrying: EligibilityQuery = { status: "error", fetchStatus: "fetching", data: { items: [{ id: "old" }] } };
    expect(eligibilityStatus([retrying])).toBe("loading");
    expect(eligibilityStatus([{ ...retrying, fetchStatus: "idle" }])).toBe("error");
  });
});

describe("loaded types", () => {
  it("is the list only for a request that succeeded", () => {
    expect(loadedTypes(ok("a", "b"))?.map((t) => t.id)).toEqual(["a", "b"]);
    expect(loadedTypes(ok())).toEqual([]);
    expect(loadedTypes(loading)).toBeUndefined();
    expect(loadedTypes(failed)).toBeUndefined();
  });

  it("ignores the old data a failed refetch leaves behind", () => {
    expect(loadedTypes({ status: "error", fetchStatus: "idle", data: { items: [{ id: "old" }] } })).toBeUndefined();
  });
});

describe("reconcile line types after the employee changes", () => {
  const line = (claimTypeId: string, expenseDate: string) => ({ claimTypeId, expenseDate, amount: "12.50" });
  const today = "2026-12-14";

  it("clears the type an employee cannot use and keeps the rest of the line", () => {
    const next = reconcileLineTypes(
      [line("transport", "2026-12-14"), line("medical", "2026-12-14")],
      new Map([["2026-12-14", [{ id: "transport" }, { id: "meals" }]]]),
      today,
    );
    expect(next).toEqual([line("transport", "2026-12-14"), { ...line("", "2026-12-14") }]);
  });

  it("leaves a line alone when its date's types did not load", () => {
    // One date loaded, the other failed (undefined): the failed date's selection survives.
    const lines = [line("transport", "2026-12-14"), line("meals", "2026-12-10")];
    const next = reconcileLineTypes(
      lines,
      new Map([
        ["2026-12-14", [{ id: "transport" }]],
        ["2026-12-10", undefined],
      ]),
      today,
    );
    expect(next[0]).toBe(lines[0]);
    expect(next[1]).toBe(lines[1]);
    expect(next[1]?.claimTypeId).toBe("meals");
  });

  it("never clears anything when no types loaded at all", () => {
    const lines = [line("transport", "2026-12-14")];
    expect(reconcileLineTypes(lines, new Map(), today)[0]?.claimTypeId).toBe("transport");
  });

  it("treats a loaded but genuinely empty list as an employee with no types", () => {
    const next = reconcileLineTypes([line("transport", "2026-12-14")], new Map([["2026-12-14", []]]), today);
    expect(next[0]?.claimTypeId).toBe("");
  });

  it("uses today for a line with no date yet and skips lines with no type", () => {
    const next = reconcileLineTypes(
      [line("transport", ""), line("", "2026-12-14")],
      new Map([["2026-12-14", [{ id: "transport" }]]]),
      today,
    );
    expect(next[0]?.claimTypeId).toBe("transport");
    expect(next[1]?.claimTypeId).toBe("");
  });
});

describe("settling the line types once the new employee's types are known", () => {
  const line = (claimTypeId: string, expenseDate = "2026-12-14") => ({ claimTypeId, expenseDate });
  const today = "2026-12-14";
  const dates = ["2026-12-14"];
  const lines = [line("transport")];

  it("waits out a stale cached empty answer, then keeps the type when the fresh answer has it", () => {
    // The employee was switched to someone whose cached (old) answer was "no types"; the cache is
    // refetched in the background. Reconciling now would erase the selection on stale data.
    const stale: EligibilityQuery = { status: "success", fetchStatus: "fetching", data: { items: [] } };
    expect(settleLineTypes(lines, [stale], dates, today)).toBeNull();
    expect(settleLineTypes(lines, [ok("transport")], dates, today)).toEqual(lines);
  });

  it("keeps the selection through a failed refetch of a stale answer, until a successful retry", () => {
    const failedRefetch: EligibilityQuery = { status: "error", fetchStatus: "idle", data: { items: [] } };
    const retrying: EligibilityQuery = { status: "error", fetchStatus: "fetching", data: { items: [] } };
    expect(settleLineTypes(lines, [failedRefetch], dates, today)).toBeNull();
    expect(settleLineTypes(lines, [retrying], dates, today)).toBeNull();
    // The retry answers: now the types are known and an unavailable one is cleared.
    expect(settleLineTypes(lines, [ok("meals")], dates, today)).toEqual([line("")]);
    expect(settleLineTypes(lines, [ok("transport", "meals")], dates, today)).toEqual(lines);
  });

  it("keeps the selection through a failure with nothing cached, and settles on the successful retry", () => {
    expect(settleLineTypes(lines, [loading], dates, today)).toBeNull();
    expect(settleLineTypes(lines, [failed], dates, today)).toBeNull();
    expect(settleLineTypes(lines, [loading], dates, today)).toBeNull();
    expect(settleLineTypes(lines, [ok("transport")], dates, today)).toEqual(lines);
  });

  it("waits for every date, so one date's answer never settles another's line", () => {
    const two = [line("transport", "2026-12-14"), line("meals", "2026-12-10")];
    expect(settleLineTypes(two, [ok("transport"), failed], ["2026-12-14", "2026-12-10"], today)).toBeNull();
    expect(settleLineTypes(two, [ok("transport"), ok("transport")], ["2026-12-14", "2026-12-10"], today)).toEqual([
      line("transport", "2026-12-14"),
      line("", "2026-12-10"),
    ]);
  });
});
