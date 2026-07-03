/**
 * Shown at the top of a list page after a detail page redirected here because
 * its record vanished — typically a sync or a sample/real mode switch replaced
 * the dataset underneath it (`?missing=<id>`).
 */
export function MissingRecordNotice({ id }: { id: string }) {
  return (
    <div className="flex items-center gap-2.5 rounded-lg border border-amber-900/40 bg-amber-950/20 px-4 py-2.5">
      <p className="text-xs text-amber-300/90">
        <span className="font-mono text-amber-200">{id}</span> isn&apos;t in the
        current dataset — it was likely removed when the data changed (sync, or
        switching between sample and real data). Showing the full list instead.
      </p>
    </div>
  );
}
