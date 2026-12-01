"use client";

/**
 * The payload drawer: the one place a full delivery body crosses to the
 * client. The feed ships payload-free summaries, so this owns fetching the
 * inspected event (unless a ?event= deep link already had the server read
 * it), its focus trap, the fixture download, and the two actions a delivery
 * can still be put through — retry the forward, or ask PayPal about a held
 * signature again.
 */

import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  useRef,
} from "react";
import { useRouter } from "next/navigation";
import { CopyButton } from "@/components/ui/copy-button";
import type { WebhookEvent } from "@/types";
import { getWebhookEventDetail } from "@/app/actions/webhook";
import { eventPayloadTypes, fixtureFileName } from "@/lib/payload-types";
import { IconX } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { JsonBlock } from "@/components/ui/json-view";
import { IconRefresh, IconShield } from "@/components/dashboard/webhooks/icons";
import { AttemptTimeline } from "@/components/dashboard/webhooks/attempt-timeline";
import { EventMeta } from "@/components/dashboard/webhooks/event-meta";
import { lockScroll, trapTabTarget } from "@/lib/focus-trap";
import { useTimeout } from "@/lib/use-timeout";
import { useHydrated } from "@/lib/use-hydrated";
import { DEV_SERVER_NEXT_STEP } from "@/lib/mode-copy";
import { SectionLabel } from "@/components/ui/section-label";
import { webhookEventHref } from "@/lib/webhook-event-href";
import { webhookTestSnippet } from "@/lib/webhook-test-snippet";

export type ResendState = "idle" | "pending" | "success" | "error";

/**
 * Why Retry forward is off for a forged fault test that WAS sent, once, on
 * purpose (decideFaultForward). The ordinary refusal says PayPal Emulator will not
 * send it, which the drawer's own fault panel contradicts for this row.
 */
const SENT_FAULT_REFUSAL =
  "Retry is disabled: this test was sent once, and PayPal Emulator does not resend a delivery whose signature failed.";

/**
 * The origin "Copy link" puts in front of the delivery's path. A `?event=`
 * deep link renders this drawer on the server with its event (the page reads
 * it there, #923), and `window` does not exist in that pass: reading it
 * during render threw, and the deep link answered 500 (#1366). The server
 * pass gets the npm scripts' origin instead, as `proxyOrigin` in
 * components/dashboard/requests-client.tsx does, and that value never
 * reaches the user: CopyButton puts `text` in no markup and reads it only
 * when clicked, after hydration, when this answers with the real origin.
 */
function pageOrigin(): string {
  return typeof window !== "undefined"
    ? window.location.origin
    : "http://localhost:2999";
}

