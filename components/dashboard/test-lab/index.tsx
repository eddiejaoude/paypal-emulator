"use client";

/**
 * The Test Lab page's client root: URL-backed task tabs, the panels they
 * select, and the one console every request reports into. Every task panel
 * stays mounted while hidden so switching tabs does not discard form state.
 */

import React, { useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import type {
  BillingPlan,
  WebhookEndpoint,
  PaymentRecord,
  Subscriber,
} from "@/types";
import { isOrder } from "@/types";
import type { SimulatableEvent } from "@/app/dashboard/sandbox/page";
import {
  resolveTestLabTab,
  TEST_LAB_TABS,
  type TestLabTabId,
  type TestLabTarget,
} from "@/lib/test-lab";
import { JourneysSection } from "@/components/dashboard/test-lab/journeys-panel";
import { OrdersSection } from "@/components/dashboard/test-lab/orders-panel";
import { SubscriptionsSection } from "@/components/dashboard/test-lab/subscriptions-panel";
import { WebhookSection } from "@/components/dashboard/test-lab/simulator-panel";
import { EndpointPingSection } from "@/components/dashboard/test-lab/endpoint-ping-panel";
import {
  ResponseConsole,
  type ConsoleEntry,
} from "@/components/dashboard/test-lab/response-console";
import { ReferenceSection } from "@/components/dashboard/test-lab/reference";
import { ButtonLink } from "@/components/ui/button";
import { onTabKeyDown } from "@/components/ui/tab-keys";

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
  /** Preselect this event type in the webhook simulator (?simulate= links). */
  initialEventType?: string;
  /** Static lookup tables rendered by the server for the Reference task. */
  reference?: React.ReactNode;
  /** One line naming the target-specific values in the Reference task. */
  referenceSummary: string;
}

/** The Test Lab's own route; every task tab links back to it. */
const TEST_LAB_PATH = "/dashboard/sandbox";

// ─── Root component ───────────────────────────────────────────────────────────

export function SandboxClient({
  plans,
  endpoints,
  events,
  forwardUrl,
  payments,
  subscribers,
  target,
  initialEventType,
  reference,
  referenceSummary,
}: Props) {
  // One console for the whole page: the last call, whichever task fired it.
  const [entry, setEntry] = useState<ConsoleEntry | null>(null);
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const tabs = TEST_LAB_TABS.filter(
    (tab) =>
      (tab.id !== "scenarios" || target === "emulator") &&
      (tab.id !== "reference" || Boolean(reference)),
  );
  // An approve control opens the buyer's consent as an intercepted route: the
  // URL becomes /approve?token=… while this page stays mounted beneath the
  // overlay (#1022). Its `?tab=` is gone from the URL then, so the page holds
  // the last tab it had rather than switching the task behind the dialog to
  // the default. Adjusted during render, not in an effect, like the plan
  // re-seed in subscriptions-panel.tsx.
  const tabParam = searchParams.get("tab");
  const onPage = pathname === TEST_LAB_PATH;
  const [heldTab, setHeldTab] = useState(tabParam);
  if (onPage && heldTab !== tabParam) setHeldTab(tabParam);
  const selected = resolveTestLabTab({
    tab: onPage ? tabParam : heldTab,
    target,
    hasReference: Boolean(reference),
    hasSimulatorEvent: Boolean(initialEventType),
  });

  function hrefFor(id: TestLabTabId): string {
    const query = new URLSearchParams(searchParams.toString());
    query.set("tab", id);
    return `${TEST_LAB_PATH}?${query.toString()}`;
  }

  function selectTab(
    event: React.MouseEvent<HTMLAnchorElement>,
    id: TestLabTabId,
    href: string,
  ) {
    // Keep Link's native new-tab and copy-address behavior. Plain activation
    // uses the History API documented by this installed Next version, so no
    // server render is needed and Back still restores the previous task.
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    if (id !== selected) window.history.pushState(null, "", href);
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div
        role="tablist"
        aria-label="Test Lab tasks"
        onKeyDown={onTabKeyDown}
        className="grid grid-cols-2 gap-1 rounded-lg border border-zinc-800 bg-zinc-900 p-1.5 sm:flex sm:w-fit"
      >
        {tabs.map((tab) => {
          const active = tab.id === selected;
          const href = hrefFor(tab.id);
          return (
            <ButtonLink
              key={tab.id}
              href={href}
              prefetch={false}
              scroll={false}
              variant="ghost"
              size="none"
              role="tab"
              id={`test-lab-tab-${tab.id}`}
              aria-selected={active}
              aria-controls={`test-lab-panel-${tab.id}`}
              tabIndex={active ? 0 : -1}
              onClick={(event) => selectTab(event, tab.id, href)}
              className={`rounded-md border px-3 py-2 text-center text-xs font-medium ${
                active
                  ? "border-zinc-600 bg-zinc-800 text-zinc-50 hover:text-zinc-50"
                  : "border-transparent hover:text-zinc-300"
              }`}
            >
              {tab.label}
            </ButtonLink>
          );
        })}
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem] xl:grid-cols-[minmax(0,1fr)_26rem]">
        {/* The shared response comes before the active task on narrow screens so
          the last result stays near the task switcher. It moves beside the
          form at desktop widths. */}
        <aside
          aria-label="Test Lab response"
          className="order-1 min-w-0 lg:order-2 lg:sticky lg:top-6 lg:self-start"
        >
          <ResponseConsole entry={entry} target={target} />
        </aside>

        <div className="order-2 min-w-0 lg:order-1">
          <div
            role="tabpanel"
            id="test-lab-panel-orders"
            aria-labelledby="test-lab-tab-orders"
            hidden={selected !== "orders"}
          >
            <OrdersSection
              orders={payments.filter(isOrder)}
              report={(result) => setEntry({ from: "Orders", result })}
              target={target}
            />
          </div>

          <div
            role="tabpanel"
            id="test-lab-panel-subscriptions"
            aria-labelledby="test-lab-tab-subscriptions"
            hidden={selected !== "subscriptions"}
          >
            <SubscriptionsSection
              plans={plans}
              report={(result) => setEntry({ from: "Subscriptions", result })}
              target={target}
            />
          </div>

          <div
            role="tabpanel"
            id="test-lab-panel-webhooks"
            aria-labelledby="test-lab-tab-webhooks"
            hidden={selected !== "webhooks"}
            className="flex flex-col gap-5"
          >
            <WebhookSection
              events={events}
              forwardUrl={forwardUrl}
              payments={payments}
              subscribers={subscribers}
              initialEventType={initialEventType}
              report={(result) =>
                setEntry({ from: "Webhook Simulator", result })
              }
            />
            {endpoints.length > 0 && (
              <EndpointPingSection
                endpoints={endpoints}
                events={events}
                initialEventType={initialEventType}
                report={(result) =>
                  setEntry({ from: "Endpoint reachability", result })
                }
              />
            )}
          </div>

          {target === "emulator" && (
            <div
              role="tabpanel"
              id="test-lab-panel-scenarios"
              aria-labelledby="test-lab-tab-scenarios"
              hidden={selected !== "scenarios"}
            >
              <JourneysSection />
            </div>
          )}

          {reference && (
            <div
              role="tabpanel"
              id="test-lab-panel-reference"
              aria-labelledby="test-lab-tab-reference"
              hidden={selected !== "reference"}
            >
              <ReferenceSection summary={referenceSummary}>
                {reference}
              </ReferenceSection>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
