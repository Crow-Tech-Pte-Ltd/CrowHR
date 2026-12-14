export type EligibilityStatus = "loading" | "error" | "ready";

/** The part of a TanStack query result the claim form's eligible-types logic reads. */
export interface EligibilityQuery<T extends { id: string } = { id: string }> {
  status: "pending" | "error" | "success";
  fetchStatus: "fetching" | "paused" | "idle";
  data?: { items: readonly T[] };
}

/**
 * What the claim form knows about the eligible claim types, from one request per expense date.
 *
 * - `error`: a request failed and nothing is retrying it. It must never read as "HR has set up no
 *   claim types".
 * - `loading`: a request is pending, or in flight behind a cached answer. A cached answer is
 *   reported as `success` while it is refetched, but it is not settled: the refetch may fail or
 *   answer differently.
 * - `ready`: every request succeeded and none is in flight.
 */
export function eligibilityStatus(queries: readonly EligibilityQuery[]): EligibilityStatus {
  const unsettled = (q: EligibilityQuery) => q.status === "pending" || q.fetchStatus !== "idle";
  if (queries.some((q) => q.status === "error" && !unsettled(q))) return "error";
  if (queries.some(unsettled)) return "loading";
  return "ready";
}

/** The eligible types of one date, or undefined unless its request succeeded (a failed refetch keeps old data around). */
export function loadedTypes<T extends { id: string }>(query: EligibilityQuery<T>): readonly T[] | undefined {
  return query.status === "success" ? query.data?.items : undefined;
}

/**
 * After the claim is for another employee, clears the types that employee can't use. A line whose
 * date has no loaded types (undefined: the request failed or is still pending) is left as it was,
 * so a failed request never wipes what the person already chose.
 */
export function reconcileLineTypes<L extends { claimTypeId: string; expenseDate: string }>(
  lines: L[],
  typesByDate: ReadonlyMap<string, readonly { id: string }[] | undefined>,
  today: string,
): L[] {
  return lines.map((l) => {
    if (!l.claimTypeId) return l;
    const types = typesByDate.get(l.expenseDate || today);
    if (!types || types.some((t) => t.id === l.claimTypeId)) return l;
    return { ...l, claimTypeId: "" };
  });
}

/**
 * The lines with the types the new employee can't use cleared, or null while that can't be known
 * yet: any date still loading, refetching a cached answer, or failed. `queries[i]` is the request
 * for `dates[i]`.
 */
export function settleLineTypes<L extends { claimTypeId: string; expenseDate: string }>(
  lines: L[],
  queries: readonly EligibilityQuery[],
  dates: readonly string[],
  today: string,
): L[] | null {
  if (eligibilityStatus(queries) !== "ready") return null;
  const typesByDate = new Map(
    dates.map((d, i) => [d, queries[i] ? loadedTypes(queries[i] as EligibilityQuery) : undefined]),
  );
  return reconcileLineTypes(lines, typesByDate, today);
}