export function EventDrawer({
  eventId,
  initialEvent,
  onClose,
  overrideActive,
}: {
  eventId: string;
  /**
   * The event as the page read it on the server for a `?event=` deep link:
   * `null` when the id names no event, `undefined` when the server read
   * nothing (a row opened from the feed), which is the only case the drawer
   * fetches on mount. A deep link that waited for a Server Action after
   * hydration showed "Loading event…" for as long as that second round trip
   * queued behind everything else the server was doing (#923).
   */
  initialEvent?: WebhookEvent | null;
  onClose: () => void;
  /** True when PAYPAL_EMULATOR_FORWARD_UNVERIFIED=true is in force on the server. */
  overrideActive: boolean;
}) {
  const router = useRouter();
  const [event, setEvent] = useState<WebhookEvent | null>(initialEvent ?? null);
  const [loadFailed, setLoadFailed] = useState(initialEvent === null);
  // Which id the server already answered for, so the mount fetch skips it.
  // A ref, read once: the prop is a fresh object on every refresh of the
  // page, and the drawer's own `load()` keeps the event current after that.
  const seededId = useRef(initialEvent === undefined ? null : eventId);
  // The server renders a seeded event in full, Retry forward and Re-verify
  // included, but a press lands only once React has hydrated the drawer:
  // before that its buttons have no handlers and its Escape listener (a
  // mount effect) is not installed. The dialog publishes `data-hydrated` for
  // the e2e suite to wait on before it acts, as the catalog Apply button does
  // (#121). What the seed removes is the Server Action round trip after
  // hydration, not hydration itself.
  const hydrated = useHydrated();
  const [resendState, setResendState] = useState<ResendState>("idle");
  const [resendError, setResendError] = useState("");
  const [reverifyState, setReverifyState] = useState<ResendState>("idle");
  // The re-verify outcome outlives the button's 4s state, and the footer swap
  // when PayPal settles the delivery (#651), so its tone is kept beside the
  // text rather than read back from `reverifyState`.
  const [reverifyOutcome, setReverifyOutcome] = useState<{
    tone: "ok" | "error";
    text: string;
  } | null>(null);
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
  // A Vitest test that signs this payload through the test helper and sends
  // it to the handler the newest attempt went to (#1201).
  const testSnippet = useMemo(
    () =>
      event
        ? webhookTestSnippet({
            eventType: event.type,
            payload: event.payload,
            paypalEmulatorOrigin: pageOrigin(),
            handlerUrl: event.attempts.at(-1)?.url ?? null,
          })
        : "",
    [event],
  );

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
    if (seededId.current === eventId) return;
    // A standard fetch-on-mount, same pattern as AppIndicator: `load` only
    // calls setState after an `await` (server-action round-trip).
    void load();
  }, [eventId, load]);

  // Focus management: move focus into the dialog on open, trap Tab inside it,
  // pin the page behind it, and restore focus to the previously-focused
  // element on close — the shared contract of lib/focus-trap, so this dialog
  // cannot drift from the other four.
  //
  // Set up in a layout effect, so all of it is in place in the commit that
  // shows the dialog (#1367). A feed row opens the drawer by pushing
  // ?event=, which the App Router applies in a transition, and React yields
  // to the browser, which may paint, before it runs a transition's passive
  // effects: as a useEffect, the drawer could be on screen with focus still
  // on the row and no Escape listener, and an Escape pressed in that frame
  // closed nothing.
  //
  // Recording the opener and focusing Close happen once, at mount, in their
  // own effect. The listener's effect re-runs whenever `onClose` changes;
  // merged into it, a new `onClose` identity would focus Close again and
  // pull focus off whichever drawer control the reader was on. (Where focus
  // goes on close would not change: the passive effect below reads the
  // opener once, at mount.)
  const returnFocusTo = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    returnFocusTo.current = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const unlockScroll = lockScroll(document.body);
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key !== "Tab" || !panelRef.current) return;
      const next = trapTabTarget(
        panelRef.current,
        document.activeElement,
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
    };
  }, [onClose]);

  // The way back waits for the close to commit, so it is a passive effect's
  // cleanup. A layout cleanup runs inside the closing commit, and React ends
  // that commit's DOM changes by focusing again whatever held focus when it
  // began: after a click on the backdrop that is the page's <main>, which
  // took the focus straight back from the row.
  useEffect(() => {
    const target = returnFocusTo.current;
    return () => target?.focus();
  }, []);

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
    if (retryUnavailable) return;
    setResendState("pending");
    setResendError("");
    // A retry's own outcome takes the status line; a re-verify answer left on
    // it would otherwise come back once the retry banner resets.
    setReverifyOutcome(null);
    try {
      const res = await fetch("/api/webhooks/paypal", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ eventId }),
      });
      if (res.ok) {
        const data = (await res.json()) as { ok?: boolean };
        if (data.ok === false) {
          setResendError(
            "Your app rejected this webhook event. Check its handler, then retry the forward.",
          );
          setResendState("error");
        } else {
          setResendState("success");
        }
      } else {
        // Every non-2xx from app/api carries `{ name, message }` (#182).
        const data = (await res.json()) as { message?: string };
        setResendError(
          data.message ||
            "PayPal Emulator could not retry this webhook event. Check the event and forward target, then retry the forward.",
        );
        setResendState("error");
      }
    } catch {
      setResendError(
        `PayPal Emulator could not retry this webhook event. ${DEV_SERVER_NEXT_STEP}`,
      );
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
   * establish the signature, and PayPal Emulator must never let a manual forward stand
   * in for verification.
   */
  async function reverify() {
    if (reverifyState === "pending") return;
    setReverifyState("pending");
    setReverifyOutcome(null);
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
        setReverifyOutcome({
          tone: "ok",
          text: data.forwarded
            ? "Verified by PayPal and forwarded to your app."
            : "Verified by PayPal.",
        });
      } else if (data.verification === "failed") {
        setReverifyState("error");
        setReverifyOutcome({
          tone: "error",
          text: "PayPal says this signature does NOT verify. Not forwarded.",
        });
      } else {
        setReverifyState("error");
        // `||`, not `??`: an empty string is no answer either, and would
        // leave the status line silent.
        setReverifyOutcome({
          tone: "error",
          text:
            data.message ||
            data.detail ||
            "PayPal gave no answer about this held webhook event's signature, so it stays held and is not forwarded. Re-verify again, or wait for PayPal to redeliver it.",
        });
      }
    } catch {
      setReverifyState("error");
      setReverifyOutcome({
        tone: "error",
        text: `PayPal Emulator could not re-verify this held webhook event's signature. ${DEV_SERVER_NEXT_STEP}`,
      });
    }
    void load();
    router.refresh();
    scheduleReverifyIdle(() => setReverifyState("idle"), 4000);
  }

  // A delivery the policy refused stays refused: the retry endpoint returns
  // 403 for it, so the button says why instead of pretending it might work.
  const retryRefused = !!event?.blockReason && !overrideActive;
  // A forged fault test was sent: say what is true of THIS delivery.
  const sentFaultTest = !!event?.faultCase && event.status !== "BLOCKED";
  const refusedTitle = sentFaultTest
    ? SENT_FAULT_REFUSAL
    : "PayPal Emulator refused to forward this delivery because it failed signature verification. Retrying cannot change that.";
  const refusedFooter = sentFaultTest
    ? SENT_FAULT_REFUSAL
    : "Retry is disabled: this delivery failed signature verification, so PayPal Emulator will not send it to your app.";
  // Both footer buttons say "not now" with aria-disabled plus the guard at the
  // top of resend() and reverify(), never the native `disabled`. A browser
  // moves focus off a control that turns disabled while focused, to the
  // body, so a keyboard user who pressed Enter landed outside this modal
  // with the next Tab leaving it (#738). aria-disabled keeps the button
  // focusable and still announces it as unavailable.
  const retryUnavailable = resendState === "pending" || retryRefused;
  // A held delivery gets a different action entirely.
  const awaitingVerification = event?.verification === "verification-pending";
  // One status line for both footers. A re-verify that settles the delivery
  // reloads it as no longer held, which swaps the footer to retry; the answer
  // stays here, in the same live region, until a retry has its own to say.
  // One chain decides both tone and text, so they cannot disagree.
  const status: { tone: "ok" | "error"; text: string } | null =
    resendState === "error"
      ? { tone: "error", text: resendError }
      : resendState === "success"
        ? {
            tone: "ok",
            text: "Recorded. The newest attempt is at the bottom of the timeline.",
          }
        : resendState === "pending"
          ? null
          : reverifyOutcome;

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
          data-hydrated={hydrated ? "true" : "false"}
          className="webhook-drawer-enter fixed right-0 top-0 z-50 flex h-full w-full max-w-[760px] flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
            <p className="font-mono text-sm text-zinc-400">{eventId}</p>
            <Button
              ref={closeButtonRef}
              variant="ghost"
              size="none"
              onClick={onClose}
              aria-label="Close event details"
              className="h-11 w-11 shrink-0 rounded-md hover:bg-zinc-800"
            >
              <IconX />
            </Button>
          </div>
          <p className="p-5 text-sm text-zinc-400">
            This event could not be loaded: it may have been removed by a sync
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
          data-hydrated={hydrated ? "true" : "false"}
          className="webhook-drawer-enter fixed right-0 top-0 z-50 flex h-full w-full max-w-[760px] flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl"
        >
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
            <p className="font-mono text-sm text-zinc-400">Loading event…</p>
            <Button
              ref={closeButtonRef}
              variant="ghost"
              size="none"
              onClick={onClose}
              aria-label="Close event details"
              className="h-11 w-11 shrink-0 rounded-md hover:bg-zinc-800"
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
        data-hydrated={hydrated ? "true" : "false"}
        className="webhook-drawer-enter fixed right-0 top-0 z-50 flex h-full w-full max-w-[760px] flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <p className="truncate font-mono text-sm font-medium text-zinc-200">
                {event.type}
              </p>
              {/* The two ids a handler actually names in code — the event
                  type its switch matches on and the delivery id PayPal
                  support asks for. */}
              <CopyButton text={event.type} label="Copy event type" />
            </div>
            <div className="mt-0.5 flex items-center gap-2">
              <p className="truncate font-mono text-xs text-zinc-400">
                {event.id}
              </p>
              <CopyButton text={event.id} label="Copy event ID" />
              {/* The full URL, for pasting into another tab, a chat or an
                  issue. This header renders on the server for a deep link,
                  so the origin comes from pageOrigin(), never `window`. */}
              <CopyButton
                text={`${pageOrigin()}${webhookEventHref(event.id)}`}
                label="Copy link"
                ariaLabel="Copy link to this event"
              />
            </div>
          </div>
          <Button
            ref={closeButtonRef}
            variant="ghost"
            size="none"
            onClick={onClose}
            aria-label="Close event details"
            className="h-11 w-11 shrink-0 rounded-md hover:bg-zinc-800"
          >
            <IconX />
          </Button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 space-y-6 overflow-y-auto p-5 sm:p-6">
          <EventMeta event={event} />

          {/* Delivery timeline */}
          <section>
            <SectionLabel as="h3" className="mb-3">
              Delivery attempts ({event.attempts.length})
            </SectionLabel>
            <AttemptTimeline
              attempts={event.attempts}
              pending={resendState === "pending"}
            />
          </section>

          {/* Payload */}
          <section>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <SectionLabel as="h3">Payload</SectionLabel>
              {/* Wraps below the label on a narrow drawer rather than
                  running past its edge. */}
              <div className="flex flex-wrap items-center gap-1.5">
                <CopyButton
                  text={payloadTypes}
                  label="Copy TS type"
                  ariaLabel="Copy TS type: TypeScript interfaces for this payload"
                />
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
                <CopyButton text={payloadJson} label="Copy JSON" />
                <CopyButton
                  text={testSnippet}
                  label="Copy as test"
                  ariaLabel="Copy as test: a Vitest test that sends this payload, signed, to your handler"
                />
              </div>
            </div>
            {/* The payload is wider than the drawer, so this block scrolls —
                which makes it a scrollable region, and a scrollable region
                that cannot be focused cannot be scrolled from the keyboard at
                all (axe: scrollable-region-focusable). `JsonBlock` puts it in
                the tab order and turns `label` into the group role plus the
                name that say what the keyboard has landed on. */}
            <JsonBlock
              text={payloadJson}
              label="Event payload JSON"
              className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900 p-4 text-xs"
            />
          </section>
        </div>

        {/* Footer actions */}
        <div className="border-t border-zinc-800 px-5 py-4">
          {awaitingVerification ? (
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
              aria-disabled={reverifyState === "pending" || undefined}
              data-testid="reverify-button"
              className="w-full gap-2 rounded-md font-medium"
            >
              <IconShield />
              {/* Fixed-width label slot: the state word swaps in place, so
                  the button's geometry and the shield beside it never
                  move when the answer comes back. */}
              <span className="inline-block w-36 text-center">
                {reverifyState === "pending"
                  ? "Asking PayPal…"
                  : "Re-verify signature"}
              </span>
            </Button>
          ) : (
            // Deliberately the same element type in the same slot as the
            // re-verify button above: when a settled answer swaps the
            // footer, React keeps the one <button> and focus stays on it.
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
              aria-disabled={retryUnavailable || undefined}
              title={retryRefused ? refusedTitle : undefined}
              className="w-full gap-2 rounded-md font-medium"
            >
              <IconRefresh />
              {/* Fixed-width label slot: "Retry forward" → "Forwarding…" →
                  "Forwarded" / "Retry failed" all occupy the same span,
                  so the button's geometry and the icon beside it never
                  move between states. The DETAIL lives on the status line
                  below — an error sentence in the button used to wrap the
                  whole control taller. */}
              <span className="inline-block w-28 text-center">
                {resendState === "success"
                  ? "Forwarded"
                  : resendState === "error"
                    ? "Retry failed"
                    : resendState === "pending"
                      ? "Forwarding…"
                      : "Retry forward"}
              </span>
            </Button>
          )}
          {/* The outcome, on a line whose height is reserved whether or not
              it has anything to say, so the footer never jumps when an error
              lands or clears. It sits outside the branch above so the swap
              from re-verify to retry cannot unmount it: role=status
              announces the answer, and it stays readable afterwards. */}
          <p
            role="status"
            className={`mt-2 min-h-4 text-center font-mono text-[11px] ${
              status?.tone === "error" ? "text-red-400" : "text-green-400"
            }`}
          >
            {status?.text ?? ""}
          </p>
          <p className="mt-1 text-center text-xs text-zinc-400">
            {awaitingVerification ? (
              <>
                Asks PayPal&apos;s verify-webhook-signature about this delivery
                again. Forwarding stays off until PayPal answers. A manual retry
                can never stand in for verification.
              </>
            ) : retryRefused ? (
              refusedFooter
            ) : (
              "Re-sends the raw payload to your configured forward target."
            )}
          </p>
        </div>
      </aside>
    </>
  );
}
