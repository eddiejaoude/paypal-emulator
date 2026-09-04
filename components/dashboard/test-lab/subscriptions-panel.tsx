"use client";

/**
 * The subscriptions panel: subscribe a buyer to one of the billing plans the
 * page found. With no active plan there is nothing to subscribe to, so the
 * panel says that instead of offering an empty select.
 */

import React, { useState, useTransition } from "react";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { BillingPlan } from "@/types";
import {
  sandboxCreateSubscription,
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

export function SubscriptionsSection({
  plans,
  report,
  gate,
}: {
  plans: BillingPlan[];
  report: Report;
  gate: WriteGate;
}) {
  const [result, setResult] = useState<SandboxResult | null>(null);
  const [planId, setPlanId] = useState(plans[0]?.id ?? "");
  const [email, setEmail] = useState("sb-buyer@personal.example.com");
  const [givenName, setGivenName] = useState("Test");
  const [surname, setSurname] = useState("Buyer");

  const [pending, startTransition] = useTransition();

  const confirm = useLiveConfirm(gate.confirmLive);

  // `plans[0]` seeds the select once, so a reset (or a plan created from the
  // Plans page) left this pointing at an id the server no longer has, and the
  // form submitted it. Re-seed during render, but ONLY when the selection has
  // actually gone: a deliberate choice outranks the server's first row.
  const planFallback = plans[0]?.id ?? "";
  if (planId !== planFallback && !plans.some((p) => p.id === planId)) {
    setPlanId(planFallback);
  }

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
