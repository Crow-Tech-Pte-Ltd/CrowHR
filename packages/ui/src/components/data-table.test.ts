import {
  createTable,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  type Table,
  type TableOptionsResolved,
} from "@tanstack/react-table";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type ColumnDef, DataTable } from "./data-table.tsx";

interface Row {
  id: string;
  name: string;
  amount: number;
}

const data: Row[] = [
  { id: "1", name: "Cara", amount: 30 },
  { id: "2", name: "Abel", amount: 10 },
  { id: "3", name: "Bao", amount: 20 },
];

const columns: ColumnDef<Row, unknown>[] = [
  { id: "name", header: "Name", accessorFn: (r) => r.name, cell: ({ row }) => row.original.name },
  { id: "amount", header: "Amount", accessorFn: (r) => r.amount, cell: ({ row }) => String(row.original.amount) },
  { id: "plain", header: "Plain", accessorFn: (r) => r.id, enableSorting: false, cell: ({ row }) => row.original.id },
];

const render = (props: Partial<React.ComponentProps<typeof DataTable<Row>>> = {}) =>
  renderToStaticMarkup(
    React.createElement(DataTable<Row>, { columns, data, getRowId: (r) => r.id, label: "Rows", ...props }),
  );

/** The names in the order the body lists them. */
const order = (html: string) => [...html.matchAll(/>(Cara|Abel|Bao)</g)].map((m) => m[1]);

describe("DataTable sorting", () => {
  it("still sorts the rows it is given when nothing is controlled", () => {
    expect(order(render())).toEqual(["Cara", "Abel", "Bao"]);
    expect(order(render({ initialSorting: [{ id: "name", desc: false }] }))).toEqual(["Abel", "Bao", "Cara"]);
    expect(render({ initialSorting: [{ id: "name", desc: false }] })).toContain('aria-sort="ascending"');
  });

  it("shows a controlled sort without reordering rows the server already ordered", () => {
    const html = render({ sorting: [{ id: "amount", desc: true }], manualSorting: true });
    // Rows stay in the order given (the server's), and the header says what they are sorted by.
    expect(order(html)).toEqual(["Cara", "Abel", "Bao"]);
    expect(html).toContain('aria-sort="descending"');
    expect(html.match(/aria-sort=/g)).toHaveLength(1);
  });

  it("sorts only a page's rows when sorting is controlled but not manual", () => {
    expect(order(render({ sorting: [{ id: "amount", desc: false }] }))).toEqual(["Abel", "Bao", "Cara"]);
  });

  it("leaves a column with sorting switched off without a sort button", () => {
    const buttons = render().match(/<button/g) ?? [];
    // Name and Amount only; Plain is not sortable.
    expect(buttons).toHaveLength(2);
  });
});

describe("DataTable first sort direction", () => {
  interface Claim {
    id: string;
    number: string | null;
  }
  const draft: Claim = { id: "d", number: null };
  const claim = (n: number): Claim => ({ id: `c${n}`, number: `C-${n}` });

  /** The same options DataTable gives TanStack for a server-sorted table, driven without a DOM. */
  const tableFor = (data: Claim[], sorting: SortingState, column: Partial<ColumnDef<Claim, unknown>>): Table<Claim> =>
    createTable({
      data,
      columns: [{ id: "claim", header: "Claim", accessorFn: (r: Claim) => r.number ?? undefined, ...column }],
      state: { sorting },
      onStateChange: () => undefined,
      renderFallbackValue: null,
      manualSorting: true,
      getCoreRowModel: getCoreRowModel(),
      getSortedRowModel: getSortedRowModel(),
    } as TableOptionsResolved<Claim>);
  const nextFor = (data: Claim[], sorting: SortingState, column: Partial<ColumnDef<Claim, unknown>>) =>
    tableFor(data, sorting, column).getColumn("claim")?.getNextSortingOrder();

  it("cycles ascending, descending, off whatever the first row holds when the column states its direction", () => {
    const stated = { sortDescFirst: false };
    // Unsorted, the newest claim is a draft: no number.
    expect(nextFor([draft, claim(2), claim(1)], [], stated)).toBe("asc");
    // Ascending was chosen, so the server now answers numbered claims first (drafts last).
    expect(nextFor([claim(1), claim(2), draft], [{ id: "claim", desc: false }], stated)).toBe("desc");
    expect(nextFor([draft, claim(2), claim(1)], [{ id: "claim", desc: false }], stated)).toBe("desc");
    // Descending: the next click clears the sort, whichever claim leads.
    expect(nextFor([claim(2), claim(1), draft], [{ id: "claim", desc: true }], stated)).toBe(false);
    expect(nextFor([draft, claim(2), claim(1)], [{ id: "claim", desc: true }], stated)).toBe(false);
    // And from cleared, ascending again.
    expect(nextFor([claim(1), draft], [], stated)).toBe("asc");
  });

  it("is the first row that decides when the column does not say (why each sortable column says)", () => {
    // Without a stated direction the same unsorted column starts descending when a draft leads and
    // ascending when a numbered claim does, so the sort could cycle without ever reaching ascending.
    expect(nextFor([draft, claim(2)], [], {})).toBe("desc");
    expect(nextFor([claim(1), draft], [], {})).toBe("asc");
  });

  it("starts descending for a column that states it, such as an amount", () => {
    expect(nextFor([draft, claim(2)], [], { sortDescFirst: true })).toBe("desc");
    expect(nextFor([claim(1), draft], [], { sortDescFirst: true })).toBe("desc");
  });
});
