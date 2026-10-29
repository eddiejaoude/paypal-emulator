/**
 * The Accounts page's own loading state, standing in for it while the
 * server renders it.
 *
 * A status region, like the dashboard's navigation progress line, so the
 * visible line below is what a screen reader announces for that wait: the
 * page's rail name, as that line names its pages (#855, #1200). No `aria-busy` on it: Chromium
 * fires no live-region event for a change inside a busy live root, and this
 * fallback unmounts rather than ever clearing it, so the line would never be
 * spoken.
 */
export default function AccountsLoading() {
  return (
    // The id every dashboard loader shares, so e2e/support/navigation.ts
    // waits out whichever one the router showed (#930).
    <div
      data-testid="dashboard-loading"
      className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8"
      role="status"
    >
      <div>
        <div className="h-6 w-40 skeleton rounded bg-zinc-800" />
        <div className="mt-2 h-4 w-72 skeleton rounded bg-zinc-800/60" />
      </div>
      <div className="grid grid-cols-2 gap-4">
        {[0, 1].map((i) => (
          <div
            key={i}
            className="h-40 skeleton rounded-lg border border-zinc-800 bg-zinc-900"
          />
        ))}
      </div>
      {/* zinc-400, not zinc-500: zinc-500 on the zinc-950 page is 4.12:1 at
          12px, below AA (#864). */}
      <p className="text-xs text-zinc-400">Loading Accounts</p>
    </div>
  );
}
