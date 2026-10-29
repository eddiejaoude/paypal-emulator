/**
 * The dashboard-wide loading fallback.
 *
 * `app/dashboard/layout.tsx` sets `force-dynamic`, so every child page reads
 * SQLite (and, on the slower routes, probes the emulator) before it renders
 * anything. Measured on a dev server: /dashboard/health 596ms,
 * /dashboard/catalog 120ms, /dashboard/payments 112ms. Without a fallback
 * Next has nothing to stream into that window, so the page the developer
 * just left stays on screen unchanged and the click reads as ignored (#99).
 *
 * One generic skeleton covers every child route: Next wraps them all in the
 * Suspense boundary this file creates. A route whose shape the generic one
 * gets visibly wrong can add its own `loading.tsx` beside its page — the
 * nearer boundary wins (`app/dashboard/accounts/loading.tsx` already does).
 *
 * The cost, measured rather than assumed: once React commits a fallback it
 * holds it for up to 300ms before revealing the content it was covering
 * (`FALLBACK_THROTTLE_MS`, react-dom 19.2.4), so a `next start` navigation
 * that used to swap in ~20ms now shows this skeleton for ~310ms. That is the
 * trade #99 asks for: `npm run dev` is the documented way to run PayPal Emulator, and
 * there these pages take 112–596ms with no feedback at all.
 *
 * The other consequence: `notFound()` under this boundary can no longer pick
 * the status. Next flushes the shell — and its 200 — the moment a fallback
 * renders, and a status cannot be changed once the body is streaming, so a
 * `notFound()` in any /dashboard page now answers 200 carrying the not-found
 * UI (Next's own guidance is to call it before a boundary). That is
 * acceptable here: PayPal Emulator is an unauthenticated loopback dev tool with no
 * crawler and nothing that reads these statuses, the developer still sees the
 * branded not-found page, and the streamed HTML still carries
 * `<meta name="robots" content="noindex">` (verified in the response). A
 * routing miss — any URL with no route at all, `/dashboard/nope` included —
 * is resolved before rendering and still answers a real 404.
 *
 * Where the status IS the contract, the check has to move in front of
 * rendering: /dashboard/paypal-emulator-throw must be indistinguishable from absent
 * unless PAYPAL_EMULATOR_E2E=1 (e2e/error-boundary.spec.ts), so that pair of paths is
 * gated in proxy.ts. A future page under /dashboard needing a real 404 does
 * the same.
 *
 * Every height here is the measured height of the thing it stands in for,
 * so the swap to real content does not move the page:
 *
 *   title block  28px (`h1 text-xl`) + 4px (`mt-1`) + 20px (`p text-sm`)
 *                = the 52px every dashboard page header measures
 *   stat card    the same wrapper classes as `components/ui/stat-card`
 *                over its three line boxes = 128px, as on the Overview
 *   table head   49px, row 59px, pagination footer 41px — measured on
 *                /dashboard/payments at 1440×900
 *
 * Six rows, not the page size: it puts the skeleton within 13px of the
 * Overview's full height (750px against 737px), so the scroll extent barely
 * moves either.
 */

import { LoadingLabel } from "@/components/layout/loading-label";

/** Header cell widths, so the head row reads as a table and not as a bar. */
const HEAD_CELLS = ["w-24", "w-20", "w-16", "w-16", "w-14", "w-20"];

/**
 * Per-row cell widths. Fixed rather than random: this renders on the server,
 * and a skeleton that reshuffles on every request is noise in a diff and in
 * a screenshot comparison.
 */
const ROW_CELLS = [
  ["w-32", "w-24", "w-16", "w-20", "w-14", "w-24"],
  ["w-28", "w-32", "w-16", "w-16", "w-14", "w-20"],
  ["w-36", "w-20", "w-16", "w-24", "w-14", "w-24"],
  ["w-28", "w-28", "w-16", "w-16", "w-14", "w-20"],
  ["w-32", "w-24", "w-16", "w-20", "w-14", "w-24"],
  ["w-28", "w-32", "w-16", "w-16", "w-14", "w-20"],
];

export default function DashboardLoading() {
  return (
    <div
      data-testid="dashboard-loading"
      role="status"
      // No `aria-busy`: Chromium fires no live-region event for a change
      // inside a busy live root, and a fallback unmounts rather than ever
      // clearing it, so the label below would never be spoken (#855).
      className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8"
    >
      {/* The only text in here: the bars carry no accessible name, so
          without this the region announces as empty. It names the page
          being loaded (#855); see LoadingLabel for why it is a client leaf. */}
      <LoadingLabel />

      {/* Page header — the two line boxes of `h1` + `p mt-1 text-sm` */}
      <div data-testid="dashboard-loading-title">
        <div className="flex h-7 items-center">
          <div className="h-5 w-40 skeleton rounded bg-zinc-800" />
        </div>
        <div className="mt-1 flex h-5 items-center">
          <div className="h-3.5 w-72 skeleton rounded bg-zinc-800/60" />
        </div>
      </div>

      {/* Stat cards — StatCard's own wrapper, with a bar per line box */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            data-testid="dashboard-loading-card"
            className="h-[128px] rounded-lg border border-zinc-800 bg-zinc-900 p-5"
          >
            <div className="flex h-5 items-center">
              <div className="h-3.5 w-24 skeleton rounded bg-zinc-800" />
            </div>
            <div className="mt-3 flex h-8 items-center">
              <div className="h-6 w-28 skeleton rounded bg-zinc-800" />
            </div>
            <div className="mt-1 flex h-4 items-center">
              <div className="h-3 w-32 skeleton rounded bg-zinc-800/60" />
            </div>
          </div>
        ))}
      </div>

      {/* Table — the heights are pinned (border-box) rather than rebuilt out
          of padding, because a row's height on a real page comes from its
          tallest cell, not from the padding alone. */}
      <div className="rounded-lg border border-zinc-800 bg-zinc-900">
        <div
          data-testid="dashboard-loading-head"
          className="flex h-[49px] items-center gap-5 border-b border-zinc-800 px-5"
        >
          {HEAD_CELLS.map((w, i) => (
            <div
              key={i}
              className={`h-3.5 ${w} skeleton rounded bg-zinc-800`}
            />
          ))}
        </div>
        <div className="divide-y divide-zinc-800">
          {ROW_CELLS.map((cells, row) => (
            <div
              key={row}
              data-testid="dashboard-loading-row"
              className="flex h-[59px] items-center gap-5 px-5"
            >
              {cells.map((w, i) => (
                <div
                  key={i}
                  className={`h-4 ${w} skeleton rounded bg-zinc-800/60`}
                />
              ))}
            </div>
          ))}
        </div>
        <div className="flex h-[41px] items-center justify-between border-t border-zinc-800 px-5">
          <div className="h-3.5 w-40 skeleton rounded bg-zinc-800/60" />
          <div className="h-3.5 w-24 skeleton rounded bg-zinc-800/60" />
        </div>
      </div>
    </div>
  );
}
