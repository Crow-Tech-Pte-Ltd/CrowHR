import {
  Button,
  Checkbox,
  type ColumnDef,
  cn,
  DataTable,
  DatePicker,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  FormField,
  formatDate,
  formatMoney,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  singaporeToday,
  singaporeTodayIso,
  TableEmptyRow,
  textStyle,
  toast,
  toIsoDate,
} from "@crowhr/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { BadgeCheck, Download, Plus, Search } from "lucide-react";
import * as React from "react";
import { can, canForAll, useMe } from "../../../auth/session.ts";
import { PageHeader } from "../../../components/page-header.tsx";
import { ErrorNote } from "../../../components/section.tsx";
import { useT } from "../../../i18n/index.ts";
import {
  api,
  type ClaimRowDto,
  type ClaimSummaryRowDto,
  claimKeys,
  claimListQuery,
  claimTypesQuery,
  errorMessage,
  exportHref,
  fieldErrors,
  summaryQuery,
} from "./-lib/api.ts";
import { ClaimSheet } from "./-lib/claim-sheet.tsx";
import { ClaimsPager } from "./-lib/pager.tsx";
import {
  CLAIMS_PAGE_SIZE,
  clampPage,
  pageSubtotal,
  parsePage,
  paymentDialogAction,
  reconcileSelection,
  subtotalScope,
} from "./-lib/paging.ts";
import { apiToSorting, parseSort, SORT_COLUMNS, sortingToApi, WAITING_SORT_COLUMNS } from "./-lib/sort.ts";
import { ClaimStatusPill } from "./-lib/ui.tsx";

interface AdminSearch {
  status?: string;
  q?: string;
  type?: string;
  from?: string;
  to?: string;
  /** 1-based page of the list; absent for the first. */
  page?: number;
  /** One of the list API's sorts (`-totalCents`); absent for the tab's own order. */
  sort?: string;
}

export const Route = createFileRoute("/_app/claims/admin")({
  validateSearch: (s: Record<string, unknown>): AdminSearch => {
    const str = (k: string) => (typeof s[k] === "string" && s[k] ? (s[k] as string) : undefined);
    return {
      status: str("status"),
      q: str("q"),
      type: str("type"),
      from: str("from"),
      to: str("to"),
      page: parsePage(s.page),
      sort: parseSort(s.sort),
    };
  },
  component: ClaimsAdminPage,
});

const TABS = [
  { value: "submitted", label: "Waiting" },
  { value: "approved", label: "To pay" },
  { value: "paid", label: "Paid" },
  { value: "rejected,withdrawn", label: "Closed" },
  { value: "all", label: "All" },
];

const EMPTY: Record<string, [title: string, description: string]> = {
  submitted: ["No claims waiting for approval.", "Claims show here as soon as employees submit them."],
  approved: [
    "No approved claims to pay.",
    "Approved claims wait here until the next payroll run pays them, or you record a transfer.",
  ],
  paid: ["No paid claims yet.", "Claims paid with payroll or by transfer show here with the payment reference."],
  "rejected,withdrawn": ["No rejected or withdrawn claims.", "Claims an approver rejects or an employee withdraws."],
};
const EMPTY_ALL: [title: string, description: string] = [
  "No claims yet.",
  "Claims show here as soon as employees submit them.",
];

/** Tabs that list one status: there the status column would say the same thing on every row. */
const ONE_STATUS = new Set(["submitted", "approved", "paid"]);

/** Table cells: a dash for zero, where the zero itself isn't the information. */
const moneyOrDash = (cents: number) => (cents === 0 ? "—" : formatMoney(cents));

function addIsoDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function monthRange(): { from: string; to: string } {
  const now = singaporeToday();
  const from = toIsoDate(new Date(now.getFullYear(), now.getMonth(), 1));
  const to = toIsoDate(new Date(now.getFullYear(), now.getMonth() + 1, 0));
  return { from, to };
}

