"use client";

import { useEffect, useRef } from "react";
import { switchToSandbox } from "@/app/actions/sync";
import { Button } from "@/components/ui/button";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";
import { LEAVE_SNAPSHOT_ACTION, SNAPSHOT_LABEL } from "@/lib/mode-copy";

/**
 * The one action that leaves the sandbox snapshot (#292), on the strip every
 * dashboard page shows while it is on.
 *
 * It is `switchToSandbox`, the same switch the sidebar uses, so leaving
 * points PayPal Emulator back at PayPal's sandbox and syncs nothing: the rows on
 * screen stay exactly as they were until the developer clicks Sync. The
 * action revalidates the dashboard layout, which is what takes this strip
 * away; `paypal:synced` is the nudge every mode switch sends so the header
 * chip and the activity feed re-read the state they render.
 */
export function LeaveSnapshotButton() {
  const { run, isPending, error } = useServerAction({
    fallbackError:
      `PayPal Emulator could not leave the ${SNAPSHOT_LABEL.toLowerCase()}. Reload ` +
      `the page to see where it is pointed, then try again.`,
  });

  /**
   * The button disables itself while the action runs, and the browser takes
   * focus off a control the moment it is disabled. On a failure the strip
   * stays, and a keyboard user found focus on `body`, a Tab hunt from the
   * top of the page back to the button the alert is about (measured in the
   * #292 keyboard pass). The restore waits for `isPending` to go false,
   * because `.focus()` on a still-disabled button does nothing, and takes
   * focus only when the disable is what dropped it: the rule every action
   * row shares, `settledFocusIsFree` in use-server-action.ts. On success the
   * strip unmounts with this button in it, so that path is handled in
   * `onSuccess` below instead.
   */
  const button = useRef<HTMLButtonElement>(null);
  const pressed = useRef(false);
  useEffect(() => {
    if (isPending || !pressed.current) return;
    pressed.current = false;
    if (!settledFocusIsFree(button.current)) return;
    button.current?.focus();
  }, [isPending]);

  return (
    <div className="flex flex-shrink-0 flex-col items-end gap-1">
      <Button
        ref={button}
        size="sm"
        variant="ok"
        disabled={isPending}
        onClick={() => {
          pressed.current = true;
          run(() => switchToSandbox(), {
            onSuccess: () => {
              window.dispatchEvent(new Event("paypal:synced"));
              // The revalidated layout takes the strip, and this button,
              // away, and focus would fall to <body>. The main landmark is
              // the skip link's target and the page's scroll container
              // (app/dashboard/layout.tsx), so it is a real place to stand
              // and does not race the revalidated render, the same landing
              // as payment-actions.tsx's removed row. Unless the developer
              // moved on while the switch was pending (#577). This runs
              // inside the transition, so the button is still mounted and
              // disabled, and it is passed as `own` for the browsers that
              // keep focus on a disabled control.
              if (settledFocusIsFree(button.current)) {
                document.getElementById("main")?.focus();
              }
            },
          });
        }}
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
