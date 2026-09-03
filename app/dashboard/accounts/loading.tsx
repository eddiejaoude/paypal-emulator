/**
 * The Accounts page awaits a live PayPal API call server-side, so without a
 * loading state the sidebar click feels dead for however long that fetch
 * takes on a slow network.
 */
export default function AccountsLoading() {
  return (
    <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8" aria-busy="true">
      <div>
        <div className="h-6 w-40 animate-pulse rounded bg-zinc-800" />
        <div className="mt-2 h-4 w-72 animate-pulse rounded bg-zinc-800/60" />
      </div>
      <div className="grid grid-cols-2 gap-4">
        {[0, 1].map((i) => (
          <div
            key={i}
            className="h-40 animate-pulse rounded-lg border border-zinc-800 bg-zinc-900"
          />
        ))}
      </div>
      <p className="text-xs text-zinc-500">Fetching sandbox accounts…</p>
    </div>
  );
}
