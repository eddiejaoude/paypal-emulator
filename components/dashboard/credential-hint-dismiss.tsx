"use client";

/**
 * The credential/target hint's Dismiss (#1192). The hint is a Server
 * Component; this is the one part of it that acts.
 *
 * A successful press removes the hint on the revalidated render, and with it
 * the focused button, so focus moves to the page's main region first (the
 * skip link's target, `#main` in app/dashboard/layout.tsx) and the toast says
 * what happened: the pattern the first-session card's dismiss set.
 */

import { useRef } from "react";

import { dismissCredentialHintFor } from "@/app/actions/credential-hint";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { useToast } from "@/components/ui/toast";
import {
  settledFocusIsFree,
  useServerAction,
} from "@/components/ui/use-server-action";
import { useHydrated } from "@/lib/use-hydrated";

export function CredentialHintDismiss({ exchangeId }: { exchangeId: string }) {
  const toast = useToast();
  // The e2e suite waits for `data-hydrated` before pressing it (#121).
  const hydrated = useHydrated();
  const button = useRef<HTMLButtonElement>(null);
  const { run, isPending, error } = useServerAction({
    fallbackError:
      "PayPal Emulator could not hide the credentials hint, so it will show again. Reload the page and try again.",
  });

  function dismiss() {
    // Ignored while in flight rather than disabled: a disabled button drops
    // the focus it holds.
    if (isPending) return;
    run(() => dismissCredentialHintFor(exchangeId), {
      onSuccess: () => {
        if (settledFocusIsFree(button.current)) {
          document.getElementById("main")?.focus();
        }
        toast.success(
          "Credentials hint hidden. It shows again after your app's next mismatched token request.",
        );
      },
    });
  }

  return (
    <div className="flex flex-col items-end">
      <Button
        ref={button}
        variant="ghost"
        size="md"
        aria-disabled={isPending || undefined}
        data-hydrated={hydrated ? "true" : "false"}
        onClick={dismiss}
        className="border border-amber-800/70"
      >
        {isPending ? "Dismissing…" : "Dismiss"}
      </Button>
      {error && (
        <InlineError role="alert" className="max-w-xs text-left">
          {error}
        </InlineError>
      )}
    </div>
  );
}
