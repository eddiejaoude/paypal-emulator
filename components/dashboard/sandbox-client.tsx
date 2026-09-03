"use client";

import React, { useEffect, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { orderIntent } from "@/types";
import type {
  BillingPlan,
  WebhookEndpoint,
  PaymentRecord,
  Subscriber,
} from "@/types";
import type { SandboxResult, SandboxResource } from "@/app/actions/sandbox";
import type { SimulatableEvent } from "@/app/dashboard/sandbox/page";
import { JourneysSection } from "@/components/dashboard/journeys";
import { IconChevron } from "@/components/ui/icons";
import { BTN, BTN_DANGER } from "@/components/ui/button-styles";
import {
  MUTATIONS_BLOCKED_REASON,
  TEST_LAB_TARGET_LABELS,
  type TestLabTarget,
} from "@/lib/test-lab";
import {
  sandboxCreateOrder,
  sandboxCaptureOrder,
  sandboxAuthorizeOrder,
  sandboxCaptureAuthorization,
  sandboxVoidAuthorization,
  sandboxCreateSubscription,
  sandboxSimulateWebhook,
  sandboxFireMockWebhook,
} from "@/app/actions/sandbox";

// ─── Types ────────────────────────────────────────────────────────────────────

interface Props {
  plans: BillingPlan[];
  endpoints: WebhookEndpoint[];
  events: readonly SimulatableEvent[];
  forwardUrl: string;
  payments: PaymentRecord[];
  subscribers: Subscriber[];
  /**
   * Where these forms point, resolved on the SERVER (lib/test-lab.ts) and
   * handed down. Never recomputed here: a browser-derived target would be a
   * label with nothing behind it.
   */
  target: TestLabTarget;
  /** The server's STUDIO_ALLOW_LIVE answer. Also never re-derived here. */
  liveWritesAllowed: boolean;
  /** Preselect this event type in the webhook simulator (?simulate= links). */
  initialEventType?: string;
  /**
   * Static lookup tables rendered by the page (server): magic amounts and
   * idempotency offline, test cards and rejection triggers on real sandbox.
   * They live behind the collapsed Reference row so ~700px of documentation
   * cannot push the forms off the screen.
   */
  reference?: React.ReactNode;
  /** One line naming what the Reference row holds, for its summary. */
  referenceSummary?: string;
}

/** The last call the page made, whichever section fired it. */
interface ConsoleEntry {
  /** Section that fired it — the console is shared, so it has to say. */
  from: string;
  result: SandboxResult;
}

/** Hands a section's result to the one shared console. */
type Report = (result: SandboxResult) => void;

interface NavItem {
  id: string;
  label: string;
}

const REFERENCE_ID = "sandbox-reference";

// ─── Resource picker helpers ──────────────────────────────────────────────────

/** Payment events use a payment resource; subscription events use a subscription. */
function getResourceCategory(eventType: string): "order" | "subscription" {
  return eventType.startsWith("BILLING.SUBSCRIPTION.")
    ? "subscription"
    : "order";
}

interface ResourceOption {
  value: string; // resource id
  label: string; // display label in the select
  data: SandboxResource;
}

function buildResourceOptions(
  category: "order" | "subscription",
  payments: PaymentRecord[],
  subscribers: Subscriber[],
): ResourceOption[] {
  if (category === "order") {
    return payments.map(
      (p): ResourceOption => ({
        value: p.id,
        label: `…${p.id.slice(-10)}  ·  ${p.customer.length > 28 ? p.customer.slice(0, 28) + "…" : p.customer}  ·  ${p.currency} ${p.amount.toFixed(2)}`,
        data: {
          id: p.id,
          type: "order",
          // Only an Orders v2 order carries an intent — a reporting row
          // leaves it unset rather than claiming CAPTURE.
          intent: orderIntent(p),
          amount: p.amount,
          currency: p.currency,
          customer: p.customer,
          status: p.status,
        },
      }),
    );
  }

  return subscribers.map(
    (s): ResourceOption => ({
      value: s.id,
      label: `…${s.id.slice(-10)}  ·  ${s.email.length > 28 ? s.email.slice(0, 28) + "…" : s.email}  ·  ${s.planName}`,
      data: {
        id: s.id,
        type: "subscription",
        amount: s.amount,
        currency: s.currency,
        customer: s.email,
        planId: s.planId,
        planName: s.planName,
        status: s.status,
      },
    }),
  );
}

/**
 * Only ever link out to http(s) URLs. approveUrl comes from an API response
 * (links[rel=approve]) — self-generated or PayPal's today, but guard the
 * scheme so a future data path can never smuggle javascript: into an href.
 */
function isSafeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

// ─── Shared UI pieces ─────────────────────────────────────────────────────────

function Label({
  htmlFor,
  children,
}: {
  htmlFor: string;
  children: React.ReactNode;
}) {
  return (
    <label
      htmlFor={htmlFor}
      className="block text-xs font-medium text-zinc-400"
    >
      {children}
    </label>
  );
}

function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`mt-1 w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-2 font-mono text-sm text-zinc-100 placeholder:text-zinc-400 outline-none transition-colors focus:border-zinc-500 focus:ring-0 ${props.className ?? ""}`}
    />
  );
}

