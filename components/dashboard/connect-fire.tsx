"use client";

/**
 * Connect step 2's "Fire PAYMENT.CAPTURE.COMPLETED at my handler" (#1248):
 * the first webhook loop (fire, read the handler's answer, open the
 * delivery) closed on the page the developer is reading, instead of on the
 * Test Lab.
 *
 * It is the Test Lab's own Server Action, `sandboxFireMockWebhook`, with no
 * resource: a stand-in capture that moves none of PayPal Emulator's data, so
 * pressing it on a page about wiring cannot change an order. The action
 * reports the one delivery it made (`SandboxResult.delivery`), and this
 * renders it as a result rather than as console chips:
 *
 *   delivered    `HTTP 200 · 42 ms`, "Your handler accepted it."
 *   rejected     `HTTP 500 · 42 ms`, "Your handler answered 500."
 *   unanswered   the action's own sentence, transport detail included,
 *                never "HTTP 0"
 *
 * each with the handler's recorded answer (#1220) and a link to the stored
 * event on the Webhooks page. A refusal (no target, the sandbox snapshot)
 * sent nothing, so it is an alert with no link, keyed by attempt so a second
 * identical refusal is announced again. The no-target refusal, told apart by
 * the endpoint the action names for it (NO_FORWARD_TARGET_ENDPOINT), not by
 * what the page last rendered, also puts focus in the forward target field
 * above it and says to type the URL there, instead of the Settings pointer
 * the Test Lab and MCP read.
 *
 * The button is never disabled while a fire is in flight (the house rule
 * settings-forward-target.tsx records): a second press is ignored instead,
 * so focus stays on the button and two quick presses fire one event.
 */

import { startTransition, useState } from "react";
import Link from "next/link";

import { sandboxFireMockWebhook } from "@/app/actions/sandbox";
import type { FiredDelivery } from "@/app/actions/sandbox";
import { AttemptResponse } from "@/components/dashboard/webhooks/attempt-timeline";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/inline-error";
import { useServerAction } from "@/components/ui/use-server-action";
import { httpStatusClass } from "@/lib/format";
import {
  NO_FORWARD_TARGET_ENDPOINT,
  SET_FORWARD_TARGET_NEXT_STEP,
  type PayPalEmulatorMode,
} from "@/lib/mode-copy";
import { WEBHOOK_EVENTS } from "@/types";

const EVENT = WEBHOOK_EVENTS.CAPTURE_COMPLETED;

/** The next step the no-target refusal ends with on Connect. */
const ENTER_TARGET_ABOVE =
  "Enter your handler's URL in the forward target field above.";

/** What the status region shows for one delivery the action made. */
interface Fired {
  delivery: FiredDelivery;
  /** The action's sentence for a delivery nobody answered, else null. */
  unanswered: string | null;
}

/** What the thunk hands `run`: a delivery to report, or a refusal. */
type FireAttempt =
  { success: true; fired: Fired } | { success: false; error?: string };

export function FireAtHandler({
  mode,
  onNoTarget,
}: {
  mode: PayPalEmulatorMode;
  /** Puts focus in the forward target field, for the no-target refusal. */
  onNoTarget: () => void;
}) {
  const [fired, setFired] = useState<Fired | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  // Which press this is: the refusal is keyed by it, so every refused press
  // mounts a fresh alert and is announced, even when the words repeat.
  const [attempt, setAttempt] = useState(0);
  // `onError` below takes every failure, so the hook's own `error` is never
  // filled; its fallback is what a THROWN action reports.
  const { run, isPending } = useServerAction({
    fallbackError:
      "PayPal Emulator could not fire the test event. Reload the page to see whether it reached the Webhooks page, then try again.",
  });

  function fire() {
    if (isPending) return;
    setAttempt((n) => n + 1);
    setFired(null);
    setRefusal(null);
    // Which refusal came back, read from this press's own result: the page's
    // idea of the target can be stale (cleared in another tab), and the
    // snapshot refusal comes first whatever the target is.
    let noTarget = false;
    run(
      async (): Promise<FireAttempt> => {
        const result = await sandboxFireMockWebhook(EVENT);
        // A delivery that happened is a result to report whatever the
        // handler said, so only a refusal (nothing sent) is a failed action.
        if (!result.delivery) {
          noTarget =
            !result.success && result.endpoint === NO_FORWARD_TARGET_ENDPOINT;
          return {
            success: false,
            ...(result.error === undefined ? {} : { error: result.error }),
          };
        }
        return {
          success: true,
          fired: {
            delivery: result.delivery,
            unanswered:
              result.delivery.status === null ? (result.error ?? null) : null,
          },
        };
      },
      {
        // After the action's await: wrapped so the result lands in the same
        // commit as the end of pending (use-server-action.ts, #910).
        onSuccess: (outcome) => startTransition(() => setFired(outcome.fired)),
        onError: (message) => {
          if (!noTarget) {
            startTransition(() => setRefusal(message));
            return;
          }
          // The fix is typed into the field above, so that is where focus
          // goes and what the sentence says; focus stays on the button for
          // every other refusal.
          const local = message.endsWith(SET_FORWARD_TARGET_NEXT_STEP)
            ? `${message.slice(0, -SET_FORWARD_TARGET_NEXT_STEP.length)}${ENTER_TARGET_ABOVE}`
            : message;
          startTransition(() => setRefusal(local));
          onNoTarget();
        },
      },
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div>
        <Button
          variant="primary"
          aria-disabled={isPending || undefined}
          onClick={fire}
        >
          {isPending ? "Firing…" : `Fire ${EVENT} at my handler`}
        </Button>
      </div>
      {mode !== "offline" && (
        <p className="text-xs text-zinc-400">
          PayPal Emulator signs this event, not PayPal, so PayPal&apos;s sandbox
          cannot verify it: a{" "}
          <code className="font-mono text-zinc-300">
            verify-webhook-signature
          </code>{" "}
          call sent there does not answer{" "}
          <code className="font-mono text-zinc-300">SUCCESS</code>. While the
          API target is PayPal&apos;s sandbox the emulator is off, its
          certificate URL included, so self-verification cannot fetch the
          certificate either. Switch the API target to the local emulator to
          verify this event.
        </p>
      )}
      {refusal && (
        <InlineError key={attempt} role="alert">
          {refusal}
        </InlineError>
      )}
      {/* Mounted before the first press, so the result is announced and
          not only painted. */}
      <div role="status" data-testid="fire-result">
        {fired && <FiredResult fired={fired} />}
      </div>
    </div>
  );
}

function FiredResult({ fired }: { fired: Fired }) {
  const { delivery, unanswered } = fired;
  const href = `/dashboard/webhooks?event=${encodeURIComponent(delivery.eventId)}`;
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2.5 text-xs text-zinc-400">
      {delivery.status === null ? (
        <p className="text-red-400">{unanswered}</p>
      ) : (
        <p>
          <span
            className={`font-mono font-medium ${httpStatusClass(delivery.status)}`}
          >
            HTTP {delivery.status} · {delivery.latencyMs} ms
          </span>{" "}
          <span className="text-zinc-300">
            {delivery.status >= 200 && delivery.status < 300
              ? "Your handler accepted it."
              : `Your handler answered ${delivery.status}.`}
          </span>
        </p>
      )}
      {delivery.response && <AttemptResponse response={delivery.response} />}
      <p className="mt-1.5">
        <Link
          href={href}
          className="text-zinc-300 underline underline-offset-2 hover:text-zinc-100"
        >
          Open the delivery
        </Link>{" "}
        <span className="font-mono text-zinc-400">{delivery.eventId}</span>
      </p>
    </div>
  );
}
