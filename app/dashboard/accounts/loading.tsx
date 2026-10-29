/**
 * The Accounts page awaits a live PayPal API call server-side, so without a
 * loading state the sidebar click feels dead for however long that fetch
 * takes on a slow network.
 */
export default function AccountsLoading() {
  return (
    // The id every dashboard skeleton shares, so e2e/support/navigation.ts
    // waits out whichever one the router showed (#930).
    <div
      data-testid="dashboard-loading"
      className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8"
      aria-busy="true"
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
      <p className="text-xs text-zinc-400">Fetching sandbox accounts…</p>
    </div>
  );
}
