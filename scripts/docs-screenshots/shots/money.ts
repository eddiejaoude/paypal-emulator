import type { Locator, Page } from "@playwright/test";
import {
  SAMPLE_DISPUTES,
  SAMPLE_ORDERS,
  SAMPLE_PAYOUT_BATCHES,
  SAMPLE_SUBSCRIBERS,
} from "../../../lib/sample-ids";
import type { Shot } from "../shot";

/** sarah.chen's ACTIVE subscriber row: every Simulate entry applies to it. */
const chenRow = (page: Page) =>
  page.getByRole("row", {
    name: `Open subscription ${SAMPLE_SUBSCRIBERS.chen}`,
  });

const simulateMenu = (page: Page) =>
  chenRow(page).getByRole("menu", { name: "Simulate" });

/**
 * Press `trigger` until `opened` shows. A click that lands before hydration
 * is swallowed, so it is pressed again, and only while `opened` is absent:
 * a second press on an open menu would close it.
 */
async function openWhenHydrated(trigger: Locator, opened: Locator) {
  for (let attempt = 0; attempt < 10; attempt++) {
    await trigger.click();
    try {
      await opened.waitFor({ state: "visible", timeout: 1_000 });
      return;
    } catch {
      // Not hydrated yet: press again.
    }
  }
  throw new Error("the control never opened what it controls");
}

/** The section a heading names, the way the e2e catalog spec finds one. */
const sectionNamed = (page: Page, heading: string) =>
  page.locator("section", {
    has: page.getByRole("heading", { name: heading, exact: true }),
  });

/** Shots that only read: they open pages, tabs, menus and drawers. */
export const read: Shot[] = [
  {
    name: "subscriptions-simulate-menu",
    docs: "/docs/subscriptions",
    route: "/dashboard/subscriptions",
    title: "Subscriptions: Simulate menu",
    prepare: (page) =>
      openWhenHydrated(
        chenRow(page).getByRole("button", { name: "Simulate", exact: true }),
        simulateMenu(page),
      ),
    ready: simulateMenu,
    highlights: [
      {
        target: simulateMenu,
        label: "Time travel, each entry naming its webhook",
      },
    ],
  },
  {
    name: "disputes-open-dispute",
    docs: "/docs/disputes",
    route: "/dashboard/disputes",
    title: "Disputes: an open dispute",
    ready: (page) =>
      page.getByRole("row", {
        name: `Open the payment disputed in ${SAMPLE_DISPUTES.needsResponse}`,
      }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("row", {
            name: `Open the payment disputed in ${SAMPLE_DISPUTES.needsResponse}`,
          }),
        label: "Only the responses this dispute accepts",
      },
    ],
  },
  {
    name: "invoices-status-actions",
    docs: "/docs/invoicing",
    route: "/dashboard/invoices",
    title: "Invoices: one action per status",
    ready: (page) => page.getByRole("table"),
    highlights: [
      {
        target: (page) => page.getByRole("table"),
        label: "Each status offers only the action it allows",
      },
    ],
  },
  {
    name: "payouts-batch-items",
    docs: "/docs/payouts",
    route: `/dashboard/payouts/${SAMPLE_PAYOUT_BATCHES.success}`,
    title: "Payouts: batch items",
    ready: (page) => page.getByRole("region", { name: "Items" }),
    highlights: [
      {
        target: (page) => page.getByRole("region", { name: "Items" }),
        label: "Each item's own outcome, paid or unclaimed",
      },
    ],
  },
  {
    name: "vault-test-cards",
    docs: "/docs/vault",
    route: "/dashboard/accounts",
    title: "Sandbox Accounts: test cards",
    ready: (page) => page.getByRole("heading", { name: "Test cards" }),
    // The table is taller than the window. Bring its section's heading to
    // just below the sticky header, so the column headers and the first
    // 3D Secure rows share the window; the margin is the header's height
    // plus room, and changes nothing a reader sees.
    prepare: (page) =>
      page.getByRole("heading", { name: "Test cards" }).evaluate((el) => {
        (el as HTMLElement).style.scrollMarginTop = "120px";
        el.scrollIntoView({ block: "start" });
      }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("columnheader", { name: "What the emulator answers" }),
        label: "Sandbox's test cards, answered the same offline",
      },
      {
        target: (page) =>
          page
            .getByRole("row")
            .filter({ hasText: "Failed frictionless authentication" }),
        label: "3D Secure outcomes, one card each",
      },
    ],
  },
  {
    name: "failure-simulation-magic-amounts",
    docs: "/docs/failure-simulation",
    route: "/dashboard/sandbox",
    title: "Test Lab: magic amounts",
    ready: (page) => page.getByRole("group", { name: "Emulator scenarios" }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("group", { name: "Emulator scenarios" }),
        label: "The cents of each amount pick a failure",
      },
    ],
  },
  {
    name: "failure-simulation-chaos-settings",
    docs: "/docs/failure-simulation",
    route: "/dashboard/settings?tab=testing#chaos",
    title: "Settings: chaos",
    ready: (page) => page.getByLabel("Added latency"),
    highlights: [
      {
        target: (page) =>
          page.locator("section", { has: page.getByLabel("Added latency") }),
        label: "Latency, errors and 429s on every emulated call",
      },
    ],
  },
  {
    name: "scenarios-subscriber-story",
    docs: "/docs/scenarios",
    route: "/dashboard/sandbox?tab=scenarios",
    title: "Test Lab: scripted scenarios",
    ready: (page) => page.getByRole("tabpanel", { name: "Scenarios" }),
    highlights: [
      {
        // The card's own hook, the one e2e/journeys.spec.ts finds it by.
        target: (page) => page.locator('[data-journey="subscriber-lifecycle"]'),
        label: "Each story beat names the webhook it fires",
      },
    ],
  },
  {
    name: "catalog-plans-and-apply",
    docs: "/docs/catalog",
    route: "/dashboard/catalog",
    title: "Catalog: plans and Apply",
    ready: (page) =>
      page.getByRole("heading", { name: "Plans in your catalog", exact: true }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("button", {
            name: "Apply to offline emulator",
            exact: true,
          }),
        label: "Apply makes the emulator match the file",
      },
      {
        target: (page) => sectionNamed(page, "Plans in your catalog"),
        label: "Plans read from paypal.catalog.ts on disk",
      },
    ],
  },
  {
    name: "nextjs-checkout-payment-timeline",
    docs: "/docs/examples/nextjs-checkout",
    route: `/dashboard/payments/${SAMPLE_ORDERS.chenCaptured}`,
    title: "Payments: a captured order",
    ready: (page) =>
      page.getByRole("heading", { name: "Payment timeline", exact: true }),
    highlights: [
      {
        target: (page) => sectionNamed(page, "Payment timeline"),
        label: "Created, captured, then the webhook",
      },
    ],
  },
];

/** Shots that change data. They run after every read shot (shots/index.ts). */
export const mutating: Shot[] = [];
