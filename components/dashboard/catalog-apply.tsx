"use client";

import { useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import { applyCatalogAction } from "@/app/actions/catalog";
import { catalogApplyLabel, catalogTargetLabel } from "@/lib/catalog/present";
import type { CatalogStatus } from "@/lib/catalog/view";
import type { StudioMode } from "@/lib/env";

interface Props {
  status: CatalogStatus;
  /** The mode Studio is in — Apply targets it, so the copy names it. */
  mode: StudioMode;
}

/** Subscribing to nothing: this "store" only ever answers its snapshot. */
const noSubscribe = () => () => {};

/**
 * Whether React has taken this tree over. Apply renders enabled straight from
 * the server, so nothing about the button says whether its onClick exists yet
 * — and a click that lands first is silently swallowed. Read as an external
 * store, the same way `usePrefersReducedMotion` reads the browser's own state:
 * the server snapshot is `false`, and the client snapshot flips to `true` once
 * hydration has run, with no setState-in-an-effect.
 */
function useHydrated(): boolean {
  return useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
}

/**
 * Apply button. Same engine as `npm run catalog:apply` — this just calls it
 * from the dashboard. Disabled when there's nothing to do or when an immutable
 * change blocks the apply.
 */
export function CatalogApply({ status, mode }: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // The e2e suite waits for `data-hydrated` before clicking Apply (#121):
  // without it there is no way to tell a live button from a dead one.
  const hydrated = useHydrated();

  const canApply = status === "drift" || status === "never-applied";
  const target = catalogTargetLabel(mode);

  function apply() {
    setError(null);
    setDone(null);
    startTransition(async () => {
      const res = await applyCatalogAction();
      if (!res.success) {
        setError(res.error ?? "Apply failed");
      } else if (res.blocked) {
        setError("Nothing applied — an immutable change needs a revision.");
      } else {
        const n = res.applied?.length ?? 0;
        setDone(
          n === 0
            ? "Already in sync"
            : `Applied ${n} change${n === 1 ? "" : "s"}`,
        );
      }
      router.refresh();
    });
  }

  if (status === "in-sync") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md border border-green-900/60 bg-green-950/30 px-3 py-2 text-sm text-green-400">
        <span className="h-1.5 w-1.5 rounded-full bg-green-400" />
        In sync
      </span>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      <button
        type="button"
        data-hydrated={hydrated ? "true" : "false"}
        onClick={apply}
        disabled={!canApply || isPending}
        title={
          status === "blocked"
            ? "Resolve the immutable change first — a revision flow arrives in a later phase"
            : `Create/update products and plans in ${target}`
        }
        className="rounded-md border border-blue-600 bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-500 disabled:cursor-not-allowed disabled:border-zinc-700 disabled:bg-zinc-800 disabled:text-zinc-500"
      >
        {isPending ? "Applying…" : catalogApplyLabel(mode)}
      </button>
      {status === "blocked" && (
        <span className="text-[11px] text-amber-400">
          An immutable change needs a revision (later phase).
        </span>
      )}
      {done && <span className="text-[11px] text-green-400">{done}</span>}
      {error && <span className="text-[11px] text-red-400">{error}</span>}
    </div>
  );
}
