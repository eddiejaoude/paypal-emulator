import Link from "next/link";
import { clampPage } from "@/lib/paging";

interface PaginationProps {
  page: number;
  pageSize: number;
  total: number;
  /** Path the ?page= links point at, e.g. "/dashboard/payments". */
  basePath: string;
  /** Noun for the count line, e.g. "orders". */
  label: string;
  /** Optional extra hint shown after the count. */
  hint?: string;
  /** Query params (e.g. active filters) to preserve in the page links. */
  extraParams?: Record<string, string>;
}

function PagerLink({
  href,
  disabled,
  children,
}: {
  href: string;
  disabled: boolean;
  children: React.ReactNode;
}) {
  if (disabled) {
    return (
      <span
        aria-disabled="true"
        className="rounded border border-zinc-800 px-2.5 py-1 text-xs whitespace-nowrap text-zinc-500 select-none"
      >
        {children}
      </span>
    );
  }
  return (
    <Link
      href={href}
      className="rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs whitespace-nowrap text-zinc-300 transition-colors hover:bg-zinc-700 hover:text-zinc-50"
    >
      {children}
    </Link>
  );
}

/**
 * Table footer with a range summary and Previous/Next links driven by a
 * ?page= query param. The arrows are drawn, not read: each sits in an
 * `aria-hidden` span, so the links are named "Previous" and "Next" (#866).
 * Server-rendered links, so it works in server and client components alike.
 */
export function Pagination({
  page,
  pageSize,
  total,
  basePath,
  label,
  hint,
  extraParams = {},
}: PaginationProps) {
  const { page: current, lastPage: totalPages } = clampPage(
    page,
    total,
    pageSize,
  );
  const start = total === 0 ? 0 : (current - 1) * pageSize + 1;
  const end = Math.min(current * pageSize, total);
  // A ?page= past the last one shows no rows at all, so "51–60 of 60" would
  // describe rows that are not on screen. Name the total alone and leave the
  // table's own empty state to say which page was asked for.
  const showingRange = totalPages > 1 && page <= totalPages;

  const href = (p: number) => {
    const params = new URLSearchParams(extraParams);
    params.set("page", String(p));
    return `${basePath}?${params.toString()}`;
  };

  return (
    <nav
      aria-label={`${label} pagination`}
      className="flex items-center justify-between gap-4 border-t border-zinc-800 px-5 py-3"
    >
      {/* The count line is the side that gives way when a long hint and the
          controls do not fit one row: the controls never shrink and their
          labels never wrap, so "Page 2 of 2" cannot break into three lines
          or "Next" stack its arrow (#627). `min-w-0` and `break-words` let
          a token longer than the space left (INVOICING.INVOICE.PAID on a
          phone) break inside the paragraph instead of pushing the controls
          out of the nav. */}
      <p className="min-w-0 text-xs break-words text-zinc-400">
        {total === 0
          ? `0 ${label}`
          : showingRange
            ? `${start} to ${end} of ${total} ${label}`
            : `${total} ${label}`}
        {hint ? ` · ${hint}` : ""}
      </p>
      {totalPages > 1 && (
        <div className="flex shrink-0 items-center gap-2.5">
          <PagerLink disabled={current <= 1} href={href(current - 1)}>
            <span aria-hidden="true">←</span> Previous
          </PagerLink>
          {/* Live, so a screen reader hears where a Prev or Next landed. It
              only works because this node survives a ?page= change and only
              its text moves, and two things keep it alive: layout-router's
              segment key ignores search params, and PageTransition keys its
              <ViewTransition> on the children slot's segments, which exclude
              the query.
              Key either on the search string (say, to animate a page change)
              and the node remounts, so the announcement silently stops.
              Atomic, because the text is four nodes and only the number
              changes.
              Accepted trade: it also speaks when the total moves under it,
              not only after Prev or Next. The header's SSE listener calls
              router.refresh() per burst, so a webhook delivery that crosses
              a page boundary announces "Page 1 of 4", and a filter change
              on Payments does the same. Polite and rare. If it proves noisy,
              wrap only "Page {current}" in the live span and render " of
              {totalPages}" as a plain sibling. */}
          <span
            aria-live="polite"
            aria-atomic="true"
            className="text-xs whitespace-nowrap text-zinc-400"
          >
            Page {current} of {totalPages}
          </span>
          <PagerLink disabled={current >= totalPages} href={href(current + 1)}>
            Next <span aria-hidden="true">→</span>
          </PagerLink>
        </div>
      )}
    </nav>
  );
}
