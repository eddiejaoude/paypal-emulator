"use client";

import { switchToSandbox } from "@/app/actions/sync";
import { Button } from "@/components/ui/button";
import { useServerAction } from "@/components/ui/use-server-action";
import { LEAVE_SNAPSHOT_ACTION, SNAPSHOT_LABEL } from "@/lib/mode-copy";

/**
 * The one action that leaves the sandbox snapshot (#292), on the strip every
 * dashboard page shows while it is on.
 *
 * It is `switchToSandbox`, the same switch the sidebar uses, so leaving
 * points Studio back at PayPal's sandbox and syncs nothing: the rows on
 * screen stay exactly as they were until the developer clicks Sync. The
 * action revalidates the dashboard layout, which is what takes this strip
 * away; `paypal:synced` is the nudge every mode switch sends so the header
 * chip and the activity feed re-read the state they render.
 */
export function LeaveSnapshotButton() {
  const { run, isPending, error } = useServerAction({
    fallbackError:
      `Studio could not leave the ${SNAPSHOT_LABEL.toLowerCase()}. Reload ` +
      `the page to see where it is pointed, then try again.`,
  });

  return (
    <div className="flex flex-shrink-0 flex-col items-end gap-1">
      <Button
        size="sm"
        variant="ok"
        disabled={isPending}
        onClick={() =>
          run(() => switchToSandbox(), {
            onSuccess: () => window.dispatchEvent(new Event("paypal:synced")),
          })
        }
        className="font-medium"
      >
        {isPending ? "Going back online…" : LEAVE_SNAPSHOT_ACTION}
      </Button>
      {error && (
        <p
          role="alert"
          className="max-w-xs text-right text-[11px] text-red-400"
        >
          {error}
        </p>
      )}
    </div>
  );
}
