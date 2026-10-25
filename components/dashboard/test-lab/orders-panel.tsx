"use client";

/**
 * The Orders v2 panel: create an order, then capture it — or authorize it and
 * capture/void the authorization. Three steps, one panel, because step 2 and 3
 * only mean anything against the order step 1 created.
 */

import React, { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { Order } from "@/types";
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
import type { Report } from "@/components/dashboard/test-lab/response-console";
import { isSafeHttpUrl } from "@/components/dashboard/test-lab/safe-url";
import {
  ApproveInPlaceButton,
  SandboxApproveLink,
} from "@/components/dashboard/test-lab/buyer-approval";
import { ScenarioHandoff } from "@/components/dashboard/test-lab/scenario-handoff";
import { CREATE_ORDER_OPERATION } from "@/lib/sandbox-scenarios";
import { magicAmountExamples } from "@/lib/emulator/scenario-cents";
import type { TestLabTarget } from "@/lib/test-lab";
import { SectionLabel } from "@/components/ui/section-label";

/** The chips under Amount, from the table the emulator dispatches on. */
const MAGIC_AMOUNTS = magicAmountExamples();

export function OrdersSection({
  orders,
  report,
  target,
}: {
  orders: readonly Order[];
  report: Report;
  target: TestLabTarget;
}) {
  const emulator = target === "emulator";
  const [createResult, setCreateResult] = useState<SandboxResult | null>(null);
  // Step 2's last result, with the order it ran against: the approve control
  // on a refusal must open THAT order, whatever the field holds by now.
  const [stepTwo, setStepTwo] = useState<{
    orderId: string;
    result: SandboxResult;
  } | null>(null);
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
  const selectedKnownOrder = orders.find(
    (order) => order.id === captureOrderId,
  );

  function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    startCreate(async () => {
      const res = await sandboxCreateOrder(amount, currency, intent);
      setCreateResult(res);
      report(res);
      // Auto-fill the order ID for the next step
      if (res.success && res.meta?.orderId) {
        setCaptureOrderId(res.meta.orderId);
        setCreatedIntent(intent);
        setAuthorizationId("");
        setStepTwo(null);
      }
    });
  }

  function chooseOrder(orderId: string) {
    setCaptureOrderId(orderId);

    const selectedOrder = orders.find((order) => order.id === orderId);
    if (selectedOrder) {
      setCreatedIntent(selectedOrder.intent);
    }
  }

  function handleOrderIdChange(e: React.ChangeEvent<HTMLInputElement>) {
    chooseOrder(e.target.value);
  }

  function handleCapture(e: React.FormEvent) {
    e.preventDefault();
    startCapture(async () => {
      const res = await sandboxCaptureOrder(captureOrderId);
      setStepTwo({ orderId: captureOrderId, result: res });
      report(res);
    });
  }

  function handleAuthorize(e: React.FormEvent) {
    e.preventDefault();
    startCapture(async () => {
      const res = await sandboxAuthorizeOrder(captureOrderId);
      setStepTwo({ orderId: captureOrderId, result: res });
      report(res);
      if (res.success && res.meta?.authorizationId) {
        setAuthorizationId(res.meta.authorizationId);
      }
    });
  }

  function runAuthorizationAction(action: "capture" | "void") {
    startAuth(async () => {
      const res =
        action === "capture"
          ? await sandboxCaptureAuthorization(authorizationId)
          : await sandboxVoidAuthorization(authorizationId);
      report(res);
    });
  }

  return (
    <SandboxSection
      id="orders"
      title="Orders"
      description="Create and capture payments via the Orders v2 API. CAPTURE charges on approval; AUTHORIZE reserves funds to capture or void later."
    >
      {/* Step 1: Create */}
      <div>
        <SectionLabel as="p" className="mb-3 text-[10px]">
          Step 1: Create order
        </SectionLabel>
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
          {/* Magic amounts are the emulator's: PayPal's sandbox ignores the
              cents, so the chips would promise a scenario it never runs. */}
          {emulator && (
            <div
              role="group"
              aria-labelledby="sandbox-magic-amounts"
              aria-describedby="sandbox-magic-amounts-hint"
            >
              {/* Named for what the reader picks, and without the word
                  "amount": the field above owns that name, and a group that
                  shared it would make "Amount" mean two controls. */}
              <p
                id="sandbox-magic-amounts"
                className="text-xs font-medium text-zinc-400"
              >
                Emulator scenarios
              </p>
              <p
                id="sandbox-magic-amounts-hint"
                className="mt-0.5 text-[11px] text-zinc-400"
              >
                Each value&apos;s cents pick the emulator&apos;s answer at
                capture, or at authorize for an AUTHORIZE order.
              </p>
              {/* Plain buttons, not toggles: each one fills the Amount field,
                  which is where the chosen value is shown and edited. */}
              <div className="mt-2 flex flex-wrap gap-1.5">
                {MAGIC_AMOUNTS.map((magic) => (
                  <Button
                    key={magic.value}
                    type="button"
                    pill
                    onClick={() => setAmount(magic.value)}
                  >
                    <span className="font-mono">{magic.value}</span>{" "}
                    {magic.label}
                  </Button>
                ))}
              </div>
            </div>
          )}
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
                CAPTURE: charge immediately on approval
              </option>
              <option value="AUTHORIZE">
                AUTHORIZE: reserve funds, capture later
              </option>
            </Select>
          </div>
          <div>
            <SubmitButton
              pending={createPending}
              label="POST /v2/checkout/orders"
              pendingLabel="Creating order…"
            />
            {createResult?.success &&
              createResult.meta?.orderId &&
              (emulator ? (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <p className="text-xs text-zinc-400">
                    Order created. Approve it as the buyer, then continue below.
                  </p>
                  <ApproveInPlaceButton token={createResult.meta.orderId} />
                </div>
              ) : (
                createResult.meta.approveUrl &&
                isSafeHttpUrl(createResult.meta.approveUrl) && (
                  <p className="mt-2 text-xs text-zinc-400">
                    Order created. Have your sandbox buyer{" "}
                    <SandboxApproveLink href={createResult.meta.approveUrl} />{" "}
                    then continue below.
                  </p>
                )
              ))}
          </div>
        </form>
        <div className="mt-3">
          <ScenarioHandoff
            idPrefix="test-lab-create"
            operationId={CREATE_ORDER_OPERATION}
          />
        </div>
      </div>

      {/* Divider */}
      <div className="border-t border-zinc-800/60" />

      {/* Step 2: Capture (CAPTURE intent) or Authorize (AUTHORIZE intent) */}
      <div>
        <SectionLabel as="p" className="mb-3 text-[10px]">
          {createdIntent === "AUTHORIZE"
            ? "Step 2: Authorize order"
            : "Step 2: Capture order"}
        </SectionLabel>
        <form
          onSubmit={
            createdIntent === "AUTHORIZE" ? handleAuthorize : handleCapture
          }
          className="flex flex-col gap-3"
        >
          {orders.length > 0 && (
            <div>
              <Label htmlFor="sandbox-known-order">
                Known order (optional)
              </Label>
              <Select
                id="sandbox-known-order"
                value={selectedKnownOrder?.id ?? ""}
                className={selectedKnownOrder ? "" : "text-zinc-400"}
                onChange={(e) => chooseOrder(e.target.value)}
              >
                <option value="">Choose a known order</option>
                {orders.map((order) => (
                  <option key={order.id} value={order.id}>
                    {order.id} · {order.status} · {order.intent}
                  </option>
                ))}
              </Select>
            </div>
          )}
          <div>
            <Label htmlFor="sandbox-capture-id">Order ID</Label>
            {/* A hint, never a plausible id: the old placeholder read like a
                real order and invited capturing something that never existed. */}
            <Input
              id="sandbox-capture-id"
              type="text"
              autoComplete="off"
              value={captureOrderId}
              onChange={handleOrderIdChange}
              placeholder="Enter an order ID"
              required
            />
            <p className="mt-1.5 text-xs text-zinc-400">
              Enter any valid order ID, including one PayPal Emulator has not
              seen.
            </p>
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
          />
        </form>
        {/* Keyed on PayPal's issue, not on the 422: INSTRUMENT_DECLINED is a
            422 too, on an order the buyer already approved, and the 10.19
            chip above leads straight to it. */}
        {stepTwo &&
          !stepTwo.result.success &&
          (stepTwo.result.issues?.includes("ORDER_NOT_APPROVED") ? (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
              <p className="text-xs text-amber-500">
                {emulator
                  ? "The order must be in APPROVED status. Approve it as the buyer first."
                  : "The order must be in APPROVED status. Make sure your sandbox buyer has approved the order first."}
              </p>
              {emulator && <ApproveInPlaceButton token={stepTwo.orderId} />}
            </div>
          ) : (
            <p className="mt-2 text-xs text-amber-500">
              The call failed. See the response for details.
            </p>
          ))}
        <div className="mt-3">
          <ScenarioHandoff
            // Keyed by the step's operation, so switching intent starts the
            // picker over rather than keeping a choice the new list lacks.
            key={createdIntent}
            idPrefix="test-lab-step-two"
            operationId={
              createdIntent === "AUTHORIZE"
                ? "POST /v2/checkout/orders/{id}/authorize"
                : "POST /v2/checkout/orders/{id}/capture"
            }
          />
        </div>
      </div>

      {/* Step 3: Capture or void the authorization (AUTHORIZE intent only) */}
      {createdIntent === "AUTHORIZE" && (
        <>
          <div className="border-t border-zinc-800/60" />
          <div>
            <SectionLabel as="p" className="mb-3 text-[10px]">
              Step 3: Capture or void the authorization
            </SectionLabel>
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
                  disabled={authPending || !authorizationId}
                  className="font-medium"
                >
                  {authPending ? "Working…" : "Capture authorization"}
                </Button>
                <Button
                  size="lg"
                  onClick={() => runAuthorizationAction("void")}
                  disabled={authPending || !authorizationId}
                  title="Release the reserved funds without charging"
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
    </SandboxSection>
  );
}
