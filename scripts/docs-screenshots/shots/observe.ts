import { SAMPLE_EVENTS, SAMPLE_ORDERS } from "../../../lib/sample-ids";
import type { Shot } from "../shot";

/** The seeded capture of the sample order the buyer had not approved: a 422. */
const REFUSED_CAPTURE = `/v2/checkout/orders/${SAMPLE_ORDERS.chenCaptured}/capture`;

/** Shots that only read: they open pages, tabs, menus and drawers. */
export const read: Shot[] = [
  {
    name: "dashboard-overview",
    docs: "/docs",
    route: "/dashboard",
    title: "Overview: your integration at a glance",
    ready: (page) =>
      page.getByRole("main").getByRole("heading", { name: "Overview" }),
    highlights: [
      {
        target: (page) => page.getByRole("region", { name: "First session" }),
        label: "What is left to set up, ticked from stored records",
      },
      {
        target: (page) =>
          page
            .getByTestId("stat-card")
            .filter({ has: page.getByText(/^Gross Revenue/) }),
        label: "Revenue per currency, never summed across them",
      },
    ],
  },
  {
    name: "webhooks-delivery-pipeline",
    docs: "/docs/webhooks",
    route: `/dashboard/webhooks?event=${SAMPLE_EVENTS.captureCompleted}`,
    title: "Webhooks: event details",
    ready: (page) =>
      page
        .getByRole("dialog", { name: /^Webhook event/ })
        .and(page.locator('[data-hydrated="true"]')),
    highlights: [
      {
        target: (page) => page.getByRole("list", { name: "Delivery pipeline" }),
        label: "Four delivery states, each tracked on its own",
      },
    ],
  },
  {
    name: "api-requests-log",
    docs: "/docs/api-proxy",
    route: "/dashboard/requests",
    title: "API Requests: the recorded log",
    ready: (page) =>
      page
        .getByRole("button", {
          name: `Expand request POST ${REFUSED_CAPTURE}`,
          exact: true,
        })
        .first(),
    highlights: [
      {
        target: (page) =>
          page
            .getByRole("row")
            .filter({
              has: page.getByRole("button", {
                name: `Expand request POST ${REFUSED_CAPTURE}`,
                exact: true,
              }),
            })
            .filter({ has: page.getByText("422", { exact: true }) }),
        label: "Status, target, latency and PayPal's debug id",
      },
    ],
  },
  {
    name: "journeys-checkout-guide",
    docs: "/docs/journeys",
    route: "/dashboard/journeys/examples/successful-checkout",
    title: "Journeys: successful checkout example",
    ready: (page) =>
      page.getByRole("heading", { level: 1, name: "Successful checkout" }),
    highlights: [
      {
        target: (page) => page.getByRole("list", { name: "Checkout guide" }),
        label: "Six checkout steps, each settled by its evidence",
      },
    ],
  },
  {
    name: "workflows-start",
    docs: "/docs/workflows",
    route: "/dashboard/workflows",
    title: "Workflows: three ways to start",
    ready: (page) =>
      page
        .getByRole("main")
        .getByRole("heading", { level: 1, name: "Workflows" }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("button", { name: "Add the checkout example" }),
        label: "A four step checkout lifecycle, ready to run",
      },
      {
        target: (page) => page.getByRole("button", { name: "Create workflow" }),
        label: "An empty workflow with the name you give it",
      },
      {
        target: (page) => page.getByRole("button", { name: "Import workflow" }),
        label: "A definition another install exported",
      },
    ],
  },
  {
    name: "command-palette-results",
    docs: "/docs/command-palette",
    route: "/dashboard",
    title: "Command palette: grouped results",
    prepare: async (page) => {
      // data-hydrated: the trigger's click handler is installed.
      await page
        .getByRole("button", { name: /Search/ })
        .and(page.locator('[data-hydrated="true"]'))
        .click();
      await page
        .getByRole("combobox", { name: "Search pages, actions, and records" })
        .fill("capture completed");
    },
    ready: (page) =>
      page.getByRole("option", {
        name: /Fire event: PAYMENT\.CAPTURE\.COMPLETED/,
      }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("combobox", {
            name: "Search pages, actions, and records",
          }),
        label: "Separators fold to spaces as you type",
      },
      {
        target: (page) =>
          page.getByRole("listbox", { name: "Command palette results" }),
        label: "Actions and records, grouped; Enter runs the top row",
      },
    ],
  },
  {
    name: "keyboard-shortcuts-overlay",
    docs: "/docs/keyboard",
    route: "/dashboard",
    title: "Keyboard shortcuts: the help overlay",
    prepare: async (page) => {
      // The ? binding is installed by a mount effect, so a press that lands
      // before hydration is dropped: press again until the overlay opens.
      const overlay = page.getByRole("dialog", { name: "Keyboard shortcuts" });
      for (let attempt = 0; attempt < 10; attempt++) {
        await page.keyboard.press("?");
        const opened = await overlay
          .waitFor({ state: "visible", timeout: 1_000 })
          .then(
            () => true,
            () => false,
          );
        if (opened) return;
      }
    },
    ready: (page) => page.getByRole("dialog", { name: "Keyboard shortcuts" }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("dialog", { name: "Keyboard shortcuts" }),
        label: "Every binding, read from the list the keys use",
      },
    ],
  },
  {
    name: "connect-forward-target",
    docs: "/docs/guides/test-your-webhook-handler",
    route: "/dashboard/connect",
    title: "Connect: receive webhooks",
    prepare: async (page) => {
      // The header's hydration report, so the tab click is not lost.
      await page
        .getByRole("button", { name: /Search/ })
        .and(page.locator('[data-hydrated="true"]'))
        .waitFor();
      await page
        .getByRole("tablist", { name: "Connect steps" })
        .getByRole("tab", { name: "2. Receive webhooks" })
        .click();
    },
    ready: (page) =>
      page.getByRole("tabpanel", { name: "2. Receive webhooks", exact: true }),
    highlights: [
      {
        target: (page) => page.getByTestId("forward-target-form"),
        label: "Your handler's URL, used from the next delivery",
      },
    ],
  },
  {
    name: "header-webhooks-off",
    docs: "/docs/guides/troubleshooting",
    route: "/dashboard/webhooks",
    title: "Header: webhook forwarding off",
    ready: (page) => page.getByRole("link", { name: "Webhooks: off" }),
    highlights: [
      {
        target: (page) => page.getByRole("link", { name: "Webhooks: off" }),
        label: "No forward target, so events are stored only",
      },
    ],
  },
];

/** Shots that change data. They run after every read shot (shots/index.ts). */
export const mutating: Shot[] = [];
