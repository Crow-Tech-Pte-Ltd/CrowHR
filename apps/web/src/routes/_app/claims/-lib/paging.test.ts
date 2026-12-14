import { describe, expect, it } from "vitest";
import {
  CLAIMS_PAGE_SIZE,
  clampPage,
  pageCount,
  pageSubtotal,
  parsePage,
  paymentDialogAction,
  reconcileSelection,
  selectionChanged,
  subtotalScope,
} from "./paging.ts";

describe("claims list paging", () => {
  it("pages 101 claims into 3 pages so the last one is reachable", () => {
    // The audit seeded 101 claims; the lists used to ask for 100 and never for a second page.
    expect(pageCount(101, CLAIMS_PAGE_SIZE)).toBe(3);
    expect(pageCount(100, 100)).toBe(1);
    expect(pageCount(101, 100)).toBe(2);
    expect(pageCount(0, CLAIMS_PAGE_SIZE)).toBe(1);
  });

  it("keeps the page inside the result set when the list shrinks or the address is stale", () => {
    expect(clampPage(1, 101, 50)).toBe(1);
    expect(clampPage(3, 101, 50)).toBe(3);
    expect(clampPage(4, 101, 50)).toBe(3);
    expect(clampPage(2, 0, 50)).toBe(1);
    expect(clampPage(0, 101, 50)).toBe(1);
    expect(clampPage(-2, 101, 50)).toBe(1);
  });

  it("reads the page from the address only when it is a whole number above one", () => {
    expect(parsePage(2)).toBe(2);
    expect(parsePage("3")).toBe(3);
    expect(parsePage(1)).toBeUndefined();
    expect(parsePage("1")).toBeUndefined();
    expect(parsePage(0)).toBeUndefined();
    expect(parsePage(-4)).toBeUndefined();
    expect(parsePage("2.5")).toBeUndefined();
    expect(parsePage("abc")).toBeUndefined();
    expect(parsePage(undefined)).toBeUndefined();
    expect(parsePage(Number.MAX_SAFE_INTEGER + 2)).toBeUndefined();
  });

  it("says whether the money total covers every matching claim or only the rows on the page", () => {
    // 101 claims of S$1: the first page holds 50 of them, so S$50 is a page subtotal, not the total.
    expect(subtotalScope(101, 50)).toBe("page");
    expect(subtotalScope(50, 50)).toBe("all");
    expect(subtotalScope(0, 0)).toBe("all");
    expect(subtotalScope(1, 1)).toBe("all");
  });

  it("adds a page's claims in whole cents", () => {
    expect(pageSubtotal([{ totalCents: 100 }, { totalCents: 1850 }, { totalCents: 3 }])).toBe(1953);
    expect(pageSubtotal([])).toBe(0);
  });
});

describe("payment selection", () => {
  const rows = ["a", "b", "c"];

  it("keeps only the ticked claims that are still payable in the current result set", () => {
    expect(reconcileSelection(new Set(["a", "c"]), rows)).toEqual(new Set(["a", "c"]));
    // A claim on another page or filter, or one payroll has since picked up, drops out.
    expect(reconcileSelection(new Set(["a", "z"]), rows)).toEqual(new Set(["a"]));
    expect(reconcileSelection(new Set(["z"]), rows)).toEqual(new Set());
    expect(reconcileSelection(new Set(["a"]), [])).toEqual(new Set());
  });

  it("returns the same set when nothing changed, so React does not re-render for it", () => {
    const selected = new Set(["a", "b"]);
    expect(reconcileSelection(selected, rows)).toBe(selected);
  });

  it("does not bring a claim back that dropped out of the rows and returned", () => {
    // The stored selection is replaced by the reconciled one: a claim that left the page during a
    // refetch stays unticked when it comes back.
    let stored: ReadonlySet<string> = new Set(["a", "b"]);
    stored = reconcileSelection(stored, ["b", "c"]);
    expect(stored).toEqual(new Set(["b"]));
    stored = reconcileSelection(stored, ["a", "b", "c"]);
    expect(stored).toEqual(new Set(["b"]));
  });

  it("tells when the claims an open payment dialog was opened for are no longer the selection", () => {
    expect(selectionChanged(["a", "b"], ["a", "b"])).toBe(false);
    expect(selectionChanged(["a", "b"], ["a"])).toBe(true);
    expect(selectionChanged(["a", "b"], [])).toBe(true);
    expect(selectionChanged(["a"], ["a", "b"])).toBe(true);
    expect(selectionChanged(["a", "b"], ["b", "a"])).toBe(false);
  });

  describe("payment dialog when the ticked claims change", () => {
    const opened = ["a", "b"];
    const idle = { sending: false, sent: false };

    it("keeps the dialog while the ticked claims are what it was opened for", () => {
      expect(paymentDialogAction(opened, ["b", "a"], idle)).toBe("keep");
      expect(paymentDialogAction(opened, ["a", "b"], { sending: true, sent: true })).toBe("keep");
      expect(paymentDialogAction(opened, ["a", "b"], { sending: false, sent: true })).toBe("keep");
    });

    it("closes it with a notice when the claims change before anything was sent", () => {
      expect(paymentDialogAction(opened, ["a"], idle)).toBe("close-with-notice");
      expect(paymentDialogAction(opened, [], idle)).toBe("close-with-notice");
    });

    it("leaves a payment on its way alone: its own outcome is what the person is told", () => {
      expect(paymentDialogAction(opened, ["a"], { sending: true, sent: true })).toBe("keep");
      expect(paymentDialogAction(opened, [], { sending: true, sent: true })).toBe("keep");
    });

    it("closes quietly, never claiming nothing was paid, once a sent payment fails", () => {
      // The claims changed while the request was in flight, then it failed (maybe a lost response
      // after the server committed). Only the request's error is shown; the list is refreshed to
      // learn what really happened.
      expect(paymentDialogAction(opened, ["a"], { sending: false, sent: true })).toBe("close-quietly");
    });

    it("never gives the cancellation notice after a send, whichever way the sequence goes", () => {
      const steps = [
        { sending: false, sent: false },
        { sending: true, sent: true },
        { sending: false, sent: true },
      ];
      const actions = steps.map((step) => paymentDialogAction(opened, ["a"], step));
      expect(actions).toEqual(["close-with-notice", "keep", "close-quietly"]);
    });
  });
});
