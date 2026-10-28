"use client";

/**
 * The first-session card's dismiss control (#1027). The card itself is a
 * Server Component; this is the one part of it that acts.
 *
 * A successful press removes the card on the revalidated render, and with it
 * the focused button, which would drop a keyboard user's focus to the page
 * body. So focus moves to the page's main region first (the skip link's
 * target, `#main` in app/dashboard/layout.tsx), and the toast says what
 * happened, because a region vanishing announces nothing on its own.
 */

import { useRef } from "react";

import { dismissFirstSessionCard } from "@/app/actions/first-session";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { useToast } from "@/components/ui/toast";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";
import { useHydrated } from "@/lib/use-hydrated";

export function FirstSessionDismiss({ allDone }: { allDone: boolean }) {
  const toast = useToast();
  // The e2e suite waits for `data-hydrated` before pressing it (#121): a
  // press before hydration is swallowed, and nothing else tells them apart.
  const hydrated = useHydrated();
  const button = useRef<HTMLButtonElement>(null);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not dismiss the first session card, so it will show again. Reload the page and try again.",
  });

  function dismiss() {
    // Ignored while in flight rather than disabled: a disabled button drops
    // the focus it holds, which is the thing this control is careful about.
    if (isPending) return;
    run(() => dismissFirstSessionCard(), {
      onSuccess: () => {
        if (settledFocusIsFree(button.current)) {
          document.getElementById("main")?.focus();
        }
        toast.success(
          "First session card hidden. Connect, Journeys and Settings stay in the sidebar.",
        );
      },
    });
  }

  return (
    <div className="flex flex-col items-end">
      <Button
        ref={button}
        variant={allDone ? "primary" : "ghost"}
        size="md"
        aria-disabled={isPending || undefined}
        data-hydrated={hydrated ? "true" : "false"}
        onClick={dismiss}
        className={allDone ? undefined : "border border-zinc-800"}
      >
        {isPending ? "Hiding…" : "Hide this card"}
      </Button>
      {error && (
        <InlineError role="alert" className="max-w-xs text-left">
          {error}
        </InlineError>
      )}
    </div>
  );
}
