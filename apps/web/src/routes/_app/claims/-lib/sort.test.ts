import { describe, expect, it } from "vitest";
import { apiToSorting, parseSort, SORT_COLUMNS, type SortColumns, sortingToApi, WAITING_SORT_COLUMNS } from "./sort.ts";

const columns: SortColumns = {
  claim: { field: "claimNumber", descFirst: false },
  amount: { field: "totalCents", descFirst: true },
  // Days waiting grow as the submission date gets older.
  waiting: { field: "submittedAt", inverted: true, descFirst: true },
};

describe("claim list sort parameter", () => {
  it("accepts only the fields the list API sorts by, ascending or with a leading minus", () => {
    expect(parseSort("claimNumber")).toBe("claimNumber");
    expect(parseSort("-totalCents")).toBe("-totalCents");
    expect(parseSort("-createdAt")).toBe("-createdAt");
    expect(parseSort("submittedAt")).toBe("submittedAt");
    expect(parseSort("approvedOn")).toBe("approvedOn");
    expect(parseSort("employee")).toBeUndefined();
    expect(parseSort("totalCents desc")).toBeUndefined();
    expect(parseSort("--totalCents")).toBeUndefined();
    expect(parseSort("")).toBeUndefined();
    expect(parseSort(3)).toBeUndefined();
    expect(parseSort(undefined)).toBeUndefined();
  });

  it("turns the table's sort into the API's, for the sortable columns only", () => {
    expect(sortingToApi([{ id: "claim", desc: false }], columns)).toBe("claimNumber");
    expect(sortingToApi([{ id: "amount", desc: true }], columns)).toBe("-totalCents");
    expect(sortingToApi([{ id: "amount", desc: false }], columns)).toBe("totalCents");
    expect(sortingToApi([], columns)).toBeUndefined();
    expect(sortingToApi([{ id: "employee", desc: false }], columns)).toBeUndefined();
  });

  it("flips the direction for a column that shows the reverse of its field", () => {
    // Most days waiting first is the oldest submission first.
    expect(sortingToApi([{ id: "waiting", desc: true }], columns)).toBe("submittedAt");
    expect(sortingToApi([{ id: "waiting", desc: false }], columns)).toBe("-submittedAt");
  });

  it("shows the active sort in the column header, and nothing for a sort no column has", () => {
    expect(apiToSorting("-totalCents", columns)).toEqual([{ id: "amount", desc: true }]);
    expect(apiToSorting("claimNumber", columns)).toEqual([{ id: "claim", desc: false }]);
    expect(apiToSorting("submittedAt", columns)).toEqual([{ id: "waiting", desc: true }]);
    expect(apiToSorting("-submittedAt", columns)).toEqual([{ id: "waiting", desc: false }]);
    expect(apiToSorting("-createdAt", columns)).toEqual([]);
    expect(apiToSorting(undefined, columns)).toEqual([]);
  });

  it("round-trips every sortable column in both directions", () => {
    for (const id of Object.keys(columns)) {
      for (const desc of [true, false]) {
        const api = sortingToApi([{ id, desc }], columns);
        expect(apiToSorting(api, columns)).toEqual([{ id, desc }]);
      }
    }
  });
});

describe("first sort direction of the claim columns", () => {
  it("is stated for every sortable column, never inferred from the first row", () => {
    // TanStack infers it from the first row's value: a draft first (no claim number) reads as
    // descending, a numbered claim first as ascending, so the next click could clear the sort
    // instead of choosing the other direction. Each sortable column says which way it starts.
    for (const columns of [SORT_COLUMNS, WAITING_SORT_COLUMNS])
      for (const column of Object.values(columns)) expect(typeof column.descFirst).toBe("boolean");
    expect(SORT_COLUMNS.claim?.descFirst).toBe(false);
    expect(SORT_COLUMNS.amount?.descFirst).toBe(true);
    expect(WAITING_SORT_COLUMNS.waiting?.descFirst).toBe(true);
    expect(Object.keys(SORT_COLUMNS)).toEqual(["claim", "amount"]);
    expect(Object.keys(WAITING_SORT_COLUMNS)).toEqual(["claim", "amount", "waiting"]);
  });
});
