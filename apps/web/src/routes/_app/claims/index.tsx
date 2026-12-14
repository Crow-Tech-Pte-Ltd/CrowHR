import { Button, type ColumnDef, cn, DataTable, EmptyState, formatDate, formatMoney, Skeleton } from "@crowhr/ui";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight, Plus, Users } from "lucide-react";
import * as React from "react";
import { can, canForAll, useMe } from "../../../auth/session.ts";
import { PageHeader } from "../../../components/page-header.tsx";
import { ErrorNote } from "../../../components/section.tsx";
import { type Translate, useT } from "../../../i18n/index.ts";
import { type ClaimDto, type ClaimRowDto, claimListQuery, myTotalsQuery } from "./-lib/api.ts";
import { ClaimSheet } from "./-lib/claim-sheet.tsx";
import { ClaimsPager } from "./-lib/pager.tsx";
import { CLAIMS_PAGE_SIZE, clampPage, parsePage } from "./-lib/paging.ts";
import { apiToSorting, parseSort, SORT_COLUMNS, sortingToApi } from "./-lib/sort.ts";
import { ClaimStatusPill } from "./-lib/ui.tsx";

interface ClaimsSearch {
  status?: string;
  new?: boolean;
  /** 1-based page of the list; absent for the first. */
  page?: number;
  /** One of the list API's sorts (`-totalCents`); absent for newest first. */
  sort?: string;
}

export const Route = createFileRoute("/_app/claims/")({
  validateSearch: (s: Record<string, unknown>): ClaimsSearch => ({
    status: typeof s.status === "string" && s.status ? s.status : undefined,
    new: s.new === true || s.new === "1" || s.new === 1 ? true : undefined,
    page: parsePage(s.page),
    sort: parseSort(s.sort),
  }),
  component: MyClaimsPage,
});

const FILTERS = [
  { value: "", label: "All" },
  { value: "submitted", label: "Waiting" },
  { value: "approved", label: "To be paid" },
  { value: "paid", label: "Paid" },
  { value: "draft", label: "Drafts" },
  { value: "rejected,withdrawn", label: "Closed" },
];

function dates(r: ClaimRowDto) {
  if (!r.expenseFrom) return "—";
  return r.expenseFrom === r.expenseTo
    ? formatDate(r.expenseFrom)
    : `${formatDate(r.expenseFrom)} – ${formatDate(r.expenseTo ?? r.expenseFrom)}`;
}

const what = (r: ClaimRowDto, t: Translate) => r.title ?? (r.typeNames.join(", ") || t("Claim"));

/** Filters that list one status: there a status chip would say the same thing on every row. */
const ONE_STATUS = new Set(["submitted", "approved", "paid", "draft"]);

const claimColumns = (tWorkflow: Translate): ColumnDef<ClaimRowDto, unknown>[] => [
  {
    id: "claim",
    sortDescFirst: SORT_COLUMNS.claim?.descFirst,
    header: tWorkflow("Claim"),
    accessorFn: (r) => r.claimNumber ?? undefined,
    // Sorted by the server, in number order (C-9999 before C-10000), drafts last.
    cell: ({ row }) => (
      <span className="num whitespace-nowrap">
        {row.original.claimNumber ?? <span className="text-primary-200">{tWorkflow("Draft")}</span>}
      </span>
    ),
  },
  {
    id: "what",
    enableSorting: false,
    header: tWorkflow("For"),
    accessorFn: (r) => what(r, tWorkflow),
    cell: ({ row }) => (
      <span className="block max-w-[18rem] truncate">
        {what(row.original, tWorkflow)}
        {row.original.lineCount > 1 ? (
          <span className="num text-primary-200">
            {" "}
            · {tWorkflow("{count} items", { count: row.original.lineCount })}
          </span>
        ) : null}
      </span>
    ),
  },
  {
    id: "dates",
    enableSorting: false,
    header: tWorkflow("Expense dates"),
    accessorFn: (r) => r.expenseFrom ?? "",
    cell: ({ row }) => <span className="num whitespace-nowrap">{dates(row.original)}</span>,
  },
  {
    id: "amount",
    sortDescFirst: SORT_COLUMNS.amount?.descFirst,
    header: tWorkflow("Amount"),
    accessorFn: (r) => r.totalCents,
    cell: ({ row }) => <span className="num">{formatMoney(row.original.totalCents)}</span>,
    meta: { numeric: true },
  },
  {
    id: "status",
    enableSorting: false,
    header: tWorkflow("Status"),
    accessorFn: (r) => r.status,
    cell: ({ row }) => <ClaimStatusPill status={row.original.status} />,
  },
  {
    id: "paid",
    enableSorting: false,
    header: tWorkflow("Paid"),
    accessorFn: (r) => r.paidOn ?? "",
    cell: ({ row }) =>
      row.original.paidOn ? (
        <span className="num whitespace-nowrap">
          {formatDate(row.original.paidOn)}
          <span className="text-primary-200">
            {" "}
            · {tWorkflow(row.original.paidVia === "payroll" ? "payslip" : "bank")}
          </span>
        </span>
      ) : row.original.status === "approved" ? (
        <span className="text-primary-200">
          {tWorkflow(row.original.payoutMethod === "payroll" ? "Next payroll" : "By transfer")}
        </span>
      ) : (
        "—"
      ),
    meta: { headerClassName: "hidden lg:table-cell", cellClassName: "hidden lg:table-cell" },
  },
];

