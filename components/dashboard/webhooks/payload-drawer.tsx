"use client";

/**
 * The payload drawer: the one place a full delivery body crosses to the
 * client. The feed ships payload-free summaries, so this owns fetching the
 * inspected event, its focus trap, the fixture download, and the two actions
 * a delivery can still be put through — retry the forward, or ask PayPal
 * about a held signature again.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { copyLabel, useCopied } from "@/components/ui/copy-button";
import type { WebhookEvent } from "@/types";
import { getWebhookEventDetail } from "@/app/actions/webhook";
import { eventPayloadTypes, fixtureFileName } from "@/lib/payload-types";
import { IconCopy, IconX } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { IconRefresh, IconShield } from "@/components/dashboard/webhooks/icons";
import { AttemptTimeline } from "@/components/dashboard/webhooks/attempt-timeline";
import { EventMeta } from "@/components/dashboard/webhooks/event-meta";
import {
  FOCUSABLE_SELECTOR,
  lockScroll,
  nextTrapFocus,
} from "@/lib/focus-trap";
import { useTimeout } from "@/lib/use-timeout";

export type ResendState = "idle" | "pending" | "success" | "error";

export function EventDrawer({
  eventId,
  onClose,
  overrideActive,
}: {
  eventId: string;
  onClose: () => void;
  /** True when STUDIO_FORWARD_UNVERIFIED=true is in force on the server. */
  overrideActive: boolean;
}) {
  const router = useRouter();
  const [event, setEvent] = useState<WebhookEvent | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [resendState, setResendState] = useState<ResendState>("idle");
  const [resendError, setResendError] = useState("");
  const [reverifyState, setReverifyState] = useState<ResendState>("idle");
  const [reverifyMessage, setReverifyMessage] = useState("");
  const panelRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  // Retry and re-verify each revert their banner on their own schedule, so
  // they get their own timer: one shared instance would let a re-verify
  // cancel the retry's reset and leave that banner up for good. Both are
  // cleared if the drawer closes while a banner is still showing.
  const scheduleResendIdle = useTimeout();
  const scheduleReverifyIdle = useTimeout();

  // Copy targets are derived from the fetched event, not mirrored in state.
  const payloadJson = useMemo(
    () => (event ? JSON.stringify(event.payload, null, 2) : ""),
    [event],
  );
  const payloadTypes = useMemo(
    () => (event ? eventPayloadTypes(event.type, event.payload) : ""),
    [event],
  );
  const payloadCopy = useCopied(payloadJson);
  const typesCopy = useCopied(payloadTypes);

  // The list ships payload-free summaries; the drawer owns fetching the full
  // event (payload included) so only the inspected event's body ever crosses
  // to the client.
  const load = useCallback(async () => {
    try {
      const detail = await getWebhookEventDetail(eventId);
      setEvent(detail);
      setLoadFailed(detail === null);
    } catch {
      setLoadFailed(true);
    }
  }, [eventId]);

  useEffect(() => {
    // `load` only calls setState after an `await` (server-action round-trip),
    // so there is no synchronous state update / cascading render here — this
    // is a standard fetch-on-mount, same pattern as AppIndicator.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // Focus management: move focus into the dialog on open, trap Tab inside it,
  // pin the page behind it, and restore focus to the previously-focused
  // element on close — the shared contract of lib/focus-trap, so this dialog
  // cannot drift from the other four.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus();
    const unlockScroll = lockScroll(document.body);

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key !== "Tab" || !panelRef.current) return;
      const next = nextTrapFocus(
        [...panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)],
        document.activeElement as HTMLElement | null,
        e.shiftKey,
      );
      if (!next) return;
      e.preventDefault();
      next.focus();
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      unlockScroll();
      previouslyFocused?.focus();
    };
  }, [onClose]);

  /** Download the exact delivery body as a JSON fixture for the dev's tests. */
  function downloadFixture() {
    if (!event) return;
    const blob = new Blob([payloadJson + "\n"], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fixtureFileName(event.type, event.id);
    a.click();
    URL.revokeObjectURL(url);
  }

  async function resend() {
    setResendState("pending");
    setResendError("");
    try {
      const res = await fetch("/api/webhooks/paypal", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId }),
      });
      if (res.ok) {
        const data = (await res.json()) as { ok?: boolean };
        if (data.ok === false) {
          setResendError("Endpoint rejected the event");
          setResendState("error");
        } else {
          setResendState("success");
        }
      } else {
        // Every non-2xx from app/api carries `{ name, message }` (#182).
        const data = (await res.json()) as { message?: string };
        setResendError(data.message ?? "Retry failed");
        setResendState("error");
      }
    } catch {
      setResendError("Network error");
      setResendState("error");
    }
    // Re-fetch so the drawer and table reflect the new attempt and status
    void load();
    router.refresh();
    scheduleResendIdle(() => setResendState("idle"), 3000);
  }

  /**
   * Ask PayPal about a held delivery again. This is deliberately NOT the
   * retry button: re-sending a payload whose signature is unknown cannot
   * establish the signature, and Studio must never let a manual forward stand
   * in for verification.
   */
  async function reverify() {
    setReverifyState("pending");
    setReverifyMessage("");
    try {
      const res = await fetch("/api/webhooks/paypal", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId }),
      });
      const data = (await res.json()) as {
        verification?: string;
        forwarded?: boolean;
        /** Present on a refusal envelope; `detail` on a settled 200. */
        message?: string;
        detail?: string;
      };
      if (data.verification === "verified") {
        setReverifyState("success");
        setReverifyMessage(
          data.forwarded
            ? "Verified by PayPal and forwarded to your app."
            : "Verified by PayPal.",
        );
      } else if (data.verification === "failed") {
        setReverifyState("error");
        setReverifyMessage(
          "PayPal says this signature does NOT verify. Not forwarded.",
        );
      } else {
        setReverifyState("error");
        setReverifyMessage(
          data.message ?? data.detail ?? "PayPal could not be reached.",
        );
      }
    } catch {
      setReverifyState("error");
      setReverifyMessage("Network error");
    }
    void load();
    router.refresh();
    scheduleReverifyIdle(() => setReverifyState("idle"), 4000);
  }

  // A delivery the policy refused stays refused: the retry endpoint returns
  // 403 for it, so the button says why instead of pretending it might work.
  const retryRefused = !!event?.blockReason && !overrideActive;
  // A held delivery gets a different action entirely.
  const awaitingVerification = event?.verification === "verification-pending";

  if (loadFailed) {
    return (
      <>
        <div
          className="fixed inset-0 z-40 bg-black/40"
          onClick={onClose}
          aria-hidden
        />
        <aside
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-label="Webhook event details"
          className="fixed right-0 top-0 z-50 flex h-full w-full max-w-[480px] flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
            <p className="font-mono text-sm text-zinc-400">{eventId}</p>
            <Button
              ref={closeButtonRef}
              variant="ghost"
              size="none"
              onClick={onClose}
              aria-label="Close event details"
              className="h-11 w-11 rounded-md hover:bg-zinc-800 sm:h-auto sm:w-auto sm:p-1.5"
            >
              <IconX />
            </Button>
          </div>
          <p className="p-5 text-sm text-zinc-400">
            This event could not be loaded — it may have been removed by a sync
            or data reset.
          </p>
        </aside>
      </>
    );
  }

  if (!event) {
    return (
      <>
        <div
          className="fixed inset-0 z-40 bg-black/40"
          onClick={onClose}
          aria-hidden
        />
        <aside
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-label="Webhook event details"
          className="fixed right-0 top-0 z-50 flex h-full w-full max-w-[480px] flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
            <p className="font-mono text-sm text-zinc-400">Loading event…</p>
            <Button
              ref={closeButtonRef}
              variant="ghost"
              size="none"
              onClick={onClose}
              aria-label="Close event details"
              className="h-11 w-11 rounded-md hover:bg-zinc-800 sm:h-auto sm:w-auto sm:p-1.5"
            >
              <IconX />
            </Button>
          </div>
        </aside>
      </>
    );
  }

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40 bg-black/40"
        onClick={onClose}
        aria-hidden
      />

      {/* Drawer panel */}
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Webhook event ${event.type}`}
        className="fixed right-0 top-0 z-50 flex h-full w-full max-w-[480px] flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div>
            <p className="font-mono text-sm font-medium text-zinc-200">
              {event.type}
            </p>
            <p className="mt-0.5 font-mono text-xs text-zinc-400">{event.id}</p>
          </div>
          <Button
            ref={closeButtonRef}
            variant="ghost"
            size="none"
            onClick={onClose}
            aria-label="Close event details"
            className="h-11 w-11 rounded-md hover:bg-zinc-800 sm:h-auto sm:w-auto sm:p-1.5"
          >
            <IconX />
          </Button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          <EventMeta event={event} />

          {/* Delivery timeline */}
          <section>
            <h3 className="mb-3 text-xs font-semibold uppercase tracking-widest text-zinc-400">
              Delivery attempts ({event.attempts.length})
            </h3>
            <AttemptTimeline attempts={event.attempts} />
          </section>

          {/* Payload */}
          <section>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
                Payload
              </h3>
              <div className="flex items-center gap-1.5">
                <Button
                  variant={typesCopy.state === "failed" ? "warn" : "default"}
                  size="sm"
                  onClick={typesCopy.copy}
                  title="Generate TypeScript interfaces for this delivery and copy them — paste into your webhook handler"
                  aria-live="polite"
                >
                  <IconCopy />
                  {copyLabel(typesCopy.state, "Copy TS type")}
                </Button>
                <Button
                  size="sm"
                  onClick={downloadFixture}
                  title="Download the exact delivery body as a JSON fixture for your test suite"
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden
                  >
                    <path
                      d="M8 2v8M4.5 6.5L8 10l3.5-3.5M2.5 13h11"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  Download fixture
                </Button>
                <Button
                  variant={payloadCopy.state === "failed" ? "warn" : "default"}
                  size="sm"
                  onClick={payloadCopy.copy}
                  aria-live="polite"
                >
                  <IconCopy />
                  {copyLabel(payloadCopy.state, "Copy JSON")}
                </Button>
              </div>
            </div>
            {/* The payload is wider than the drawer, so this block scrolls —
                which makes it a scrollable region, and a scrollable region
                that cannot be focused cannot be scrolled from the keyboard at
                all (axe: scrollable-region-focusable). tabIndex 0 puts it in
                the tab order; the group role plus the name say what the
                keyboard has landed on. */}
            <pre
              tabIndex={0}
              role="group"
              aria-label="Event payload JSON"
              className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900 p-4 font-mono text-xs leading-relaxed text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
            >
              {payloadJson}
            </pre>
          </section>
        </div>

        {/* Footer actions */}
        <div className="border-t border-zinc-800 px-5 py-4">
          {awaitingVerification ? (
            <>
              <Button
                variant={
                  reverifyState === "success"
                    ? "ok"
                    : reverifyState === "error"
                      ? "danger"
                      : "warn"
                }
                size="lg"
                onClick={() => void reverify()}
                disabled={reverifyState === "pending"}
                data-testid="reverify-button"
                className="w-full gap-2 rounded-md font-medium"
              >
                <IconShield />
                {reverifyState === "pending"
                  ? "Asking PayPal…"
                  : "Re-verify signature"}
              </Button>
              <p className="mt-2 text-center text-xs text-zinc-400">
                {reverifyMessage ||
                  "Asks PayPal's verify-webhook-signature about this delivery again. Forwarding stays off until PayPal answers — a manual retry can never stand in for verification."}
              </p>
            </>
          ) : (
            <>
              <Button
                variant={
                  resendState === "success"
                    ? "ok"
                    : resendState === "error"
                      ? "danger"
                      : "default"
                }
                size="lg"
                onClick={() => void resend()}
                disabled={resendState === "pending" || retryRefused}
                title={
                  retryRefused
                    ? "Studio refused to forward this delivery because it failed signature verification. Retrying cannot change that."
                    : undefined
                }
                className="w-full gap-2 rounded-md font-medium"
              >
                <IconRefresh />
                {resendState === "success"
                  ? "Forwarded!"
                  : resendState === "error"
                    ? resendError
                    : resendState === "pending"
                      ? "Forwarding…"
                      : "Retry forward"}
              </Button>
              <p className="mt-2 text-center text-xs text-zinc-400">
                {retryRefused
                  ? "Retry is disabled: this delivery failed signature verification, so Studio will not send it to your app."
                  : "Re-sends the raw payload to your configured forward target (STUDIO_FORWARD_URL)."}
              </p>
            </>
          )}
        </div>
      </aside>
    </>
  );
}