/** Phones: one line per claim instead of a table that scrolls sideways. */
function MobileClaims({ rows, loading, showStatus }: { rows: ClaimRowDto[]; loading: boolean; showStatus: boolean }) {
  const tWorkflow = useT("workflows");
  if (loading || !rows.length) return null;
  return (
    <ul
      className="mb-4 divide-y divide-border rounded-lg border border-border sm:hidden"
      aria-label={tWorkflow("Claims")}
    >
      {rows.map((r) => (
        <li key={r.id}>
          <Link
            to="/claims/$claimId"
            params={{ claimId: r.id }}
            className="focus-ring flex items-start justify-between gap-3 px-3 py-2.5 hover:bg-ink/[0.03]"
          >
            <span className="min-w-0">
              <span className="block truncate font-medium">{r.employee.name}</span>
              <span className="block truncate text-2xs text-primary-300">
                <span className="num">{r.claimNumber ?? tWorkflow("Draft")}</span> · {r.title ?? r.typeNames.join(", ")}
              </span>
            </span>
            <span className="flex shrink-0 flex-col items-end gap-1">
              <span className="num text-ui font-medium">{formatMoney(r.totalCents)}</span>
              {showStatus ? <ClaimStatusPill status={r.status} /> : <WaitingDays row={r} />}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function ClaimsAdminPage() {
  const tWorkflow = useT("workflows");
  const me = useMe();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const qc = useQueryClient();
  const status = search.status ?? "submitted";
  const [q, setQ] = React.useState(search.q ?? "");
  const [selected, setSelected] = React.useState<ReadonlySet<string>>(new Set());
  /** The payment dialog: the claims it was opened for (a snapshot) and whether a request was sent for them; null while closed. */
  const [pay, setPay] = React.useState<{ rows: readonly ClaimRowDto[]; sent: boolean } | null>(null);
  /** Whether that request is on its way to the server right now. */
  const [paySending, setPaySending] = React.useState(false);
  // The dialog keeps showing its claims while it fades out.
  const lastPayRows = React.useRef<readonly ClaimRowDto[]>([]);
  if (pay) lastPayRows.current = pay.rows;
  const scopes = me.permissions["claims:read"] ?? [];
  const isAll = scopes.includes("all");
  const canPay = can(me, "claims:pay");
  const canReport = can(me, "reports_claims:read");
  // Owners and HR admins file claims for employees from here too.
  const onBehalf = canForAll(me, "claims:create");
  const [sheet, setSheet] = React.useState(false);
  const range = monthRange();
  const from = search.from ?? range.from;
  const to = search.to ?? range.to;

  React.useEffect(() => {
    const id = setTimeout(() => {
      if ((search.q ?? "") !== q)
        void navigate({ search: (s: AdminSearch) => ({ ...s, q: q || undefined, page: undefined }), replace: true });
    }, 200);
    return () => clearTimeout(id);
  }, [q, search.q, navigate]);

  const page = search.page ?? 1;
  const sort = search.sort ?? (status === "submitted" ? "submittedAt" : "-createdAt");
  const sortColumns = status === "submitted" ? WAITING_SORT_COLUMNS : SORT_COLUMNS;
  const list = useQuery(
    claimListQuery({
      status: status === "all" ? undefined : status,
      q: search.q,
      claimTypeId: search.type,
      sort,
      page,
    }),
  );
  const types = useQuery({ ...claimTypesQuery(true), enabled: can(me, "claim_types:read") });
  const rows = list.data?.items ?? [];
  const total = list.data?.total;
  const setPage = (next: number) =>
    void navigate({ search: (s: AdminSearch) => ({ ...s, page: next > 1 ? next : undefined }) });
  // A page past the end (claims were paid or withdrawn, or an old link) goes to the last page that exists.
  React.useEffect(() => {
    if (total === undefined) return;
    const last = clampPage(page, total, CLAIMS_PAGE_SIZE);
    if (last !== page)
      void navigate({ search: (s: AdminSearch) => ({ ...s, page: last > 1 ? last : undefined }), replace: true });
  }, [total, page, navigate]);
  const selectable = canPay && status === "approved";
  const payable = rows.filter((r) => r.status === "approved" && !r.reservedByPayrollRun);
  const payableIds = payable.map((r) => r.id);
  // Payment selection belongs to the result set on screen: it starts again when the tab, search,
  // type, sort or page changes, and after a refetch only the claims still payable in these rows stay
  // ticked (stored, so one that dropped out and came back is not ticked again). The button, its
  // count and the payment dialog therefore always describe the same claims.
  const scope = `${status}|${search.q ?? ""}|${search.type ?? ""}|${sort}|${page}`;
  const [lastScope, setLastScope] = React.useState(scope);
  const scopeChanged = lastScope !== scope;
  if (scopeChanged) {
    setLastScope(scope);
    setSelected(new Set());
  }
  const selection = scopeChanged ? new Set<string>() : reconcileSelection(selected, payableIds);
  if (!scopeChanged && list.data && selection !== selected) setSelected(selection);
  const selectedRows = rows.filter((r) => selection.has(r.id));
  const selectedKey = selectedRows.map((r) => r.id).join(",");

  // A payment dialog is for the claims ticked when it opened. If a refetch changes that set (a claim
  // was picked up by payroll, paid or withdrawn) before anything was sent, close it and say so rather
  // than pay a different set. While the payment is on its way, leave it: its own outcome is reported.
  // After a sent payment failed, close it without a notice (the error was shown, and a lost response
  // may hide that the server committed) and refresh the list.
  React.useEffect(() => {
    if (!pay) return;
    const action = paymentDialogAction(
      pay.rows.map((r) => r.id),
      selectedKey ? selectedKey.split(",") : [],
      { sending: paySending, sent: pay.sent },
    );
    if (action === "keep") return;
    setPay(null);
    if (action === "close-with-notice")
      toast(tWorkflow("The ticked claims changed, so nothing was marked paid. Tick the claims again."));
    else void qc.invalidateQueries({ queryKey: claimKeys.all });
  }, [pay, selectedKey, paySending, tWorkflow, qc]);

  const toggle = (id: string, on: boolean) =>
    setSelected((s) => {
      const next = new Set(reconcileSelection(s, payableIds));
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const columns: ColumnDef<ClaimRowDto, unknown>[] = [
    ...(canPay && status === "approved"
      ? [
          {
            id: "select",
            header: () => (
              <Checkbox
                aria-label={tWorkflow("Select all claims on this page to mark paid")}
                checked={payable.length > 0 && payable.every((r) => selection.has(r.id))}
                onCheckedChange={(v) => setSelected(v ? new Set(payableIds) : new Set())}
              />
            ),
            cell: ({ row }: { row: { original: ClaimRowDto } }) => (
              <Checkbox
                aria-label={tWorkflow("Select {arg1}", { arg1: row.original.claimNumber ?? "" })}
                disabled={row.original.reservedByPayrollRun}
                checked={selection.has(row.original.id)}
                onClick={(e) => e.stopPropagation()}
                onCheckedChange={(v) => toggle(row.original.id, !!v)}
              />
            ),
          } as ColumnDef<ClaimRowDto, unknown>,
        ]
      : []),
    {
      id: "claim",
      sortDescFirst: SORT_COLUMNS.claim?.descFirst,
      header: tWorkflow("Claim"),
      accessorFn: (r) => r.claimNumber ?? undefined,
      // Sorted by the server, in number order (C-9999 before C-10000), drafts last.
      cell: ({ row }) => (
        <Link
          to="/claims/$claimId"
          params={{ claimId: row.original.id }}
          className="focus-ring num rounded-sm font-medium hover:underline"
          tabIndex={-1}
        >
          {row.original.claimNumber ?? <span className="text-primary-300">{tWorkflow("Draft")}</span>}
        </Link>
      ),
    },
    {
      id: "employee",
      enableSorting: false,
      header: tWorkflow("Employee"),
      accessorFn: (r) => r.employee.name,
      cell: ({ row }) => (
        <span className="block max-w-[14rem] truncate whitespace-nowrap">
          {row.original.employee.name}
          <span className="num text-2xs text-primary-200"> {row.original.employee.employeeNumber}</span>
        </span>
      ),
    },
    {
      id: "department",
      enableSorting: false,
      header: tWorkflow("Department"),
      accessorFn: (r) => r.employee.departmentName ?? "",
      cell: ({ getValue }) => <span className="whitespace-nowrap">{(getValue() as string) || "—"}</span>,
      meta: { headerClassName: "hidden xl:table-cell", cellClassName: "hidden xl:table-cell" },
    },
    {
      id: "types",
      enableSorting: false,
      header: tWorkflow("For"),
      accessorFn: (r) => r.typeNames.join(", "),
      cell: ({ row }) => (
        <span className="block max-w-[14rem] truncate">
          {row.original.title ?? row.original.typeNames.join(", ")}
          {row.original.lineCount > 1 ? (
            <span className="num text-primary-200"> · {row.original.lineCount}</span>
          ) : null}
        </span>
      ),
    },
    {
      id: "dates",
      enableSorting: false,
      header: tWorkflow("Expenses"),
      accessorFn: (r) => r.expenseFrom ?? "",
      cell: ({ row }) => (
        <span className="num whitespace-nowrap">
          {row.original.expenseFrom ? formatDate(row.original.expenseFrom) : "—"}
          {row.original.expenseTo && row.original.expenseTo !== row.original.expenseFrom ? " –" : ""}
        </span>
      ),
      meta: { headerClassName: "hidden lg:table-cell", cellClassName: "hidden lg:table-cell" },
    },
    {
      id: "amount",
      sortDescFirst: SORT_COLUMNS.amount?.descFirst,
      header: tWorkflow("Amount"),
      accessorFn: (r) => r.totalCents,
      cell: ({ row }) => <span className="num">{formatMoney(row.original.totalCents)}</span>,
      meta: { numeric: true },
    },
    // The Waiting tab shows how long each claim has waited instead of "Waiting for approval" on
    // every row; the To pay and Paid tabs have the Payout column; mixed tabs keep the status chip.
    ...(status === "submitted"
      ? [
          {
            id: "waiting",
            sortDescFirst: WAITING_SORT_COLUMNS.waiting?.descFirst,
            header: tWorkflow("Waiting"),
            accessorFn: (r: ClaimRowDto) => r.daysWaiting ?? 0,
            cell: ({ row }: { row: { original: ClaimRowDto } }) => (
              <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <WaitingDays row={row.original} />
                {row.original.approverTask ? (
                  <Link to="/inbox" className="whitespace-nowrap text-2xs font-medium text-biru-400 hover:underline">
                    {tWorkflow("Decide in Inbox")}
                  </Link>
                ) : null}
              </span>
            ),
          } as ColumnDef<ClaimRowDto, unknown>,
        ]
      : ONE_STATUS.has(status)
        ? []
        : [
            {
              id: "state",
              enableSorting: false,
              header: tWorkflow("Status"),
              accessorFn: (r: ClaimRowDto) => r.status,
              cell: ({ row }: { row: { original: ClaimRowDto } }) => <ClaimStatusPill status={row.original.status} />,
            } as ColumnDef<ClaimRowDto, unknown>,
          ]),
    {
      id: "payout",
      enableSorting: false,
      header: tWorkflow("Payout"),
      accessorFn: (r) => r.paidOn ?? r.approvedOn ?? "",
      cell: ({ row }) => {
        const r = row.original;
        if (r.status === "paid")
          return (
            <span className="num whitespace-nowrap">
              {r.paidOn ? formatDate(r.paidOn) : ""}
              <span className="text-primary-200">
                {" "}
                · {r.paidVia === "payroll" ? "payroll" : (r.paidReference ?? "transfer")}
              </span>
            </span>
          );
        if (r.status === "approved")
          return (
            <span className="whitespace-nowrap text-primary-300">
              {r.reservedByPayrollRun
                ? tWorkflow("In payroll run")
                : r.payoutMethod === "payroll"
                  ? tWorkflow("Next payroll")
                  : tWorkflow("Transfer")}
            </span>
          );
        return <span className="text-primary-200">—</span>;
      },
      meta: { headerClassName: "hidden md:table-cell", cellClassName: "hidden md:table-cell" },
    },
  ];

  // Money over the rows on screen: the whole result when it fits one page, else this page's subtotal.
  const shownCents = pageSubtotal(rows);
  const subtotal = (count: number, amount: string) =>
    subtotalScope(count, rows.length) === "all"
      ? tWorkflow(count === 1 ? "{count} claim · {amount} in total" : "{count} claims · {amount} in total", {
          count,
          amount,
        })
      : tWorkflow("{count} claims · {amount} on this page", { count, amount });

  return (
    <>
      <PageHeader
        crumbs={[{ label: tWorkflow("Claims"), to: "/claims" }]}
        title={isAll ? tWorkflow("All claims") : tWorkflow("Team claims")}
        description={
          list.data ? (
            <span className="num" data-testid="claims-count">
              {subtotal(list.data.total, formatMoney(shownCents))}
            </span>
          ) : (
            tWorkflow("Claims from your team, waiting, approved and paid.")
          )
        }
        actions={
          <>
            {onBehalf ? (
              <Button size="sm" variant="primary" onClick={() => setSheet(true)} data-testid="new-claim">
                <Plus aria-hidden /> {tWorkflow("New claim")}
              </Button>
            ) : null}
            {canReport ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="secondary">
                    <Download aria-hidden /> {tWorkflow("Export")}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuLabel className="num">
                    {tWorkflow("Expenses")} {formatDate(from)} – {formatDate(to)}
                  </DropdownMenuLabel>
                  {(
                    [
                      ["lines", "Line register"],
                      ["summary", "Totals by type"],
                      ["payouts", "Payout register"],
                    ] as const
                  ).map(([report, label]) => (
                    <React.Fragment key={report}>
                      <DropdownMenuItem asChild>
                        <a href={exportHref({ report, by: "type", from, to, format: "csv" })} download>
                          {tWorkflow(label)} (CSV)
                        </a>
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <a href={exportHref({ report, by: "type", from, to, format: "xlsx" })} download>
                          {tWorkflow(label)} (Excel)
                        </a>
                      </DropdownMenuItem>
                    </React.Fragment>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem asChild>
                    <a href={exportHref({ report: "summary", by: "department", from, to, format: "xlsx" })} download>
                      {tWorkflow("Totals by department (Excel)")}
                    </a>
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <a href={exportHref({ report: "summary", by: "employee", from, to, format: "xlsx" })} download>
                      {tWorkflow("Totals by employee (Excel)")}
                    </a>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </>
        }
      />

      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <div className="flex gap-1 overflow-x-auto" role="tablist" aria-label={tWorkflow("Claim status")}>
          {TABS.map((t) => {
            const active = status === t.value;
            return (
              <button
                key={t.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() =>
                  void navigate({
                    search: (s: AdminSearch) => ({
                      ...s,
                      status: t.value === "submitted" ? undefined : t.value,
                      page: undefined,
                      sort: undefined,
                    }),
                  })
                }
                className={cn(
                  "focus-ring h-8 shrink-0 rounded-md border px-3 font-azeret text-2xs font-medium",
                  active
                    ? "border-ink bg-kuning-200 text-accent-foreground"
                    : "border-transparent text-primary-300 hover:bg-ink/5",
                )}
              >
                {tWorkflow(t.label)}
              </button>
            );
          })}
        </div>
        <div className="relative sm:ml-auto sm:w-64">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-primary-200" aria-hidden />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={tWorkflow("Claim number or employee")}
            className="pl-8"
            aria-label={tWorkflow("Search claims")}
          />
        </div>
        {types.data?.items.length ? (
          <Select
            value={search.type ?? "any"}
            onValueChange={(v) =>
              void navigate({
                search: (s: AdminSearch) => ({ ...s, type: v === "any" ? undefined : v, page: undefined }),
              })
            }
          >
            <SelectTrigger className="sm:w-48" aria-label={tWorkflow("Claim type")}>
              <SelectValue placeholder={tWorkflow("Any type")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">{tWorkflow("Any type")}</SelectItem>
              {types.data.items.map((t) => (
                <SelectItem key={t.id} value={t.id}>
                  {t.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
      </div>

      {canPay && status === "approved" ? (
        <div className="mb-3 flex flex-wrap items-center gap-3 rounded-md border border-border bg-surface-100/60 px-3 py-2 text-ui">
          <span className="text-primary-300">
            {tWorkflow(
              "Approved claims with payroll payout are paid with the next payroll run automatically. Pay the rest by transfer and record it here.",
            )}
          </span>
          <Button
            size="sm"
            variant="primary"
            className="ml-auto"
            disabled={selectedRows.length === 0}
            onClick={() => setPay({ rows: selectedRows, sent: false })}
            data-testid="mark-paid"
          >
            <BadgeCheck aria-hidden />{" "}
            {selectedRows.length
              ? tWorkflow("Mark {count} paid", { count: selectedRows.length })
              : tWorkflow("Mark paid")}
          </Button>
        </div>
      ) : null}

      {list.isError ? <ErrorNote error={list.error} retry={() => void list.refetch()} /> : null}
      {/* Phones get a compact list, except while picking claims to mark paid (that needs the table's checkboxes). */}
      {selectable ? null : <MobileClaims rows={rows} loading={list.isPending} showStatus={!ONE_STATUS.has(status)} />}
      <DataTable
        className={!selectable && rows.length ? "hidden sm:block" : undefined}
        label={tWorkflow("Claims")}
        columns={columns}
        data={rows}
        getRowId={(r) => r.id}
        loading={list.isPending}
        sorting={apiToSorting(sort, sortColumns)}
        manualSorting
        onSortingChange={(next) =>
          void navigate({
            search: (s: AdminSearch) => ({ ...s, sort: sortingToApi(next, sortColumns), page: undefined }),
          })
        }
        onRowActivate={(row) => void navigate({ to: "/claims/$claimId", params: { claimId: row.original.id } })}
        empty={
          search.q || search.type ? (
            <EmptyState
              variant="plain"
              title={tWorkflow("No claims match these filters.")}
              description={tWorkflow("Try another claim number or name, or any claim type.")}
            />
          ) : (
            <EmptyState
              variant="plain"
              title={tWorkflow((EMPTY[status] ?? EMPTY_ALL)[0])}
              description={tWorkflow((EMPTY[status] ?? EMPTY_ALL)[1])}
            />
          )
        }
      />

      <ClaimsPager page={page} total={total} onPage={setPage} />

      {canReport ? (
        <SummarySection
          from={from}
          to={to}
          onRange={(f, t) => void navigate({ search: (s: AdminSearch) => ({ ...s, from: f, to: t }) })}
        />
      ) : null}

      <MarkPaidDialog
        open={pay !== null}
        onOpenChange={(open) => {
          if (!open) setPay(null);
        }}
        claims={pay?.rows ?? lastPayRows.current}
        onSendingChange={(sending) => {
          setPaySending(sending);
          if (sending) setPay((p) => (p ? { ...p, sent: true } : p));
        }}
        onDone={() => {
          setSelected(new Set());
          void qc.invalidateQueries({ queryKey: claimKeys.all });
        }}
      />
      {onBehalf ? (
        <ClaimSheet
          open={sheet}
          onOpenChange={setSheet}
          onDone={(claim) => void navigate({ to: "/claims/$claimId", params: { claimId: claim.id } })}
        />
      ) : null}
    </>
  );
}

function MarkPaidDialog({
  open,
  onOpenChange,
  claims,
  onSendingChange,
  onDone,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  /** The claims this payment is for, as they were when the dialog opened. */
  claims: readonly ClaimRowDto[];
  /** Tells the page while the payment is on its way, so a changed selection doesn't close the dialog under it. */
  onSendingChange: (sending: boolean) => void;
  onDone: () => void;
}) {
  const tWorkflow = useT("workflows");
  const [paidOn, setPaidOn] = React.useState(toIsoDate(singaporeToday()));
  const [reference, setReference] = React.useState("");
  // The server takes a payment date from the last approval up to 31 days ahead (claims/payouts.ts).
  const earliest = claims.reduce((max, c) => (c.approvedOn && c.approvedOn > max ? c.approvedOn : max), "");
  const latest = addIsoDays(singaporeTodayIso(), 31);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const total = claims.reduce((s, c) => s + c.totalCents, 0);
  const pay = useMutation({
    mutationFn: (body: { claimIds: string[]; paidOn: string; reference: string }) =>
      api<{ paid: number }>("POST", "/claims/mark-paid", body),
    onMutate: () => onSendingChange(true),
    onSettled: () => onSendingChange(false),
    onSuccess: (r) => {
      toast.success(
        tWorkflow(r.paid === 1 ? "{count} claim marked paid" : "{count} claims marked paid", { count: r.paid }),
      );
      onOpenChange(false);
      setReference("");
      onDone();
    },
    onError: (err) => {
      setErrors(fieldErrors(err));
      toast.error(errorMessage(err));
    },
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{tWorkflow("Mark paid outside payroll")}</DialogTitle>
          <DialogDescription>
            <span className="num">
              {tWorkflow(claims.length === 1 ? "{count} claim, {total}" : "{count} claims, {total}", {
                count: claims.length,
                total: formatMoney(total),
              })}
            </span>
            . {tWorkflow("They won't be paid again with payroll.")}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            pay.mutate({ claimIds: claims.map((c) => c.id), paidOn, reference });
          }}
        >
          <FormField label={tWorkflow("Paid on")} error={errors.paidOn} required>
            <DatePicker
              value={paidOn}
              min={earliest || undefined}
              max={latest}
              onChange={(v) => setPaidOn(v ?? toIsoDate(singaporeToday()))}
            />
          </FormField>
          <FormField
            label={tWorkflow("Payment reference")}
            hint={tWorkflow("The bank or FAST/PayNow reference, e.g. FAST 4 Nov.")}
            error={errors.reference}
            required
          >
            <Input
              value={reference}
              maxLength={100}
              onChange={(e) => setReference(e.target.value)}
              placeholder="FAST 4 Nov"
            />
          </FormField>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              {tWorkflow("Cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={pay.isPending || !reference.trim() || claims.length === 0}
            >
              {tWorkflow("Mark paid")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** How long a submitted claim has waited; amber after a week. */
function WaitingDays({ row }: { row: ClaimRowDto }) {
  const tWorkflow = useT("workflows");
  if (row.status !== "submitted" || row.daysWaiting === null) return null;
  const d = row.daysWaiting;
  return (
    <span className={cn("num whitespace-nowrap text-2xs", d > 7 ? "font-medium text-warning-400" : "text-primary-300")}>
      {d === 0 ? tWorkflow("Today") : d === 1 ? tWorkflow("1 day") : tWorkflow("{arg1} days", { arg1: d })}
    </span>
  );
}

const BY = [
  { value: "type", label: "Type" },
  { value: "department", label: "Department" },
  { value: "employee", label: "Employee" },
  { value: "month", label: "Month" },
] as const;

function SummarySection({
  from,
  to,
  onRange,
}: {
  from: string;
  to: string;
  onRange: (from: string, to: string) => void;
}) {
  const tWorkflow = useT("workflows");
  const [by, setBy] = React.useState<(typeof BY)[number]["value"]>("type");
  const q = useQuery(summaryQuery(by, from, to));
  // Fold statuses into one row per group: submitted, approved, paid (rejected/withdrawn left out of totals).
  const groups = new Map<
    string,
    { label: string; count: number; waiting: number; approved: number; paid: number; gst: number }
  >();
  for (const r of (q.data?.items ?? []) as ClaimSummaryRowDto[]) {
    if (r.status === "rejected" || r.status === "withdrawn") continue;
    const g = groups.get(r.key) ?? { label: r.label, count: 0, waiting: 0, approved: 0, paid: 0, gst: 0 };
    g.count += r.claimCount;
    g.gst += r.gstCents;
    if (r.status === "submitted") g.waiting += r.totalCents;
    if (r.status === "approved") g.approved += r.totalCents;
    if (r.status === "paid") g.paid += r.totalCents;
    groups.set(r.key, g);
  }
  const rows = [...groups.values()];
  const sum = (k: "waiting" | "approved" | "paid" | "gst") => rows.reduce((s, r) => s + r[k], 0);
  return (
    <section className="mt-8" aria-labelledby="claims-summary-title" data-testid="claims-summary">
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 id="claims-summary-title" className={textStyle.section}>
            {tWorkflow("Totals by expense date")}
          </h2>
          <p className="mt-1 text-ui text-primary-300">
            {tWorkflow("Waiting, approved and paid, with GST, for the period.")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="claims-summary-from" className="sr-only">
            {tWorkflow("From")}
          </label>
          <DatePicker
            id="claims-summary-from"
            className="w-36"
            value={from}
            max={to}
            onChange={(v) => v && onRange(v, to)}
          />
          <span className="text-primary-200" aria-hidden>
            –
          </span>
          <label htmlFor="claims-summary-to" className="sr-only">
            {tWorkflow("To")}
          </label>
          <DatePicker
            id="claims-summary-to"
            className="w-36"
            value={to}
            min={from}
            onChange={(v) => v && onRange(from, v)}
          />
          <Select value={by} onValueChange={(v) => setBy(v as typeof by)}>
            <SelectTrigger className="w-36" aria-label={tWorkflow("Group by")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {BY.map((b) => (
                <SelectItem key={b.value} value={b.value}>
                  {tWorkflow("By {group}", { group: tWorkflow(b.label).toLocaleLowerCase() })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <section
        aria-label={tWorkflow("Claim totals")}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the table scrolls sideways on a phone; keyboard users must reach it (WCAG 2.1.1).
        tabIndex={0}
        className="focus-ring overflow-x-auto rounded-md border border-border bg-surface-50"
      >
        <table className="w-full text-ui">
          <thead className={cn("bg-surface-100/70", textStyle.column)}>
            <tr className="h-9">
              <th className="px-3 text-left font-medium">{tWorkflow(BY.find((b) => b.value === by)?.label ?? "")}</th>
              <th className="px-3 text-right font-medium">{tWorkflow("Claims")}</th>
              <th className="px-3 text-right font-medium">{tWorkflow("Waiting")}</th>
              <th className="px-3 text-right font-medium">{tWorkflow("Approved")}</th>
              <th className="px-3 text-right font-medium">{tWorkflow("Paid")}</th>
              <th className="px-3 text-right font-medium">GST</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {q.isPending ? (
              <tr>
                <td colSpan={6} className="px-3 py-5 text-primary-300">
                  {tWorkflow("Loading…")}
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <TableEmptyRow colSpan={6}>
                {tWorkflow("No claims with expenses between {from} and {to}. Pick another period above.", {
                  from: formatDate(from),
                  to: formatDate(to),
                })}
              </TableEmptyRow>
            ) : (
              rows.map((r) => (
                <tr key={r.label} className="h-9">
                  <td className="px-3">{r.label}</td>
                  <td className="num px-3 text-right">{r.count}</td>
                  <td className="num px-3 text-right">{moneyOrDash(r.waiting)}</td>
                  <td className="num px-3 text-right">{moneyOrDash(r.approved)}</td>
                  <td className="num px-3 text-right">{moneyOrDash(r.paid)}</td>
                  <td className="num px-3 text-right">{moneyOrDash(r.gst)}</td>
                </tr>
              ))
            )}
          </tbody>
          {rows.length ? (
            <tfoot className="border-t border-ink/20 font-medium">
              <tr className="h-9">
                <td className="px-3">{tWorkflow("Total")}</td>
                <td className="num px-3 text-right">{rows.reduce((s, r) => s + r.count, 0)}</td>
                <td className="num px-3 text-right">{moneyOrDash(sum("waiting"))}</td>
                <td className="num px-3 text-right">{moneyOrDash(sum("approved"))}</td>
                <td className="num px-3 text-right">{moneyOrDash(sum("paid"))}</td>
                <td className="num px-3 text-right">{moneyOrDash(sum("gst"))}</td>
              </tr>
            </tfoot>
          ) : null}
        </table>
      </section>
      <p className="mt-2 text-2xs text-primary-200">
        {tWorkflow("Each claim counts once per group. Rejected and withdrawn claims are left out.")}
      </p>
    </section>
  );
}