function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={`mt-1 w-full rounded border border-zinc-700 bg-zinc-800 px-3 py-2 font-mono text-sm text-zinc-100 outline-none transition-colors focus:border-zinc-500 ${props.className ?? ""}`}
    />
  );
}

function SubmitButton({
  pending,
  label,
  pendingLabel,
  locked,
}: {
  pending: boolean;
  label: string;
  pendingLabel: string;
  /** Live target without the write opt-in — the control cannot be pressed. */
  locked?: boolean;
}) {
  return (
    <button
      type="submit"
      disabled={pending || locked}
      title={locked ? MUTATIONS_BLOCKED_REASON : undefined}
      className={`flex items-center gap-2 rounded border border-blue-800/60 bg-blue-950/40 px-4 py-2 text-sm font-medium text-blue-400 transition-colors hover:bg-blue-900/40 disabled:opacity-50 ${locked ? "disabled:cursor-not-allowed disabled:hover:bg-blue-950/40" : "disabled:cursor-wait"}`}
    >
      {pending && (
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden
          className="animate-spin"
        >
          <path
            d="M14 8A6 6 0 1 1 8 2"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M8 2l2.5 2.5L8 7"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {pending ? pendingLabel : label}
    </button>
  );
}

// ─── The live-write gate ──────────────────────────────────────────────────────

/**
 * What a section is allowed to do, computed once from the server's answer.
 *
 * Exactly one of the two can be true. `blocked` is a live target with no
 * STUDIO_ALLOW_LIVE: the server would refuse every one of these writes, so
 * the controls say so instead of failing on press. `confirmLive` is a live
 * target WITH the opt-in: the writes will go through, so each money-moving
 * one names its resource and amount and waits to be confirmed.
 */
interface WriteGate {
  blocked: boolean;
  confirmLive: boolean;
}

/** Why the controls in this section are disabled, said once per section. */
function LockedNotice() {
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
function useLiveConfirm(active: boolean) {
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
function ConfirmPrompt({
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
        <button
          type="button"
          ref={cancelRef}
          onClick={onDismiss}
          className={BTN}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => {
            pending.run();
            onDismiss();
          }}
          className={BTN_DANGER}
        >
          Yes — do it on live PayPal
        </button>
      </div>
    </div>
  );
}

/** Per-target chip paint, matched to the page's target card. */
const CHIP_TONE: Record<TestLabTarget, string> = {
  emulator: "border-violet-900/50 bg-violet-950/30 text-violet-400",
  sandbox: "border-amber-900/50 bg-amber-950/30 text-amber-400",
  live: "border-red-900/50 bg-red-950/30 text-red-400",
};

/**
 * The target, next to the console that shows what it answered. The page names
 * it once at the top too; this is the copy that is still on screen when the
 * developer has scrolled to a form and is about to press something.
 */
function TargetChip({ target }: { target: TestLabTarget }) {
  return (
    <span
      data-testid="console-target"
      className={`flex-shrink-0 rounded border px-2 py-0.5 text-[10px] font-medium ${CHIP_TONE[target]}`}
    >
      {TEST_LAB_TARGET_LABELS[target]}
    </span>
  );
}

// ─── Response console ─────────────────────────────────────────────────────────

/**
 * The page's single response panel. Every section reports into it, so the last
 * call is on screen whichever form fired it — instead of four per-section
 * panels sitting dead until their own form runs.
 *
 * Sticky beside the forms on wide screens; scrolled into view on narrow ones,
 * where it sits above them.
 */
function ResponseConsole({
  entry,
  target,
}: {
  entry: ConsoleEntry | null;
  target: TestLabTarget;
}) {
  const [reqOpen, setReqOpen] = useState(false);
  const ref = useRef<HTMLElement>(null);

  // A response that lands off-screen is a response the developer misses.
  // No-op where the console is already sticky and visible.
  useEffect(() => {
    if (entry) ref.current?.scrollIntoView({ block: "nearest" });
  }, [entry]);

  const result = entry?.result ?? null;

  // 204 is a success PayPal answers with for void — labelling it "Error"
  // (the old fallback) contradicted the green status and the response body.
  const statusText = !result
    ? ""
    : result.statusCode
      ? `${result.statusCode} ${result.statusCode === 201 ? "Created" : result.statusCode === 202 ? "Accepted" : result.statusCode === 204 ? "No Content" : result.statusCode === 200 ? "OK" : "Error"}`
      : result.success
        ? "OK"
        : "Error";

  return (
    <section
      ref={ref}
      aria-labelledby="sandbox-console-title"
      aria-live="polite"
      className="scroll-mt-6 rounded-lg border border-zinc-800 bg-zinc-950 text-xs"
    >
      <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <h2
            id="sandbox-console-title"
            className="text-[10px] font-semibold uppercase tracking-widest text-zinc-400"
          >
            Response
          </h2>
          <TargetChip target={target} />
        </div>
        {entry && (
          <span className="truncate text-[11px] text-zinc-400">
            {entry.from}
          </span>
        )}
      </div>

      {!result ? (
        <p className="px-4 py-3 text-xs text-zinc-400">
          Response will appear here
        </p>
      ) : (
        <>
          {/* Endpoint + status bar */}
          <div className="flex items-center justify-between gap-3 border-b border-zinc-800 px-4 py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <span className="flex-shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-zinc-300">
                {result.method}
              </span>
              <span className="truncate font-mono text-zinc-400">
                {result.endpoint}
              </span>
            </div>
            <span
              className={`flex-shrink-0 font-mono font-semibold ${result.success ? "text-green-400" : "text-red-400"}`}
            >
              {statusText}
            </span>
          </div>

          {/* Meta chips (orderId, approveUrl, etc.) */}
          {result.meta && Object.entries(result.meta).length > 0 && (
            <div className="flex flex-wrap gap-2 border-b border-zinc-800 px-4 py-2.5">
              {Object.entries(result.meta).map(([k, v]) => (
                <div
                  key={k}
                  className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-900 px-2 py-1"
                >
                  <span className="text-zinc-400">{k}:</span>
                  {k === "approveUrl" && isSafeHttpUrl(v) ? (
                    <a
                      href={v}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="max-w-[240px] truncate font-mono text-blue-400 underline underline-offset-2 hover:text-blue-300"
                    >
                      Open approval page ↗
                    </a>
                  ) : k === "orderId" ? (
                    <Link
                      href={`/dashboard/payments/${v}`}
                      className="font-mono text-blue-400 underline underline-offset-2 hover:text-blue-300"
                    >
                      {v} →
                    </Link>
                  ) : k === "subscriptionId" ? (
                    <Link
                      href={`/dashboard/subscriptions#${v}`}
                      className="font-mono text-blue-400 underline underline-offset-2 hover:text-blue-300"
                    >
                      {v} →
                    </Link>
                  ) : (
                    <span className="font-mono text-zinc-200">{v}</span>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Error */}
          {result.error && (
            <div className="border-b border-zinc-800 bg-red-950/20 px-4 py-3">
              <p className="font-mono text-red-400">{result.error}</p>
            </div>
          )}

          {/* Request (collapsible) */}
          {result.requestBody != null && (
            <div className="border-b border-zinc-800">
              <button
                type="button"
                onClick={() => setReqOpen((o) => !o)}
                className="flex w-full items-center justify-between px-4 py-2 text-zinc-400 hover:text-zinc-400"
              >
                <span>Request body</span>
                <span className="font-mono">{reqOpen ? "−" : "+"}</span>
              </button>
              {reqOpen && (
                <pre className="overflow-x-auto px-4 pb-3 font-mono text-zinc-400">
                  {JSON.stringify(result.requestBody, null, 2)}
                </pre>
              )}
            </div>
          )}

          {/* Response — any JSON shape the API answers with */}
          {result.responseBody != null && (
            <pre className="max-h-[50vh] overflow-auto px-4 py-3 font-mono text-zinc-300 leading-relaxed">
              {JSON.stringify(result.responseBody, null, 2)}
            </pre>
          )}
        </>
      )}
    </section>
  );
}

// ─── In-page navigation ───────────────────────────────────────────────────────

/**
 * Which section the reader is looking at, tracked against a thin reading line
 * a quarter of the way down the viewport: whichever section crosses it is the
 * current one. A band instead of a line hands the highlight to whatever has
 * four pixels left on screen above the section actually being read; when
 * nothing crosses (a gap between sections) the last answer stands.
 *
 * `ids` is in DOM order, and the observer only reports what CHANGED, so the
 * crossing set is kept rather than recomputed from each callback.
 */
function useActiveSection(ids: string[]): string {
  const key = ids.join(",");
  const [active, setActive] = useState(ids[0] ?? "");

  useEffect(() => {
    const order = key ? key.split(",") : [];
    const elements = order
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => el !== null);
    if (elements.length === 0) return;

    const crossing = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) crossing.add(entry.target.id);
          else crossing.delete(entry.target.id);
        }
        const current = order.find((id) => crossing.has(id));
        if (current) setActive(current);
      },
      { rootMargin: "-25% 0px -74% 0px" },
    );
    for (const el of elements) observer.observe(el);
    return () => observer.disconnect();
  }, [key]);

  return active;
}

function SectionRail({
  items,
  activeId,
  onNavigate,
}: {
  items: NavItem[];
  activeId: string;
  onNavigate: (id: string) => void;
}) {
  return (
    <nav aria-label="Test Lab sections" className="min-w-0">
      <p className="mb-2 hidden text-[10px] font-semibold uppercase tracking-widest text-zinc-400 lg:block">
        On this page
      </p>
      <ul className="flex gap-1.5 overflow-x-auto pb-1 lg:flex-col lg:gap-0.5 lg:overflow-visible lg:pb-0">
        {items.map((item) => {
          const active = item.id === activeId;
          return (
            <li key={item.id} className="flex-shrink-0">
              <a
                href={`#${item.id}`}
                onClick={() => onNavigate(item.id)}
                aria-current={active ? "location" : undefined}
                className={`block whitespace-nowrap rounded border px-2.5 py-1.5 text-xs transition-colors lg:whitespace-normal ${
                  active
                    ? "border-zinc-700 bg-zinc-800 text-zinc-100"
                    : "border-transparent text-zinc-400 hover:bg-zinc-800/60 hover:text-zinc-200"
                }`}
              >
                {item.label}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

// ─── Section wrapper ──────────────────────────────────────────────────────────

function SandboxSection({
  id,
  title,
  description,
  children,
}: {
  id: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      className="scroll-mt-6 rounded-lg border border-zinc-800 bg-zinc-900"
    >
      <div className="border-b border-zinc-800 px-5 py-4">
        <h2 className="text-sm font-semibold text-zinc-100">{title}</h2>
        <p className="mt-0.5 text-xs text-zinc-400">{description}</p>
      </div>
      <div className="flex flex-col gap-4 p-5">{children}</div>
    </section>
  );
}

// ─── Orders section ───────────────────────────────────────────────────────────

function OrdersSection({ report, gate }: { report: Report; gate: WriteGate }) {
  const router = useRouter();
  const [createResult, setCreateResult] = useState<SandboxResult | null>(null);
  const [captureResult, setCaptureResult] = useState<SandboxResult | null>(
    null,
  );
  const [captureOrderId, setCaptureOrderId] = useState("");
  const [authorizationId, setAuthorizationId] = useState("");

  const [amount, setAmount] = useState("10.00");
  const [currency, setCurrency] = useState("USD");
  const [intent, setIntent] = useState<"CAPTURE" | "AUTHORIZE">("CAPTURE");
  // The intent of the LAST CREATED order — step 2 follows the order that
  // exists, not whatever the intent select currently shows.
  const [createdIntent, setCreatedIntent] = useState<"CAPTURE" | "AUTHORIZE">(
    "CAPTURE",
  );

  const [createPending, startCreate] = useTransition();
  const [capturePending, startCapture] = useTransition();
  const [authPending, startAuth] = useTransition();

  const confirm = useLiveConfirm(gate.confirmLive);

  function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    confirm.request(
      `Create a real ${currency} ${amount} order (intent ${intent}) on your live PayPal account?`,
      () =>
        startCreate(async () => {
          const res = await sandboxCreateOrder(amount, currency, intent);
          setCreateResult(res);
          report(res);
          // Auto-fill the order ID for the next step
          if (res.success && res.meta?.orderId) {
            setCaptureOrderId(res.meta.orderId);
            setCreatedIntent(intent);
            setAuthorizationId("");
            setCaptureResult(null);
          }
          if (res.success) router.refresh();
        }),
    );
  }

  function handleCapture(e: React.FormEvent) {
    e.preventDefault();
    confirm.request(
      `Capture order ${captureOrderId} on your live PayPal account? This charges the buyer for real.`,
      () =>
        startCapture(async () => {
          const res = await sandboxCaptureOrder(captureOrderId);
          setCaptureResult(res);
          report(res);
          if (res.success) router.refresh();
        }),
    );
  }

  function handleAuthorize(e: React.FormEvent) {
    e.preventDefault();
    confirm.request(
      `Authorize order ${captureOrderId} on your live PayPal account? This reserves the buyer's funds for real.`,
      () =>
        startCapture(async () => {
          const res = await sandboxAuthorizeOrder(captureOrderId);
          setCaptureResult(res);
          report(res);
          if (res.success && res.meta?.authorizationId) {
            setAuthorizationId(res.meta.authorizationId);
          }
          if (res.success) router.refresh();
        }),
    );
  }

  function runAuthorizationAction(action: "capture" | "void") {
    confirm.request(
      action === "capture"
        ? `Capture authorization ${authorizationId} on your live PayPal account? This moves the reserved funds for real.`
        : `Void authorization ${authorizationId} on your live PayPal account? This releases the reserved funds for real.`,
      () =>
        startAuth(async () => {
          const res =
            action === "capture"
              ? await sandboxCaptureAuthorization(authorizationId)
              : await sandboxVoidAuthorization(authorizationId);
          report(res);
          if (res.success) router.refresh();
        }),
    );
  }

  return (
    <SandboxSection
      id="orders"
      title="Orders"
      description="Create and capture payments via the Orders v2 API. CAPTURE charges on approval; AUTHORIZE reserves funds to capture or void later."
    >
      {/* Step 1: Create */}
      <div>
        <p className="mb-3 text-[10px] font-semibold uppercase tracking-widest text-zinc-400">
          Step 1 — Create order
        </p>
        <form onSubmit={handleCreate} className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="sandbox-amount">Amount</Label>
              <Input
                id="sandbox-amount"
                type="text"
                inputMode="decimal"
                pattern="[0-9]+([.][0-9]{1,2})?"
                title="A positive amount like 10.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="10.00"
                required
              />
            </div>
            <div>
              <Label htmlFor="sandbox-currency">Currency</Label>
              <Select
                id="sandbox-currency"
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
              >
                {["USD", "EUR", "GBP", "CAD", "AUD"].map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          <div>
            <Label htmlFor="sandbox-intent">Intent</Label>
            <Select
              id="sandbox-intent"
              value={intent}
              onChange={(e) =>
                setIntent(e.target.value as "CAPTURE" | "AUTHORIZE")
              }
            >
              <option value="CAPTURE">
                CAPTURE — charge immediately on approval
              </option>
              <option value="AUTHORIZE">
                AUTHORIZE — reserve funds, capture later
              </option>
            </Select>
          </div>
          <div>
            <SubmitButton
              pending={createPending}
              label="POST /v2/checkout/orders"
              pendingLabel="Creating order…"
              locked={gate.blocked}
            />
            {createResult?.success &&
              createResult.meta?.approveUrl &&
              isSafeHttpUrl(createResult.meta.approveUrl) && (
                <p className="mt-2 text-xs text-zinc-400">
                  Order created. Have your sandbox buyer{" "}
                  <a
                    href={createResult.meta.approveUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
                  >
                    approve it
                  </a>{" "}
                  then continue below.
                </p>
              )}
          </div>
        </form>
      </div>

      {/* Divider */}
      <div className="border-t border-zinc-800/60" />

      {/* Step 2: Capture (CAPTURE intent) or Authorize (AUTHORIZE intent) */}
      <div>
        <p className="mb-3 text-[10px] font-semibold uppercase tracking-widest text-zinc-400">
          {createdIntent === "AUTHORIZE"
            ? "Step 2 — Authorize order"
            : "Step 2 — Capture order"}
        </p>
        <form
          onSubmit={
            createdIntent === "AUTHORIZE" ? handleAuthorize : handleCapture
          }
          className="flex flex-col gap-3"
        >
          <div>
            <Label htmlFor="sandbox-capture-id">Order ID</Label>
            {/* A hint, never a plausible id: the old placeholder read like a
                real order and invited capturing something that never existed. */}
            <Input
              id="sandbox-capture-id"
              type="text"
              value={captureOrderId}
              onChange={(e) => setCaptureOrderId(e.target.value)}
              placeholder="Order ID from step 1"
              required
            />
          </div>
          <SubmitButton
            pending={capturePending}
            label={
              createdIntent === "AUTHORIZE"
                ? "POST /v2/checkout/orders/{id}/authorize"
                : "POST /v2/checkout/orders/{id}/capture"
            }
            pendingLabel={
              createdIntent === "AUTHORIZE" ? "Authorizing…" : "Capturing…"
            }
            locked={gate.blocked}
          />
        </form>
        {captureResult && !captureResult.success && (
          <p className="mt-2 text-xs text-amber-500">
            {captureResult.statusCode === 422
              ? "The order must be in APPROVED status. Make sure your sandbox buyer has approved the order first."
              : "The call failed — see the response for details."}
          </p>
        )}
      </div>

      {/* Step 3: Capture or void the authorization (AUTHORIZE intent only) */}
      {createdIntent === "AUTHORIZE" && (
        <>
          <div className="border-t border-zinc-800/60" />
          <div>
            <p className="mb-3 text-[10px] font-semibold uppercase tracking-widest text-zinc-400">
              Step 3 — Capture or void the authorization
            </p>
            <div className="flex flex-col gap-3">
              <div>
                <Label htmlFor="sandbox-auth-id">Authorization ID</Label>
                <Input
                  id="sandbox-auth-id"
                  type="text"
                  value={authorizationId}
                  onChange={(e) => setAuthorizationId(e.target.value)}
                  placeholder="Authorization ID from step 2"
                  required
                />
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => runAuthorizationAction("capture")}
                  disabled={authPending || !authorizationId || gate.blocked}
                  title={gate.blocked ? MUTATIONS_BLOCKED_REASON : undefined}
                  className="flex items-center gap-2 rounded border border-blue-800/60 bg-blue-950/40 px-4 py-2 text-sm font-medium text-blue-400 transition-colors hover:bg-blue-900/40 disabled:opacity-50"
                >
                  {authPending ? "Working…" : "Capture authorization"}
                </button>
                <button
                  type="button"
                  onClick={() => runAuthorizationAction("void")}
                  disabled={authPending || !authorizationId || gate.blocked}
                  title={
                    gate.blocked
                      ? MUTATIONS_BLOCKED_REASON
                      : "Release the reserved funds without charging"
                  }
                  className="flex items-center gap-2 rounded border border-zinc-700 bg-zinc-800/60 px-4 py-2 text-sm font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-50"
                >
                  Void authorization
                </button>
              </div>
              <p className="text-[11px] text-zinc-400">
                Capture moves the reserved funds (fires
                PAYMENT.CAPTURE.COMPLETED); void releases them (fires
                PAYMENT.AUTHORIZATION.VOIDED).
              </p>
            </div>
          </div>
        </>
      )}
      {gate.blocked && <LockedNotice />}
      {confirm.pending && (
        <ConfirmPrompt pending={confirm.pending} onDismiss={confirm.dismiss} />
      )}
    </SandboxSection>
  );
}

// ─── Subscriptions section ────────────────────────────────────────────────────

function SubscriptionsSection({
  plans,
  report,
  gate,
}: {
  plans: BillingPlan[];
  report: Report;
  gate: WriteGate;
}) {
  const router = useRouter();
  const [result, setResult] = useState<SandboxResult | null>(null);
  const [planId, setPlanId] = useState(plans[0]?.id ?? "");
  const [email, setEmail] = useState("sb-buyer@personal.example.com");
  const [givenName, setGivenName] = useState("Test");
  const [surname, setSurname] = useState("Buyer");

  const [pending, startTransition] = useTransition();

  const confirm = useLiveConfirm(gate.confirmLive);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const plan = plans.find((p) => p.id === planId);
    const priced = plan
      ? `${plan.name} — ${plan.currency} ${plan.price.toFixed(2)} every ${plan.intervalCount} ${plan.interval.toLowerCase()}`
      : planId;
    confirm.request(
      `Subscribe ${email} to ${priced} on your live PayPal account? This bills them for real once they approve.`,
      () =>
        startTransition(async () => {
          const res = await sandboxCreateSubscription(
            planId,
            email,
            givenName,
            surname,
          );
          setResult(res);
          report(res);
          if (res.success) router.refresh();
        }),
    );
  }

  if (plans.length === 0) {
    return (
      <section
        id="subscriptions"
        className="scroll-mt-6 rounded-lg border border-zinc-800 bg-zinc-900"
      >
        <div className="border-b border-zinc-800 px-5 py-4">
          <h2 className="text-sm font-semibold text-zinc-100">Subscriptions</h2>
          <p className="mt-0.5 text-xs text-zinc-400">
            Create a subscription against an existing billing plan.
          </p>
        </div>
        <div className="flex items-center gap-3 px-5 py-6">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
          <p className="text-xs text-zinc-400">
            No active billing plans found. Sync your PayPal data first, or
            create a plan in the{" "}
            <a
              href="https://developer.paypal.com/dashboard/"
              target="_blank"
              rel="noopener noreferrer"
              className="text-zinc-400 underline underline-offset-2 hover:text-zinc-200"
            >
              PayPal Developer Dashboard
            </a>
            .
          </p>
        </div>
      </section>
    );
  }

  return (
    <SandboxSection
      id="subscriptions"
      title="Subscriptions"
      description="Create a subscription against a billing plan. Buyer approval is required before activation."
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        <div>
          <Label htmlFor="sandbox-plan">Billing plan</Label>
          <Select
            id="sandbox-plan"
            value={planId}
            onChange={(e) => setPlanId(e.target.value)}
          >
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} — {p.id}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="sandbox-sub-email">Subscriber email</Label>
          <Input
            id="sandbox-sub-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="sandbox-given-name">First name</Label>
            <Input
              id="sandbox-given-name"
              value={givenName}
              onChange={(e) => setGivenName(e.target.value)}
              required
            />
          </div>
          <div>
            <Label htmlFor="sandbox-surname">Last name</Label>
            <Input
              id="sandbox-surname"
              value={surname}
              onChange={(e) => setSurname(e.target.value)}
              required
            />
          </div>
        </div>
        <div>
          <SubmitButton
            pending={pending}
            label="POST /v1/billing/subscriptions"
            pendingLabel="Creating subscription…"
            locked={gate.blocked}
          />
          {result?.success &&
            result.meta?.approveUrl &&
            isSafeHttpUrl(result.meta.approveUrl) && (
              <p className="mt-2 text-xs text-zinc-400">
                Subscription created. Have your sandbox buyer{" "}
                <a
                  href={result.meta.approveUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
                >
                  approve it
                </a>{" "}
                to activate.
              </p>
            )}
        </div>
      </form>
      {gate.blocked && <LockedNotice />}
      {confirm.pending && (
        <ConfirmPrompt pending={confirm.pending} onDismiss={confirm.dismiss} />
      )}
    </SandboxSection>
  );
}

// ─── Webhook simulator section ────────────────────────────────────────────────

function WebhookSection({
  events,
  forwardUrl,
  payments,
  subscribers,
  initialEventType,
  report,
  gate,
}: {
  events: readonly SimulatableEvent[];
  forwardUrl: string;
  payments: PaymentRecord[];
  subscribers: Subscriber[];
  initialEventType?: string;
  report: Report;
  gate: WriteGate;
}) {
  const [eventType, setEventType] = useState<string>(
    initialEventType ?? events[0]?.value ?? "",
  );

  const [mockPending, startMock] = useTransition();

  // Resource picker — always shown, always feeds real data into the mock payload
  const resourceCategory = getResourceCategory(eventType);
  const resourceOptions = buildResourceOptions(
    resourceCategory,
    payments,
    subscribers,
  );
  const [selectedResourceId, setSelectedResourceId] = useState<string>(
    resourceOptions[0]?.value ?? "",
  );

  const hasForward = !!forwardUrl;

  function handleEventTypeChange(newType: string) {
    setEventType(newType);
    if (getResourceCategory(newType) !== resourceCategory) {
      const newOptions = buildResourceOptions(
        getResourceCategory(newType),
        payments,
        subscribers,
      );
      setSelectedResourceId(newOptions[0]?.value ?? "");
    }
  }

  const confirm = useLiveConfirm(gate.confirmLive);

  // Direct mock POST seeded with real resource data
  function handleMockSubmit(e: React.FormEvent) {
    e.preventDefault();
    const resource = resourceOptions.find(
      (o) => o.value === selectedResourceId,
    )?.data;
    confirm.request(
      `Deliver a fabricated ${eventType} for ${resource?.id ?? "a mock resource"} to ${forwardUrl}, and move Studio's stored copy of it to match?`,
      () =>
        startMock(async () => {
          report(await sandboxFireMockWebhook(eventType, resource));
        }),
    );
  }

  return (
    <SandboxSection
      id="simulator"
      title="Webhook Simulator"
      description="Fire a test event seeded with real data from Studio — your handler gets a payload it can actually look up."
    >
      <form onSubmit={handleMockSubmit} className="flex flex-col gap-3">
        {/* Event type */}
        <div>
          <Label htmlFor="sandbox-event-type">Event type</Label>
          <Select
            id="sandbox-event-type"
            value={eventType}
            onChange={(e) => handleEventTypeChange(e.target.value)}
          >
            {events.map((ev) => (
              <option key={ev.value} value={ev.value}>
                {ev.value}
              </option>
            ))}
          </Select>
        </div>

        {/* Resource picker */}
        <div>
          <Label htmlFor="sandbox-resource">
            {resourceCategory === "order" ? "Order" : "Subscription"}{" "}
            <span className="text-zinc-400">— embedded in payload</span>
          </Label>
          {resourceOptions.length > 0 ? (
            <>
              <Select
                id="sandbox-resource"
                value={selectedResourceId}
                onChange={(e) => setSelectedResourceId(e.target.value)}
              >
                {resourceOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </Select>
              <p className="mt-1.5 text-[11px] text-zinc-400">
                Payload will include this{" "}
                {resourceCategory === "order"
                  ? "order's ID, amount, and customer email"
                  : "subscription's ID, plan ID, and subscriber email"}
                .
              </p>
            </>
          ) : (
            <div className="mt-1.5 rounded border border-zinc-800 bg-zinc-950/40 px-3 py-2.5">
              <p className="text-xs text-zinc-400">
                No {resourceCategory === "order" ? "payments" : "subscriptions"}{" "}
                in Studio yet — a mock resource ID will be used. Sync your
                PayPal data to pick a real one.
              </p>
            </div>
          )}
        </div>

        {/* Send button */}
        <div>
          <SubmitButton
            pending={mockPending}
            label="Send mock event"
            pendingLabel="Sending…"
            locked={gate.blocked}
          />
          {hasForward ? (
            <p className="mt-1.5 text-[11px] text-zinc-400">
              POSTing directly to{" "}
              <span className="font-mono">{forwardUrl}</span>
            </p>
          ) : (
            <p className="mt-1.5 text-[11px] text-amber-600">
              Set <code className="font-mono">STUDIO_FORWARD_URL</code> in your
              .env so Studio knows where to deliver this event.
            </p>
          )}
        </div>
      </form>
      {gate.blocked && (
        <>
          <LockedNotice />
          <p className="text-[11px] text-zinc-400">
            A simulated event also moves Studio&apos;s stored copy of the
            resource it names — an invented capture on a real live payment — so
            it is refused with the rest.
          </p>
        </>
      )}
      {confirm.pending && (
        <ConfirmPrompt pending={confirm.pending} onDismiss={confirm.dismiss} />
      )}
    </SandboxSection>
  );
}

// ─── Endpoint reachability section ────────────────────────────────────────────

/**
 * Asks PayPal to deliver a simulated event to a registered webhook endpoint.
 * Its own section, after the scripted scenarios: unlike the simulator above
 * it needs a registered endpoint, PayPal generates the payload, and it is the
 * page's least-used control — so it sits last rather than in the middle of the
 * tester.
 */
function EndpointPingSection({
  endpoints,
  events,
  initialEventType,
  report,
  gate,
}: {
  endpoints: WebhookEndpoint[];
  events: readonly SimulatableEvent[];
  initialEventType?: string;
  report: Report;
  gate: WriteGate;
}) {
  const [eventType, setEventType] = useState<string>(
    initialEventType ?? events[0]?.value ?? "",
  );
  const [endpointId, setEndpointId] = useState(endpoints[0]?.id ?? "");
  const [pingPending, startPing] = useTransition();

  const confirm = useLiveConfirm(gate.confirmLive);

  function handlePing(e: React.FormEvent) {
    e.preventDefault();
    const endpoint = endpoints.find((ep) => ep.id === endpointId);
    confirm.request(
      `Ask live PayPal to deliver a simulated ${eventType} to ${endpoint?.url ?? endpointId}?`,
      () =>
        startPing(async () => {
          report(await sandboxSimulateWebhook(endpointId, eventType));
        }),
    );
  }

  return (
    <SandboxSection
      id="endpoint-ping"
      title="Endpoint reachability"
      description="Ask PayPal to deliver a simulated event to your registered endpoint — verifies delivery and signature validation end-to-end. PayPal generates the payload, so resource IDs won't match Studio data."
    >
      <form onSubmit={handlePing} className="flex flex-col gap-3">
        <div>
          <Label htmlFor="sandbox-ping-event-type">Event to deliver</Label>
          <Select
            id="sandbox-ping-event-type"
            value={eventType}
            onChange={(e) => setEventType(e.target.value)}
          >
            {events.map((ev) => (
              <option key={ev.value} value={ev.value}>
                {ev.value}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="sandbox-endpoint">Registered endpoint</Label>
          <Select
            id="sandbox-endpoint"
            value={endpointId}
            onChange={(e) => setEndpointId(e.target.value)}
          >
            {endpoints.map((ep) => (
              <option key={ep.id} value={ep.id}>
                {ep.url}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <button
            type="submit"
            disabled={pingPending || gate.blocked}
            title={gate.blocked ? MUTATIONS_BLOCKED_REASON : undefined}
            className={`flex items-center gap-2 rounded border border-zinc-700 bg-zinc-800/60 px-4 py-2 text-sm font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-50 ${gate.blocked ? "disabled:cursor-not-allowed" : "disabled:cursor-wait"}`}
          >
            {pingPending && (
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden
                className="animate-spin"
              >
                <path
                  d="M14 8A6 6 0 1 1 8 2"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
                <path
                  d="M8 2l2.5 2.5L8 7"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
            {pingPending ? "Pinging…" : "Ping endpoint via PayPal →"}
          </button>
        </div>
      </form>
      {gate.blocked && <LockedNotice />}
      {confirm.pending && (
        <ConfirmPrompt pending={confirm.pending} onDismiss={confirm.dismiss} />
      )}
    </SandboxSection>
  );
}

// ─── Reference row ────────────────────────────────────────────────────────────

/**
 * The lookup tables, collapsed. Same shape as the scripted-scenarios row
 * above it: a summary line that says what is inside, one click away.
 */
function ReferenceSection({
  summary,
  open,
  onToggle,
  children,
}: {
  summary: string;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <section
      id={REFERENCE_ID}
      className="scroll-mt-6 rounded-lg border border-zinc-800 bg-zinc-900"
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls="sandbox-reference-panel"
        className="flex w-full items-center gap-3 px-5 py-4 text-left transition-colors hover:bg-zinc-800/40"
      >
        <span className="text-zinc-500">
          <IconChevron open={open} />
        </span>
        <span className="flex-1">
          <span className="block text-sm font-semibold text-zinc-100">
            Reference
          </span>
          <span className="mt-0.5 block text-xs text-zinc-400">{summary}</span>
        </span>
        <span className="flex-shrink-0 text-xs text-zinc-400">
          {open ? "Hide" : "Show"}
        </span>
      </button>
      {open && (
        <div
          id="sandbox-reference-panel"
          className="flex flex-col gap-6 border-t border-zinc-800 p-5"
        >
          {children}
        </div>
      )}
    </section>
  );
}

// ─── Root component ───────────────────────────────────────────────────────────

export function SandboxClient({
  plans,
  endpoints,
  events,
  forwardUrl,
  payments,
  subscribers,
  target,
  liveWritesAllowed,
  initialEventType,
  reference,
  referenceSummary,
}: Props) {
  // One console for the whole page: the last call, whichever section fired it.
  const [entry, setEntry] = useState<ConsoleEntry | null>(null);
  const [referenceOpen, setReferenceOpen] = useState(false);

  // Read off the server's two answers, once, and handed to every section —
  // so "can this be pressed" has one derivation on the page.
  const gate: WriteGate = {
    blocked: target === "live" && !liveWritesAllowed,
    confirmLive: target === "live" && liveWritesAllowed,
  };

  // DOM order — the rail highlights the topmost visible one.
  const nav: NavItem[] = [
    { id: "orders", label: "Orders" },
    { id: "subscriptions", label: "Subscriptions" },
    { id: "simulator", label: "Webhook simulator" },
    ...(target === "emulator"
      ? [{ id: "journeys", label: "Scripted scenarios" }]
      : []),
    ...(endpoints.length > 0
      ? [{ id: "endpoint-ping", label: "Endpoint reachability" }]
      : []),
    ...(reference ? [{ id: REFERENCE_ID, label: "Reference" }] : []),
  ];
  const activeId = useActiveSection(nav.map((item) => item.id));

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem] xl:grid-cols-[minmax(0,1fr)_26rem]">
      {/* Rail + console: one column, sticky beside the forms on wide screens.
          First in DOM so the rail is the first thing reachable on narrow ones. */}
      <aside className="order-1 flex min-w-0 flex-col gap-4 lg:order-2 lg:sticky lg:top-6 lg:self-start">
        <SectionRail
          items={nav}
          activeId={activeId}
          onNavigate={(id) => {
            // A rail link into the collapsed Reference row has to open it,
            // or the anchor lands on a closed section.
            if (id === REFERENCE_ID) setReferenceOpen(true);
          }}
        />
        <ResponseConsole entry={entry} target={target} />
      </aside>

      <div className="order-2 flex min-w-0 flex-col gap-5 lg:order-1">
        {/* The label belongs directly above Step 1 — Create order: the Payments
            page's "Test a payment →" CTA lands here and must show the form, not
            a wall of scripted scenarios. The target itself is named by the page
            and again beside the console, so it is not repeated a third time. */}
        <p className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
          API Tester
        </p>
        <OrdersSection
          gate={gate}
          report={(result) => setEntry({ from: "Orders", result })}
        />
        <SubscriptionsSection
          plans={plans}
          gate={gate}
          report={(result) => setEntry({ from: "Subscriptions", result })}
        />
        <WebhookSection
          events={events}
          forwardUrl={forwardUrl}
          payments={payments}
          subscribers={subscribers}
          initialEventType={initialEventType}
          gate={gate}
          report={(result) => setEntry({ from: "Webhook Simulator", result })}
        />
        {/* Journeys are emulator-only: they generate simulated history */}
        {target === "emulator" && (
          <div id="journeys" className="scroll-mt-6">
            <JourneysSection />
          </div>
        )}
        {/* Last: the rarely-used PayPal-side ping, which needs a registered
            endpoint to aim at. */}
        {endpoints.length > 0 && (
          <EndpointPingSection
            endpoints={endpoints}
            events={events}
            initialEventType={initialEventType}
            gate={gate}
            report={(result) =>
              setEntry({ from: "Endpoint reachability", result })
            }
          />
        )}
        {reference && (
          <ReferenceSection
            summary={referenceSummary ?? ""}
            open={referenceOpen}
            onToggle={() => setReferenceOpen((prev) => !prev)}
          >
            {reference}
          </ReferenceSection>
        )}
      </div>
    </div>
  );
}
