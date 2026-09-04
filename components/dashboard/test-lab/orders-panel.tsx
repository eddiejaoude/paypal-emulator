"use client";

/**
 * The Orders v2 panel: create an order, then capture it — or authorize it and
 * capture/void the authorization. Three steps, one panel, because step 2 and 3
 * only mean anything against the order step 1 created.
 */

import React, { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { MUTATIONS_BLOCKED_REASON } from "@/lib/test-lab";
import {
  sandboxCreateOrder,
  sandboxCaptureOrder,
  sandboxAuthorizeOrder,
  sandboxCaptureAuthorization,
  sandboxVoidAuthorization,
  type SandboxResult,
} from "@/app/actions/sandbox";
import {
  Label,
  SubmitButton,
  SandboxSection,
} from "@/components/dashboard/test-lab/section";
import {
  ConfirmPrompt,
  LockedNotice,
  useLiveConfirm,
  type WriteGate,
} from "@/components/dashboard/test-lab/live-gate";
import type { Report } from "@/components/dashboard/test-lab/response-console";
import { isSafeHttpUrl } from "@/components/dashboard/test-lab/safe-url";

export function OrdersSection({
  report,
  gate,
}: {
  report: Report;
  gate: WriteGate;
}) {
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
                <Button
                  variant="primary"
                  size="lg"
                  onClick={() => runAuthorizationAction("capture")}
                  disabled={authPending || !authorizationId || gate.blocked}
                  title={gate.blocked ? MUTATIONS_BLOCKED_REASON : undefined}
                  className="font-medium"
                >
                  {authPending ? "Working…" : "Capture authorization"}
                </Button>
                <Button
                  size="lg"
                  onClick={() => runAuthorizationAction("void")}
                  disabled={authPending || !authorizationId || gate.blocked}
                  title={
                    gate.blocked
                      ? MUTATIONS_BLOCKED_REASON
                      : "Release the reserved funds without charging"
                  }
                  className="font-medium"
                >
                  Void authorization
                </Button>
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
