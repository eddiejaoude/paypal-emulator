"use client";

import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useTransition,
} from "react";
import { useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { CopyButton, copyLabel, useCopied } from "@/components/ui/copy-button";
import type {
  WebhookEvent,
  WebhookEventSummary,
  WebhookEndpoint,
  WebhookDeliveryAttempt,
  WebhookDeliveryStatus,
} from "@/types";
import {
  getWebhookEventDetail,
  createWebhookEndpoint,
  type DeleteWebhookResult,
} from "@/app/actions/webhook";
import { FORWARD_BLOCK_REASONS } from "@/lib/webhook-policy";
import { NO_REAL_DELIVERIES } from "@/lib/webhook-health";
import { fmtTimeWithSeconds, httpStatusClass } from "@/lib/format";
import { eventPayloadTypes, fixtureFileName } from "@/lib/payload-types";
import { IconChevron, IconCopy, IconX } from "@/components/ui/icons";
import { EmptyRow, EmptyPanel } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";

/**
 * Synthetic events — seeded samples and emulator/simulator deliveries — are
 * never PayPal-signed, so showing them as "unverified" would just be noise.
 * Prefixes mirror lib/webhook-store (a server-only module this client
 * component can't import).
 */
function isSyntheticEvent(id: string): boolean {
  return id.startsWith("MOCK-RCV-") || id.startsWith("WH-MOCK-");
}

/** Short label + colour for the verification state, used in the drawer. */
function verificationChip(event: WebhookEvent): {
  label: string;
  className: string;
} {
  switch (event.verification) {
    case "verified":
      return { label: "Verified by PayPal", className: "text-green-400" };
    case "studio-signed":
      return { label: "Studio-signed", className: "text-sky-400" };
    case "polled":
      return { label: "Polled", className: "text-orange-400" };
    case "failed":
      return { label: "FAILED", className: "text-red-400" };
    case "verification-pending":
      return { label: "Verification pending", className: "text-amber-400" };
    default:
      return {
        label: isSyntheticEvent(event.id) ? "Studio-signed" : "Unverified",
        className: "text-zinc-400",
      };
  }
}

/** The full explanation shown under "Signature". */
function verificationDetail(event: WebhookEvent): string {
  switch (event.verification) {
    case "verified":
      return "Verified — PayPal confirmed this delivery's signature.";
    case "studio-signed":
      return (
        "Studio-signed — signed with Studio\u2019s offline key over this exact " +
        "body and checked locally, so tampering is caught. Verifiable against " +
        "the emulator; PayPal never delivered it."
      );
    case "polled":
      return (
        "Polled — fetched from PayPal's API and re-signed with Studio's " +
        "offline key. Verifiable through Studio's proxy/emulator; PayPal " +
        "itself never delivered it, so PayPal cannot verify it."
      );
    case "failed":
      return (
        "FAILED — the signature did not verify. Treat this payload as " +
        "untrusted: Studio did not act on it."
      );
    case "verification-pending":
      return (
        "Verification pending — Studio could not reach PayPal to check this " +
        "signature, so it is being held rather than judged. PayPal was asked " +
        "to deliver it again (Studio answered with a retryable status), and " +
        "you can ask PayPal now with Re-verify. Nothing is forwarded or " +
        "applied until an answer arrives."
      );
    default:
      return isSyntheticEvent(event.id)
        ? "Synthetic event (sample or simulator) \u2014 signed with Studio\u2019s offline key; verifiable against the emulator."
        : "Not verified — needs credentials and an active tunnel-registered webhook.";
  }
}

// ─── Icons (local — not shared elsewhere) ────────────────────────────────────

function IconLink() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M6 4H4a4 4 0 0 0 0 8h2M10 4h2a4 4 0 0 1 0 8h-2M5 8h6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconRefresh() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M13.5 8A5.5 5.5 0 1 1 8 2.5M13.5 2.5v4h-4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconTrash() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M2 4h12M5 4V2.5A1.5 1.5 0 0 1 6.5 1h3A1.5 1.5 0 0 1 11 2.5V4M6 7v5M10 7v5M3 4l1 9.5A1.5 1.5 0 0 0 5.5 15h5a1.5 1.5 0 0 0 1.5-1.5L13 4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconShield() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M8 1.5L2 4v4c0 3.5 2.5 5.5 6 6 3.5-.5 6-2.5 6-6V4L8 1.5Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M5.5 8l1.5 1.5L10.5 6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// ─── Delivery attempt timeline ────────────────────────────────────────────────

function AttemptTimeline({ attempts }: { attempts: WebhookDeliveryAttempt[] }) {
  return (
    <div className="space-y-3">
      {attempts.map((a, i) => (
        <div key={i} className="flex items-start gap-3">
          {/* Dot + line */}
          <div className="flex flex-col items-center">
            <div
              className={`h-2 w-2 rounded-full mt-0.5 ${
                a.httpStatus >= 200 && a.httpStatus < 300
                  ? "bg-green-400"
                  : "bg-red-400"
              }`}
            />
            {i < attempts.length - 1 && (
              <div className="w-px flex-1 bg-zinc-800 mt-1 min-h-[20px]" />
            )}
          </div>

          {/* Content */}
          <div className="flex-1 min-w-0 pb-2">
            <div className="flex items-center justify-between">
              <span
                className={`font-mono text-xs font-semibold ${httpStatusClass(a.httpStatus)}`}
              >
                HTTP {a.httpStatus}
              </span>
              <span className="font-mono text-xs text-zinc-400">
                {a.latencyMs}ms
              </span>
            </div>
            <p className="mt-0.5 font-mono text-xs text-zinc-400 truncate">
              {a.url}
            </p>
            {a.error && (
              <p className="mt-1 text-xs text-red-400 truncate">{a.error}</p>
            )}
            <p className="mt-0.5 text-xs text-zinc-400">
              {fmtTimeWithSeconds(a.timestamp)}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Drawer ───────────────────────────────────────────────────────────────────

type ResendState = "idle" | "pending" | "success" | "error";

function EventDrawer({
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
  // and restore focus to the previously-focused element on close.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus();

    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key === "Tab" && panelRef.current) {
        const focusables = panelRef.current.querySelectorAll<HTMLElement>(
          'button, a[href], input, [tabindex]:not([tabindex="-1"])',
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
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
        const data = (await res.json()) as { error?: string };
        setResendError(data.error ?? "Retry failed");
        setResendState("error");
      }
    } catch {
      setResendError("Network error");
      setResendState("error");
    }
    // Re-fetch so the drawer and table reflect the new attempt and status
    void load();
    router.refresh();
    setTimeout(() => setResendState("idle"), 3000);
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
        error?: string;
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
        setReverifyMessage(data.error ?? "PayPal could not be reached.");
      }
    } catch {
      setReverifyState("error");
      setReverifyMessage("Network error");
    }
    void load();
    router.refresh();
    setTimeout(() => setReverifyState("idle"), 4000);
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
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label="Close event details"
              className="flex h-11 w-11 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 sm:h-auto sm:w-auto sm:p-1.5"
            >
              <IconX />
            </button>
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
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label="Close event details"
              className="flex h-11 w-11 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 sm:h-auto sm:w-auto sm:p-1.5"
            >
              <IconX />
            </button>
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
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close event details"
            className="flex h-11 w-11 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 sm:h-auto sm:w-auto sm:p-1.5"
          >
            <IconX />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-6">
          {/* Meta — four INDEPENDENT states: received, verified, forwarded,
              processed. None of them implies another. */}
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
              <p className="text-xs text-zinc-400">Received</p>
              <p className="mt-1 text-xs text-zinc-300">
                {fmtTimeWithSeconds(event.timestamp)}
              </p>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
              <p className="text-xs text-zinc-400">Verified</p>
              <p
                className={`mt-1 text-xs ${verificationChip(event).className}`}
              >
                {verificationChip(event).label}
              </p>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
              <p className="text-xs text-zinc-400">Forwarded</p>
              <div className="mt-1">
                <Badge status={event.status} />
              </div>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
              <p className="text-xs text-zinc-400">Processed</p>
              <p
                className={`mt-1 text-xs ${
                  event.processed === true ? "text-zinc-300" : "text-zinc-400"
                }`}
                title={
                  event.processed === true
                    ? "Studio applied this event to its own tables."
                    : event.processed === false
                      ? "Studio did not apply this event to its own tables — it only acts on events PayPal confirmed, or that it fetched itself."
                      : "This event predates Studio tracking whether it applied events, and the code that stored it swallowed processing errors — so neither answer can be claimed."
                }
              >
                {event.processed === true
                  ? "Applied to Studio's data"
                  : event.processed === false
                    ? "Not applied"
                    : "Processing history unavailable"}
              </p>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
              <p className="text-xs text-zinc-400">Resource</p>
              <p className="mt-1 font-mono text-xs text-zinc-300">
                {event.resourceType}
              </p>
              <p className="font-mono text-xs text-zinc-400 truncate">
                {event.resourceId}
              </p>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
              <p className="text-xs text-zinc-400">Retries</p>
              <p
                className={`mt-1 font-mono text-xs ${event.retries > 0 ? "text-amber-400" : "text-zinc-400"}`}
              >
                {event.retries} {event.retries === 1 ? "retry" : "retries"}
              </p>
            </div>
            <div className="col-span-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2.5">
              <p className="text-xs text-zinc-400">Signature</p>
              <p
                className={`mt-1 text-xs ${verificationChip(event).className}`}
              >
                {verificationDetail(event)}
              </p>
            </div>
            {event.blockReason && (
              <div
                className={`col-span-2 rounded-lg border px-3 py-2.5 ${
                  event.status === "BLOCKED"
                    ? "border-orange-900 bg-orange-950/30"
                    : "border-red-900 bg-red-950/30"
                }`}
                data-testid="forward-rejection"
              >
                <p className="text-xs font-medium text-orange-300">
                  {event.status === "BLOCKED"
                    ? "Not forwarded to your app"
                    : "Forwarded despite failing verification"}
                </p>
                <p className="mt-1 text-xs text-orange-200/80">
                  {FORWARD_BLOCK_REASONS[event.blockReason]}
                </p>
                {event.status !== "BLOCKED" && (
                  <p className="mt-1 text-xs text-red-300">
                    Relayed because STUDIO_FORWARD_UNVERIFIED=true. Unset it to
                    restore the fail-closed default.
                  </p>
                )}
              </div>
            )}
          </div>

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
                <button
                  type="button"
                  onClick={typesCopy.copy}
                  title="Generate TypeScript interfaces for this delivery and copy them — paste into your webhook handler"
                  aria-live="polite"
                  className={`flex items-center gap-1.5 rounded border bg-zinc-900 px-2 py-1 text-xs transition-colors ${
                    typesCopy.state === "failed"
                      ? "border-amber-900/60 text-amber-300"
                      : "border-zinc-800 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <IconCopy />
                  {copyLabel(typesCopy.state, "Copy TS type")}
                </button>
                <button
                  type="button"
                  onClick={downloadFixture}
                  title="Download the exact delivery body as a JSON fixture for your test suite"
                  className="flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-400 transition-colors hover:text-zinc-200"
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
                </button>
                <button
                  type="button"
                  onClick={payloadCopy.copy}
                  aria-live="polite"
                  className={`flex items-center gap-1.5 rounded border bg-zinc-900 px-2 py-1 text-xs transition-colors ${
                    payloadCopy.state === "failed"
                      ? "border-amber-900/60 text-amber-300"
                      : "border-zinc-800 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <IconCopy />
                  {copyLabel(payloadCopy.state, "Copy JSON")}
                </button>
              </div>
            </div>
            <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-900 p-4 font-mono text-xs leading-relaxed text-zinc-300">
              {payloadJson}
            </pre>
          </section>
        </div>

        {/* Footer actions */}
        <div className="border-t border-zinc-800 px-5 py-4">
          {awaitingVerification ? (
            <>
              <button
                type="button"
                onClick={() => void reverify()}
                disabled={reverifyState === "pending"}
                data-testid="reverify-button"
                className={`flex w-full items-center justify-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium transition-colors disabled:cursor-wait disabled:opacity-60 ${
                  reverifyState === "success"
                    ? "border border-green-800 bg-green-950 text-green-400"
                    : reverifyState === "error"
                      ? "border border-red-800 bg-red-950 text-red-400"
                      : "border border-amber-800 bg-amber-950/60 text-amber-300 hover:bg-amber-900/50"
                }`}
              >
                <IconShield />
                {reverifyState === "pending"
                  ? "Asking PayPal…"
                  : "Re-verify signature"}
              </button>
              <p className="mt-2 text-center text-xs text-zinc-400">
                {reverifyMessage ||
                  "Asks PayPal's verify-webhook-signature about this delivery again. Forwarding stays off until PayPal answers — a manual retry can never stand in for verification."}
              </p>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => void resend()}
                disabled={resendState === "pending" || retryRefused}
                title={
                  retryRefused
                    ? "Studio refused to forward this delivery because it failed signature verification. Retrying cannot change that."
                    : undefined
                }
                className={`flex w-full items-center justify-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium transition-colors disabled:cursor-wait disabled:opacity-60 ${
                  resendState === "success"
                    ? "border border-green-800 bg-green-950 text-green-400"
                    : resendState === "error"
                      ? "border border-red-800 bg-red-950 text-red-400"
                      : "border border-zinc-700 bg-zinc-800 text-zinc-200 hover:bg-zinc-700 hover:text-zinc-50"
                }`}
              >
                <IconRefresh />
                {resendState === "success"
                  ? "Forwarded!"
                  : resendState === "error"
                    ? resendError
                    : resendState === "pending"
                      ? "Forwarding…"
                      : "Retry forward"}
              </button>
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

// ─── Status badge with tooltip ────────────────────────────────────────────────

const STATUS_TOOLTIPS: Record<WebhookDeliveryStatus, string> = {
  DELIVERED: "Studio forwarded the event and your endpoint returned 2xx.",
  FAILED: "Delivery failed — endpoint returned an error or timed out.",
  BLOCKED:
    "Studio refused to forward this delivery — it did not pass signature " +
    "verification. Stored here for inspection; your app never received it.",
  PENDING: "Received by Studio but not forwarded (no STUDIO_FORWARD_URL set).",
};

function StatusCell({ status }: { status: WebhookDeliveryStatus }) {
  return (
    <span className="group relative inline-block">
      <Badge status={status} />
      <span className="pointer-events-none absolute bottom-full left-1/2 mb-2 w-max max-w-52 -translate-x-1/2 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs leading-snug text-zinc-300 opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100">
        {STATUS_TOOLTIPS[status]}
      </span>
    </span>
  );
}

// ─── Add endpoint form ────────────────────────────────────────────────────────

function AddEndpointForm() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      const result = await createWebhookEndpoint(url.trim());
      if (!result.success) {
        setError(result.error ?? "Create failed");
        return;
      }
      setUrl("");
      setOpen(false);
      router.refresh();
    });
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 transition-colors hover:bg-zinc-700"
      >
        New endpoint
      </button>
    );
  }

  return (
    <form onSubmit={submit} className="flex items-start gap-2">
      <div className="flex flex-col gap-1">
        <input
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://yourapp.com/api/webhooks/paypal"
          aria-label="New endpoint URL"
          required
          autoFocus
          className="w-72 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 font-mono text-xs text-zinc-200 placeholder:text-zinc-400 outline-none transition-colors focus:border-zinc-500"
        />
        {error && (
          <p className="max-w-72 break-words text-[11px] text-red-400">
            {error}
          </p>
        )}
        <p className="text-[11px] text-zinc-400">
          Subscribes to Studio&apos;s tracked event catalogue
        </p>
      </div>
      <button
        type="submit"
        disabled={isPending}
        className="rounded border border-blue-800/60 bg-blue-950/40 px-3 py-1.5 text-xs font-medium text-blue-400 transition-colors hover:bg-blue-900/40 disabled:cursor-wait disabled:opacity-50"
      >
        {isPending ? "Creating…" : "Create"}
      </button>
      <button
        type="button"
        onClick={() => {
          setOpen(false);
          setError(null);
        }}
        className="rounded border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 transition-colors hover:text-zinc-300"
      >
        Cancel
      </button>
    </form>
  );
}

// ─── Endpoint card with delete ────────────────────────────────────────────────

interface EndpointCardProps {
  endpoint: WebhookEndpoint;
  isActive: boolean;
  onDelete: (id: string) => Promise<DeleteWebhookResult>;
}

function EndpointCard({ endpoint, isActive, onDelete }: EndpointCardProps) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [confirming, setConfirming] = useState(false);

  if (deleted) return null;

  function handleDelete() {
    setConfirming(false);
    setError(null);
    startTransition(async () => {
      const result = await onDelete(endpoint.id);
      if (result.success) {
        setDeleted(true);
      } else {
        setError(result.error ?? "Delete failed");
      }
    });
  }

  return (
    <div
      className={`rounded-lg border bg-zinc-900 p-5 transition-opacity ${
        isPending ? "opacity-50" : ""
      } ${isActive ? "border-green-800" : "border-zinc-800"}`}
    >
      {/* Header row */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 text-zinc-500">
            <IconLink />
          </span>
          <p className="min-w-0 truncate font-mono text-sm text-zinc-200">
            {endpoint.url}
          </p>
          <CopyButton text={endpoint.url} label="Copy URL" />
        </div>

        {/* Active badge OR delete button */}
        {isActive ? (
          <span className="flex shrink-0 items-center gap-1.5 rounded border border-green-800 bg-green-950/60 px-2 py-0.5 text-xs font-medium text-green-400">
            <IconShield />
            Active tunnel
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            disabled={isPending || confirming}
            title="Delete this endpoint from PayPal"
            aria-label={`Delete webhook endpoint ${endpoint.url} from PayPal`}
            className="shrink-0 rounded p-1.5 text-zinc-500 transition-colors hover:bg-red-950 hover:text-red-400 disabled:cursor-wait disabled:opacity-50"
          >
            <IconTrash />
          </button>
        )}
      </div>

      {/* Delete confirmation — this removes a REAL endpoint from the PayPal
          app, so a stray click must never do it in one step. */}
      {confirming && (
        <div className="mt-3 rounded-md border border-red-900/50 bg-red-950/20 px-4 py-3">
          <p className="text-xs font-medium text-red-300">
            Delete this endpoint from your PayPal app? PayPal will stop
            delivering events to it. This cannot be undone from Studio.
          </p>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:bg-zinc-700"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleDelete}
              className="rounded border border-red-800 bg-red-950 px-3 py-1.5 text-xs font-medium text-red-300 transition-colors hover:bg-red-900 hover:text-red-200"
            >
              Yes, delete endpoint
            </button>
          </div>
        </div>
      )}

      {/* Event type chips */}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {endpoint.events.map((evt) => (
          <span
            key={evt}
            className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-mono text-xs text-zinc-400"
          >
            {evt}
          </span>
        ))}
      </div>

      {/* Footer */}
      <div className="mt-3 flex items-center justify-between">
        <p className="font-mono text-xs text-zinc-400">{endpoint.id}</p>
        {isActive && (
          <p className="text-xs text-zinc-400">
            Stop the tunnel to remove this endpoint.
          </p>
        )}
      </div>

      {/* Error message */}
      {error && (
        <p className="mt-2 rounded border border-red-800 bg-red-950/50 px-3 py-1.5 text-xs text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}

// ─── Main client component ────────────────────────────────────────────────────

interface Props {
  /** Server-rendered handler-coverage panel (RSC passed through as a slot). */
  coverage?: React.ReactNode;
  /** One page of events, payload-free — the drawer fetches full details. */
  events: WebhookEventSummary[];
  /** Total events across all pages. */
  total: number;
  page: number;
  pageSize: number;
  endpoints: WebhookEndpoint[];
  /**
   * Delivery stats computed server-side over the recent (≤200) events.
   * `blocked` counts deliveries Studio refused to forward — never mixed into
   * `failed`, which means "your handler didn't accept it".
   *
   * The three counts describe the feed as listed (seeded samples included);
   * `acceptanceRate` is the shared handler-acceptance metric from
   * lib/webhook-health, which counts real deliveries only.
   */
  stats: {
    delivered: number;
    failed: number;
    blocked: number;
    /** Deliveries Studio is holding until PayPal answers — not rejected. */
    heldForVerification: number;
    /** 2xx share of real forwarded deliveries; null when there are none. */
    acceptanceRate: number | null;
    /** How many real deliveries `acceptanceRate` is measured over. */
    acceptanceOf: number;
    /**
     * Seeded samples excluded from the rate. Named on screen so the tiles
     * above — which count the feed as listed — cannot read as a contradiction
     * of "no real deliveries yet".
     */
    seededSamples: number;
  };
  /** Resolved state of the fail-closed forward policy (see lib/webhook-policy). */
  forwardPolicy: {
    overrideRequested: boolean;
    overrideActive: boolean;
    overrideBlockedBy: "live-mode" | null;
  };
  activeTunnelWebhookId: string | null;
  onDeleteEndpoint: (id: string) => Promise<DeleteWebhookResult>;
  /** Event to preselect in the drawer (from ?event= deep links). */
  initialEventId?: string | null;
}

export function WebhooksClient({
  coverage,
  events,
  total,
  page,
  pageSize,
  endpoints,
  stats,
  forwardPolicy,
  activeTunnelWebhookId,
  onDeleteEndpoint,
  initialEventId = null,
}: Props) {
  const [selectedId, setSelectedId] = useState<string | null>(initialEventId);
  const closeDrawer = useCallback(() => setSelectedId(null), []);

  const {
    delivered,
    failed,
    blocked,
    heldForVerification,
    acceptanceRate,
    acceptanceOf,
    seededSamples,
  } = stats;

  return (
    <>
      <div className="flex flex-col gap-8 p-4 sm:p-6 lg:p-8">
        {/* Page header */}
        <div className="flex items-start justify-between">
          <div>
            <h1 className="text-xl font-semibold text-zinc-50">Webhooks</h1>
            <p className="mt-1 text-sm text-zinc-400">
              Registered endpoints and recent delivery events.
            </p>
          </div>
          <a
            href="https://developer.paypal.com/dashboard/applications"
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-md border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-zinc-50"
            title="Register a new endpoint in the PayPal Developer Dashboard"
          >
            Add endpoint ↗
          </a>
        </div>

        {heldForVerification > 0 && (
          <div
            role="alert"
            data-testid="verification-pending-banner"
            className="rounded-lg border border-amber-800 bg-amber-950/40 px-4 py-3"
          >
            <p className="text-sm font-medium text-amber-300">
              {heldForVerification}{" "}
              {heldForVerification === 1 ? "delivery is" : "deliveries are"}{" "}
              held awaiting signature verification.
            </p>
            <p className="mt-1 text-xs text-amber-200/80">
              Studio could not reach PayPal to check them, so it answered with a
              retryable status instead of accepting them — PayPal will deliver
              them again. Open one and choose{" "}
              <strong>Re-verify signature</strong> to ask PayPal now. Nothing is
              forwarded or applied until an answer arrives.
            </p>
          </div>
        )}

        {/* The bypass is loud on purpose: while it is on, Studio relays
            payloads it has already judged forged. */}
        {forwardPolicy.overrideActive && (
          <div
            role="alert"
            data-testid="unverified-forward-banner"
            className="rounded-lg border border-red-800 bg-red-950/40 px-4 py-3"
          >
            <p className="text-sm font-medium text-red-300">
              STUDIO_FORWARD_UNVERIFIED=true — deliveries that fail signature
              verification are being forwarded to your app.
            </p>
            <p className="mt-1 text-xs text-red-200/80">
              Development only. Forwarded rejects carry
              <code className="mx-1 font-mono">x-studio-forward-override</code>
              so your handler can still refuse them. Unset the variable and
              restart Studio to restore the fail-closed default.
            </p>
          </div>
        )}
        {forwardPolicy.overrideRequested && !forwardPolicy.overrideActive && (
          <div
            role="alert"
            data-testid="unverified-forward-refused"
            className="rounded-lg border border-amber-800 bg-amber-950/40 px-4 py-3"
          >
            <p className="text-sm font-medium text-amber-300">
              STUDIO_FORWARD_UNVERIFIED=true was ignored.
            </p>
            <p className="mt-1 text-xs text-amber-200/80">
              Studio is pointed at live PayPal, where deliveries that fail
              verification are never forwarded.
            </p>
          </div>
        )}

        {/* Stats */}
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
            <p className="text-xs text-zinc-400">Total Events</p>
            <p className="mt-2 font-mono text-2xl font-semibold text-zinc-50">
              {total}
            </p>
          </div>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
            <p className="text-xs text-zinc-400">Delivered</p>
            <p className="mt-2 font-mono text-2xl font-semibold text-green-400">
              {delivered}
            </p>
          </div>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4">
            <p className="text-xs text-zinc-400">Failed</p>
            <p
              className={`mt-2 font-mono text-2xl font-semibold ${failed > 0 ? "text-red-400" : "text-zinc-50"}`}
            >
              {failed}
            </p>
          </div>
          <div
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-5 py-4"
            title="Deliveries Studio refused to forward because they failed signature verification. Not handler failures — your app never saw them."
          >
            <p className="text-xs text-zinc-400">Blocked</p>
            <p
              className={`mt-2 font-mono text-2xl font-semibold ${blocked > 0 ? "text-orange-400" : "text-zinc-50"}`}
            >
              {blocked}
            </p>
          </div>
        </div>

        {/* Two columns from xl: the endpoints + event feed on the left, the
            handler-coverage checklist as a right rail — so the (tall)
            coverage panel no longer pushes the feed below the fold. Below
            xl they stack with the feed FIRST, for the same reason. */}
        <div className="grid grid-cols-1 gap-8 xl:grid-cols-[minmax(0,1fr)_380px]">
          <div className="flex min-w-0 flex-col gap-8">
            {/* Endpoints */}
            <section>
              <div className="mb-3 flex items-start justify-between gap-4">
                <div>
                  <h2 className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
                    Endpoints ({endpoints.length})
                  </h2>
                  {activeTunnelWebhookId && (
                    <p className="mt-1 text-xs text-zinc-400">
                      Active tunnel endpoint is protected and cannot be deleted.
                    </p>
                  )}
                </div>
                <AddEndpointForm />
              </div>
              {endpoints.length === 0 ? (
                <EmptyPanel
                  message="No endpoints registered."
                  hint="Start the tunnel to auto-register one, or add one via the PayPal Developer Dashboard."
                />
              ) : (
                <div className="space-y-3">
                  {endpoints.map((ep) => (
                    <EndpointCard
                      key={ep.id}
                      endpoint={ep}
                      isActive={ep.id === activeTunnelWebhookId}
                      onDelete={onDeleteEndpoint}
                    />
                  ))}
                </div>
              )}
            </section>

            {/* Event feed */}
            <section>
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
                  Event Feed
                </h2>
                <span
                  className="text-xs text-zinc-400"
                  title={
                    acceptanceRate === null
                      ? "Seeded sample deliveries don't count — their outcomes are fixtures. Capture an order from the Sandbox to measure your handler."
                      : `Share of the ${acceptanceOf} real ${acceptanceOf === 1 ? "delivery" : "deliveries"} Studio forwarded that your handler answered 2xx. Seeded samples excluded.`
                  }
                >
                  {acceptanceRate === null
                    ? seededSamples > 0
                      ? `${NO_REAL_DELIVERIES} · ${seededSamples} seeded ${seededSamples === 1 ? "sample" : "samples"}`
                      : NO_REAL_DELIVERIES
                    : `${acceptanceRate}% handler acceptance · last ${acceptanceOf} real ${
                        acceptanceOf === 1 ? "delivery" : "deliveries"
                      }`}
                </span>
              </div>
              <div className="rounded-lg border border-zinc-800 bg-zinc-900">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[44rem] text-sm">
                    <thead>
                      <tr className="border-b border-zinc-800">
                        <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                          Event type
                        </th>
                        <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                          Resource ID
                        </th>
                        <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                          Status
                        </th>
                        <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                          Retries
                        </th>
                        <th className="px-5 py-3.5 text-left font-medium text-zinc-400">
                          Timestamp
                        </th>
                        <th className="px-5 py-3.5 text-left font-medium text-zinc-400" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800">
                      {events.length === 0 && (
                        <EmptyRow
                          colSpan={6}
                          message="No events received yet."
                          hint="Start the tunnel or fire a test event from the Sandbox page."
                        />
                      )}
                      {events.map((event) => (
                        <tr
                          key={event.id}
                          role="button"
                          tabIndex={0}
                          aria-label={`Inspect ${event.type} event ${event.id}`}
                          className="cursor-pointer transition-colors hover:bg-zinc-800/60 focus-visible:bg-zinc-800/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500"
                          onClick={() => setSelectedId(event.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setSelectedId(event.id);
                            }
                          }}
                        >
                          <td className="px-5 py-4">
                            <span className="font-mono text-xs font-medium text-zinc-300">
                              {event.type}
                            </span>
                            {event.verification === "failed" && (
                              <span
                                className="ml-2 rounded border border-red-900 bg-red-950/40 px-1.5 py-0.5 text-[10px] font-medium text-red-400"
                                title="The signature did not verify — this payload is forged or was modified in transit."
                              >
                                invalid signature
                              </span>
                            )}
                            {event.verification === "verification-pending" && (
                              <span
                                className="ml-2 rounded border border-amber-900 bg-amber-950/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-400"
                                title="Studio could not reach PayPal to verify this delivery. It is held, not rejected — re-verify it from the drawer."
                              >
                                verification pending
                              </span>
                            )}
                            {event.status === "BLOCKED" && (
                              <span
                                className="ml-2 rounded border border-orange-900 bg-orange-950/40 px-1.5 py-0.5 text-[10px] font-medium text-orange-400"
                                title="Studio did not forward this delivery to your app."
                              >
                                not forwarded
                              </span>
                            )}
                            {event.verification === "polled" && (
                              <span
                                className="ml-2 rounded border border-orange-900 bg-orange-950/40 px-1.5 py-0.5 text-[10px] font-medium text-orange-400"
                                title="Fetched from PayPal's webhook-events API (poll mode) — authentic by provenance, but no delivery signature exists."
                              >
                                polled
                              </span>
                            )}
                            {event.verification === "unverified" &&
                              !isSyntheticEvent(event.id) && (
                                <span
                                  className="ml-2 rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400"
                                  title="Signature not checked — Studio needs credentials and an active tunnel-registered webhook to verify."
                                >
                                  unverified
                                </span>
                              )}
                          </td>
                          <td className="px-5 py-4">
                            <span className="font-mono text-xs text-zinc-400">
                              {event.resourceId}
                            </span>
                          </td>
                          <td className="px-5 py-4">
                            <StatusCell status={event.status} />
                          </td>
                          <td className="px-5 py-4">
                            <span
                              className={`font-mono text-xs ${event.retries > 0 ? "text-amber-400" : "text-zinc-400"}`}
                            >
                              {event.retries}
                            </span>
                          </td>
                          <td className="px-5 py-4 text-xs text-zinc-400">
                            {fmtTimeWithSeconds(event.timestamp)}
                          </td>
                          <td className="px-5 py-4">
                            <span className="text-xs text-zinc-400 group-hover:text-zinc-400">
                              <IconChevron open={false} />
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Pagination
                  page={page}
                  pageSize={pageSize}
                  total={total}
                  basePath="/dashboard/webhooks"
                  label="events"
                  hint="click an event to inspect payload and delivery history"
                />
              </div>
            </section>
          </div>

          {/* Handler coverage (server-rendered slot) — the right rail */}
          <div className="min-w-0">{coverage}</div>
        </div>
      </div>

      {/* Drawer */}
      {selectedId && (
        <EventDrawer
          eventId={selectedId}
          onClose={closeDrawer}
          overrideActive={forwardPolicy.overrideActive}
        />
      )}
    </>
  );
}
