"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { applyCatalogAction } from "@/app/actions/catalog";
import { catalogApplyLabel, catalogTargetLabel } from "@/lib/catalog/present";
import type { CatalogDiff } from "@/lib/catalog/diff";
import type { CatalogStatus } from "@/lib/catalog/view";
import type { PayPalEmulatorMode } from "@/lib/env";
import { Button } from "@/components/ui/button";
import { useServerAction } from "@/components/ui/use-server-action";
import { useHydrated } from "@/lib/use-hydrated";

interface Props {
  status: CatalogStatus;
  /** The mode PayPal Emulator is in — Apply targets it, so the copy names it. */
  mode: PayPalEmulatorMode;
  /** The diff's counts: how many changes Apply would make, for the question. */
  counts?: Pick<CatalogDiff["summary"], "create" | "update">;
}

/**
 * Apply button. Same engine as `npm run catalog:apply` — this just calls it
 * from the dashboard. Disabled when there's nothing to do or when an immutable
 * change blocks the apply.
 *
 * Against PayPal's sandbox it asks first: plans and products created there
 * cannot be deleted (a plan can only be deactivated), so a mistaken apply
 * stays in the developer's real sandbox account. Offline it stays one click:
 * nothing leaves the machine, and the page's diff and the label naming the
 * target are the confirmation (#529, #1193).
 */
export function CatalogApply({ status, mode, counts }: Props) {
  const { run, isPending, error, setError } = useServerAction({
    fallbackError:
      "PayPal Emulator could not apply the catalog. Reload the page to see what " +
      "landed, then apply again.",
  });
  const [done, setDone] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const questionId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  const applyRef = useRef<HTMLButtonElement>(null);
  // Set when Keep or Escape closes the question: the press unmounted the
  // control that had focus, so it goes back to Apply rather than <body>.
  const returnToTrigger = useRef(false);
  // The e2e suite waits for `data-hydrated` before clicking Apply (#121):
  // without it there is no way to tell a live button from a dead one.
  const hydrated = useHydrated();

  const canApply = status === "drift" || status === "never-applied";
  const target = catalogTargetLabel(mode);
  const changes = (counts?.create ?? 0) + (counts?.update ?? 0);

  useEffect(() => {
    if (confirming) {
      keepRef.current?.focus();
      return;
    }
    if (!returnToTrigger.current) return;
    returnToTrigger.current = false;
    applyRef.current?.focus();
  }, [confirming]);

  function keep() {
    returnToTrigger.current = true;
    setConfirming(false);
  }

  function onQuestionKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    keep();
  }

  function apply() {
    setConfirming(false);
    setDone(null);
    run(applyCatalogAction, {
      onSuccess: (res) => {
        if (res.blocked) {
          setError("Nothing applied: an immutable change needs a revision.");
        } else {
          const n = res.applied?.length ?? 0;
          setDone(
            n === 0
              ? "Already in sync"
              : `Applied ${n} change${n === 1 ? "" : "s"}`,
          );
        }
      },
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

  if (confirming) {
    return (
      <div
        className="flex max-w-sm flex-col items-end gap-1.5"
        onKeyDown={onQuestionKeyDown}
      >
        <p
          id={questionId}
          role="alert"
          className="text-right text-xs text-amber-300"
        >
          Apply {changes} change{changes === 1 ? "" : "s"} to your PayPal
          sandbox? Plans and products created there cannot be deleted.
        </p>
        <div className="flex items-center gap-2">
          <Button
            // Keyed so React does not relabel Keep into the Apply button and
            // swallow the focus move on dismissal.
            key="apply-keep"
            ref={keepRef}
            onClick={keep}
            variant="default"
            size="lg"
            aria-describedby={questionId}
          >
            Keep
          </Button>
          <Button
            key="apply-confirm"
            onClick={apply}
            disabled={isPending}
            variant="primary"
            size="lg"
            aria-describedby={questionId}
            className="font-medium"
          >
            Yes, apply
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1.5">
      <Button
        key="apply"
        ref={applyRef}
        variant="primary"
        size="lg"
        data-hydrated={hydrated ? "true" : "false"}
        onClick={mode === "offline" ? apply : () => setConfirming(true)}
        disabled={!canApply || isPending}
        title={
          status === "blocked"
            ? "Resolve the immutable change first. A revision flow arrives in a later phase"
            : `Create/update products and plans in ${target}`
        }
        className="font-medium disabled:cursor-not-allowed"
      >
        {isPending ? "Applying…" : catalogApplyLabel(mode)}
      </Button>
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
