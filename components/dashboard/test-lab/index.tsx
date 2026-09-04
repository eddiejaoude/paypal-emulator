"use client";

/**
 * The Test Lab page's client root: the panels in DOM order, the rail that
 * tracks them, and the one console they all report into. Every panel lives in
 * its own module beside this one — this file is the composition and the two
 * pieces of state the page shares (the last response, and whether the
 * Reference row is open).
 */

import React, { useState } from "react";
import type {
  BillingPlan,
  WebhookEndpoint,
  PaymentRecord,
  Subscriber,
} from "@/types";
import type { SimulatableEvent } from "@/app/dashboard/sandbox/page";
import type { TestLabTarget } from "@/lib/test-lab";
import { JourneysSection } from "@/components/dashboard/test-lab/journeys-panel";
import { OrdersSection } from "@/components/dashboard/test-lab/orders-panel";
import { SubscriptionsSection } from "@/components/dashboard/test-lab/subscriptions-panel";
import { WebhookSection } from "@/components/dashboard/test-lab/simulator-panel";
import { EndpointPingSection } from "@/components/dashboard/test-lab/endpoint-ping-panel";
import {
  ResponseConsole,
  type ConsoleEntry,
} from "@/components/dashboard/test-lab/response-console";
import {
  SectionRail,
  useActiveSection,
  type NavItem,
} from "@/components/dashboard/test-lab/section-rail";
import {
  ReferenceSection,
  REFERENCE_ID,
} from "@/components/dashboard/test-lab/reference";
import type { WriteGate } from "@/components/dashboard/test-lab/live-gate";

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
