import { Pagination } from "@crowhr/ui";
import { CLAIMS_PAGE_SIZE } from "./paging.ts";

/**
 * Previous/next under a claims list, for the table and the phone cards alike: "51–100 of 101" and
 * the page. Shown only when there is more than one page; changing page starts at the top again.
 */
export function ClaimsPager({
  page,
  total,
  onPage,
}: {
  page: number;
  total: number | undefined;
  onPage: (page: number) => void;
}) {
  if (total === undefined || total <= CLAIMS_PAGE_SIZE) return null;
  return (
    <Pagination
      page={page}
      pageSize={CLAIMS_PAGE_SIZE}
      total={total}
      onPageChange={(next) => {
        onPage(next);
        window.scrollTo({ top: 0 });
      }}
      className="mt-2"
    />
  );
}
