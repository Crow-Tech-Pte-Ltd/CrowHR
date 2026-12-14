/** The fields the claims list API sorts by (`sort=-totalCents`: a leading minus is descending). */
const SORT_FIELDS = ["createdAt", "submittedAt", "approvedOn", "totalCents", "claimNumber"] as const;
export type ClaimSortField = (typeof SORT_FIELDS)[number];

/** A table column the server can sort by. */
export interface SortColumn {
  field: ClaimSortField;
  /** The column shows the reverse of its field: days waiting grow as the submission date gets older. */
  inverted?: boolean;
  /**
   * Which way the first click sorts. Stated, because TanStack infers it from the first row's value
   * (a draft's missing claim number reads as descending, a numbered claim as ascending), and the
   * inferred direction changes when the server reorders the rows: the next click could then clear
   * the sort instead of choosing the other direction.
   */
  descFirst: boolean;
}
export type SortColumns = Record<string, SortColumn>;
export interface ColumnSort {
  id: string;
  desc: boolean;
}

/** The columns the list API can sort by. The others would sort only the rows on one page, so they don't sort. */
export const SORT_COLUMNS: SortColumns = {
  claim: { field: "claimNumber", descFirst: false },
  amount: { field: "totalCents", descFirst: true },
};
/** On the Waiting tab, days waiting is the submission date seen the other way round. */
export const WAITING_SORT_COLUMNS: SortColumns = {
  ...SORT_COLUMNS,
  waiting: { field: "submittedAt", inverted: true, descFirst: true },
};

const ALLOWED = new Set<string>(SORT_FIELDS.flatMap((f) => [f, `-${f}`]));

/** The `sort` search parameter: one of the API's sorts, otherwise absent (the list's own default order). */
export function parseSort(value: unknown): string | undefined {
  return typeof value === "string" && ALLOWED.has(value) ? value : undefined;
}

/** The API sort for the table's sort state; undefined for no sort or a column the server can't sort by. */
export function sortingToApi(sorting: readonly ColumnSort[], columns: SortColumns): string | undefined {
  const first = sorting[0];
  const column = first ? columns[first.id] : undefined;
  if (!first || !column) return undefined;
  const descending = column.inverted ? !first.desc : first.desc;
  return `${descending ? "-" : ""}${column.field}`;
}

/** The table's sort state for an API sort: which column header shows it, if one does. */
export function apiToSorting(sort: string | undefined, columns: SortColumns): ColumnSort[] {
  if (!sort) return [];
  const descending = sort.startsWith("-");
  const field = sort.replace(/^-/, "");
  for (const [id, column] of Object.entries(columns))
    if (column.field === field) return [{ id, desc: column.inverted ? !descending : descending }];
  return [];
}
