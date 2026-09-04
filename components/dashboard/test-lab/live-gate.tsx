"use client";

/**
 * The live-write gate: what a panel is allowed to do on the resolved target,
 * the notice that says why its controls are dead, and the confirmation step
 * money-moving controls go through on a live account.
 */

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { MUTATIONS_BLOCKED_REASON } from "@/lib/test-lab";

/**
 * What a section is allowed to do, computed once from the server's answer.
 *
 * Exactly one of the two can be true. `blocked` is a live target with no
 * STUDIO_ALLOW_LIVE: the server would refuse every one of these writes, so
 * the controls say so instead of failing on press. `confirmLive` is a live
 * target WITH the opt-in: the writes will go through, so each money-moving
 * one names its resource and amount and waits to be confirmed.
 */
export interface WriteGate {
  blocked: boolean;
  confirmLive: boolean;
}

/** Why the controls in this section are disabled, said once per section. */
export function LockedNotice() {
  return (
    <p
      role="note"
      data-testid="live-writes-locked"
      className="rounded border border-red-900/40 bg-red-950/20 px-3 py-2 text-[11px] text-red-400"
    >
      {MUTATIONS_BLOCKED_REASON}
    </p>
  );
}

/** One control's pending confirmation: what it will do, and how to do it. */
interface PendingConfirm {
  prompt: string;
  run: () => void;
}

/**
 * The confirmation step for money-moving controls on a live target.
 *
 * Offline and on sandbox it is a straight pass-through — a confirm dialog in
 * front of a simulated ten-dollar order is noise, and noise is what teaches
 * people to click through the one that matters. One pending confirmation per
 * section, so a second control cannot queue a prompt behind the first.
 */
export function useLiveConfirm(active: boolean) {
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  return {
    pending,
    request(prompt: string, run: () => void) {
      if (active) setPending({ prompt, run });
      else run();
    },
    dismiss() {
      setPending(null);
    },
  };
}

/**
 * The prompt itself. Focus lands on Cancel, never on the button that moves
 * the money — the same rule the reset confirm follows (settings-reset.tsx).
 */
export function ConfirmPrompt({
  pending,
  onDismiss,
}: {
  pending: PendingConfirm;
  onDismiss: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
  }, [pending]);

  return (
    <div
      role="alert"
      data-testid="live-confirm"
      className="rounded-md border border-red-900/50 bg-red-950/20 px-4 py-3"
    >
      <p className="text-xs font-medium text-red-300">{pending.prompt}</p>
      <div className="mt-2.5 flex items-center gap-2">
        <Button ref={cancelRef} onClick={onDismiss} variant="default" size="sm">
          Cancel
        </Button>
        <Button
          onClick={() => {
            pending.run();
            onDismiss();
          }}
          variant="danger"
          size="sm"
        >
          Yes — do it on live PayPal
        </Button>
      </div>
    </div>
  );
}