function MyClaimsPage() {
  const tWorkflow = useT("workflows");
  const me = useMe();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const [sheet, setSheet] = React.useState(!!search.new);
  const page = search.page ?? 1;
  const list = useQuery({
    ...claimListQuery({ mine: true, status: search.status, sort: search.sort, page }),
    enabled: !!me.employeeId,
  });
  const setPage = (next: number) =>
    void navigate({ search: (s: ClaimsSearch) => ({ ...s, page: next > 1 ? next : undefined }) });
  // A page past the end (claims were withdrawn, or an old link) goes to the last page that exists.
  const total = list.data?.total;
  React.useEffect(() => {
    if (total === undefined) return;
    const last = clampPage(page, total, CLAIMS_PAGE_SIZE);
    if (last !== page)
      void navigate({ search: (s: ClaimsSearch) => ({ ...s, page: last > 1 ? last : undefined }), replace: true });
  }, [total, page, navigate]);
  const totals = useQuery({ ...myTotalsQuery, enabled: !!me.employeeId });
  const scopes = me.permissions["claims:read"] ?? [];
  const reviewer = scopes.includes("all") || scopes.includes("team");
  // Owners and HR admins file claims for employees too (the sheet shows an employee picker).
  const onBehalf = canForAll(me, "claims:create");
  const openClaim = (claim: ClaimDto) => {
    if (claim.employee.id !== me.employeeId) void navigate({ to: "/claims/$claimId", params: { claimId: claim.id } });
  };
  const sheetProps = {
    open: sheet,
    onOpenChange: (open: boolean) => {
      setSheet(open);
      if (!open && search.new)
        void navigate({ search: (s: ClaimsSearch) => ({ ...s, new: undefined }), replace: true });
    },
    onDone: openClaim,
  };

  const reviewLink = reviewer ? (
    <Button asChild variant="ghost" size="sm">
      <Link to="/claims/admin">
        <Users aria-hidden /> {scopes.includes("all") ? tWorkflow("All claims") : tWorkflow("Team claims")}
      </Link>
    </Button>
  ) : null;

  if (!me.employeeId) {
    return (
      <>
        <PageHeader
          title={tWorkflow("Claims")}
          description={tWorkflow("Expense claims, approvals and reimbursements.")}
          actions={reviewLink}
        />
        <EmptyState
          title={tWorkflow("Your account isn't linked to an employee record, so you have no claims of your own.")}
          description={
            onBehalf
              ? tWorkflow("You can file a claim for an employee, and review everyone's claims in All claims.")
              : can(me, "claims:read")
                ? tWorkflow("You can review everyone's claims, mark them paid and export reports in All claims.")
                : tWorkflow("Ask HR to link your account to your employee record to submit claims.")
          }
          actions={
            onBehalf ? (
              <Button variant="primary" onClick={() => setSheet(true)} data-testid="new-claim">
                <Plus aria-hidden /> {tWorkflow("New claim for an employee")}
              </Button>
            ) : undefined
          }
        />
        {onBehalf ? <ClaimSheet {...sheetProps} /> : null}
      </>
    );
  }

  const rows = list.data?.items ?? [];
  const columns = claimColumns(tWorkflow);
  const oneStatus = ONE_STATUS.has(search.status ?? "");
  const filter = FILTERS.find((f) => f.value === (search.status ?? ""));
  const emptyCopy = search.status
    ? {
        title: tWorkflow("No claims under {arg1}.", { arg1: tWorkflow(filter?.label ?? "this filter") }),
        description: tWorkflow("The other tabs above have the rest of your claims."),
      }
    : {
        title: tWorkflow("No claims yet."),
        description: tWorkflow(
          "Snap a receipt with New claim and send it for approval. Approved claims are paid with your next payslip or by transfer.",
        ),
      };
  return (
    <>
      <PageHeader
        title={tWorkflow("My claims")}
        description={
          totals.data && (totals.data.submittedCents || totals.data.approvedCents || totals.data.paidThisYearCents) ? (
            // A sentence in body type; only the amounts are mono. Hidden while all three are zero.
            <span data-testid="claims-totals">
              <span className="num">{formatMoney(totals.data.submittedCents)}</span>{" "}
              {tWorkflow("waiting for approval ·")}{" "}
              <span className="num">{formatMoney(totals.data.approvedCents)}</span> {tWorkflow("to be paid ·")}{" "}
              <span className="num">{formatMoney(totals.data.paidThisYearCents)}</span> {tWorkflow("paid this year")}
            </span>
          ) : (
            tWorkflow("Expense claims and reimbursements.")
          )
        }
        actions={
          <>
            {reviewLink}
            <Button variant="primary" onClick={() => setSheet(true)} data-testid="new-claim">
              <Plus aria-hidden /> {tWorkflow("New claim")}
            </Button>
          </>
        }
      />
      <div className="mb-3 flex gap-1 overflow-x-auto pb-1" role="tablist" aria-label={tWorkflow("Filter claims")}>
        {FILTERS.map((f) => {
          const active = (search.status ?? "") === f.value;
          return (
            <button
              key={f.value || "all"}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() =>
                void navigate({
                  search: (s: ClaimsSearch) => ({ ...s, status: f.value || undefined, page: undefined }),
                })
              }
              className={cn(
                "focus-ring h-8 shrink-0 rounded-md border px-3 font-azeret text-2xs font-medium",
                active
                  ? "border-ink bg-kuning-200 text-accent-foreground"
                  : "border-transparent text-primary-300 hover:bg-ink/5",
              )}
            >
              {tWorkflow(f.label)}
            </button>
          );
        })}
      </div>
      {list.isError ? <ErrorNote error={list.error} retry={() => void list.refetch()} /> : null}

      {/* Phones: cards. */}
      <ul className="flex flex-col gap-2 md:hidden" aria-label={tWorkflow("My claims")} data-testid="my-claims-cards">
        {list.isPending
          ? [0, 1, 2].map((i) => (
              <li key={i}>
                <Skeleton className="h-16 w-full" />
              </li>
            ))
          : rows.map((r) => (
              <li key={r.id}>
                <Link
                  to="/claims/$claimId"
                  params={{ claimId: r.id }}
                  className="focus-ring flex items-center gap-3 rounded-md border border-border bg-surface-50 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate font-medium">{what(r, tWorkflow)}</span>
                      <span className="num shrink-0 font-semibold">{formatMoney(r.totalCents)}</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      {oneStatus ? <span /> : <ClaimStatusPill status={r.status} />}
                      <span className="num truncate text-2xs text-primary-200">
                        {r.claimNumber ? `${r.claimNumber} · ` : ""}
                        {dates(r)}
                      </span>
                    </div>
                  </div>
                  <ChevronRight className="size-4 shrink-0 text-primary-200" aria-hidden />
                </Link>
              </li>
            ))}
      </ul>
      {/* Desktop: a dense table. */}
      <div className="hidden md:block">
        <DataTable
          label={tWorkflow("My claims")}
          columns={oneStatus ? columns.filter((c) => c.id !== "status") : columns}
          data={rows}
          getRowId={(r) => r.id}
          loading={list.isPending}
          sorting={apiToSorting(search.sort ?? "-createdAt", SORT_COLUMNS)}
          manualSorting
          onSortingChange={(next) =>
            void navigate({
              search: (s: ClaimsSearch) => ({ ...s, sort: sortingToApi(next, SORT_COLUMNS), page: undefined }),
            })
          }
          onRowActivate={(row) => void navigate({ to: "/claims/$claimId", params: { claimId: row.original.id } })}
          empty={<EmptyState variant="plain" {...emptyCopy} />}
        />
      </div>
      {!list.isPending && rows.length === 0 ? <EmptyState className="md:hidden" {...emptyCopy} /> : null}
      <ClaimsPager page={page} total={total} onPage={setPage} />
      <ClaimSheet {...sheetProps} />
    </>
  );
}
