import { OFFLINE_PIN_HINT } from "../../../lib/mode-copy";
import type { Shot } from "../shot";

/** Shots that only read: they open pages, tabs, menus and drawers. */
export const read: Shot[] = [
  {
    name: "api-explorer-create-order",
    docs: "/docs/api-explorer",
    route: "/dashboard/explorer?op=POST /v2/checkout/orders",
    title: "API Explorer: create order",
    ready: (page) => page.getByRole("region", { name: "Create order" }),
    highlights: [
      {
        // One required field's group, not the whole form: the form is taller
        // than the window, and an outline it overflows says nothing.
        target: (page) =>
          page
            .getByRole("tabpanel", { name: "Form", exact: true })
            .getByRole("group", { name: /^amount\b/ })
            .first(),
        label: "Required fields first",
        place: "left",
      },
      {
        target: (page) =>
          page.getByRole("region", { name: "Request", exact: true }),
        label: "The exact request, on screen before you send it",
        // Above, over the dimmed banner: below sits the Response heading.
        place: "above",
      },
    ],
  },
  {
    name: "api-explorer-unserved-operation",
    docs: "/docs/emulator",
    route: "/dashboard/explorer?op=GET /v1/reporting/transactions",
    title: "API Explorer: an operation the emulator does not serve",
    ready: (page) => page.getByRole("region", { name: "List transactions" }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("region", { name: "List transactions" }),
        label: "Not served offline, so it needs the PayPal sandbox",
      },
    ],
  },
  {
    name: "settings-cassette-mode",
    docs: "/docs/cassettes",
    route: "/dashboard/settings?tab=testing",
    title: "Settings: cassette record and replay",
    ready: (page) => page.getByRole("group", { name: "Cassette mode" }),
    highlights: [
      {
        target: (page) => page.getByRole("group", { name: "Cassette mode" }),
        label: "Offline, Replay is offered and Record is not",
      },
    ],
  },
  {
    name: "modes-api-target-and-sandbox-app",
    docs: "/docs/modes",
    route: "/dashboard",
    title: "Dashboard: API target and sandbox app",
    ready: (page) =>
      page
        .getByRole("complementary", { name: "Dashboard navigation" })
        .getByTitle(OFFLINE_PIN_HINT, { exact: true }),
    highlights: [
      {
        target: (page) =>
          page
            .getByRole("complementary", { name: "Dashboard navigation" })
            .getByTitle(OFFLINE_PIN_HINT, { exact: true }),
        label: "API target: where a request goes",
      },
      {
        target: (page) => page.getByRole("button", { name: /^Sandbox app:/ }),
        label: "Sandbox app: who a request authenticates as",
      },
    ],
  },
  {
    name: "connect-your-app",
    docs: "/docs/guides/point-your-app",
    route: "/dashboard/connect",
    title: "Connect: point your app at the emulator",
    ready: (page) =>
      page.getByRole("heading", { level: 1, name: "Connect your app" }),
    highlights: [
      {
        // The .env card's code: no single highlighted token spans two of its
        // lines, so only the whole snippet matches.
        target: (page) =>
          page
            .getByRole("main")
            .getByText(
              /PAYPAL_API_BASE=\S+\s+PAYPAL_CLIENT_ID=paypal-emulator-mock/,
            ),
        label: "The base URL and the offline credentials",
      },
      {
        target: (page) => page.getByRole("tablist", { name: "Client flavor" }),
        label: "The same snippets, one tab per kind of client",
      },
    ],
  },
];

/** Shots that change data. They run after every read shot (shots/index.ts). */
export const mutating: Shot[] = [
  {
    // Turns the MCP endpoint on: the connect command is only shown while it
    // is on, and turning it on is what opens the panel that shows it.
    name: "mcp-connect-command",
    docs: "/docs/mcp",
    route: "/dashboard",
    title: "Header: MCP endpoint enabled",
    prepare: async (page) => {
      // A click before hydration is lost: wait for the header to be live.
      await page
        .getByRole("button", { name: /^Search/ })
        .and(page.locator('[data-hydrated="true"]'))
        .waitFor();
      await page
        .getByRole("button", { name: "MCP off", pressed: false })
        .click();
      await page
        .getByRole("button", { name: "MCP on", pressed: true })
        .waitFor();
    },
    ready: (page) => page.getByText("MCP endpoint enabled", { exact: true }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("button", { name: "MCP on", pressed: true }),
        label: "MCP off flips to MCP on",
        place: "left",
      },
      {
        target: (page) => page.getByText(/^claude mcp add --transport http /),
        label: "The command that connects your agent",
        // Left, over the dimmed page: below sits the panel's next line.
        place: "left",
      },
    ],
  },
];
