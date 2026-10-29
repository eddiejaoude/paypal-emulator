/**
 * A status region, like the dashboard skeleton, so the visible line below is
 * what a screen reader announces while the snapshots load (#855). No
 * `aria-busy` on it, for the reason app/dashboard/accounts/loading.tsx gives.
 */
export default function SandboxesLoading() {
  return (
    // The id every dashboard skeleton shares, so e2e/support/navigation.ts
    // waits out whichever one the router showed (#930).
    <div
      data-testid="dashboard-loading"
      className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8"
      role="status"
    >
      <div>
        <div className="h-6 w-40 skeleton rounded bg-zinc-800" />
        <div className="mt-2 h-4 w-96 max-w-full skeleton rounded bg-zinc-800/60" />
      </div>
      <div className="grid gap-5 xl:grid-cols-2">
        {[0, 1].map((item) => (
          <div
            key={item}
            className="h-80 skeleton rounded-lg border border-zinc-800 bg-zinc-900"
          />
        ))}
      </div>
      <p className="text-xs text-zinc-400">Loading local sandbox snapshots.</p>
    </div>
  );
}
