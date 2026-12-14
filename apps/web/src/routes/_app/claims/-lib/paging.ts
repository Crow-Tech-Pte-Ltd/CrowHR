/** Rows per page on the claim lists: one screenful of dense rows, and well under the API's cap. */
export const CLAIMS_PAGE_SIZE = 50;

export const pageCount = (total: number, pageSize: number) => Math.max(1, Math.ceil(total / pageSize));

/** Keeps `page` inside the result set, e.g. after claims were withdrawn from the last page or the address is stale. */
export function clampPage(page: number, total: number, pageSize: number): number {
  return Math.min(Math.max(1, Math.trunc(page) || 1), pageCount(total, pageSize));
}

/** The `page` search parameter: a whole number above 1, otherwise absent (page 1 keeps the address short). */
export function parsePage(value: unknown): number | undefined {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 1 ? n : undefined;
}

/** Whether a money sum over the rows on screen covers every matching claim or only this page's. */
export const subtotalScope = (total: number, shown: number): "all" | "page" => (shown < total ? "page" : "all");

/** The rows on one page added up, in whole cents. */
export const pageSubtotal = (rows: readonly { totalCents: number }[]) => rows.reduce((s, r) => s + r.totalCents, 0);

/**
 * The claims ticked for payment that are still payable in the current result set. A claim that
 * left the page (filter, search, page change) or was picked up by payroll since it was ticked is
 * dropped, so the button, the count and the payment dialog always describe the same claims.
 */
export function reconcileSelection(selected: ReadonlySet<string>, payableIds: readonly string[]): ReadonlySet<string> {
  const payable = new Set(payableIds);
  const kept = [...selected].filter((id) => payable.has(id));
  return kept.length === selected.size ? selected : new Set(kept);
}

/** Whether the claims an open payment dialog was opened for are no longer exactly the ticked ones. */
export function selectionChanged(openedFor: readonly string[], selected: readonly string[]): boolean {
  return openedFor.length !== selected.length || openedFor.some((id) => !selected.includes(id));
}

export type PaymentDialogAction = "keep" | "close-with-notice" | "close-quietly";

/**
 * What an open payment dialog does when the ticked claims no longer match the ones it was opened for.
 *
 * - Before anything was sent: close it and tell the person nothing was marked paid.
 * - While the payment is on its way: leave it. The request carries the claims it was opened for and
 *   may succeed, so its own outcome (marked paid, or the error) is what the person is told.
 * - After a payment that was sent and failed: close it without a notice. The error was already
 *   shown, and it must not be contradicted: a lost response may hide that the server committed, so
 *   "nothing was marked paid" could be untrue. The list is refreshed to show what really happened.
 */
export function paymentDialogAction(
  openedFor: readonly string[],
  selected: readonly string[],
  state: { sending: boolean; sent: boolean },
): PaymentDialogAction {
  if (!selectionChanged(openedFor, selected) || state.sending) return "keep";
  return state.sent ? "close-quietly" : "close-with-notice";
}
