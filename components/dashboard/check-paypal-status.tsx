"use client";

/**
 * "Check PayPal status" (#1192): asks PayPal's status feed, once per press,
 * whether the sandbox is up, so "is it me or PayPal" is answered without
 * leaving PayPal Emulator. Rendered only beside SandboxStatusLink
 * (components/dashboard/error-explanation-card.tsx), so it appears exactly
 * where a failure may be PayPal's: a sandbox call PayPal did not answer or
 * answered with a 5xx, in the API Requests inspector, the error inbox and
 * the relay popovers' auto-sync failure, and Health's warning when PayPal
 * did not answer its token request.
 *
 * Nothing is fetched until the press: no request on render, on mount or
 * from a timer. The result is a polite status line that is on the page
 * before it fills, so it is announced and not only painted.
 */

import { useState, useTransition } from "react";

import { checkPayPalSandboxStatus } from "@/app/actions/paypal-status";
import { SandboxStatusLink } from "@/components/dashboard/error-explanation-card";
import { Button } from "@/components/ui/button";
import { fmtTimeWithSeconds } from "@/lib/format";
import { MODE_CONTROL_LABEL } from "@/lib/mode-copy";
import type { PayPalStatusReport } from "@/lib/paypal-status";

/** How many problem components the sentence names before counting the rest. */
const MAX_NAMED_PROBLEMS = 10;

/** What the status line says after a press, and whether it offers the page. */
interface StatusLine {
  text: string;
  /** True when PayPal Emulator has no answer of its own: the page is the way. */
  link: boolean;
}

/** The line for an answer PayPal Emulator could not read. */
const UNREADABLE: StatusLine = {
  text: "PayPal Emulator could not read PayPal's status page. Open it to check.",
  link: true,
};

function lineFor(report: PayPalStatusReport): StatusLine {
  const at = fmtTimeWithSeconds(report.checkedAt);
  if (report.state === "operational") {
    return {
      text:
        `PayPal reports the sandbox as operational (checked at ${at}). ` +
        "The problem is more likely this machine's network or the request.",
      link: false,
    };
  }
  if (report.state === "problem") {
    const named = report.problems
      .slice(0, MAX_NAMED_PROBLEMS)
      .map((problem) => `${problem.name}: ${problem.status}`);
    const more = report.problems.length - named.length;
    const list =
      more > 0 ? `${named.join(", ")}, and ${more} more` : named.join(", ");
    return {
      text:
        `PayPal reports a sandbox problem: ${list} (checked at ${at}). ` +
        `Retry later, or switch the ${MODE_CONTROL_LABEL} to the local ` +
        "emulator or a cassette to keep working.",
      link: false,
    };
  }
  return UNREADABLE;
}

export function CheckPayPalStatusButton() {
  const [isPending, startTransition] = useTransition();
  const [line, setLine] = useState<StatusLine | null>(null);

  function check() {
    if (isPending) return;
    startTransition(async () => {
      let next: StatusLine;
      try {
        const result = await checkPayPalSandboxStatus();
        next = result.report
          ? lineFor(result.report)
          : // A refusal (the sandbox snapshot) says why in its own words.
            { text: result.error ?? UNREADABLE.text, link: true };
      } catch (error) {
        // The action threw rather than answering (a dropped connection, or
        // a refused non-local request): the developer gets the answer an
        // unreadable feed gives, and the log gets the error.
        console.error(
          "[paypal-emulator] Check PayPal status: the Server Action threw instead of answering.",
          error,
        );
        next = UNREADABLE;
      }
      // After the await, so wrapped: the line and the end of pending are
      // one commit (see components/ui/use-server-action.ts).
      startTransition(() => setLine(next));
    });
  }

  return (
    <div className="mt-1.5">
      <Button
        variant="default"
        size="sm"
        aria-disabled={isPending || undefined}
        onClick={check}
      >
        {isPending ? "Checking PayPal status…" : "Check PayPal status"}
      </Button>
      <p
        role="status"
        data-testid="paypal-status-result"
        className="mt-1 text-xs text-zinc-300"
      >
        {line?.text}
        {line?.link && (
          <>
            {" "}
            <SandboxStatusLink />
          </>
        )}
      </p>
    </div>
  );
}
